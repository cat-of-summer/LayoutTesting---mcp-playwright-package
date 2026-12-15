import test from 'node:test';
import assert from 'node:assert/strict';
import {
  GPU_ARGS,
  WSL_LIB_DIR,
  gpuEnv,
  gpuMode,
  gpuPlan,
  launchWithGpu,
  rendererVerdict,
  resetGpuState,
  gpuInfo,
} from '../src/browser/gpu.js';
import { browserCacheKey } from '../src/browser/pool.js';
import { normalizeProfile, profileKey } from '../src/browser/profile.js';

const NONE = { dxg: false, dri: false };
const WSL = { dxg: true, dri: false };
const LINUX = { dxg: false, dri: true };
const hasWslLibs = (p) => p === WSL_LIB_DIR;

/** Движок-заглушка: запоминает аргументы запусков, браузер умеет только close. */
function fakeEngine() {
  const launches = [];
  return {
    launches,
    async launch(opts) {
      const browser = { opts, closed: false, async close() { browser.closed = true; } };
      launches.push(browser);
      return browser;
    },
  };
}

const BASE = ['--no-sandbox'];

test('LT_GPU: auto по умолчанию, синонимы on/off, мусор - auto', () => {
  assert.equal(gpuMode(undefined), 'auto');
  assert.equal(gpuMode(''), 'auto');
  assert.equal(gpuMode('ON'), 'on');
  assert.equal(gpuMode('1'), 'on');
  assert.equal(gpuMode('false'), 'off');
  assert.equal(gpuMode('nvidia'), 'auto');
});

test('auto без /dev/dxg и /dev/dri видеокарту не пробует, off - никогда', () => {
  const auto = gpuPlan({ mode: 'auto', devices: NONE, env: {} });
  assert.equal(auto.use, false);
  assert.match(auto.reason, /\/dev\/dxg/);
  const off = gpuPlan({ mode: 'off', devices: WSL, env: {} });
  assert.equal(off.use, false);
  assert.equal(off.reason, 'LT_GPU=off');
  /* on не смотрит на устройства: пусть chromium сам скажет, есть ли видеокарта. */
  assert.equal(gpuPlan({ mode: 'on', devices: NONE, env: {} }).use, true);
});

test('WSL2: флаги ANGLE gl-egl, d3d12 и библиотеки WSL в окружении браузера', () => {
  const plan = gpuPlan({ mode: 'auto', devices: WSL, env: { LD_LIBRARY_PATH: '/opt/lib' }, exists: hasWslLibs });
  assert.equal(plan.use, true);
  assert.deepEqual(plan.args, GPU_ARGS);
  assert.ok(plan.args.includes('--use-angle=gl-egl'));
  assert.deepEqual(plan.env, { GALLIUM_DRIVER: 'd3d12', LD_LIBRARY_PATH: `${WSL_LIB_DIR}:/opt/lib` });
});

test('явные переменные стенда сильнее, библиотеки не дублируются', () => {
  const env = { GALLIUM_DRIVER: 'llvmpipe', LD_LIBRARY_PATH: WSL_LIB_DIR };
  assert.deepEqual(gpuEnv(WSL, env, hasWslLibs), {});
  /* Обычный Linux с /dev/dri: mesa сама выбирает драйвер, окружение не трогаем. */
  assert.deepEqual(gpuEnv(LINUX, {}, hasWslLibs), {});
  /* /dev/dxg без смонтированных библиотек: GALLIUM_DRIVER ставим, путь - нет. */
  assert.deepEqual(gpuEnv(WSL, {}, () => false), { GALLIUM_DRIVER: 'd3d12' });
});

test('рендерер: видеокарта годится, программный и пустой - откат, on принимает программный', () => {
  assert.equal(rendererVerdict('ANGLE (Microsoft Corporation, D3D12 (NVIDIA GeForce GTX 1050), OpenGL ES 3.1)').ok, true);
  const swift = rendererVerdict('ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero)), SwiftShader driver)');
  assert.equal(swift.ok, false);
  assert.match(swift.reason, /программно/);
  assert.equal(rendererVerdict('ANGLE (Mesa, llvmpipe (LLVM 20.1.2 256 bits), OpenGL ES 3.2)').ok, false);
  assert.equal(rendererVerdict(null).ok, false);
  assert.equal(rendererVerdict(null, 'on').ok, false);
  assert.deepEqual(rendererVerdict('llvmpipe', 'on'), { ok: true, software: true });
});

test('удачная проверка: браузер с флагами, повторный запуск без проверки', async () => {
  resetGpuState();
  const engine = fakeEngine();
  const plan = gpuPlan({ mode: 'auto', devices: WSL, env: {}, exists: hasWslLibs });
  let probes = 0;
  const probe = async () => {
    probes += 1;
    return 'ANGLE (Microsoft Corporation, D3D12 (NVIDIA GeForce GTX 1050), OpenGL ES 3.1)';
  };
  const first = await launchWithGpu(engine, BASE, { plan, probe });
  assert.deepEqual(first.opts.args, [...BASE, ...GPU_ARGS]);
  assert.equal(first.opts.env.GALLIUM_DRIVER, 'd3d12');
  assert.equal(first.closed, false);
  await launchWithGpu(engine, BASE, { plan, probe });
  assert.equal(probes, 1);
  assert.equal(engine.launches.length, 2);
  const info = gpuInfo();
  assert.equal(info.status, 'active');
  assert.match(info.renderer, /NVIDIA/);
  resetGpuState();
});

test('SwiftShader после флагов: откат на обычный запуск и запомненная причина', async () => {
  resetGpuState();
  const engine = fakeEngine();
  const plan = gpuPlan({ mode: 'auto', devices: WSL, env: {}, exists: hasWslLibs });
  let probes = 0;
  const probe = async () => {
    probes += 1;
    return 'ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero)), SwiftShader driver)';
  };
  const browser = await launchWithGpu(engine, BASE, { plan, probe });
  assert.equal(engine.launches.length, 2);
  assert.equal(engine.launches[0].closed, true);
  assert.deepEqual(browser.opts, { args: BASE });
  assert.equal(gpuInfo().status, 'fallback');
  assert.match(gpuInfo().reason, /SwiftShader/);
  /* Второй раз - сразу обычный запуск, без повторной пробы. */
  const again = await launchWithGpu(engine, BASE, { plan, probe });
  assert.deepEqual(again.opts, { args: BASE });
  assert.equal(probes, 1);
  resetGpuState();
});

test('нет WebGL или запуск упал - тоже откат', async () => {
  resetGpuState();
  const plan = gpuPlan({ mode: 'on', devices: NONE, env: {} });
  const engine = fakeEngine();
  await launchWithGpu(engine, BASE, { plan, probe: async () => null });
  assert.equal(gpuInfo().status, 'fallback');
  assert.match(gpuInfo().reason, /WebGL не создаётся/);

  resetGpuState();
  let calls = 0;
  const flaky = {
    async launch(opts) {
      calls += 1;
      if (opts.args.includes('--use-angle=gl-egl')) throw new Error('GPU process exited\nlog');
      return { opts };
    },
  };
  const browser = await launchWithGpu(flaky, BASE, { plan, probe: async () => 'x' });
  assert.equal(calls, 2);
  assert.deepEqual(browser.opts, { args: BASE });
  assert.equal(gpuInfo().reason, 'запуск с видеокартой упал: GPU process exited');
  resetGpuState();
});

test('видеокарта выключена: обычный запуск без проверки', async () => {
  resetGpuState();
  const engine = fakeEngine();
  const plan = gpuPlan({ mode: 'off', devices: WSL, env: {} });
  const browser = await launchWithGpu(engine, BASE, { plan, probe: async () => assert.fail('проба не нужна') });
  assert.deepEqual(browser.opts, { args: BASE });
  assert.equal(gpuInfo().status, 'off');
  resetGpuState();
});

test('профиль gpu: свой процесс браузера и своё имя кадра, обычный профиль не меняется', () => {
  assert.equal(browserCacheKey('chromium'), 'chromium');
  assert.equal(browserCacheKey('chromium', null, { gpu: true }), 'chromium|gpu');
  assert.equal(
    browserCacheKey('chromium', { 'a.local': '10.0.0.1' }, { gpu: true }),
    'chromium|gpu|--host-resolver-rules=MAP a.local 10.0.0.1',
  );
  assert.equal(normalizeProfile({}).gpu, false);
  assert.equal(normalizeProfile({ gpu: 1 }).gpu, true);
  assert.equal(profileKey({ viewport: '1600x1000' }), 'chromium_1600x1000');
  assert.equal(profileKey({ viewport: '1600x1000', gpu: true }), 'chromium_1600x1000_gpu');
});
