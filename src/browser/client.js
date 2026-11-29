/**
 * Кто вызывает инструмент: сессия MCP-транспорта.
 *
 * Сессии браузера раньше были ничьи. Шесть агентов в параллели упирались в общий потолок, и
 * новая сессия одного вытесняла рабочую сессию другого, а пострадавший узнавал об этом только
 * на следующем вызове. Теперь сессия помнит клиента, который её открыл: вытесняются сначала
 * свои, а sessionId: "last" разрешается в сессию своего клиента, а не в чужую.
 *
 * Клиент кладётся в AsyncLocalStorage в обработчике tools/call (protocol.js), а читается
 * внутри pool.js: протаскивать его параметром через сорок инструментов значило бы однажды
 * забыть про один.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

const scope = new AsyncLocalStorage();

/** stdio и разовый lt — один клиент на процесс. */
export const LOCAL_CLIENT = 'local';

export function withClient(client, fn) {
  return scope.run(client || LOCAL_CLIENT, fn);
}

export function currentClient() {
  return scope.getStore() || LOCAL_CLIENT;
}
