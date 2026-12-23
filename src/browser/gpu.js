/**
 * Видеокарта для chromium.
 *
 * Headless chromium в контейнере рисует WebGL программно, через SwiftShader. Для страниц это
 * неважно, а редактор Figma на этом упирается в процессор: тяжёлый файл открывается дольше
 * минуты. Под WSL2 видеокарта доступна через /dev/dxg и драйвер d3d12 из mesa; на обычном
 * Linux - через /dev/dri. ANGLE поверх системного EGL (--use-angle=gl-egl) берёт её, если
 * EGL её видит.
 *
 * Только для профиля с gpu: true. Скриншоты и pixel-diff стенда сверяются с эталонами,
 * снятыми на SwiftShader, и другой рендерер сдвинул бы им пиксели. Поэтому обычные сессии
 * запускаются как раньше, а видеокарту получает отдельный процесс браузера - тот, что
 * просит редактор Figma.
 *
 * LT_GPU:
 *   auto (по умолчанию) - видеокарта, если в контейнере есть /dev/dxg или /dev/dri;
 *   on - не смотреть на устройства, пробовать всегда;
 *   off - никогда.
 * Первый запуск проверяет, что WebGL действительно получил видеокарту. Если рендерер всё равно
 * программный или WebGL нет вовсе, браузер перезапускается обычным способом, причина
 * запоминается и видна в stand_info; повторно проверка не идёт до перезапуска стенда.
 */
import { existsSync } from 'node:fs';
import path from 'node:path';

/** Флаги chromium: ANGLE поверх системного EGL, видеокарта даже из чёрного списка драйверов. */
export const GPU_ARGS = ['--use-gl=angle', '--use-angle=gl-egl', '--ignore-gpu-blocklist'];

/** Библиотеки D3D12 из WSL (libd3d12.so, libdxcore.so): mesa ищет их через LD_LIBRARY_PATH. */
export const WSL_LIB_DIR = '/usr/lib/wsl/lib';

const MODES = new Set(['auto', 'on', 'off']);

/** Программные рендереры: с ними видеокарты нет, сколько бы флагов ни стояло. */
const SOFTWARE_RENDERER = /swiftshader|llvmpipe|softpipe|lavapipe|software/i;

export function gpuMode(value = process.env.LT_GPU) {
  const mode = String(value ?? '').trim().toLowerCase();
  if (!mode) return 'auto';
  if (['1', 'true', 'yes'].includes(mode)) return 'on';
  if (['0', 'false', 'no'].includes(mode)) return 'off';
  return MODES.has(mode) ? mode : 'auto';
}

/** Что из устройств видеокарты проброшено в контейнер. */
export function gpuDevices(exists = existsSync) {
  return { dxg: exists('/dev/dxg'), dri: exists('/dev/dri') };
}

/**
 * Окружение процесса браузера с видеокартой.
 *
 * Под WSL2 mesa сама d3d12 не выбирает: без GALLIUM_DRIVER она берёт программный llvmpipe, а
 * без LD_LIBRARY_PATH не находит libd3d12.so. Явные значения из окружения стенда сильнее.
 * Переменные уходят только браузеру с видеокартой, процесс стенда их не получает.
 */
export function gpuEnv(devices, env = process.env, exists = existsSync) {
  if (!devices?.dxg) return {};
  const extra = {};
  if (!env.GALLIUM_DRIVER) extra.GALLIUM_DRIVER = 'd3d12';
  const libs = (env.LD_LIBRARY_PATH || '').split(path.delimiter).filter(Boolean);
  if (exists(WSL_LIB_DIR) && !libs.includes(WSL_LIB_DIR)) {
    extra.LD_LIBRARY_PATH = [WSL_LIB_DIR, ...libs].join(path.delimiter);
  }
  return extra;
}

/**
 * Решение до запуска: пробовать ли видеокарту и с чем.
 *
 * Чистая функция: устройства и окружение передаются, чтобы выбор проверялся тестом без
 * контейнера с видеокартой.
 */
export function gpuPlan({ mode = gpuMode(), devices = gpuDevices(), env = process.env, exists = existsSync } = {}) {
  if (mode === 'off') return { use: false, mode, devices, reason: 'LT_GPU=off' };
  if (mode === 'auto' && !devices.dxg && !devices.dri) {
    return {
      use: false,
      mode,
      devices,
      reason: 'в контейнере нет /dev/dxg и /dev/dri: видеокарта не проброшена (см. docker-compose.gpu.yml)',
    };
  }
  return { use: true, mode, devices, args: [...GPU_ARGS], env: gpuEnv(devices, env, exists) };
}

/**
 * Годится ли рендерер, который получил WebGL.
 *
 * Без WebGL откат обязателен в любом режиме: редактору Figma нужен хоть какой-то WebGL, и
 * SwiftShader лучше, чем ничего. Программный рендерер при LT_GPU=on принимается - так просили
 * явно, - а в auto означает, что видеокарты на деле нет, и запуск откатывается.
 */
export function rendererVerdict(renderer, mode = 'auto') {
  if (!renderer) return { ok: false, reason: 'с флагами видеокарты WebGL не создаётся' };
  if (SOFTWARE_RENDERER.test(renderer)) {
    return mode === 'on'
      ? { ok: true, software: true }
      : { ok: false, reason: `WebGL рисует программно: ${renderer}` };
  }
  return { ok: true };
}

/** Через сколько повторить пробу, которая сорвалась, а не ответила отказом. */
export const GPU_RETRY_MS = 15 * 60 * 1000;

/** Рендерер WebGL в запущенном браузере, null - WebGL нет. */
export async function probeRenderer(browser, timeoutMs = 20000) {
  const page = await browser.newPage();
  try {
    const run = page.evaluate(() => {
      const canvas = document.createElement('canvas');
      const gl = canvas.getContext('webgl2') || canvas.getContext('webgl');
      if (!gl) return null;
      const ext = gl.getExtension('WEBGL_debug_renderer_info');
      return ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
    });
    const timer = new Promise((_, reject) => {
      setTimeout(() => reject(new Error(`проверка WebGL не ответила за ${timeoutMs} мс`)), timeoutMs).unref?.();
    });
    return await Promise.race([run, timer]);
  } finally {
    await page.close().catch(() => {});
  }
}

/**
 * Состояние: что выбрано и чем кончилась проверка. null - браузер с видеокартой ещё не
 * запускали. Живёт до перезапуска стенда: устройства в работающем контейнере не меняются.
 */
let state = null;

/** Для stand_info: режим, устройства и итог проверки. */
export function gpuInfo() {
  const mode = gpuMode();
  const devices = gpuDevices();
  const base = {
    mode,
    devices: Object.entries(devices).filter(([, v]) => v).map(([k]) => `/dev/${k}`),
    scope: 'только браузер редактора Figma (профиль gpu: true); скриншоты и эталоны остаются на SwiftShader',
  };
  if (state) {
    /* Самая частая причина под WSL2: /dev/dxg проброшен, а библиотеки D3D12 и драйверы хоста -
       нет. Тогда mesa молча уходит в программный рендер. */
    const hint = state.status === 'fallback' && devices.dxg && !existsSync(WSL_LIB_DIR)
      ? { hint: `нет ${WSL_LIB_DIR}: смонтируйте /usr/lib/wsl из WSL целиком (lib и drivers), см. docker-compose.gpu.yml` }
      : {};
    return { ...base, ...state, ...hint };
  }
  const plan = gpuPlan({ mode, devices });
  return plan.use
    ? { ...base, status: 'pending', note: 'проверка рендерера - при первом запуске редактора Figma' }
    : { ...base, status: 'off', reason: plan.reason };
}

/** Сбросить запомненный итог. Для тестов. */
export function resetGpuState() {
  state = null;
}

/**
 * Запустить chromium с видеокартой, а если не вышло - как обычно.
 *
 * baseArgs - аргументы обычного запуска, к ним добавляются флаги видеокарты. Откат после
 * неудачной проверки запоминается, и дальше браузер с gpu: true сразу запускается обычным.
 *
 * start - чем запускать: по умолчанию engine.launch, для редактора Figma - launchPersistentContext
 * с профилем на диске. Проба и откат те же: у BrowserContext есть и newPage, и close.
 */
export async function launchWithGpu(engine, baseArgs, { plan = gpuPlan(), probe = probeRenderer, start = (opts) => engine.launch(opts), now = () => Date.now() } = {}) {
  if (!plan.use) {
    state = { status: 'off', reason: plan.reason };
    return start({ args: baseArgs });
  }
  /* Ответ "видеокарты нет" окончателен до перезапуска, а зависшая проба - нет: на загруженной
     машине браузер не успевал ответить, и редактор оставался без видеокарты до перезапуска. */
  const retry = state?.retryAfterMs && now() - Date.parse(state.checkedAt) >= state.retryAfterMs;
  if (state?.status === 'fallback' && !retry) return start({ args: baseArgs });

  const args = [...baseArgs, ...plan.args];
  const env = Object.keys(plan.env).length ? { ...process.env, ...plan.env } : undefined;
  const checked = state?.status === 'active';
  let browser;
  try {
    browser = await start({ args, ...(env ? { env } : {}) });
    if (checked) return browser;
    const renderer = await probe(browser);
    const verdict = rendererVerdict(renderer, plan.mode);
    if (verdict.ok) {
      state = {
        status: 'active',
        renderer,
        ...(verdict.software ? { warning: 'рендерер программный, но LT_GPU=on: оставлен как есть' } : {}),
        args: plan.args,
        env: plan.env,
        checkedAt: new Date().toISOString(),
      };
      return browser;
    }
    state = { status: 'fallback', renderer: renderer || null, reason: verdict.reason, checkedAt: new Date().toISOString() };
  } catch (err) {
    state = { status: 'fallback', reason: `запуск с видеокартой упал: ${String(err?.message || err).split('\n')[0]}`, checkedAt: new Date(now()).toISOString(), retryAfterMs: GPU_RETRY_MS };
  }
  await browser?.close().catch(() => {});
  return start({ args: baseArgs });
}
