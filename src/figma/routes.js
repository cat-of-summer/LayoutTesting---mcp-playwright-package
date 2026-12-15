/**
 * Карта страниц: адрес страницы сайта -> кадры макета по ширинам.
 *
 * Агент, верставший отделения, сам выяснял, что /branches/... - это кадры 5:2753 (десктоп) и
 * 5:4505 (мобильная), и выяснял заново в каждом вызове сверки. Карта записывается один раз
 * (figma_sync с route), а figma_compare, figma_spacing, figma_breakpoints и page_ready берут
 * кадр из неё, когда агент передал только url или sessionId.
 *
 * Где лежит. Стенд в контейнере и файлов проекта не видит: read_project_file читает только сам
 * стенд, а проект доступен ему лишь по сети. Поэтому рабочая копия карты - в томе figma стенда,
 * рядом с кэшем файла: figma/<ключ>/routes.json, как связь с копией в черновиках (copies.js).
 * Том именованный и переживает обновление образа и пересоздание контейнера. Ключ - файл Figma, а
 * не адрес dev-сервера: порт и хост у проекта меняются, а макет тот же. Копия для проекта - та же
 * запись: figma_status с figma отдаёт карту файла, агент кладёт её в проект, а на новом стенде
 * восстанавливает её вызовами figma_sync с route по каждой записи (они же снимают кадры заново).
 *
 * Шаблон пути: точный путь (/about) или со звёздочкой (/branches/*), звёздочка - любой хвост.
 * Точный путь сильнее шаблона, длинный шаблон сильнее короткого. Полный адрес в route запоминает
 * и origin: при одинаковых путях у двух проектов выигрывает запись того же origin.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { DIRS } from '../constants.js';
import { guessBreakpoint } from './snapshot.js';
import { parseFigmaRef, refOf } from './url.js';

const FILE = 'routes.json';
const routesPath = (fileKey, cacheDir) => path.join(cacheDir, fileKey, FILE);

/** Роли кадров в карте: ширины экрана по guessBreakpoint и part - модалка, блок, не экран. */
export const ROLES = ['desktop', 'tablet', 'mobile'];

const isScreen = (width) => width >= 320 && width <= 2560;
export const roleOf = (width) => (isScreen(width) ? guessBreakpoint(width) : 'part');

const decode = (value) => {
  try {
    return decodeURI(value);
  } catch {
    return value;
  }
};
const trimPath = (value) => decode(String(value || '/').split(/[?#]/)[0]).replace(/\/+$/, '') || '/';

/** Путь и origin из адреса страницы или шаблона пути. Не страница - ошибка с примером. */
export function parseRoute(input) {
  const value = String(input ?? '').trim();
  if (/^https?:\/\//i.test(value)) {
    let url;
    try {
      url = new URL(value.replace(/\*/g, '%2A'));
    } catch {
      throw new Error(`Не разобрать адрес страницы: «${value}».`);
    }
    if (/(^|\.)figma\.com$/i.test(url.hostname)) throw new Error('route - адрес страницы сайта, а не ссылка на Figma.');
    return { route: trimPath(url.pathname.replace(/%2A/gi, '*')), origin: url.origin };
  }
  if (value.startsWith('/')) return { route: trimPath(value), origin: null };
  throw new Error(`route - путь страницы от корня (/branches/*) или её полный адрес, а не «${value}».`);
}

/** Похоже ли значение на адрес страницы, а не на ссылку Figma. */
export function isPageAddress(value) {
  const text = String(value ?? '').trim();
  if (text.startsWith('/')) return true;
  if (!/^https?:\/\//i.test(text)) return false;
  try {
    return !/(^|\.)figma\.com$/i.test(new URL(text).hostname);
  } catch {
    return false;
  }
}

/** Насколько шаблон подходит пути: -1 - не подходит, точный путь сильнее любого шаблона. */
export function routeScore(pattern, pathname) {
  const target = trimPath(pathname);
  const source = trimPath(pattern);
  if (!source.includes('*')) return source === target ? 100000 + source.length : -1;
  const re = new RegExp(`^${source.split('*').map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`);
  /* /branches/* подходит и самому /branches: список и карточка часто свёрстаны по одному кадру. */
  const bare = source.replace(/\/\*$/, '') || '/';
  if (!re.test(target) && target !== bare) return -1;
  return source.replace(/\*/g, '').length;
}

export async function readRoutes(fileKey, { cacheDir = DIRS.figma } = {}) {
  try {
    const data = JSON.parse(await fs.readFile(routesPath(fileKey, cacheDir), 'utf8'));
    return Array.isArray(data?.routes) ? data.routes : [];
  } catch {
    return [];
  }
}

/* Запись последовательно: два агента, записавшие карту одновременно, не теряют чужую строку. */
let queue = Promise.resolve();
const serial = (fn) => {
  const run = queue.then(fn);
  queue = run.catch(() => {});
  return run;
};

async function writeRoutes(fileKey, routes, cacheDir) {
  const file = routesPath(fileKey, cacheDir);
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(tmp, JSON.stringify({ fileKey, routes }, null, 2), 'utf8');
  await fs.rename(tmp, file);
}

/**
 * Записать кадры страницы. frames - [{ id, width, name }] одного файла; пустой список удаляет
 * запись. Запись с тем же путём и origin заменяется целиком: карта - текущее знание, а не журнал.
 */
export function saveRoute(fileKey, input, frames, { cacheDir = DIRS.figma, now = () => Date.now() } = {}) {
  const { route, origin } = parseRoute(input);
  return serial(async () => {
    const routes = (await readRoutes(fileKey, { cacheDir })).filter((entry) => !(entry.route === route && (entry.origin ?? null) === origin));
    if (!frames.length) {
      await writeRoutes(fileKey, routes, cacheDir);
      return { removed: route, routes };
    }
    const entry = {
      route,
      ...(origin ? { origin } : {}),
      frames: frames
        .map((frame) => ({
          ref: refOf(fileKey, frame.id),
          role: roleOf(Math.round(frame.width || 0)),
          width: Math.round(frame.width || 0),
          ...(frame.name ? { name: frame.name } : {}),
        }))
        .sort((a, b) => b.width - a.width),
      updatedAt: new Date(now()).toISOString(),
    };
    routes.push(entry);
    routes.sort((a, b) => a.route.localeCompare(b.route));
    await writeRoutes(fileKey, routes, cacheDir);
    return { saved: entry, routes };
  });
}

async function allRoutes(cacheDir) {
  let dirs = [];
  try {
    dirs = (await fs.readdir(cacheDir, { withFileTypes: true })).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  } catch {
    return [];
  }
  const out = [];
  for (const fileKey of dirs) for (const entry of await readRoutes(fileKey, { cacheDir })) out.push({ fileKey, ...entry });
  return out;
}

/**
 * Запись карты для адреса страницы. fileKey сужает поиск одним файлом. Две равные записи разных
 * файлов - ошибка со списком: молча выбрать чужой макет хуже, чем спросить ссылку.
 */
export async function findRoute(address, { fileKey = null, cacheDir = DIRS.figma } = {}) {
  let pathname;
  let origin = null;
  if (/^https?:\/\//i.test(String(address))) {
    const url = new URL(address);
    pathname = url.pathname;
    origin = url.origin;
  } else {
    pathname = String(address || '/');
  }
  const pool = fileKey ? (await readRoutes(fileKey, { cacheDir })).map((entry) => ({ fileKey, ...entry })) : await allRoutes(cacheDir);
  const ranked = pool
    .map((entry) => {
      const score = routeScore(entry.route, pathname);
      if (score < 0) return null;
      /* Запись другого origin не подходит; запись без origin подходит любому. */
      if (entry.origin && origin && entry.origin !== origin) return null;
      return { entry, score: score + (entry.origin && entry.origin === origin ? 0.5 : 0) };
    })
    .filter(Boolean)
    .sort((a, b) => b.score - a.score);
  if (!ranked.length) return null;
  const rivals = ranked.filter((item) => item.score === ranked[0].score && item.entry.fileKey !== ranked[0].entry.fileKey);
  if (rivals.length) {
    const list = [ranked[0], ...rivals].map((item) => `${item.entry.fileKey} ${item.entry.route}`).join('; ');
    throw new Error(`Адрес ${trimPath(pathname)} подходит записям карты страниц разных файлов: ${list}. Передайте figma ссылкой на кадр.`);
  }
  return ranked[0].entry;
}

/** Кадр записи под ширину окна или роль: точная роль, иначе ближайшая ширина, иначе самый широкий. */
export function pickFrame(entry, { width = null, role = null } = {}) {
  const frames = entry.frames || [];
  const screens = frames.filter((frame) => frame.role !== 'part');
  let frame = null;
  if (role && /^\d+$/.test(String(role))) {
    width = Number(role);
    role = null;
  }
  if (role) {
    frame = frames.find((item) => item.role === role);
    if (!frame) {
      throw new Error(`У страницы ${entry.route} в карте нет кадра ${role}: есть ${frames.map((item) => `${item.role} ${item.width}`).join(', ')}.`);
    }
  } else if (width) {
    frame = [...(screens.length ? screens : frames)].sort((a, b) => Math.abs(a.width - width) - Math.abs(b.width - width))[0];
  } else {
    frame = screens[0] || frames[0];
  }
  return { frame, others: frames.filter((item) => item !== frame).map((item) => ({ ref: item.ref, role: item.role, width: item.width })) };
}

export const isNodeRef = (value) => {
  try {
    parseFigmaRef(value);
    return true;
  } catch {
    return false;
  }
};

const noRoute = (address) =>
  new Error(
    `Для ${address} в карте страниц нет записи: передайте figma ссылкой на кадр или запишите карту - figma_sync(figma: [кадры страницы всех ширин], route: "<путь или шаблон>").`,
  );

/**
 * Кадр для сверки страницы: figma как есть, если это ссылка на узел; иначе из карты по адресу.
 * figma может быть ролью (desktop, mobile), шириной или адресом страницы. width - ширина окна
 * открытой сессии: по ней выбирается кадр, когда роль не названа.
 *
 * Отдаёт { figma, route } - route для ответа: откуда взят кадр и какие ещё есть у страницы.
 */
export async function frameForPage({ figma, url, width = null, cacheDir = DIRS.figma }) {
  if (figma && isNodeRef(figma)) return { figma, route: null };
  const address = figma && isPageAddress(figma) ? figma : url;
  const role = figma && !isPageAddress(figma) ? String(figma).trim().toLowerCase() : null;
  if (role && !ROLES.includes(role) && role !== 'part' && !/^\d+$/.test(role)) {
    throw new Error(`figma - ссылка на узел, роль кадра из карты страниц (${ROLES.join(', ')}) или ширина, а не «${figma}».`);
  }
  if (!address) throw new Error('Нужен figma или url страницы: кадр берётся из карты страниц по адресу.');
  const entry = await findRoute(address, { cacheDir });
  if (!entry) throw noRoute(address);
  const { frame, others } = pickFrame(entry, { width, role });
  return {
    figma: frame.ref,
    route: { route: entry.route, picked: { ref: frame.ref, role: frame.role, width: frame.width }, ...(others.length ? { others } : {}) },
  };
}

/** Все кадры страницы из карты - для page_ready и figma_breakpoints. */
export async function framesForPage(address, { cacheDir = DIRS.figma } = {}) {
  const entry = await findRoute(address, { cacheDir });
  if (!entry) throw noRoute(address);
  return { refs: entry.frames.map((frame) => frame.ref), route: entry.route };
}

/** Записи списка figma: ссылки как есть, адреса страниц раскрываются в экраны из карты. */
export async function expandRefs(list, { cacheDir = DIRS.figma } = {}) {
  const refs = [];
  const routes = [];
  for (const item of list) {
    if (!isPageAddress(item)) {
      refs.push(item);
      continue;
    }
    const entry = await findRoute(item, { cacheDir });
    if (!entry) throw noRoute(item);
    routes.push(entry.route);
    const screens = entry.frames.filter((frame) => frame.role !== 'part');
    refs.push(...(screens.length ? screens : entry.frames).map((frame) => frame.ref));
  }
  return { refs: [...new Set(refs)], ...(routes.length ? { routes } : {}) };
}
