/**
 * Отзыв 2026-12-16 после вёрстки Astro-сайта на Vite dev-сервере: краткая запись шагов
 * browser_act, ложные staleAssets на dev-сервере, каденс кадров, отражённая картинка из Figma.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expandStep, parseSteps } from '../src/browser/batch.js';
import { assetFreshness, bustRoute, devServerSigns, hasModuleQuery, isVirtualModule, ownAssets } from '../src/browser/assets-check.js';
import { cadenceReport, pickFrame } from '../src/browser/frames.js';
import { normalizeRestTree, orientationOf } from '../src/figma/snapshot.js';
import { nodeCss } from '../src/figma/css.js';

test('шаги: screenshot, eval, goto, wait ключами — как обещает описание', () => {
  const steps = parseSteps([
    { action: 'press', value: 'Space' },
    { action: 'wait', duration: 200, screenshot: true },
    { screenshot: { name: 'после', inline: true } },
    { screenshot: 'кадр' },
    { eval: 'game.score' },
    { expect: 'document.title', label: 'заголовок' },
    { goto: 'http://site/' },
    { reload: true },
    { wait: 150 },
    { action: 'click', selector: '#go', eval: 'location.href' },
  ]);
  assert.deepEqual(
    steps.map((step) => step.action),
    ['press', 'wait', 'screenshot', 'screenshot', 'screenshot', 'eval', 'expect', 'goto', 'reload', 'wait', 'click', 'eval'],
  );
  assert.equal(steps[2].of, 1, 'кадр после паузы знает номер исходного шага');
  assert.equal(steps[3].name, 'после');
  assert.equal(steps[3].inline, true);
  assert.equal(steps[4].name, 'кадр');
  assert.equal(steps[6].label, 'заголовок');
  assert.equal(steps[9].duration, 150);
  assert.equal(steps[11].expression, 'location.href');
  /* Опечатка в остальных полях по-прежнему ошибка, а не молчание. */
  assert.throws(() => parseSteps([{ screenshot: { nmae: 'x' } }]), /Unrecognized key|nmae/);
  assert.throws(() => parseSteps([{ eval: 42 }]), /eval — строка/);
  assert.deepEqual(expandStep({ action: 'screenshot', name: 'a' }, 0), [{ action: 'screenshot', name: 'a' }]);
});

test('dev-сервер Vite и Astro распознаётся по адресам, HTML и заголовкам', () => {
  const astro = devServerSigns({
    urls: [
      'http://host.docker.internal:4321/@vite/client',
      'http://host.docker.internal:4321/src/styles/global.scss?astro&type=style&index=0&lang.scss',
      'http://host.docker.internal:4321/node_modules/astro/dist/runtime/client/dev-toolbar/entrypoint.js',
    ],
  });
  assert.equal(astro.kind, 'astro');
  assert.ok(astro.signs.includes('/@vite/client'));
  assert.equal(devServerSigns({ html: '<script type="module" src="/@vite/client"></script>' }).kind, 'vite');
  assert.equal(devServerSigns({ urls: ['http://x/src/main.ts?t=1734351234567'] }).kind, 'vite');
  assert.equal(devServerSigns({ urls: ['http://x/css/style.css?ver=6.4', 'http://x/js/app.js'], html: '<html></html>', headers: { server: 'nginx' } }), null);

  assert.ok(isVirtualModule('http://x/@id/astro:scripts/page.js'));
  assert.ok(isVirtualModule('http://x/@id/__x00__astro:toolbar'));
  assert.ok(!isVirtualModule('http://x/_astro/index.abc123.css'));
  assert.ok(hasModuleQuery('http://x/src/Logo.astro?astro&type=style&index=0&lang.css'));
  assert.ok(hasModuleQuery('http://x/node_modules/.vite/deps/swiper.js?v=1a2b3c4d'));
  assert.ok(!hasModuleQuery('http://x/wp-content/style.css?ver=5.2'));

  const entries = [
    { url: 'http://x/@vite/client', resourceType: 'script', status: 200 },
    { url: 'http://x/src/styles/global.scss?astro&type=style&lang.scss', resourceType: 'script', status: 200 },
    { url: 'http://x/css/site.css', resourceType: 'stylesheet', status: 200 },
  ];
  assert.deepEqual(ownAssets(entries, 'http://x/'), ['http://x/css/site.css'], 'модули dev-сервера не сверяются');
});

test('тело, меняющееся и по одному адресу, — не кэш сервера', async () => {
  let n = 0;
  const reply = (body) => ({ ok: () => true, body: async () => Buffer.from(body) });
  const request = {
    get: async (url) => {
      if (url.includes('/fixed.css')) return reply(url.includes('_lt=') ? 'new' : 'old');
      n += 1;
      return reply(`/* ${n} */`);
    },
  };
  const stale = await assetFreshness(request, ['http://x/fixed.css', 'http://x/live.js']);
  assert.deepEqual(
    stale.map((item) => item.url),
    ['http://x/fixed.css'],
  );
});

test('bustAssets не трогает виртуальные модули, адреса с query и модули dev-сервера', async () => {
  const page = { url: () => 'http://x/' };
  const call = async (buster, url, type = 'script') => {
    let sent = null;
    await buster.handler({ fallback: async (opts) => (sent = opts?.url || url) }, { resourceType: () => type, url: () => url });
    return sent;
  };
  const plain = bustRoute(page, 'http://x/');
  assert.match(await call(plain, 'http://x/js/app.js'), /_lt=/);
  /* Версия файла в адресе — тот самый случай nginx open_file_cache: параметр дописывается к ней. */
  assert.match(await call(plain, 'http://x/css/style.css?mtime=1', 'stylesheet'), /mtime=1&_lt=/);
  assert.equal(await call(plain, 'http://x/src/Logo.astro?astro&type=style&index=0&lang.css', 'stylesheet'), 'http://x/src/Logo.astro?astro&type=style&index=0&lang.css');
  assert.equal(await call(plain, 'http://x/@id/astro:scripts/page.js'), 'http://x/@id/astro:scripts/page.js');
  assert.equal(plain.hits(), 2);
  assert.equal(plain.skipped(), 2);

  const vite = bustRoute(page, 'http://x/');
  assert.equal(await call(vite, 'http://x/@vite/client'), 'http://x/@vite/client');
  /* После /@vite/client и обычный на вид модуль идёт как есть: это граф модулей dev-сервера. */
  assert.equal(await call(vite, 'http://x/src/main.ts'), 'http://x/src/main.ts');
  assert.equal(vite.hits(), 0);
  assert.equal(vite.devServer().kind, 'vite');

  const known = bustRoute(page, 'http://x/', { devServer: { kind: 'astro', signs: [] } });
  assert.equal(await call(known, 'http://x/src/components/Logo.astro'), 'http://x/src/components/Logo.astro');
});

test('каденс: сорванный шаг виден по отметкам, кадр выбирается по моменту', () => {
  const slow = cadenceReport([300, 2300, 3100, 3500], 200);
  assert.equal(slow.broken, true);
  assert.deepEqual(slow.gapsMs, [2000, 800, 400]);
  assert.equal(cadenceReport([10, 210, 412, 609], 200).broken, false);

  const frames = [{ at: 100 }, { at: 250 }, { at: 900 }];
  assert.equal(pickFrame(frames, 50), null);
  assert.equal(pickFrame(frames, 300).at, 250);
  assert.equal(pickFrame(frames, 2000).at, 900);
});

test('Figma: отражение — flip, а не поворот на 180°, и попадает в CSS', () => {
  assert.deepEqual(orientationOf([[-1, 0, 120], [0, 1, 0]]), { flip: 'x' });
  assert.deepEqual(orientationOf([[1, 0, 0], [0, -1, 40]]), { flip: 'y' });
  assert.deepEqual(orientationOf([[-1, 0, 0], [0, -1, 0]]), { rotation: 180 });
  assert.deepEqual(orientationOf([[0, -1, 24], [1, 0, 0]]), { rotation: 90 });
  assert.deepEqual(orientationOf(undefined), {});

  const nodes = normalizeRestTree({
    id: '1:1',
    type: 'FRAME',
    name: 'Hero',
    absoluteBoundingBox: { x: 0, y: 0, width: 400, height: 300 },
    relativeTransform: [[1, 0, 0], [0, 1, 0]],
    children: [
      {
        id: '1:2',
        type: 'VECTOR',
        name: 'Photo',
        absoluteBoundingBox: { x: 0, y: 0, width: 200, height: 100 },
        relativeTransform: [[-1, 0, 200], [0, 1, 0]],
        fills: [{ type: 'IMAGE', imageRef: 'abc', scaleMode: 'FILL', rotation: 90 }],
      },
    ],
  });
  assert.equal(nodes['1:2'].flip, 'x');
  assert.equal(nodes['1:2'].rotation, undefined, 'отражение не выдаётся за поворот на 180°');
  assert.equal(nodes['1:2'].fills[0].rotation, 90);
  /* Вектор уходит файлом (svg или картинкой) — CSS-трансформация нужна блоку, а не ему. */
  const css = Object.fromEntries(nodeCss({ ...nodes['1:2'], type: 'RECTANGLE' }));
  assert.equal(css.transform, 'scaleX(-1)');
});

/* Выгрузка картинки: sharp нужен настоящий, поэтому импорт — внутри теста. */
test('figma_export image: transform у отражённого узла, applyTransform отражает файл', async (t) => {
  let sharp;
  let exportImages;
  try {
    sharp = (await import('sharp')).default;
    ({ exportImages } = await import('../src/figma/export.js'));
  } catch (err) {
    t.skip(`sharp не загрузился: ${err.message.split('\n')[0]}`);
    return;
  }
  /* Левая половина красная, правая синяя: отражение видно по одному пикселю. */
  const left = await sharp({ create: { width: 50, height: 50, channels: 3, background: '#ff0000' } }).png().toBuffer();
  const source = await sharp({ create: { width: 100, height: 50, channels: 3, background: '#0000ff' } })
    .composite([{ input: left, left: 0, top: 0 }])
    .png()
    .toBuffer();

  const KEY = 'Hp643KdLLp21ZZe4xAS2fz';
  const frame = (withMatrix) => ({
    id: '1:1',
    type: 'FRAME',
    name: 'Hero',
    absoluteBoundingBox: { x: 0, y: 0, width: 100, height: 50 },
    ...(withMatrix ? { relativeTransform: [[1, 0, 0], [0, 1, 0]] } : {}),
    children: [
      {
        id: '1:2',
        type: 'VECTOR',
        name: 'Photo',
        absoluteBoundingBox: { x: 0, y: 0, width: 100, height: 50 },
        ...(withMatrix ? { relativeTransform: [[-1, 0, 100], [0, 1, 0]] } : {}),
        fills: [{ type: 'IMAGE', imageRef: 'img1', scaleMode: 'FILL' }],
      },
    ],
  });
  const client = (withMatrix) => {
    const calls = { geometry: 0 };
    return {
      calls,
      usable: async () => true,
      tier1Note: async () => null,
      fileMeta: async () => ({ file: { name: 'Макет', version: '100' } }),
      fileNodes: async (key, ids, opts = {}) => {
        if (opts.geometry) {
          calls.geometry += 1;
          return { nodes: Object.fromEntries(ids.map((id) => [id, { document: { id, relativeTransform: [[-1, 0, 100], [0, 1, 0]] } }])) };
        }
        return { name: 'Макет', version: '100', nodes: { '1:1': { document: frame(withMatrix) } } };
      },
      imageFills: async () => ({ meta: { images: { img1: 'https://figma/img1' } } }),
      download: async () => source,
    };
  };
  const pixel = async (file) => {
    const { data } = await sharp(file).raw().toBuffer({ resolveWithObject: true });
    return [data[0], data[1], data[2]];
  };

  for (const withMatrix of [true, false]) {
    const cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'figma-12-'));
    const api = client(withMatrix);
    const plain = await exportImages([`${KEY}:1:1`], { client: api, cacheDir, scales: [1] });
    const entry = plain.images[0];
    assert.equal(entry.transform.flip, 'x', `отражение помечено (${withMatrix ? 'по снимку' : 'запросом REST'})`);
    assert.equal(entry.transform.by, withMatrix ? 'snapshot' : 'rest');
    assert.equal(entry.transform.applied, false);
    assert.equal(entry.transform.css, 'scaleX(-1)');
    assert.match(plain.transformNote, /applyTransform/);
    assert.equal(api.calls.geometry, withMatrix ? 0 : 1, 'матрицы спрашиваются, только когда их нет в снимке');
    const [r0] = await pixel(entry.file.path);
    assert.ok(r0 > 200, 'без applyTransform файл как в исходнике: слева красный');

    const applied = await exportImages([`${KEY}:1:1`], { client: api, cacheDir, scales: [1], applyTransform: true });
    assert.equal(applied.images[0].transform.applied, true);
    const [r1, , b1] = await pixel(applied.images[0].file.path);
    assert.ok(b1 > 200 && r1 < 60, 'с applyTransform файл отражён: слева синий');
  }
});
