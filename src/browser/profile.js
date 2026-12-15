import { devices } from 'playwright';
import { VIEWPORTS } from '../config.js';
import { statePath } from './storage.js';

/**
 * Профиль условий просмотра. Одна страница проверяется под разными профилями —
 * это и есть матрица: viewport × тема × RTL × zoom × forced-colors × псевдолокализация.
 */
export const PROFILE_DEFAULTS = {
  browser: 'chromium',
  viewport: 'desktop',
  deviceScaleFactor: 1,
  colorScheme: 'light',
  reducedMotion: 'reduce',
  /**
   * Что делать с движением: freeze останавливает переходы и анимации перед проверками,
   * allow оставляет страницу живой. См. stabilize() и normalizeProfile ниже.
   */
  animations: 'freeze',
  forcedColors: 'none',
  locale: 'ru-RU',
  timezoneId: 'UTC',
  rtl: false,
  /** Layout-zoom в процентах: 200 сжимает viewport вдвое, как это делает браузер. */
  zoom: 100,
  /** Только размер шрифта, без изменения viewport (WCAG 1.4.4). */
  textZoom: 100,
  pseudoLoc: false,
  /**
   * Полосы прокрутки: overlay — поверх контента, как на телефонах; classic — как их рисует
   * страница; auto — overlay в окнах уже 768px. Headless сам их прячет, но свой
   * ::-webkit-scrollbar проекта со scrollbar-gutter: stable возвращал гуттер: мобильный кадр 380
   * сверялся со страницей 365, и все x съезжали на 7.5px.
   */
  scrollbars: 'auto',
  userAgent: undefined,
  /**
   * Касания. Пресет viewport mobile — только размер окна: pointer: coarse не срабатывает,
   * maxTouchPoints равен нулю, и мобильный оверлей с геймпадом через стенд было не проверить.
   *
   * touch включает один hasTouch: его хватает на pointer: coarse, hover: none и touch-события
   * во всех трёх движках. isMobile сюда не входит намеренно — без <meta viewport> он раскладывает
   * страницу на 980px, и «окно 520 с касаниями» молча превращалось бы в другую ширину. Телефон
   * целиком (UA, isMobile, DPR, размер) — это device.
   */
  touch: false,
  /** Имя устройства Playwright: "iPhone 13", "Pixel 7". Разворачивается в normalizeProfile. */
  device: null,
  /** Троттлинг сети и CPU — только chromium (через CDP). */
  throttle: null,
  /**
   * Доступ к странице. На пиксели не влияют и в profileKey не входят: иначе
   * логин и заголовки попадали бы в имена эталонов.
   */
  httpCredentials: null,
  extraHTTPHeaders: null,
  /** {"www.example.com": "172.20.0.5"} — только chromium, аргумент запуска. */
  hostMap: null,
  /**
   * WebGL на видеокарте, а не на SwiftShader: отдельный процесс chromium, см. browser/gpu.js.
   * Нужно редактору Figma. Обычным сессиям не включать: эталоны сняты на SwiftShader, и другой
   * рендерер сдвигает пиксели.
   */
  gpu: false,
  /** Готовое состояние (куки и localStorage) при создании контекста — см. browser/storage.js. */
  storageState: null,
  /** block нужен обходу: иначе Service Worker отдаёт свой кэш вместо того, что отвечает сервер. */
  serviceWorkers: null,
};

/** Сокращение auth: "user:pass" — руками так набирать быстрее, чем объект. */
export function parseAuth(value) {
  if (!value) return null;
  if (typeof value === 'object') return value;
  const idx = String(value).indexOf(':');
  if (idx < 1) throw new Error('auth задаётся строкой "пользователь:пароль".');
  return { username: String(value).slice(0, idx), password: String(value).slice(idx + 1) };
}

/** Аргумент запуска chromium, подменяющий разрешение имён: стенды за vhost. */
export function hostResolverRules(hostMap) {
  const entries = Object.entries(hostMap || {});
  if (!entries.length) return null;
  return `--host-resolver-rules=${entries.map(([host, ip]) => `MAP ${host} ${ip}`).join(',')}`;
}

/**
 * Дескриптор устройства Playwright по имени.
 *
 * Регистр не важен: агент пишет «iphone 13» так же часто, как «iPhone 13». На промахе — до
 * пяти имён, где встречаются все слова запроса: список целиком — двести с лишним строк, и в
 * ошибке он только мешал бы.
 */
export function resolveDevice(name) {
  const wanted = String(name).trim().toLowerCase();
  const names = Object.keys(devices);
  const exact = names.find((n) => n.toLowerCase() === wanted);
  if (exact) return { name: exact, ...devices[exact] };
  const words = wanted.split(/\s+/).filter(Boolean);
  const close = names.filter((n) => words.every((w) => n.toLowerCase().includes(w))).slice(0, 5);
  throw new Error(
    `Устройство ${name} не найдено. ${close.length ? `Похожие: ${close.join(', ')}.` : 'Например: iPhone 13, Pixel 7, iPad Mini, Galaxy S9+.'}`,
  );
}

export function resolveViewport(value) {
  if (!value) return VIEWPORTS.desktop;
  if (typeof value === 'object') return value;
  if (VIEWPORTS[value]) return VIEWPORTS[value];
  const m = /^(\d+)\s*[x×]\s*(\d+)$/i.exec(String(value).trim());
  if (m) return { width: Number(m[1]), height: Number(m[2]) };
  throw new Error(
    `Неизвестный viewport: ${value}. Ожидается WxH или одно из: ${Object.keys(VIEWPORTS).join(', ')}`,
  );
}

/**
 * Метка уже нормализованного профиля.
 *
 * normalizeProfile применяет zoom к области просмотра, и делать это дважды нельзя: второй
 * проход сжимает уже сжатое. А вызывается она именно дважды — createSession нормализует
 * профиль один раз и хранит его в сессии, после чего contextOptions и profileKey нормализуют
 * тот же объект повторно. При zoom: 200 контекст получал 360x225 вместо 720x450, и это же
 * неверное число уезжало в profileKey, то есть в имя эталона.
 *
 * Символ, а не обычное поле: он не виден ни в Object.keys, ни в JSON.stringify, поэтому не
 * протекает ни в ответы инструментов, ни в имена файлов.
 */
const NORMALIZED = Symbol('profile:normalized');

export function normalizeProfile(input = {}) {
  if (input && input[NORMALIZED]) return input;
  const { auth, ...rest } = input;
  /* Устройство — основа, явные параметры поверх, как с именованными профилями: device
     "iPhone 13" с viewport "390x500" — тот же телефон, но с другим окном. undefined в явных не
     должен затирать значение устройства, поэтому их отбрасываем. */
  const device = rest.device ? resolveDevice(rest.device) : null;
  const explicit = Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined));
  const p = { ...PROFILE_DEFAULTS, ...(device ? deviceConditions(device) : {}), ...explicit };
  if (device) p.device = device.name;
  /* hasTouch и isMobile — то, что уходит в контекст. touch: false при device снимает касания. */
  p.hasTouch = Boolean(p.touch);
  p.isMobile = Boolean(device?.isMobile);
  p.gpu = Boolean(p.gpu);
  if (auth) p.httpCredentials = parseAuth(auth);
  /*
   * Одного снятия служебного CSS мало: reducedMotion по умолчанию reduce, а аккуратно
   * написанная страница глушит свои анимации сама медиа-запросом. Переключатель, не
   * трогающий его, давал бы ровно тот же неподвижный результат — и выглядел бы сломанным.
   *
   * Явное значение сильнее: reducedMotion: 'reduce' вместе с animations: 'allow' — это
   * проверка «уважает ли страница настройку», и переписывать её нельзя.
   */
  if (p.animations === 'allow' && rest.reducedMotion === undefined) p.reducedMotion = 'no-preference';
  p.viewport = resolveViewport(p.viewport);
  /* storageState принимается именем файла из state/, а не путём: путь наружу отдавать незачем,
     а имя разворачивается здесь один раз — иначе каждый инструмент разворачивал бы его сам. */
  if (typeof p.storageState === 'string') p.storageState = statePath(p.storageState);
  const zoom = Number(p.zoom) || 100;
  if (zoom !== 100) {
    // Увеличение страницы уменьшает область просмотра в CSS-пикселях.
    p.viewport = {
      width: Math.max(200, Math.round((p.viewport.width * 100) / zoom)),
      height: Math.max(200, Math.round((p.viewport.height * 100) / zoom)),
    };
  }
  Object.defineProperty(p, NORMALIZED, { value: true });
  return p;
}

/** Условия, которые дескриптор устройства задаёт за агента. */
function deviceConditions(device) {
  return {
    viewport: device.viewport,
    deviceScaleFactor: device.deviceScaleFactor,
    userAgent: device.userAgent,
    touch: Boolean(device.hasTouch),
  };
}

/** Короткий стабильный ключ профиля — используется в именах файлов и baseline. */
export function profileKey(profile) {
  const p = normalizeProfile(profile);
  const parts = [
    p.browser,
    `${p.viewport.width}x${p.viewport.height}`,
    p.deviceScaleFactor !== 1 ? `dpr${p.deviceScaleFactor}` : '',
    p.colorScheme !== 'light' ? p.colorScheme : '',
    p.forcedColors !== 'none' ? 'forced' : '',
    p.rtl ? 'rtl' : '',
    p.zoom !== 100 ? `zoom${p.zoom}` : '',
    p.textZoom !== 100 ? `text${p.textZoom}` : '',
    p.pseudoLoc ? 'pseudo' : '',
    /* Касания меняют раскладку через pointer: coarse и hover: none, isMobile — через
       meta viewport: эталон, снятый без них, с таким кадром сравнивать нельзя. */
    p.hasTouch ? 'touch' : '',
    p.isMobile ? 'mobile' : '',
    /* Кадр с видеокарты рисует другой рендерер: с эталоном на SwiftShader его не сравнить. */
    p.gpu ? 'gpu' : '',
  ];
  return parts.filter(Boolean).join('_');
}

/** Опции browser.newContext() из профиля. */
export function contextOptions(profile) {
  const p = normalizeProfile(profile);
  return {
    viewport: p.viewport,
    deviceScaleFactor: p.deviceScaleFactor,
    colorScheme: p.colorScheme,
    reducedMotion: p.reducedMotion,
    forcedColors: p.forcedColors,
    locale: p.locale,
    timezoneId: p.timezoneId,
    userAgent: p.userAgent,
    ...(p.hasTouch ? { hasTouch: true } : {}),
    ...(p.isMobile ? { isMobile: true } : {}),
    ignoreHTTPSErrors: true,
    /* Скачивания ловит browser/downloads.js и кладёт в артефакты; без этого флага их нет вовсе. */
    acceptDownloads: true,
    ...(p.httpCredentials ? { httpCredentials: p.httpCredentials } : {}),
    ...(p.extraHTTPHeaders ? { extraHTTPHeaders: p.extraHTTPHeaders } : {}),
    ...(p.storageState ? { storageState: p.storageState } : {}),
    ...(p.serviceWorkers ? { serviceWorkers: p.serviceWorkers } : {}),
  };
}
