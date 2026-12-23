/**
 * Сессии MCP-транспорта: кто подключён и когда подключение можно отпустить.
 *
 * Закрывает сессию по протоколу клиент (DELETE), и на деле этого не делает почти никто: за двое
 * суток из 559 подключений не закрылось ни одно. Каждое держит свой McpServer со всеми схемами,
 * около 2 МБ, и процесс стенда вырастал до двух гигабайт при одной открытой вкладке.
 *
 * Поэтому подключение закрывает сам стенд: по простою и по потолку числа. Простой считается от
 * последнего запроса, а идущий запрос и открытый поток (GET, по которому клиент ждёт уведомлений)
 * простоем не являются: такой клиент жив. Закрытый id отвечает 404 - по спецификации клиент
 * обязан после этого начать новую сессию сам. Браузеры при этом не трогаются: у них свои сроки.
 */
export function createMcpSessions({ idleMs = 0, max = 0, now = () => Date.now(), onClose = () => {} } = {}) {
  const sessions = new Map();
  let closedIdle = 0;
  let closedOverflow = 0;

  const drop = (id, reason) => {
    const entry = sessions.get(id);
    if (!entry) return false;
    sessions.delete(id);
    if (reason === 'idle') closedIdle += 1;
    if (reason === 'overflow') closedOverflow += 1;
    onClose(id, entry, reason);
    return true;
  };

  const close = async (id, reason) => {
    const entry = sessions.get(id);
    if (!drop(id, reason)) return;
    await Promise.resolve(entry.transport?.close?.()).catch(() => {});
  };

  /** Простаивающие, самые давние первыми. */
  const quiet = () => [...sessions].filter(([, entry]) => !entry.active).sort((a, b) => a[1].lastUsedMs - b[1].lastUsedMs);

  return {
    get: (id) => sessions.get(id) ?? null,
    get size() {
      return sessions.size;
    },
    add(id, { transport, key }) {
      sessions.set(id, { transport, key, active: 0, createdMs: now(), lastUsedMs: now() });
    },
    drop,

    /** Запрос начался; возвращённую функцию зовут, когда ответ закончен или оборван. */
    begin(id) {
      const entry = sessions.get(id);
      if (!entry) return () => {};
      entry.active += 1;
      entry.lastUsedMs = now();
      let done = false;
      return () => {
        if (done) return;
        done = true;
        entry.active -= 1;
        entry.lastUsedMs = now();
      };
    },

    async sweep() {
      const doomed = idleMs ? quiet().filter(([, entry]) => now() - entry.lastUsedMs >= idleMs) : [];
      for (const [id] of doomed) await close(id, 'idle');
      if (!max || sessions.size <= max) return;
      /* Сверх потолка - давние без открытого потока. Работающих не трогаем, даже если их больше. */
      for (const [id] of quiet().slice(0, sessions.size - max)) await close(id, 'overflow');
    },

    stats: () => ({
      open: sessions.size,
      active: [...sessions.values()].filter((entry) => entry.active).length,
      ...(closedIdle ? { closedIdle } : {}),
      ...(closedOverflow ? { closedOverflow } : {}),
      idleMs,
      max,
    }),
  };
}

/** Реестр работающего HTTP-процесса, чтобы stand_info назвал число подключений; в stdio его нет. */
let current = null;
export const setMcpSessions = (registry) => {
  current = registry;
};
export const mcpSessionStats = () => current?.stats() ?? null;
