/**
 * Серверный кэш статики: тот ли файл пришёл, что лежит на диске.
 *
 * Отзыв с редизайна 3abey: browser_goto отвечал reloaded: true и «кэш браузера снят целиком»,
 * а стили оставались старыми — nginx с open_file_cache отдавал прежнее содержимое по тому же
 * адресу, и ?mtime у ссылки не менялся. Формулировка подталкивала считать вопрос закрытым, и
 * трижды время уходило на «почему правило не применилось».
 *
 * Здесь две вещи:
 * - assetFreshness — сравнить файл по его адресу и по адресу с случайным параметром: разные
 *   тела значат, что сервер (или прокси перед ним) кэширует ответ по полному адресу и отдаёт
 *   старую версию;
 * - bustRoute — на один переход дописать случайный параметр ко всем CSS и JS страницы, чтобы
 *   пробить такой кэш, не трогая сервер.
 */
import { createHash } from 'node:crypto';

/** Больше файлов за раз не сверяем: это лишние запросы на каждом повторном переходе. */
const MAX_ASSETS = 5;
const PARAM = '_lt';

/* Свои запросы помечены: в логе сервера их видно, и тест отличает их от запросов страницы. */
export const CHECK_HEADERS = { 'cache-control': 'no-cache', 'x-lt-check': 'asset-freshness' };

const hash = (buf) => createHash('sha1').update(buf).digest('hex');

export function withBuster(url, token = Math.random().toString(36).slice(2, 10)) {
  const next = new URL(url);
  next.searchParams.set(PARAM, token);
  return next.toString();
}

/**
 * CSS и JS своего сайта из журнала сети этого перехода: сторонние CDN тут ни при чём, а
 * сравнивать их — лишние запросы наружу.
 */
export function ownAssets(entries, pageUrl, limit = MAX_ASSETS) {
  let origin;
  try {
    origin = new URL(pageUrl).origin;
  } catch {
    return [];
  }
  const seen = new Set();
  const out = [];
  for (const entry of entries) {
    if (!['stylesheet', 'script'].includes(entry.resourceType) || entry.status !== 200) continue;
    let url;
    try {
      url = new URL(entry.url);
    } catch {
      continue;
    }
    if (url.origin !== origin || seen.has(url.href)) continue;
    seen.add(url.href);
    out.push(url.href);
    if (out.length >= limit) break;
  }
  return out;
}

/**
 * Сверить файлы: как есть и с параметром. Ответ — список расхождений или null.
 *
 * Сравнивается тело, а не заголовки: ETag и Last-Modified врут ровно в том случае, ради
 * которого проверка написана, — кэш отдаёт их вместе со старым содержимым.
 */
export async function assetFreshness(request, urls) {
  const stale = [];
  for (const url of urls) {
    try {
      const [plain, fresh] = await Promise.all([
        request.get(url, { timeout: 5000, headers: CHECK_HEADERS }),
        request.get(withBuster(url), { timeout: 5000, headers: CHECK_HEADERS }),
      ]);
      if (!plain.ok() || !fresh.ok()) continue;
      const [a, b] = await Promise.all([plain.body(), fresh.body()]);
      if (hash(a) !== hash(b)) stale.push({ url, bytes: a.length, freshBytes: b.length });
    } catch {
      /* Файл недоступен повторно — это не про кэш, молчим. */
    }
  }
  return stale.length ? stale : null;
}

/** Разовый перехват: CSS и JS страницы — с параметром, мимо кэша по адресу. */
export function bustRoute() {
  const token = Math.random().toString(36).slice(2, 10);
  let hits = 0;
  const handler = async (route, request) => {
    const type = request.resourceType();
    if ((type !== 'stylesheet' && type !== 'script') || !/^https?:/.test(request.url())) return route.fallback();
    hits += 1;
    return route.continue({ url: withBuster(request.url(), token) });
  };
  return { handler, hits: () => hits };
}
