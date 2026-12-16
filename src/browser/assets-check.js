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
 * - bustRoute — до следующего перехода дописывать случайный параметр к своим CSS и JS страницы,
 *   чтобы пробить такой кэш, не трогая сервер.
 *
 * Dev-серверы (Vite, Astro) здесь не проверяются вовсе. Отзыв с Astro-сайта: каждый переход
 * помечал устаревшими global.scss, auto-fonts.css, entrypoint тулбара и стиль Logo.astro, хотя
 * ничего не устарело. Dev-сервер отдаёт по адресу с параметром другое тело по устройству:
 * ?t=, ?v=, ?import, ?astro&type=style — это разные модули, а не разные версии одного файла. А
 * bustAssets на таком сервере ломал виртуальные модули: модуль с лишним параметром становится
 * второй копией со своим состоянием. Поэтому dev-сервер распознаётся (devServerSigns), сверка на
 * нём не идёт, а перехват не трогает ни виртуальные модули, ни адреса с параметрами модулей.
 */
import { createHash } from 'node:crypto';

/** Больше файлов за раз не сверяем: это лишние запросы на каждом повторном переходе. */
const MAX_ASSETS = 5;
const PARAM = '_lt';

/* Свои запросы помечены: в логе сервера их видно, и тест отличает их от запросов страницы. */
export const CHECK_HEADERS = { 'cache-control': 'no-cache', 'x-lt-check': 'asset-freshness' };

const hash = (buf) => createHash('sha1').update(buf).digest('hex');

/*
 * Признаки модульного dev-сервера в адресе: служебные пути Vite и параметры, которыми он
 * различает модули. Адрес с ними — модуль, а не файл, и случайный параметр меняет его смысл.
 */
const DEV_PATH = /^\/@(vite|id|fs|react-refresh|vite-plugin|astro)\b|\/node_modules\/\.vite\/|\/__x00__|^\/virtual:|\/@vite\/client/;
const DEV_QUERY = new Set(['t', 'import', 'direct', 'raw', 'url', 'inline', 'worker', 'sharedworker', 'html-proxy', 'used', 'astro']);
const HMR_PATH = /\/__webpack_hmr|\/_next\/webpack-hmr|\/webpack-dev-server|\/sockjs-node/;

/** Виртуальный модуль или служебный путь dev-сервера: трогать его нельзя ни при каких условиях. */
export function isVirtualModule(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  return DEV_PATH.test(decodeURIComponent(parsed.pathname));
}

/** Адрес с параметрами модуля: ?t=…, ?v=<хэш> из .vite/deps, ?astro&type=style, ?import. */
export function hasModuleQuery(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  for (const [key, value] of parsed.searchParams) {
    /* ?t=<Date.now()> — метка HMR у Vite; короткое ?t=5 бывает и версией файла. */
    if (key === 't' ? /^\d{12,}$/.test(value) : DEV_QUERY.has(key) || /^lang\./.test(key)) return true;
  }
  /* ?v=1a2b3c4d — хэш оптимизированных зависимостей Vite; ?v=5.2 у WordPress — версия файла. */
  const v = parsed.searchParams.get('v');
  return Boolean(v && /^[0-9a-f]{8}$/.test(v) && parsed.pathname.includes('/node_modules/'));
}

/**
 * Распознать dev-сервер по тому, что уже есть на руках: адреса запросов перехода, исходный HTML
 * документа и его заголовки. Ответ — { kind, signs } или null; signs — до пяти улик, чтобы вывод
 * было чем проверить.
 */
export function devServerSigns({ urls = [], html = '', headers = null } = {}) {
  const signs = [];
  let kind = null;
  const add = (sign, k) => {
    if (signs.length < 5 && !signs.includes(sign)) signs.push(sign);
    if (k && kind !== 'astro') kind = k;
  };
  for (const url of urls) {
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      continue;
    }
    const pathname = decodeURIComponent(parsed.pathname);
    if (pathname.startsWith('/@vite/client')) add('/@vite/client', 'vite');
    else if (pathname.startsWith('/@id/')) add('/@id/', 'vite');
    else if (pathname.startsWith('/@fs/')) add('/@fs/', 'vite');
    else if (pathname.includes('/node_modules/.vite/')) add('node_modules/.vite', 'vite');
    if (parsed.searchParams.has('astro') || pathname.includes('/node_modules/astro/') || pathname.includes('/dev-toolbar/')) add('модули Astro', 'astro');
    if (parsed.searchParams.has('t') && /^\d{12,}$/.test(parsed.searchParams.get('t') || '')) add('?t=<время> у модуля', 'vite');
    if (parsed.searchParams.has('import') || parsed.searchParams.has('direct')) add('?import у модуля', 'vite');
    if (HMR_PATH.test(pathname)) add(pathname, 'webpack');
  }
  if (html) {
    if (html.includes('/@vite/client')) add('<script src="/@vite/client"> в документе', 'vite');
    if (/data-vite-dev-id=/.test(html)) add('<style data-vite-dev-id> в документе', 'vite');
    if (/astro-dev-toolbar|data-astro-source-file|\/@astro\//.test(html)) add('разметка dev-режима Astro', 'astro');
  }
  if (headers) {
    const powered = `${headers['x-powered-by'] || ''} ${headers.server || ''}`.toLowerCase();
    if (/vite|astro/.test(powered)) add(`заголовок ${powered.trim()}`, powered.includes('astro') ? 'astro' : 'vite');
  }
  return signs.length ? { kind: kind || 'vite', signs } : null;
}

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
    /* Модуль dev-сервера с параметром — другой модуль, а не другая версия: сверять нечего. */
    if (isVirtualModule(url.href) || hasModuleQuery(url.href)) continue;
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
      if (hash(a) === hash(b)) continue;
      /*
       * Тело, которое меняется от запроса к запросу и по одному адресу (метка времени, nonce,
       * сборка на лету), — не кэш: второй запрос «как есть» это и показывает.
       */
      const again = await request.get(url, { timeout: 5000, headers: CHECK_HEADERS });
      if (again.ok() && hash(await again.body()) !== hash(a)) continue;
      stale.push({ url, bytes: a.length, freshBytes: b.length });
    } catch {
      /* Файл недоступен повторно — это не про кэш, молчим. */
    }
  }
  return stale.length ? stale : null;
}

const originOf = (url) => {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
};

/**
 * Перехват на переход: свои CSS и JS — с параметром, мимо кэша по адресу.
 *
 * Ставится на контекст (context.route), а не на страницу, и живёт до следующего перехода
 * инструментом. Иначе он ломал скрипты страницы:
 * - правила browser_route стоят на странице и срабатывают раньше контекста, поэтому подмена
 *   (fulfill, file, block) остаётся в силе; со страничным перехватом его route.continue уводил
 *   запрос на сервер мимо подмены;
 * - только свой сайт: подписанная ссылка CDN (S3, токен в query) на лишний параметр отвечает
 *   403, и чужой скрипт не загружался;
 * - до следующего перехода, а не до load: снятый сразу перехват отдавал ленивые чанки
 *   (import() после загрузки) по старому адресу, и свежий main.js получал чанк старой сборки.
 *
 * Свой сайт — origin адреса перехода (target) или текущего адреса страницы: после редиректа
 * или клика по ссылке страница уже на другом.
 */
export function bustRoute(page, target, { devServer = null } = {}) {
  const token = Math.random().toString(36).slice(2, 10);
  const targetOrigin = originOf(target);
  let hits = 0;
  let skipped = 0;
  /*
   * Dev-сервер, распознанный прошлым переходом или по первому же служебному запросу этого:
   * /@vite/client стоит в начале head, раньше модулей страницы. С этого момента перехват молчит.
   */
  let dev = devServer;
  const handler = async (route, request) => {
    const type = request.resourceType();
    const url = request.url();
    const origin = originOf(url);
    const own = origin && (origin === targetOrigin || origin === originOf(page.url()));
    if ((type !== 'stylesheet' && type !== 'script') || !/^https?:/.test(url) || !own) return route.fallback();
    if (!dev && (isVirtualModule(url) || hasModuleQuery(url))) dev = devServerSigns({ urls: [url] });
    /*
     * Виртуальный модуль, адрес с параметрами модуля (?t=, ?import, ?astro&type=style) и любой
     * модуль dev-сервера идут как есть: лишний параметр делает из модуля вторую копию
     * (виртуальные модули Astro так и ломались). Версия файла в адресе (?mtime=, ?ver=) — не
     * модуль: ради неё перехват и написан, nginx держит старое тело и под ?mtime.
     */
    if (dev || isVirtualModule(url) || hasModuleQuery(url)) {
      skipped += 1;
      return route.fallback();
    }
    hits += 1;
    return route.fallback({ url: withBuster(url, token) });
  };
  return { handler, hits: () => hits, skipped: () => skipped, devServer: () => dev };
}
