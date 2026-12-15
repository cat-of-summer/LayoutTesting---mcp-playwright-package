/**
 * Контекст вызова инструмента Figma: сообщения о ходе (MCP notifications/progress) и пометки,
 * которые надо показать в ответе, откуда бы глубоко внизу они ни пришли.
 *
 * Отзыв, ради которого это есть: figma_inspect молча ушёл в медленный канал и пять минут ничего
 * не отвечал, пока клиент его не оборвал. Открытие тяжёлого файла в редакторе стенда тоже идёт
 * минутами. Сообщение о ходе говорит, что вызов жив и на каком он шаге.
 *
 * Шаги сообщают модули глубоко внизу (editor.js, snapshot.js), а токен прогресса и ответ есть
 * только у обработчика инструмента. Протаскивать колбэк через снимок, выгрузку и все их вызовы -
 * десятки сигнатур, поэтому контекст несёт AsyncLocalStorage: инструмент открывает его, нижние
 * модули в него пишут. Очередь редактора (exclusive) подхватывает контекст вызвавшего: обработчик
 * then запоминает контекст в момент регистрации.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

const store = new AsyncLocalStorage();

/** Выполнить fn в контексте вызова; progress() уходит клиенту, если тот прислал progressToken. */
export function withProgress(extra, fn, ctx = { stale: [] }) {
  const token = extra?._meta?.progressToken;
  if (token !== undefined && token !== null && typeof extra?.sendNotification === 'function') {
    let step = 0;
    ctx.send = (message) => {
      step += 1;
      extra
        .sendNotification({ method: 'notifications/progress', params: { progressToken: token, progress: step, message } })
        .catch(() => {});
    };
  }
  return store.run(ctx, fn);
}

/** Сообщить о шаге. Без контекста или без токена - ничего: клиент не просил. */
export function progress(message) {
  store.getStore()?.send?.(String(message));
}

/**
 * Узел взят из старого снимка (оба канала Figma отказали): пометка попадёт в ответ инструмента.
 * Без неё инструмент молча считал бы по снимку недельной давности.
 */
export function noteStale(entry) {
  const ctx = store.getStore();
  if (ctx && entry && !ctx.stale.some((item) => item.node === entry.node)) ctx.stale.push(entry);
}

/** Дописать пометки контекста в ответ инструмента: в JSON первого текстового блока или отдельным блоком. */
export function annotate(result, ctx) {
  if (!ctx.stale.length || !result?.content?.length) return result;
  const staleSnapshot = ctx.stale.slice(0, 20);
  const first = result.content[0];
  if (first?.type === 'text') {
    try {
      const parsed = JSON.parse(first.text);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return { ...result, content: [{ ...first, text: JSON.stringify({ staleSnapshot, ...parsed }) }, ...result.content.slice(1)] };
      }
    } catch {
      /* Не JSON - пометка уйдёт отдельным блоком. */
    }
  }
  return { ...result, content: [{ type: 'text', text: JSON.stringify({ staleSnapshot }) }, ...result.content] };
}

/**
 * Обёртка над сервером: каждый registerTool получает обработчик в контексте вызова.
 * Остальные методы сервера не нужны группе figma, поэтому обёртка их и не несёт.
 */
export function progressServer(server) {
  return {
    registerTool: (name, config, handler) =>
      server.registerTool(name, config, async (args, extra) => {
        const ctx = { stale: [] };
        return annotate(await withProgress(extra, () => handler(args, extra), ctx), ctx);
      }),
  };
}
