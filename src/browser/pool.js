import { chromium, firefox, webkit } from 'playwright';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { CONFIG, FIGMA } from '../config.js';
import { contextOptions, hostResolverRules, normalizeProfile, profileKey } from './profile.js';
import { applyProfileToPage, applyThrottle, stabilize } from './stabilize.js';
import { reapplyInjections } from './inject.js';
import { installDownloads } from './downloads.js';
import {
  blockedHostHint,
  connectionHint,
  isErrorPage,
  isRefused,
  navigationErrorHint,
  probeHint,
  probeServer,
  responseFacts,
  sameDocument,
} from './response.js';
import { assetFreshness, bustRoute, devServerSigns, ownAssets } from './assets-check.js';
import { scriptTampering } from '../checks/settled.js';
import { t } from '../i18n.js';
import { currentClient } from './client.js';
import { launchWithGpu } from './gpu.js';
import { memoryLimits, usedMemory } from './memory.js';

const ENGINES = { chromium, firefox, webkit };

/** Запущенные браузеры переиспользуются: старт webkit стоит секунды. */
const browsers = new Map();
/** Живые сессии MCP: контекст + страница + собранные логи. */
const sessions = new Map();

/**
 * Недавно закрытые сессии: id -> почему и что там было.
 *
 * Без этого журнала любое закрытие не по воле агента неотличимо от «такого id и не было»:
 * getSession отвечал «сессия не найдена, откройте новую», агент повторял тот же id и делал
 * вывод, что сломан инструмент. Здесь лежит причина и достаточно данных, чтобы открыть
 * равноценную сессию одним вызовом, а не тремя догадками.
 */
const evicted = new Map();
const EVICTED_KEEP = 50;

const REASONS = {
  idle: 'простой дольше LT_SESSION_IDLE_MS (для keepAlive-сессии — LT_SESSION_KEEPALIVE_IDLE_MS)',
  maxAge: 'достигнут предельный возраст LT_SESSION_MAX_AGE_MS без обращений последние минуты (потолок для активной сессии — LT_SESSION_KEEPALIVE_MAX_MS)',
  lru: 'вытеснена под новую сессию, достигнут потолок LT_MAX_SESSIONS',
  crashed: 'страница упала',
  contextClosed: 'контекст браузера закрыт снаружи',
  disconnected: 'браузер отключился',
  closed: 'закрыта через browser_close',
  memory: 'закрыта, чтобы освободить память: стенд выше порога LT_MEMORY_SOFT_MB, а к сессии давно не обращались',
  timeout: 'операция внутри сессии зависла и была оборвана',
};

/**
 * Ключ кэша браузеров.
 *
 * Подмена разрешения имён задаётся при запуске, а не в контексте, — значит на каждый набор
 * правил нужен свой процесс браузера. Вынесено отдельно, потому что тот же ключ хранит у себя
 * сессия: по нему её находят, когда браузер умирает.
 */
export function browserCacheKey(name = 'chromium', hostMap = null, { gpu = false } = {}) {
  const resolverRules = hostResolverRules(hostMap);
  /* Видеокарта - тоже аргумент запуска, и смешивать её с обычным процессом нельзя: обычные
     сессии сверяются с эталонами, снятыми на SwiftShader. */
  const parts = [name, gpu ? 'gpu' : null, resolverRules].filter(Boolean);
  return parts.join('|');
}

export async function getBrowser(name = 'chromium', hostMap = null, { gpu = false } = {}) {
  const engine = ENGINES[name];
  if (!engine) throw new Error(`Неизвестный браузер: ${name}. Доступны: ${Object.keys(ENGINES).join(', ')}`);

  const resolverRules = hostResolverRules(hostMap);
  if (resolverRules && name !== 'chromium') {
    throw new Error('hostMap работает только в chromium: это аргумент запуска браузера, у firefox и webkit его нет.');
  }
  if (gpu && name !== 'chromium') {
    throw new Error('gpu работает только в chromium: это флаги запуска браузера, у firefox и webkit их нет.');
  }

  const key = browserCacheKey(name, hostMap, { gpu });
  const existing = browsers.get(key);
  if (existing && existing.isConnected()) return existing;

  const args = name === 'chromium' ? chromiumArgs(resolverRules) : [];
  /* С gpu запуск проверяет рендерер и сам откатывается на обычный, если видеокарты нет:
     сессия при этом открывается, а причина видна в stand_info. */
  const browser = gpu ? await launchWithGpu(engine, args) : await engine.launch({ args });
  browsers.set(key, browser);
  /*
   * Браузер умирает и сам: падает, попадает под OOM, закрывается снаружи. Кэш это переживал —
   * следующий вызов видел isConnected() === false и поднимал новый процесс. А вот сессии,
   * смотревшие в мёртвый процесс, оставались в карте навсегда и отвечали непрозрачной ошибкой
   * playwright. Убираем их здесь же, с причиной, по которой агенту будет понятно, что случилось.
   */
  browser.on('disconnected', () => {
    if (browsers.get(key) === browser) browsers.delete(key);
    for (const session of [...sessions.values()]) {
      if (session.browserKey === key) forget(session, 'disconnected');
    }
  });
  return browser;
}

function chromiumArgs(resolverRules = null) {
  return [
    // Контейнер работает от root, а под root Chromium без этого не стартует.
    '--no-sandbox',
    '--disable-setuid-sandbox',
    // Сглаживание шрифтов иначе пляшет между прогонами и ломает pixel-diff.
    '--font-render-hinting=none',
    '--disable-lcd-text',
    ...(resolverRules ? [resolverRules] : []),
  ];
}

/*
 * Постоянный профиль chromium: каталог на диске с HTTP-кэшем, Cache Storage, IndexedDB и куками.
 *
 * Обычная сессия - контекст browser.newContext(), то есть инкогнито: кэш у него только в памяти
 * и умирает вместе с контекстом. Редактору Figma это стоило минут: после закрытия вкладки и
 * после пересоздания контейнера приложение (JS, wasm, шрифты) качалось заново. Постоянный
 * профиль - это launchPersistentContext, у него свой процесс браузера, и закрытие контекста
 * закрывает и процесс.
 */

/** Каталоги профилей, открытые сессиями этого процесса: chromium держит профиль один. */
const profilesInUse = new Set();

/** Жив ли процесс chromium с этим pid: после перезапуска контейнера pid занят кем угодно. */
async function chromiumAlive(pid) {
  try {
    process.kill(pid, 0);
  } catch (err) {
    if (err.code !== 'EPERM') return false;
  }
  const cmdline = await fs.readFile(`/proc/${pid}/cmdline`, 'utf8').catch(() => null);
  return cmdline === null ? true : /chrom/i.test(cmdline);
}

/**
 * Снять замок профиля, оставшийся от мёртвого браузера.
 *
 * Chromium помечает занятый профиль ссылкой SingletonLock -> "<хост>-<pid>". После пересоздания
 * контейнера хост другой, и chromium считает профиль занятым "на другом компьютере" - запуск
 * падает. Живой браузер на этой же машине - честный отказ: значит, профиль держит другой процесс
 * стенда (разовый lt в том же контейнере).
 */
export async function freeProfileLock(dir, { host = os.hostname(), alive = chromiumAlive } = {}) {
  const lock = path.join(dir, 'SingletonLock');
  let owner = null;
  try {
    owner = await fs.readlink(lock);
  } catch (err) {
    if (err.code === 'ENOENT') return { stale: false };
  }
  const match = /^(.*)-(\d+)$/.exec(owner || '');
  if (match && match[1] === host && (await alive(Number(match[2])))) {
    throw new Error(`профиль ${dir} занят живым процессом chromium ${match[2]}`);
  }
  await Promise.all(['SingletonLock', 'SingletonSocket', 'SingletonCookie'].map((name) => fs.rm(path.join(dir, name), { force: true })));
  return { stale: true, owner };
}

/**
 * Контекст с профилем на диске. Видеокарта - тем же launchWithGpu: проба рендерера и откат на
 * SwiftShader не зависят от того, браузер это или постоянный контекст.
 *
 * storageState сюда не передаётся: launchPersistentContext его не принимает, вход в профиле
 * живёт сам, а подложить куки из файла - дело вызывающего (src/figma/editor.js).
 */
async function launchPersistent(profile, { dir, args: extra = [] }) {
  if (profile.browser !== 'chromium') throw new Error('Постоянный профиль стенд открывает только в chromium.');
  if (profilesInUse.has(dir)) throw new Error(`профиль ${dir} уже открыт другой сессией`);
  await fs.mkdir(dir, { recursive: true });
  await freeProfileLock(dir);
  const { storageState, ...opts } = contextOptions(profile);
  const args = [...chromiumArgs(hostResolverRules(profile.hostMap)), ...extra];
  const start = (launch) => chromium.launchPersistentContext(dir, { ...opts, ...launch });
  return profile.gpu ? launchWithGpu(chromium, args, { start }) : start({ args });
}

function release(key) {
  const left = (opening.get(key) || 0) - 1;
  if (left > 0) opening.set(key, left);
  else opening.delete(key);
}

async function newContext(browser, profile) {
  const opts = contextOptions(profile);
  try {
    return await browser.newContext(opts);
  } catch (err) {
    // forcedColors поддерживают не все движки — повторяем без него, чтобы прогон матрицы не падал целиком.
    if (opts.forcedColors && opts.forcedColors !== 'none') {
      const { forcedColors, ...rest } = opts;
      const ctx = await browser.newContext(rest);
      ctx.__ltUnsupported = ['forcedColors'];
      return ctx;
    }
    throw err;
  }
}

/**
 * Кольцевой буфер: сессия живёт до закрытия, а болтливая страница пишет в консоль и
 * дёргает сеть непрерывно. Без предела массивы растут всё время жизни сессии, и на
 * долгой отладке это единственное место, которое течёт по-настоящему.
 *
 * Режем старое, а не новое: разбираются обычно с последним, что произошло.
 */
function pushCapped(list, entry) {
  list.push(entry);
  if (list.length > CONFIG.logBufferSize) list.splice(0, list.length - CONFIG.logBufferSize);
}

function attachCollectors(page, session) {
  const store = session.logs;

  page.on('console', (msg) => {
    pushCapped(store.console, {
      type: msg.type(),
      text: msg.text(),
      location: msg.location(),
      at: new Date().toISOString(),
    });
  });
  page.on('pageerror', (err) => {
    pushCapped(store.errors, { message: err.message, stack: err.stack, at: new Date().toISOString() });
  });
  page.on('requestfailed', (req) => {
    pushCapped(store.network, {
      url: req.url(),
      method: req.method(),
      resourceType: req.resourceType(),
      failure: req.failure()?.errorText || 'failed',
      status: null,
    });
  });
  page.on('response', (res) => {
    pushCapped(store.network, {
      url: res.url(),
      method: res.request().method(),
      resourceType: res.request().resourceType(),
      status: res.status(),
      failure: null,
    });
  });

  /*
   * Диалоги. Без обработчика playwright закрывает их сам и молча — библиотека, показывающая
   * ошибку через alert(), выглядит с той стороны как библиотека, которая ничего не сказала.
   * Здесь текст попадает в журнал, а закрывается диалог ровно так же, как и раньше.
   *
   * Политика читается в момент события, а не запоминается при подписке: её меняют посреди
   * сценария, когда выясняется, что confirm пора не отклонять, а принимать.
   */
  page.on('dialog', async (dialog) => {
    const policy = session.dialogPolicy || {};
    const accept = policy.action === 'accept';
    pushCapped(store.dialogs, {
      type: dialog.type(),
      message: dialog.message(),
      defaultValue: dialog.defaultValue() || null,
      action: accept ? 'accept' : 'dismiss',
      at: new Date().toISOString(),
    });
    try {
      if (accept) await dialog.accept(policy.promptText ?? undefined);
      else await dialog.dismiss();
    } catch {
      /* Диалог мог закрыться вместе со страницей — это не повод ронять сессию. */
    }
  });

  /*
   * Счётчик навигаций главного фрейма.
   *
   * Страница перезагружается и без ведома агента: live reload дев-сервера, редирект, meta
   * refresh. Открытая модалка при этом закрывается, и «карточка закрыта» становится
   * неотличимо от «клик не сработал». Считаем переходы, чтобы ответ действия мог сказать,
   * что между вызовами страница сменилась.
   */
  page.on('framenavigated', (frame) => {
    if (frame !== page.mainFrame()) return;
    session.navSeq += 1;
    let url = null;
    try {
      url = sanitizeUrl(frame.url());
    } catch {
      /* Фрейм уже мёртв — счётчик всё равно верен. */
    }
    session.lastNavigation = { url, at: new Date().toISOString() };
  });

  /*
   * Патчи CSS и JS обещают пережить навигацию — см. browser/inject.js. До сих пор они
   * переживали только browser_goto: после самопроизвольной перезагрузки страница оставалась
   * без них, и разбор шёл по неправленому состоянию.
   *
   * Стабилизацию здесь не гоняем: она прокручивает документ целиком и стоит секунды, а
   * срабатывал бы этот обработчик на каждый чих дев-сервера.
   */
  page.on('load', () => {
    /* Свой переход патчи вернёт gotoAndSettle — и вернёт последними, уже после стабилизации.
       Здесь отрабатываются только чужие переходы, иначе JS-патч выполнялся бы дважды. */
    if (session.navByTool) return;
    reapplyInjections(session).catch(() => {});
  });
}

/**
 * Аргументы, которыми открывают равноценную сессию взамен закрытой.
 *
 * Считаются из того, что агент передал в browser_open, а не из нормализованного профиля:
 * так они точны без обратных пересчётов. Zoom, например, уже сжал viewport, и восстановить
 * исходный размер из результата можно лишь приблизительно.
 *
 * Доступ сюда не попадает. Сообщение о закрытой сессии уходит в переписку с агентом, а пароль
 * в переписке — это пароль в логах; вместо значения ставится признак, что его надо передать
 * заново.
 */
const SECRET_FIELDS = new Set(['auth', 'httpCredentials', 'extraHTTPHeaders']);

function reopenArgs(input = {}) {
  const args = {};
  let needsAuth = false;
  for (const [key, value] of Object.entries(input)) {
    if (value === undefined || value === null) continue;
    if (SECRET_FIELDS.has(key)) {
      needsAuth = true;
      continue;
    }
    args[key] = value;
  }
  return { args, needsAuth };
}

function safeUrl(session) {
  try {
    return sanitizeUrl(session.page.url());
  } catch {
    return null;
  }
}

/** Убрать сессию из живых и записать в журнал, почему. Контекст не закрывает. */
function forget(session, reason, detail = null) {
  if (!sessions.has(session.id)) return;
  sessions.delete(session.id);
  evicted.set(session.id, {
    reason,
    ...(detail ? { detail } : {}),
    at: new Date().toISOString(),
    url: safeUrl(session),
    key: session.key,
    reopen: session.reopen,
    needsAuth: session.needsAuth,
    client: session.client,
  });
  while (evicted.size > EVICTED_KEEP) evicted.delete(evicted.keys().next().value);
}

function sessionGone(id) {
  const past = evicted.get(id);
  if (!past) {
    return new Error(`Сессия ${id} не найдена — такой и не было. Откройте новую через browser_open.`);
  }
  const parts = [
    `Сессия ${id} закрыта: ${REASONS[past.reason] || past.reason}${past.detail ? ` — ${past.detail}` : ''} (${past.at}).`,
    past.url ? `Была на ${past.url}, профиль ${past.key}.` : `Профиль ${past.key}.`,
    `Откройте новую через browser_open с теми же условиями: ${JSON.stringify(past.reopen || {})}`,
  ];
  if (past.needsAuth) {
    parts.push('Доступ (auth и заголовки) передайте заново — в журнале он не хранится.');
  }
  if (past.reason === 'idle' || past.reason === 'maxAge') {
    parts.push('Для долгой работы, когда между проверками пишется код, открывайте сессию с keepAlive: true — простой её не закроет.');
  }
  if (past.reason === 'lru' || past.reason === 'memory') {
    parts.push('Логин переносится без повторного входа: browser_storage export в живой сессии, затем browser_open со storageState.');
  }
  return new Error(parts.join(' '));
}

/**
 * Окно активности: сессию, к которой обращались за это время, не закрывают ни по возрасту,
 * ни вытеснением. Отзыв с редизайна 3abey: сессия, с которой агент работал минуту назад,
 * закрылась по LT_SESSION_MAX_AGE_MS посреди сценария с открытым попапом — возраст считался
 * от создания, и работа не продлевала его ни на секунду.
 */
const activeWindow = (limits = CONFIG) => Math.min(limits.sessionActiveMs ?? 0, limits.sessionIdleMs || Infinity);
/** За сколько до жёсткого потолка ответы начинают предупреждать. */
export const EXPIRY_WARN_MS = 10 * 60 * 1000;

/**
 * Что будет с сессией: закрыть сейчас (и почему) или когда закроется самое раннее.
 *
 * Чистая функция от сессии, часов и границ — проверяется без браузера.
 *
 * - keepAlive: обычный простой не закрывает, но забытую (без обращений LT_SESSION_KEEPALIVE_IDLE_MS)
 *   закрывает; потолок — LT_SESSION_KEEPALIVE_MAX_MS от создания;
 * - обычная: простой — LT_SESSION_IDLE_MS; предельный возраст LT_SESSION_MAX_AGE_MS
 *   закрывает только сессию, к которой не обращались в окне активности; активная живёт
 *   дальше, но не дольше того же потолка, что и keepAlive.
 */
/**
 * Вкладка с редактором Figma: рендерер держит сотни мегабайт, а холст без GPU рисуется
 * программно. 2026-12-15 вкладка Figma, открытая агентом через browser_open, полчаса держала
 * память стенда в простое. Снимать макет - дело figma_*, такой сессии хватает короткого простоя.
 */
export function heavySession(session) {
  try {
    const url = session.page?.url?.() ?? session.url ?? '';
    return /(^|\.)figma\.com$/.test(new URL(url).hostname);
  } catch {
    return false;
  }
}

export function sessionLifetime(session, now = Date.now(), limits = CONFIG) {
  const { sessionMaxAgeMs: maxAgeMs, sessionKeepAliveMaxMs: hardMs, sessionKeepAliveIdleMs: keepIdleMs } = limits;
  const heavyIdleMs = limits.heavyIdleMs ?? FIGMA.editorIdleMs;
  const idleMs = heavyIdleMs && heavySession(session) ? Math.min(limits.sessionIdleMs || Infinity, heavyIdleMs) : limits.sessionIdleMs;
  const age = now - session.createdMs;
  const idle = now - session.lastUsedMs;
  const hardAt = hardMs ? session.createdMs + hardMs : Infinity;
  if (hardMs && age >= hardMs) return { close: 'maxAge', hardAt, deadlineAt: hardAt };

  if (session.keepAlive) {
    if (keepIdleMs && idle >= keepIdleMs) return { close: 'idle', hardAt, deadlineAt: now };
    return { close: null, hardAt, deadlineAt: keepIdleMs ? Math.min(hardAt, session.lastUsedMs + keepIdleMs) : hardAt };
  }

  if (idleMs && idle >= idleMs) return { close: 'idle', hardAt, deadlineAt: now };
  const window = activeWindow(limits);
  if (maxAgeMs && age >= maxAgeMs && idle >= window) return { close: 'maxAge', hardAt, deadlineAt: now };

  /* Самый ранний срок, если больше не трогать: простой либо возраст плюс окно активности. */
  const idleAt = idleMs ? session.lastUsedMs + idleMs : Infinity;
  const ageAt = maxAgeMs ? Math.max(session.createdMs + maxAgeMs, session.lastUsedMs + window) : Infinity;
  return { close: null, hardAt, deadlineAt: Math.min(idleAt, ageAt, hardAt), extended: Boolean(maxAgeMs && age >= maxAgeMs) };
}

/**
 * Предупреждение в ответ: до жёсткого потолка меньше десяти минут. Продлить его нельзя, и
 * лучше узнать заранее, чем на полпути через оформление заказа.
 */
export function expiryWarning(session, now = Date.now()) {
  const life = sessionLifetime(session, now);
  if (!Number.isFinite(life.hardAt)) return null;
  const left = life.hardAt - now;
  if (left > EXPIRY_WARN_MS || left <= 0) return null;
  return {
    sessionExpiresInMs: left,
    sessionExpiresNote: `Сессия ${session.id} закроется через ${Math.ceil(left / 60000)} мин: потолок LT_SESSION_KEEPALIVE_MAX_MS. Сохраните вход (browser_storage export) и откройте новую со storageState, пока эта жива.`,
  };
}

/**
 * Освободить место под новую сессию.
 *
 * Порядок жертв: сначала свои давние, потом чужие давние. Сессию, к которой обращались в окне
 * активности, не трогаем вовсе: шесть агентов в параллели выбивали рабочие сессии друг друга,
 * и пострадавший видел только «сессия закрыта». Честный отказ с перечнем лучше: открывающий
 * сам решит, какую из своих закрыть.
 *
 * Сессии внутренних прогонов — обход, матрица — не трогаем тоже: убить браузер идущего обхода
 * ради разовой проверки заведомо хуже, чем честно сказать, что стенд занят.
 */
export function pickVictim(list, client, now = Date.now(), window = activeWindow()) {
  const idleOnes = list.filter((s) => !s.owned && now - s.lastUsedMs >= window);
  const byAge = (a, b) => a.lastUsedMs - b.lastUsedMs;
  return idleOnes.filter((s) => s.client === client).sort(byAge)[0] || idleOnes.sort(byAge)[0] || null;
}

async function makeRoom() {
  if (!CONFIG.maxSessions || sessions.size < CONFIG.maxSessions) return null;
  const client = currentClient();
  const list = [...sessions.values()];
  const victim = pickVictim(list, client);
  if (!victim) {
    const open = list.filter((s) => !s.owned);
    if (!open.length) {
      throw new Error(
        `Стенд занят: ${sessions.size} сессий, и все заняты внутренними прогонами. ` +
          'Дождитесь их окончания или поднимите LT_MAX_SESSIONS.',
      );
    }
    const mine = open.filter((s) => s.client === client);
    const ids = (mine.length ? mine : open)
      .map((s) => `${s.id} (${safeUrl(s) || 'about:blank'}, обращение ${Math.round((Date.now() - s.lastUsedMs) / 60000)} мин назад${s.keepAlive ? ', keepAlive' : ''})`)
      .join(', ');
    throw new Error(
      `Стенд занят: открыто ${sessions.size} из ${CONFIG.maxSessions} (LT_MAX_SESSIONS), и ко всем обращались последние ` +
        `${Math.round(activeWindow() / 60000)} мин — рабочую сессию стенд не вытесняет. ` +
        `${mine.length ? 'Ваши' : 'Открытые'}: ${ids}. Закройте ненужную через browser_close или поднимите LT_MAX_SESSIONS.`,
    );
  }
  const foreign = victim.client !== client;
  const detail = `открыто ${sessions.size} из ${CONFIG.maxSessions}, ${foreign ? 'место понадобилось другому клиенту' : 'место понадобилось новой сессии того же клиента'}`;
  const info = { id: victim.id, url: safeUrl(victim), idleMs: Date.now() - victim.lastUsedMs, foreign };
  await closeSession(victim.id, 'lru', detail);
  return info;
}

/** Сколько сессий сейчас открывается на браузере: процесс уже выдан, а в sessions её ещё нет. */
const opening = new Map();
/** С какого момента браузер никому не нужен. */
const unusedSince = new Map();

/**
 * Браузер, на который не смотрит ни одна сессия.
 *
 * Заведённый под hostMap закрываем сразу: на каждый набор правил разрешения имён нужен свой
 * процесс, и такие копятся по одному на стенд за vhost. Базовый движок ждёт LT_BROWSER_IDLE_MS -
 * его часто просят снова, а старт webkit стоит секунд; now: true не ждёт (нужна память).
 */
async function reapBrowsers({ now = false } = {}) {
  const inUse = new Set([...sessions.values()].map((s) => s.browserKey));
  let closed = 0;
  for (const [key, browser] of [...browsers]) {
    if (inUse.has(key) || opening.get(key)) {
      unusedSince.delete(key);
      continue;
    }
    if (!key.includes('|') && !now) {
      if (!unusedSince.has(key)) unusedSince.set(key, Date.now());
      if (!CONFIG.browserIdleMs || Date.now() - unusedSince.get(key) < CONFIG.browserIdleMs) continue;
    }
    unusedSince.delete(key);
    browsers.delete(key);
    closed += 1;
    await browser.close().catch(() => {});
  }
  return closed;
}

/** Последние уборки по памяти - для stand_info: что закрыто и сколько это дало. */
const reclaimed = [];
export const reclaimLog = () => reclaimed.slice();

const megabytes = (bytes) => Math.round(bytes / 1024 / 1024);

/**
 * Освободить память, если стенд выше порога.
 *
 * Порядок: браузеры без сессий, затем по одной давно простаивающие сессии. Сессию, к которой
 * обращались в окне активности, и сессии внутренних прогонов не трогаем; keepAlive - только
 * когда forced, то есть без этого не открыть новую: обычная уборка обещание keepAlive держит.
 *
 * Возвращает занятое после уборки и пороги, либо null, если порог не действует.
 */
export async function relieveMemory({ forced = false, used = usedMemory, limits = memoryLimits, settleMs = 500 } = {}) {
  const bounds = await limits();
  let bytes = bounds ? await used() : null;
  if (bytes === null) return null;
  if (bytes < bounds.soft) return { bytes, ...bounds };

  const before = bytes;
  const closed = [];
  const remeasure = async () => {
    /* Процессы отдают память не в момент close, а чуть позже. */
    await new Promise((resolve) => setTimeout(resolve, settleMs));
    bytes = await used();
  };
  const browsersClosed = await reapBrowsers({ now: true });
  if (browsersClosed) await remeasure();
  while (bytes >= bounds.soft) {
    const victim = pickVictim([...sessions.values()].filter((s) => forced || !s.keepAlive), currentClient());
    if (!victim) break;
    closed.push({ id: victim.id, url: safeUrl(victim) });
    await closeSession(victim.id, 'memory');
    await reapBrowsers({ now: true });
    await remeasure();
  }
  if (browsersClosed || closed.length) {
    reclaimed.push({ at: new Date().toISOString(), beforeMb: megabytes(before), afterMb: megabytes(bytes), browsers: browsersClosed, sessions: closed });
    if (reclaimed.length > 10) reclaimed.shift();
  }
  return { bytes, ...bounds };
}

async function sweep() {
  const now = Date.now();
  for (const session of [...sessions.values()]) {
    if (session.owned) continue;
    const { close } = sessionLifetime(session, now);
    if (close) await closeSession(session.id, close);
  }
  await reapBrowsers();
  await relieveMemory();
}

let sweeper = null;
function startSweeper() {
  if (sweeper || !CONFIG.sessionSweepMs) return;
  sweeper = setInterval(() => {
    sweep().catch(() => {});
  }, CONFIG.sessionSweepMs);
  /* Таймер не должен удерживать процесс: в stdio-режиме выход происходит по сигналу, а
     разовый вызов lt обязан завершиться сам. Без unref он не давал бы этого ни тому, ни другому. */
  sweeper.unref?.();
}

/**
 * persistent: { dir, args } - контекст с профилем на диске (см. launchPersistent): кэш и куки
 * переживают закрытие сессии и перезапуск стенда. Только для внутренних сессий.
 */
export async function createSession(profileInput = {}, options = {}) {
  /* Уборка не должна закрыть процесс между его выдачей и появлением сессии в списке. */
  const held = { key: null };
  try {
    return await openSession(profileInput, options, held);
  } finally {
    if (held.key) release(held.key);
  }
}

async function openSession(profileInput, { owned = null, keepAlive = false, persistent = null }, held) {
  const displaced = await makeRoom();
  if (!owned) {
    const memory = await relieveMemory({ forced: true });
    if (memory && memory.bytes >= memory.hard) {
      throw new Error(
        `Стенду не хватает памяти: занято ${megabytes(memory.bytes)} МБ при пределе ${megabytes(memory.hard)}, а простаивающих сессий не осталось. ` +
          'Закройте ненужные через browser_close (список - browser_sessions, память по процессам - stand_info) или поднимите LT_MEMORY_SOFT_MB.',
      );
    }
  }
  const profile = normalizeProfile(profileInput);
  const launch = { gpu: Boolean(profile.gpu) };
  let browserKey;
  let context;
  if (persistent?.dir) {
    context = await launchPersistent(profile, persistent);
    browserKey = `persistent:${persistent.dir}`;
    profilesInUse.add(persistent.dir);
    context.on('close', () => profilesInUse.delete(persistent.dir));
  } else {
    browserKey = browserCacheKey(profile.browser, profile.hostMap, launch);
    opening.set(browserKey, (opening.get(browserKey) || 0) + 1);
    held.key = browserKey;
    const browser = await getBrowser(profile.browser, profile.hostMap, launch);
    context = await newContext(browser, profile);
  }
  context.setDefaultTimeout(CONFIG.defaultTimeout);
  /* У постоянного контекста первая вкладка уже открыта: вторая была бы лишним рендерером. */
  const page = (persistent?.dir && context.pages()[0]) || (await context.newPage());
  await applyProfileToPage(page, profile);
  await applyThrottle(page, profile).catch(() => {});

  /* Восьми знаков хватает с запасом, но журнал закрытых делает id значимым и после смерти
     сессии: повтор выдал бы чужую подсказку по восстановлению. */
  let id;
  do {
    id = randomUUID().slice(0, 8);
  } while (sessions.has(id) || evicted.has(id));

  const now = Date.now();
  const { args: reopen, needsAuth } = reopenArgs(profileInput);
  const session = {
    id,
    profile,
    key: profileKey(profile),
    context,
    page,
    browserKey,
    /** internal — сессия одноразового прогона: её не вытесняют, у неё свой finally. */
    owned,
    logs: { console: [], errors: [], network: [], dialogs: [] },
    /** Что делать с alert/confirm/prompt. Меняется через browser_act с action: dialog. */
    dialogPolicy: { action: 'dismiss', promptText: null },
    /** Сколько раз главный фрейм переходил и сколько из них агент уже видел. */
    navSeq: 0,
    navSeen: 0,
    lastNavigation: null,
    /** Патчи CSS/JS, переживающие навигацию, — см. browser/inject.js. */
    injections: [],
    /** Правила перехвата запросов — см. browser/routes.js. */
    routes: [],
    unsupported: context.__ltUnsupported || [],
    createdAt: new Date(now).toISOString(),
    createdMs: now,
    lastUsedMs: now,
    reopen: keepAlive ? { ...reopen, keepAlive: true } : reopen,
    needsAuth,
    /** Простой не закрывает сессию, возраст ограничен LT_SESSION_KEEPALIVE_MAX_MS. */
    keepAlive: Boolean(keepAlive),
    /** Каталог постоянного профиля, если сессия открыта с ним. */
    persistent: persistent?.dir ?? null,
    /** Сессия MCP-транспорта, открывшая браузер: по ней выбирают жертву и разрешают "last". */
    client: owned ? null : currentClient(),
    /** Кого вытеснили ради этой сессии — browser_open скажет об этом в ответе. */
    displaced,
  };
  /*
   * Страница падает и отдельно от браузера: тогда сессия числится живой, но мертва по сути.
   *
   * Контекст при этом закрываем сами: forget по устройству его не трогает (его вызывает и
   * closeSession, который закрывает контекст сам), и на упавшей странице контекст оставался
   * висеть сотнями мегабайт до перезапуска стенда — единственный путь, где это происходило.
   */
  page.on('crash', () => {
    forget(session, 'crashed');
    session.context.close().catch(() => {});
  });
  /*
   * Контекст могут закрыть и снаружи — из кода прогона, из упавшего браузерного процесса.
   * Без этой подписки сессия оставалась в живых, и каждый следующий вызов падал невнятной
   * ошибкой playwright вместо готового «сессия закрыта, вот с чем открыть новую».
   */
  context.on('close', () => forget(session, 'contextClosed'));
  attachCollectors(page, session);
  await installDownloads(page, session);
  sessions.set(id, session);
  if (session.client) lastByClient.set(session.client, id);
  startSweeper();
  return session;
}

/** Последняя открытая или тронутая сессия каждого клиента — для sessionId: "last". */
const lastByClient = new Map();

/** Подключение закрыто: его отметка больше не нужна, а сами браузеры живут по своим срокам. */
export function forgetClient(client) {
  lastByClient.delete(client);
}

/**
 * sessionId: "last" — сессия этого клиента, к которой обращались последней.
 *
 * Только своя и только однозначная: субагенты одного клиента ходят через одно подключение, и
 * "last" при двух живых сессиях мог бы увести агента в соседнюю — тихо и с чужим логином.
 * Поэтому при нескольких живых — отказ со списком, а не догадка.
 */
export function resolveSessionId(id, client = currentClient()) {
  /* id участника общей вкладки - "<сессия>.<номер>", сама сессия одна на всех. */
  if (id !== 'last') return String(id).replace(/\.\d+$/, '');
  const mine = [...sessions.values()].filter((s) => !s.owned && isMine(s, client));
  if (mine.length === 1) return mine[0].id;
  if (!mine.length) {
    const past = lastByClient.get(client);
    if (past && evicted.has(past)) throw sessionGone(past);
    throw new Error('sessionId: "last" — у этого подключения нет открытых сессий. Откройте через browser_open и передайте её id.');
  }
  const ids = mine
    .sort((a, b) => b.lastUsedMs - a.lastUsedMs)
    .map((s) => `${s.id} (${safeUrl(s) || 'about:blank'})`)
    .join(', ');
  throw new Error(`sessionId: "last" неоднозначен: у подключения ${mine.length} сессий — ${ids}. Передайте id явно.`);
}

/* ── Общая вкладка ─────────────────────────────────────────────────────────── */

const isMine = (session, client) => session.client === client || [...(session.members?.values() ?? [])].some((m) => m.client === client);

/** Участник по id из вызова: у открывшего номер 1 и id без хвоста. */
const memberNo = (rawId) => Number(/\.(\d+)$/.exec(String(rawId))?.[1] ?? 1);

function assertMember(session, rawId) {
  if (!session.members || rawId === 'last' || session.members.has(memberNo(rawId))) return;
  throw new Error(`Сессия ${rawId} закрыта через browser_close: вы отключились от общей вкладки. Вернуться - browser_open с share: true.`);
}

/** Открытые вкладки того же сайта с теми же условиями просмотра, недавние первыми. */
export function sameSiteSessions(url, profileInput) {
  const site = originOf(url);
  if (!site) return [];
  const conditions = JSON.stringify(normalizeProfile(profileInput));
  return [...sessions.values()]
    .filter((s) => !s.owned && !s.page.isClosed() && originOf(safeUrl(s)) === site && JSON.stringify(s.profile) === conditions)
    .sort((a, b) => b.lastUsedMs - a.lastUsedMs);
}

/** Подключить ещё одного участника. Номера не повторяются: id ушедшего не достанется новому. */
export function joinSession(session, { keepAlive = false } = {}) {
  session.members ??= new Map([[1, { client: session.client, seen: 0 }]]);
  session.nextMember = (session.nextMember ?? 1) + 1;
  session.members.set(session.nextMember, { client: currentClient(), seen: session.change?.seq ?? 0 });
  session.lastUsedMs = Date.now();
  if (keepAlive) {
    session.keepAlive = true;
    session.reopen = { ...session.reopen, keepAlive: true };
  }
  return { session, participantId: `${session.id}.${session.nextMember}` };
}

/** browser_close: у общей вкладки уходит один участник, закрывается она за последним. */
export async function leaveSession(rawId) {
  const id = resolveSessionId(rawId);
  const session = sessions.get(id);
  if (!session?.members) return { closed: await closeSession(id) };
  assertMember(session, rawId);
  session.members.delete(memberNo(rawId));
  if (!session.members.size) return { closed: await closeSession(id) };
  session.client = [...session.members.values()][0].client;
  return { closed: false, left: true, participants: session.members.size, note: 'Вы отключились, вкладка осталась у других участников.' };
}

/** Инструменты, меняющие страницу и без перехода. Переход виден сам - по navSeq. */
const CHANGES_PAGE = new Set(['browser_act', 'browser_eval', 'browser_goto', 'browser_route', 'browser_storage', 'browser_style', 'form_audit', 'interaction_audit', 'layout_stress']);

/**
 * Вызов инструмента на вкладке.
 *
 * Своя вкладка - как раньше, без очереди. На общей вызов ждёт все начатые до него: два клика
 * разных агентов вперемешку дают состояние, которого не просил никто. Очередь стоит на уровне
 * вызова, а не действия: снимок сразу после чужого клика так же неверен, как и второй клик.
 */
export async function inTurn(rawId, tool, who, call) {
  const session = rawId ? peekSession(rawId) : null;
  if (!session) return { result: await call(), shared: null };

  session.running ??= new Set();
  const before = [...session.running];
  let finish;
  const mine = new Promise((resolve) => {
    finish = resolve;
  });
  session.running.add(mine);
  const queuedAt = Date.now();
  try {
    if (session.members && before.length) await Promise.all(before);
    const waitedMs = Date.now() - queuedAt;
    const me = memberNo(rawId);
    const nav = session.navSeq;
    const change = session.change;
    const seen = session.members?.get(me)?.seen ?? 0;
    const result = await call();
    if (CHANGES_PAGE.has(tool) || session.navSeq !== nav) {
      session.change = { seq: (session.change?.seq ?? 0) + 1, by: me, client: who ?? null, tool, at: new Date().toISOString() };
    }
    if (!session.members) return { result, shared: null };
    const member = session.members.get(me);
    if (member) member.seen = session.change?.seq ?? 0;
    const foreign = change && change.seq > seen && change.by !== me;
    if (!foreign && waitedMs < 1000) return { result, shared: null };
    return {
      result,
      shared: {
        participants: session.members.size,
        ...(waitedMs >= 1000 ? { waitedMs } : {}),
        ...(foreign
          ? {
              changedBy: { participant: change.by, client: change.client, tool: change.tool, at: change.at },
              note: 'С вашего прошлого вызова страницу менял другой участник: проверьте, что она в нужном вам состоянии.',
            }
          : {}),
      },
    };
  } finally {
    session.running.delete(mine);
    finish();
  }
}

/** Сессия без отметки обращения и без ошибок — для служебных пометок в ответе. */
export function peekSession(rawId) {
  try {
    return sessions.get(resolveSessionId(rawId)) || null;
  } catch {
    return null;
  }
}

export function getSession(rawId) {
  const id = resolveSessionId(rawId);
  const session = sessions.get(id);
  if (!session) throw sessionGone(id);
  assertMember(session, rawId);
  if (session.client) lastByClient.set(session.client, id);
  /* Единственное место, где отмечается обращение: через getSession проходят все инструменты,
     берущие sessionId, и рассыпать отметки по ним значило бы рано или поздно забыть про одну. */
  session.lastUsedMs = Date.now();
  return session;
}

/** Один и тот же ли адрес: без якоря и хвостового слэша. */
export function sameUrl(a, b) {
  const norm = (value) => {
    try {
      const url = new URL(value);
      url.hash = '';
      return url.href.replace(/\/+$/, '');
    } catch {
      return String(value || '').replace(/#.*$/, '').replace(/\/+$/, '');
    }
  };
  return norm(a) === norm(b);
}

/**
 * Сессия по id и, если передан url, переход на него.
 *
 * Раньше при sessionId адрес молча отбрасывался: сверка шла по странице, которая была открыта в
 * сессии, и отвечала «элемента нет» про чужую страницу. Теперь другой адрес открывается, а
 * совпадающий не перезагружается: сессию с логином и раскрытыми меню незачем сбрасывать.
 */
export async function sessionAt(sessionId, url, options) {
  const session = getSession(sessionId);
  if (!url || sameUrl(session.page.url(), url)) return { session, navigation: null };
  const navigation = await gotoAndSettle(session, url, options);
  return { session, navigation };
}

/**
 * Была ли навигация с прошлого обращения — и сразу отметить, что агент об этом узнал.
 *
 * Возвращает null, когда переходов не было: пустое поле в ответе дешевле, чем
 * navigated: false в каждом вызове.
 */
export function takeNavigationSince(session) {
  const count = (session.navSeq || 0) - (session.navSeen || 0);
  session.navSeen = session.navSeq || 0;
  if (count <= 0) return null;
  return { count, ...(session.lastNavigation || {}) };
}

/** Последние закрытые сессии: чтобы browser_sessions отвечал на «куда делась моя». */
export function listEvicted(limit = 5) {
  return [...evicted.entries()].slice(-limit).map(([id, e]) => ({
    id,
    reason: e.reason,
    why: REASONS[e.reason] || e.reason,
    at: e.at,
    url: e.url,
    key: e.key,
    reopen: e.reopen,
  }));
}


/**
 * Список живых сессий.
 *
 * Всё, что читается со страницы, — под защитой. У закрытой или упавшей страницы page.url()
 * бросает, а этим списком пользуются browser_sessions и stand_info, то есть ровно те два
 * инструмента, которыми агент выясняет, что со стендом. Одна мёртвая сессия не должна
 * лишать его обоих: она попадает в список с alive: false, а не роняет весь ответ.
 *
 * Адрес — через sanitizeUrl: иначе basic-auth из URL уезжает в вывод stand_info.
 */
export function listSessions() {
  return [...sessions.values()].map((s) => {
    let url = null;
    let alive = false;
    try {
      alive = !s.page.isClosed();
      url = sanitizeUrl(s.page.url());
    } catch {
      /* Страница мертва. Сессию всё равно показываем — по ней видно, что чистить. */
    }
    return {
      id: s.id,
      key: s.key,
      url,
      alive,
      createdAt: s.createdAt,
      /* Сколько сессия простаивает — по этому числу видно, какая закроется следующей. */
      idleMs: Date.now() - s.lastUsedMs,
      ageMs: Date.now() - s.createdMs,
      keepAlive: s.keepAlive,
      ...(s.persistent ? { persistent: true } : {}),
      expiresAt: expiresAt(s),
      ...(s.client && isMine(s, currentClient()) ? { mine: true } : {}),
      ...(s.members ? { participants: s.members.size } : {}),
      owned: s.owned,
      unsupported: s.unsupported,
      injections: (s.injections || []).length,
      routes: (s.routes || []).length,
    };
  });
}

/** Самый ранний срок закрытия, если сессию больше не трогать. */
function expiresAt(session) {
  const { deadlineAt } = sessionLifetime(session);
  return Number.isFinite(deadlineAt) ? new Date(deadlineAt).toISOString() : null;
}

export async function closeSession(id, reason = 'closed', detail = null) {
  const session = sessions.get(id);
  if (!session) return false;
  forget(session, reason, detail);
  await session.context.close().catch(() => {});
  return true;
}

/** Логин из адреса убираем: иначе он расползается по отчётам и именам артефактов. */
export function sanitizeUrl(value) {
  try {
    const u = new URL(value);
    if (!u.username && !u.password) return value;
    u.username = '';
    u.password = '';
    return u.toString();
  } catch {
    return value;
  }
}

/**
 * Сводка неудачных запросов страницы.
 *
 * Битые картинки не роняют навигацию: страница честно отвечает 200, снимок снимается,
 * и то, что половина медиа не доехала, выясняется в лучшем случае глазами на готовом
 * кадре. Поэтому считаем и кладём прямо в ответ навигации и снимка.
 */
export function summarizeFailures(entries, { limit = 5 } = {}) {
  const failed = entries.filter((n) => n.failure || (n.status && n.status >= 400));
  if (!failed.length) return null;

  const byType = {};
  for (const item of failed) {
    byType[item.resourceType || 'other'] = (byType[item.resourceType || 'other'] || 0) + 1;
  }
  return {
    failedRequests: failed.length,
    byResourceType: byType,
    firstFailures: failed.slice(0, limit).map((n) => ({
      url: sanitizeUrl(n.url).slice(0, 200),
      resourceType: n.resourceType,
      status: n.status,
      failure: n.failure,
    })),
  };
}

/**
 * Как открыта страница с точки зрения движения — и что из-за этого не проверить.
 *
 * Отдаётся и browser_open, и browser_goto: заморозка задаётся сессией, а действует на каждой
 * странице. pinned — сколько элементов стенд закрепил инлайном с !important после прокрутки:
 * у них opacity, visibility и transform уже не из CSS страницы.
 */
export function motionFacts(session, { revealed = null } = {}) {
  if (!session.motionFrozen) return { motion: 'allow' };
  const out = {
    motion: 'frozen',
    motionNote: t({
      ru: 'Движение на странице остановлено: hover, стартовые анимации и переходы в этой сессии не проверить — через сто миллисекунд всё уже в конечном состоянии. Для них нужна сессия с animations: "allow" (browser_open) или такой же переход (browser_goto); замер — interaction_audit, первые кадры — browser_goto с frames.',
      en: 'Motion on the page is stopped: hover, intro animations and transitions cannot be checked in this session — a hundred milliseconds in, everything is in its final state. They need a session with animations: "allow" (browser_open) or such a navigation (browser_goto); the measurement is interaction_audit, the first frames are browser_goto with frames.',
    }),
  };
  if (revealed?.pinned) {
    out.pinned = revealed.pinned;
    out.pinnedNote = t({
      ru: `${revealed.pinned} элементов, появляющихся по прокрутке, закреплены стендом инлайном с !important (opacity, visibility, transform) и помечены атрибутом data-lt-pinned. Это не CSS страницы: computed_styles и matched_rules отмечают такие значения полем overriddenByStand.`,
      en: `${revealed.pinned} elements revealed on scroll were pinned by the stand with inline !important (opacity, visibility, transform) and marked with the data-lt-pinned attribute. That is not the page CSS: computed_styles and matched_rules flag such values with overriddenByStand.`,
    });
  }
  return out;
}

/** Сколько исходного HTML держать на сессии: боевые каталоги бывают по мегабайту и больше. */
const RAW_KEEP = 2 * 1024 * 1024;

const originOf = (url) => {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
};
/** Тот же сайт: dev-сервер, распознанный на одном, о другом ничего не говорит. */
const sameOrigin = (origin, url) => Boolean(origin) && origin === originOf(url);

export async function gotoAndSettle(
  session,
  url,
  { waitUntil = 'load', stabilizePage = true, timeout = CONFIG.defaultTimeout, animations = null, bustAssets = false } = {},
) {
  let response = null;
  let timedOut = false;
  let retried = 0;
  /*
   * Отметка в журнале: всё, что после неё, относится к этому переходу, а не к прошлому.
   * Храним её на сессии, а не только локально: без этого page_logs отдаёт всё подряд с
   * момента открытия сессии, и ошибка с позапрошлой страницы приезжает в разбор текущей.
   */
  const logMark = session.logs.network.length;
  session.logMarks = {
    console: session.logs.console.length,
    errors: session.logs.errors.length,
    network: logMark,
    dialogs: session.logs.dialogs.length,
  };

  session.navByTool = true;
  /*
   * Повторный переход на открытый адрес — это «перепроверь после правки». Из HTTP-кэша браузер
   * отдаёт при этом старые стили, computed_styles не находит только что добавленный класс, и
   * ошибку ищут в CSS, где её нет. Поэтому такой переход идёт мимо кэша. Только chromium: у
   * остальных движков выключателя кэша нет, и об этом говорится в ответе.
   */
  const repeat = sameDocument(session.page.url(), url);
  /* Снимается ДО перехода: после него адрес уже новый, и понять, откуда пришли, будет не по чему. */
  const wasErrorPage = isErrorPage(session.page.url());
  let cdp = null;
  if (repeat && session.profile.browser === 'chromium') {
    try {
      cdp = await session.page.context().newCDPSession(session.page);
      await cdp.send('Network.enable');
      await cdp.send('Network.setCacheDisabled', { cacheDisabled: true });
    } catch {
      cdp = null;
    }
  }
  /*
   * Что происходит в сети, пока идёт переход: пришёл ли ответ на сам документ и какие запросы
   * так и висят. По этому таймаут объясняет себя — «сервер молчит» или «висит аналитика».
   */
  let docAnswered = false;
  const pending = new Set();
  const page = session.page;
  /*
   * Пробить серверный кэш статики: свои CSS и JS — со случайным параметром. Перехват живёт до
   * следующего перехода, чтобы чанки, догруженные после load, пришли той же сборки; прежний
   * снимается здесь же. Почему на контексте — в bustRoute.
   */
  if (session.buster) {
    await session.context.unroute('**/*', session.buster.handler).catch(() => {});
    session.buster = null;
  }
  const buster = bustAssets ? bustRoute(page, url, { devServer: sameOrigin(session.devServer?.origin, url) ? session.devServer : null }) : null;
  if (buster) {
    await session.context.route('**/*', buster.handler);
    session.buster = buster;
  }
  const onRequest = (request) => pending.add(request);
  const onDone = (request) => pending.delete(request);
  const onResponse = (res) => {
    if (res.request().isNavigationRequest() && res.frame() === page.mainFrame()) docAnswered = true;
  };
  page.on('request', onRequest);
  page.on('requestfinished', onDone);
  page.on('requestfailed', onDone);
  page.on('response', onResponse);
  /*
   * Неудачный переход Chrome доводит до конца уже после отказа: страница ошибки
   * (chrome-error://chromewebdata/) фиксируется навигацией следом, и следующий page.goto — из
   * browser_goto или из browser_eval по списку urls — падал "interrupted by another navigation".
   * Ждём её (не дольше полутора секунд — это время тратится только на неудаче) и только потом
   * отдаём ошибку.
   */
  let errorPage = false;
  const errorFrame = (frame) => frame === page.mainFrame() && frame.url().startsWith('chrome-error:');
  const onFrame = (frame) => {
    if (errorFrame(frame)) errorPage = true;
  };
  page.on('framenavigated', onFrame);
  const settleFailed = async () => {
    if (!errorPage) await page.waitForEvent('framenavigated', { predicate: errorFrame, timeout: 1500 }).catch(() => {});
    await page.waitForLoadState('load', { timeout: 2000 }).catch(() => {});
  };
  try {
    response = await session.page.goto(url, { waitUntil, timeout });
  } catch (err) {
    // Боевые сайты сплошь и рядом не доходят до load: висит аналитика, чат,
    // long-poll. Страница при этом отрисована, и проверять её можно и нужно.
    if (!/Timeout .* exceeded/i.test(err.message)) {
      /*
       * Одна повторная попытка на отказ соединения — и ровно одна.
       *
       * Перезапуск dev-сервера занимает секунду-другую, и переход, посланный в этот зазор,
       * отвечает ERR_CONNECTION_REFUSED. Отдать отказ сразу — значит заставить агента
       * переспрашивать вручную; ждать в цикле — значит держать его вызов минутами и молчать.
       * Поэтому пауза одна, короткая и заметная в ответе полем retried. Сервер, который не
       * поднимается вовсе, отвечает тем же отказом с прежней подсказкой.
       */
      const refused = Boolean(navigationErrorHint(err.message, url));
      if (refused) {
        await new Promise((resolve) => setTimeout(resolve, 1500));
        try {
          response = await session.page.goto(url, { waitUntil, timeout });
          retried = 1;
        } catch (second) {
          session.navByTool = false;
          await settleFailed();
          const hint = navigationErrorHint(second.message, url);
          throw hint ? new Error(`${second.message}\n\n${hint}`) : second;
        }
      } else {
        // Иначе признак «идёт свой переход» остался бы поднятым на всю жизнь сессии.
        session.navByTool = false;
        await settleFailed();
        const hint = isRefused(err.message) ? await connectionHint(url, { hostMap: session.profile.hostMap }).catch(() => null) : null;
        throw hint ? new Error(`${err.message.split('\n')[0]}\n\n${hint}`) : err;
      }
    } else {
      timedOut = true;
      await session.page.waitForLoadState('domcontentloaded', { timeout: 5000 }).catch(() => {});
    }
  } finally {
    page.off('request', onRequest);
    page.off('requestfinished', onDone);
    page.off('requestfailed', onDone);
    page.off('response', onResponse);
    page.off('framenavigated', onFrame);
    if (cdp) {
      await cdp.send('Network.setCacheDisabled', { cacheDisabled: false }).catch(() => {});
      await cdp.detach().catch(() => {});
    }
  }
  /*
   * Что держит load. Отзыв с 3abey: в pendingRequests значился сам документ, хотя DOM был
   * отрисован целиком, а заметка винила аналитику. Документ числится висящим до конца тела
   * (requestfinished), а ответившим — уже по заголовкам. Поэтому смотрим на readyState:
   * loading — сервер не дописал тело, и это его вопрос; interactive или complete — документ
   * разобран, висит что-то другое, а сам он из списка убирается.
   */
  let docBody = null;
  let hanging = [];
  if (timedOut && docAnswered) {
    const readyState = await page.evaluate(() => document.readyState).catch(() => null);
    const isDoc = (request) => {
      try {
        return request.isNavigationRequest() && request.frame() === page.mainFrame();
      } catch {
        return false;
      }
    };
    const docPending = [...pending].some(isDoc);
    if (docPending) docBody = readyState === 'loading' ? 'unfinished' : 'parsed';
    hanging = [...pending]
      .filter((request) => !(isDoc(request) && docBody === 'parsed'))
      .slice(0, 5)
      .map((request) => ({ url: sanitizeUrl(request.url()).slice(0, 200), type: request.resourceType() }));
  }
  if (timedOut && !docAnswered) {
    /*
     * Ни байта ответа на документ — вопрос к серверу, а не к странице. Переход при этом всё ещё
     * висит, и любой evaluate (стабилизация, проверки) ждал бы его минутами: документа нет, и
     * контекста для скрипта тоже. Поэтому переход отменяется, а проба говорит, что с сервером.
     */
    const probe = await probeServer(url, { hostMap: session.profile.hostMap }).catch(() => null);
    await page.goto('about:blank', { timeout: 5000 }).catch(() => {});
    session.navByTool = false;
    session.lastResponse = await responseFacts(null);
    session.navSeen = session.navSeq;
    return {
      status: null,
      url: sanitizeUrl(url),
      navigationTimedOut: true,
      note: `Сервер не прислал ответ на сам документ за ${timeout} мс — страницы нет, переход отменён, вкладка на about:blank.`,
      ...(probe ? { server: probe, hint: probeHint(probe, url) } : {}),
    };
  }

  let images = null;
  let stubbed = null;
  let revealed = null;
  /* Разовое значение перебивает условие сессии: иногда живая анимация нужна на одном
     переходе, а переоткрывать сессию ради этого незачем. */
  const killMotion = (animations || session.profile.animations) !== 'allow';
  /* Запоминаем, как открыта текущая страница: layout_audit по этому признаку предупреждает, что
     движение на ней не проверялось. */
  session.motionFrozen = stabilizePage && killMotion;
  /* Живая сессия не прокручивается: иначе переход сам запускает сцены по скроллу. Проверкам,
     которым нужна страница целиком (page_ready), это включает session.revealOnGoto. */
  const scroll = killMotion || Boolean(session.revealOnGoto);
  if (stabilizePage) {
    ({ images, stubbed, revealed } = await stabilize(session.page, { pseudoLoc: session.profile.pseudoLoc, killMotion, scroll }));
  }

  // Патчи агента возвращаем последними: они должны перебивать и стили страницы,
  // и служебный CSS стабилизации.
  await reapplyInjections(session);
  session.navByTool = false;

  /* Заголовки и редиректы нужны SEO-проверкам и живут только здесь: дальше Response недоступен. */
  session.lastResponse = await responseFacts(response);
  /*
   * Тело ответа как его прислал сервер, до исполнения JS. Нужно page_save с raw (сравнить
   * то, что отдал сервер, с тем, что в DOM, без второго запроса с другими куками и другим
   * ответом) и проверке вырезанных скриптов. Недописанное тело не ждём — его не будет.
   */
  if (response && docBody !== 'unfinished') {
    const body = await response.text().catch(() => null);
    if (body !== null) {
      session.lastResponse.url = response.url();
      session.lastResponse.body = body.length > RAW_KEEP ? body.slice(0, RAW_KEEP) : body;
      if (body.length > RAW_KEEP) session.lastResponse.bodyTruncated = body.length;
      session.lastResponse.tampering = scriptTampering(body);
    }
  }

  const status = session.lastResponse.status;
  const result = {
    status,
    url: sanitizeUrl(session.page.url()),
    title: await session.page.title().catch(() => ''),
  };
  if (repeat) {
    if (cdp) {
      result.reloaded = true;
      /*
       * Не просто «перезагружено», а что именно это доказывает.
       *
       * Кэш браузера здесь снят целиком, вместе с подресурсами. Значит, если после правки
       * страница по-прежнему отдаёт старые стили, старое лежит НЕ в браузере — его отдаёт
       * сервер: dev-сервер держит свой кэш трансформации, и ?v=<число> его не трогает.
       * Без этой строки на поиск уходит несколько вызовов подряд, и ошибку ищут в CSS,
       * где её нет.
       */
      result.reloadedNote = t({
        ru: 'Снят кэш браузера, и только он. Серверный кэш так не снять: dev-сервер держит кэш трансформации, nginx — open_file_cache, перед сайтом может стоять CDN. Если правка не видна — старое отдаёт сервер: смотрите staleAssets, browser_goto с bustAssets: true пробьёт кэш по адресу, matched_rules покажет файл и строку победившего правила.',
        en: 'The browser cache was bypassed, and only that. A server-side cache is not touched this way: a dev server keeps a transform cache, nginx has open_file_cache, a CDN may sit in front. If the edit is not visible, the stale copy comes from the server: see staleAssets, browser_goto with bustAssets: true punches through a per-address cache, matched_rules shows the file and line of the winning rule.',
      });
    } else {
      result.cacheNote = t({
        ru: 'Адрес тот же, что был открыт, а кэш этого движка стенд сбросить не может: стили и скрипты могли прийти старыми. Если ждёте свежую правку — добавьте к адресу ?v=<число>.',
        en: 'The address is the one already open, and the stand cannot drop this engine cache: stylesheets and scripts may have arrived stale. If you are waiting for a fresh edit, add ?v=<number> to the address.',
      });
    }
  }
  /*
   * Страница-ошибка переживается переходом, а не пересозданием сессии.
   *
   * Перезапуск dev-сервера уводит вкладку на chrome-error://chromewebdata/, и дальше каждый
   * инструмент честно отвечает «элемент не найден» — по пустой странице это правда, но ответ
   * на вопрос не тот. Сама сессия при этом цела: контекст жив, патчи и логин на месте, и
   * обычный переход её возвращает. Поэтому здесь не ошибка, а отметка о том, что произошло.
   */
  if (wasErrorPage && !isErrorPage(session.page.url())) {
    result.recovered = t({
      ru: 'Сессия стояла на странице-ошибке браузера (обычно это перезапуск dev-сервера) и вернулась этим переходом. Контекст, патчи и сохранённый логин целы — открывать новую сессию не надо.',
      en: 'The session was sitting on a browser error page (usually a dev server restart) and this navigation brought it back. The context, the patches and the saved login are intact — there is no need to open a new session.',
    });
  }
  if (retried) {
    result.retried = retried;
    result.retriedNote = t({
      ru: 'Первая попытка упёрлась в отказ соединения, вторая через 1,5 с прошла — обычно это перезапускающийся dev-сервер. Если такое повторяется на каждом переходе, сервер перезапускается сам (падает и поднимается), и разбирать надо его, а не вёрстку.',
      en: 'The first attempt hit a refused connection and the second, 1.5s later, went through — usually a dev server coming back up. If this repeats on every navigation, the server is restarting on its own (crashing and recovering), and that, not the markup, is what needs looking at.',
    });
  }
  /*
   * Заморозка — не мелкий шрифт в условиях сессии, а причина, по которой hover, intro и
   * переходы на этой странице не увидеть вовсе. Живую сессию открывали под конец и проверяли
   * точечно именно потому, что ответ об этом молчал.
   */
  Object.assign(result, motionFacts(session, { revealed }));
  if (stabilizePage && !scroll) {
    result.scrollNote = t({
      ru: 'Страница не прокручивалась: сцены по скроллу ещё не запущены, а блоки ниже первого экрана могут быть скрыты до прокрутки.',
      en: 'The page was not scrolled: scroll scenes have not started yet, and blocks below the first screen may stay hidden until scrolled to.',
    });
  }
  if (timedOut) {
    result.navigationTimedOut = true;
    result.note = `Событие "${waitUntil}" не наступило за ${timeout} мс — проверки идут по тому, что отрисовано.`;
    if (hanging.length) result.pendingRequests = hanging;
    if (docBody === 'unfinished') {
      result.note +=
        ' Заголовки документа пришли, а тело сервер не дописал: document.readyState так и остался loading. Это вопрос к серверу — Content-Length больше настоящего тела, chunked без последнего куска, долгий хвост после flush.';
    } else if (hanging.length) {
      result.note += ' Документ разобран, а load держат запросы из pendingRequests — обычно аналитика, чат или long-poll; для проверок вёрстки это не помеха.';
    }
  }
  /*
   * Повторный заход — это перепроверка после правки. Тот же файл по адресу и с параметром:
   * разные тела значат, что старое отдаёт кэш на сервере, и снятый кэш браузера ни при чём.
   */
  /*
   * Dev-сервер (Vite, Astro) — по запросам этого перехода, исходному HTML и заголовкам. На нём
   * тело по адресу с параметром другое по устройству, и сверка давала ложные staleAssets на
   * каждом переходе. Запоминается на сессии: следующий bustAssets не тронет его модули.
   */
  const navEntries = session.logs.network.slice(logMark);
  const dev = devServerSigns({ urls: navEntries.map((entry) => entry.url), html: session.lastResponse.body || '', headers: session.lastResponse.headers }) || buster?.devServer() || null;
  session.devServer = dev ? { ...dev, origin: originOf(session.page.url()) } : null;
  if ((repeat || buster) && !timedOut && dev) {
    result.devServer = dev;
    result.devServerNote = t({
      ru: `Dev-сервер (${dev.kind}): серверный кэш по адресу не сверяется — модуль с параметром у него другой модуль, а не другая версия файла, и staleAssets был бы ложным.${buster ? ' bustAssets не применён к его модулям: модуль с лишним параметром стал бы второй копией (виртуальные модули Astro так ломались).' : ''} Если правка не видна — смотрите HMR в page_logs и перезапустите dev-сервер.`,
      en: `A dev server (${dev.kind}): the per-address server cache is not checked — a module with a parameter is a different module there, not another version of the file, and staleAssets would be false.${buster ? ' bustAssets was not applied to its modules: a module with an extra parameter would become a second copy (Astro virtual modules broke this way).' : ''} If the edit is not visible, check HMR in page_logs and restart the dev server.`,
    });
  }
  if ((repeat || buster) && !timedOut && !dev) {
    const assets = ownAssets(navEntries, session.page.url());
    const stale = assets.length ? await assetFreshness(session.context.request, assets).catch(() => null) : null;
    if (stale) {
      result.staleAssets = stale;
      result.staleAssetsNote = buster
        ? 'Сервер отдаёт другую версию файла по тому же адресу; до следующего перехода свои CSS и JS берутся с параметром, мимо кэша. Сбросьте кэш сервера (nginx open_file_cache, CDN) или смените версию в ссылке.'
        : 'Сервер отдаёт другую версию файла по тому же адресу: по адресу с параметром тело другое. Старое лежит в кэше сервера (nginx open_file_cache, CDN), а не в браузере. Разово пробить — browser_goto с bustAssets: true.';
    }
  }
  if (buster) {
    result.bustedAssets = buster.hits();
    if (buster.skipped()) result.bustSkipped = buster.skipped();
  }
  if (session.lastResponse.tampering) result.scriptWarnings = session.lastResponse.tampering;

  const warnings = summarizeFailures(session.logs.network.slice(logMark));
  const stubCount = (stubbed?.images || 0) + (stubbed?.videos || 0);
  if (warnings || images?.broken || images?.stillPending || stubCount) {
    result.warnings = {
      ...(warnings || {}),
      ...(images?.broken ? { brokenImages: images.broken } : {}),
      ...(images?.stillPending ? { imagesStillLoading: images.stillPending } : {}),
      /*
       * Подмена меняет то, что видно в кадре, поэтому о ней сообщаем всегда. Иначе снимок
       * с аккуратными серыми прямоугольниками не отличить от снимка, где всё загрузилось.
       */
      ...(stubCount ? { placeholders: { ...stubbed, total: stubCount } } : {}),
      note: 'Часть ресурсов страницы не загрузилась — снимок будет неполным. Подробности: page_logs.',
    };
  }
  /* Переход, о котором попросили, неожиданностью не является: отметку сдвигаем, иначе
     первое же действие после browser_goto сообщало бы о навигации, и признак обесценился бы. */
  session.navSeen = session.navSeq;

  if (status === 401) {
    result.hint = 'Страница за HTTP-аутентификацией. Передайте auth: "пользователь:пароль" при открытии сессии — в URL логин зашивать не надо.';
  }
  if (status === 403 && response) {
    const body = await response.text().catch(() => '');
    const hint = blockedHostHint(status, body.slice(0, 2000), url);
    if (hint) result.hint = hint;
  }
  return result;
}

/**
 * Одноразовая сессия для проверок без диалога с агентом.
 * Закрывается всегда, даже если проверка бросила.
 */
export async function withSession(profileInput, fn) {
  /* owned: внутренние прогоны идут долго и между шагами могут не трогать сессию минутами.
     По простою их закрывать нельзя — за ними следит собственный finally, а не сборщик. */
  const session = await createSession(profileInput, { owned: 'internal' });
  try {
    return await fn(session);
  } finally {
    await closeSession(session.id);
  }
}

export async function closeAll() {
  if (sweeper) {
    clearInterval(sweeper);
    sweeper = null;
  }
  for (const id of [...sessions.keys()]) await closeSession(id);
  for (const [name, browser] of browsers) {
    await browser.close().catch(() => {});
    browsers.delete(name);
  }
}
