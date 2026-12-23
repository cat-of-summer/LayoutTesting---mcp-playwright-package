/**
 * Константы стенда: пути, справочники, параметры обновления.
 *
 * Вынесено из config.js ради одного свойства: этот модуль **не импортирует playwright**.
 * В config.js он нужен для chromePath, и из-за одного вызова весь граф модулей — включая
 * описания инструментов — тянул за собой браузерный слой. Тесты на манифест из-за этого
 * не могли обойтись без установленного playwright, sharp и linkedom.
 *
 * config.js реэкспортирует всё отсюда, поэтому остальным файлам всё равно, откуда брать.
 */
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));

/** Корень рабочей директории — она же корень раздачи nginx. */
export const ROOT = path.resolve(here, '..');

export const DIRS = {
  root: ROOT,
  artifacts: path.join(ROOT, 'artifacts'),
  baselines: path.join(ROOT, 'baselines'),
  fixtures: path.join(ROOT, 'fixtures'),
  /** Архив обходов и зеркала сохранённых страниц. Не чистится автоматически, в отличие от artifacts. */
  sites: path.join(ROOT, 'sites'),
  /** storageState сессий. Наружу не отдаётся: см. DENIED_DIRS в paths.js. */
  state: path.join(ROOT, 'state'),
  /**
   * Снимки макетов Figma. Отдельно от artifacts, потому что автоочистка прогонов не должна
   * выбрасывать то, за что заплачено лимитом REST API. Секретов здесь нет — они в state/figma/.
   */
  figma: path.join(ROOT, 'figma'),
  /**
   * Папка на хосте, смонтированная bind'ом (EXPORTS_DIR в .env): screenshot с saveTo кладёт
   * кадр сразу туда, без скачивания по url. Нет монтирования — нет и каталога.
   */
  exports: path.join(ROOT, 'exports'),
};

export const BROWSERS = ['chromium', 'firefox', 'webkit'];

/** Именованные viewport'ы для матрицы условий. */
export const VIEWPORTS = {
  mobile: { width: 375, height: 812 },
  'mobile-sm': { width: 320, height: 568 },
  tablet: { width: 768, height: 1024 },
  laptop: { width: 1366, height: 768 },
  desktop: { width: 1440, height: 900 },
  wide: { width: 1920, height: 1080 },
};

/**
 * Откуда стенд узнаёт о своих обновлениях.
 *
 * Держится здесь, рядом с остальной конфигурацией, а не в коде проверки: у форка или
 * внутренней сборки репозиторий и реестр образов свои, и менять их правкой исходника —
 * значит расходиться с апстримом в файле, который потом придётся мерджить.
 */
export const UPDATE = {
  repo: process.env.LT_UPDATE_REPO || 'cat-of-summer/LayoutTesting---mcp-playwright-package',
  image: process.env.LT_UPDATE_IMAGE || 'ghcr.io/cat-of-summer/layouttesting---mcp-playwright-package',
  /** Пустое значение выключает проверку целиком — для стендов без выхода наружу. */
  enabled: process.env.LT_UPDATE_CHECK !== '0',
};

/**
 * Настройки каналов Figma, кроме секретов.
 *
 * Токен, почта и пароль сюда не попадают намеренно: объект конфигурации легко целиком уехать
 * в stand_info или в лог, а секрет обязан читаться ровно в одном месте — src/figma/auth.js.
 */
export const FIGMA = {
  apiBase: (process.env.FIGMA_API_BASE || 'https://api.figma.com').replace(/\/+$/, ''),
  /** auto — канал редактора включается, когда есть чем войти; off — только REST. */
  editor: (process.env.FIGMA_EDITOR || 'auto').toLowerCase(),
  /** Сколько дней держать старые версии и рендеры в кэше макетов; 0 - не чистить. */
  cacheDays: Number(process.env.LT_FIGMA_CACHE_DAYS ?? 30),
  /** Сколько дней держать старые версии и рендеры в кэше макетов; 0 - не чистить. */
  cacheDays: Number(process.env.LT_FIGMA_CACHE_DAYS ?? 30),
  editorIdleMs: Number(process.env.FIGMA_EDITOR_IDLE_MS || 10 * 60 * 1000),
  /*
   * Простой, после которого закрывается вкладка с "горячим" файлом: его открытие стоило дорого
   * (тяжёлый файл - минуты) или к нему обращались не раз. Вкладка Figma держит 1-1,7 ГБ, и
   * при нехватке памяти стенд закрывает её по обычному FIGMA_EDITOR_IDLE_MS.
   */
  editorKeepMs: Number(process.env.FIGMA_EDITOR_KEEP_MS || 30 * 60 * 1000),
  /*
   * Постоянный профиль браузера редактора в state/figma/editor-profile: HTTP-кэш, Cache Storage
   * и IndexedDB Figma переживают закрытие вкладки и пересоздание контейнера. off - контекст в
   * памяти, как было: всё качается заново при каждом открытии.
   */
  editorProfile: !['0', 'off', 'false', 'no'].includes(String(process.env.FIGMA_EDITOR_PROFILE || 'on').trim().toLowerCase()),
  /** Потолок HTTP-кэша профиля редактора, МБ. Cache Storage и IndexedDB сюда не входят. */
  editorCacheMb: Number(process.env.FIGMA_EDITOR_CACHE_MB || 1024),
  /*
   * Потолок одной операции в редакторе и длина очереди к нему.
   *
   * Без них зависший вызов Plugin API держал очередь бесконечно: шесть параллельных запросов
   * уходили в фон по тайм-ауту клиента, а следующие ждали за ними молча. Теперь зависшая
   * операция через editorJobMs закрывает вкладку, а лишний запрос сразу слышит «занято».
   */
  editorJobMs: Number(process.env.FIGMA_EDITOR_JOB_MS || 120 * 1000),
  editorQueueMax: Number(process.env.FIGMA_EDITOR_QUEUE_MAX || 3),
  /*
   * Сколько один вызов ждёт, пока файл откроется в редакторе. Тяжёлый файл в браузере без GPU
   * (WebGL программный) грузится дольше минуты: 2026-12-15 файл на 380 кадров отдал window.figma
   * позже 60 с, и стенд, бросив ожидание, при каждом повторе начинал загрузку заново. Теперь
   * вкладка после срока не закрывается: следующий вызов продолжает ждать её, а не грузит с нуля.
   */
  editorOpenMs: Number(process.env.FIGMA_EDITOR_OPEN_MS || 180 * 1000),
  /** Потолок вызова канала ui: дальше отдаётся то, что успели снять, а не тишина до таймаута клиента. */
  uiMaxMs: Number(process.env.FIGMA_UI_MAX_MS || 150 * 1000),
  /** Имя сохранённого состояния browser_storage, если вход уже сделан руками. */
  storageState: process.env.FIGMA_STORAGE_STATE || '',
  autoIssueToken: process.env.FIGMA_TOKEN_AUTOISSUE !== '0',
  /**
   * Тип места аккаунта: view, collab, dev или full. Figma называет его только в ответе 429, а до
   * него стенд считает запросы к файлам по месту View — двадцать в месяц. Пусто — не задано.
   */
  seat: (process.env.FIGMA_SEAT || '').trim().toLowerCase(),
  /**
   * Команда, в черновики которой стенд молча копирует файл, открытый только на просмотр. Пусто —
   * стенд спрашивает человека формой клиента, а клиент без форм получает отказ со списком команд.
   */
  duplicateTeam: (process.env.FIGMA_DUPLICATE_TEAM || '').trim(),
  /**
   * Сколько ждать освобождения минутного окна, прежде чем отказать. Дольше двадцати секунд
   * агенту ждать хуже, чем получить отказ с Retry-After и заняться другим.
   */
  maxWaitMs: Number(process.env.FIGMA_MAX_WAIT_MS || 20000),
};

UPDATE.releases = `https://github.com/${UPDATE.repo}/releases`;
UPDATE.api = `https://api.github.com/repos/${UPDATE.repo}/releases/latest`;
