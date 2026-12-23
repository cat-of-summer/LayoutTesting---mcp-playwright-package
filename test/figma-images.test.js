/**
 * Выгрузка картинок: исходник байт в байт (original) и кадр как в макете (placed).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { cropImageFill, cropWindow, exportImages, exportOriginals, placementCss } from '../src/figma/export.js';

const KEY = 'Hp643KdLLp21ZZe4xAS2fz';
const fill = (color, width, height) => sharp({ create: { width, height, channels: 3, background: color } });

/** Левая половина красная, правая синяя. */
const halves = async (width = 100, height = 50) =>
  fill('#0000ff', width, height)
    .composite([{ input: await fill('#ff0000', width / 2, height).png().toBuffer(), left: 0, top: 0 }])
    .png()
    .toBuffer();

const pixel = async (input, x, y) => {
  const { data, info } = await sharp(input).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  return [...data.subarray((y * info.width + x) * 4, (y * info.width + x) * 4 + 4)];
};
const isRed = ([r, , b, a]) => r > 200 && b < 60 && a === 255;
const isBlue = ([r, , b, a]) => b > 200 && r < 60 && a === 255;

function design(source, nodes) {
  const calls = { images: 0, fills: 0 };
  const box = { x: 0, y: 0, width: 400, height: 400 };
  const children = nodes.map((node, i) => ({
    id: `1:${i + 2}`,
    type: 'RECTANGLE',
    name: 'Photo',
    absoluteBoundingBox: { x: 0, y: 0, width: 100, height: 50 },
    relativeTransform: [[1, 0, 0], [0, 1, 0]],
    ...node,
  }));
  return {
    calls,
    client: {
      usable: async () => true,
      tier1Note: async () => null,
      fileMeta: async () => ({ file: { name: 'Макет', version: '1' } }),
      fileNodes: async () => ({
        name: 'Макет',
        version: '1',
        nodes: { '1:1': { document: { id: '1:1', type: 'FRAME', name: 'Hero', absoluteBoundingBox: box, relativeTransform: [[1, 0, 0], [0, 1, 0]], children } } },
      }),
      images: async (key, ids) => {
        calls.images += 1;
        return { images: Object.fromEntries(ids.map((id) => [id, 'render'])) };
      },
      imageFills: async () => {
        calls.fills += 1;
        return { meta: { images: { img1: 'source' } } };
      },
      download: async (url) => (url === 'render' ? fill('#00ff00', 100, 50).png().toBuffer() : source),
    },
  };
}
const image = (extra = {}) => ({ type: 'IMAGE', imageRef: 'img1', scaleMode: 'FILL', ...extra });
const cache = () => fs.mkdtemp(path.join(os.tmpdir(), 'figma-images-'));

test('окно кадрирования за краем картинки не прижимается к краю', async () => {
  const transform = [[2, 0, -0.5], [0, 1, 0]];
  assert.deepEqual(cropWindow(transform, 100, 50), { left: -50, top: 0, width: 200, height: 50 });
  /* Картинка занимает среднюю половину рамки: по краям пусто, граница цветов ровно в середине. */
  const out = await cropImageFill(await halves(), { w: 200, h: 50 }, { kind: 'image', scaleMode: 'CROP', transform }, 1);
  assert.equal((await pixel(out, 20, 25))[3], 0);
  assert.ok(isRed(await pixel(out, 80, 25)));
  assert.ok(isBlue(await pixel(out, 120, 25)));
  assert.equal((await pixel(out, 180, 25))[3], 0);
});

test('погрешность в один пиксель окном за краем не считается', () => {
  assert.deepEqual(cropWindow([[1.0004, 0, 0], [0, 1, -0.0004]], 1500, 1500), { left: 0, top: 0, width: 1500, height: 1500 });
});

test('EXIF-поворот применяется до кадрирования', async () => {
  /* Лежачий снимок 100x50 с пометкой "повернуть на 90": показывается стоячим, красным вверх. */
  const source = await sharp(await halves()).jpeg({ quality: 100 }).withMetadata({ orientation: 6 }).toBuffer();
  const out = await cropImageFill(source, { w: 50, h: 100 }, { kind: 'image', scaleMode: 'FILL' }, 1);
  assert.ok(isRed(await pixel(out, 25, 15)));
  assert.ok(isBlue(await pixel(out, 25, 85)));
});

test('original: файл байт в байт, одна картинка - один файл со всеми местами', async () => {
  const source = await sharp(await halves()).jpeg().toBuffer();
  const { client, calls } = design(source, [
    { fills: [image()] },
    { name: 'Crop', fills: [image({ scaleMode: 'STRETCH', imageTransform: [[0.5, 0, 0.5], [0, 1, 0]] })] },
  ]);
  const out = await exportOriginals([`${KEY}:1:1`], { client, cacheDir: await cache() });
  assert.equal(out.originals.length, 1);
  const [entry] = out.originals;
  assert.ok((await fs.readFile(entry.file.path)).equals(source));
  assert.match(entry.file.path, /\.jpg$/);
  assert.equal(entry.size, '100x50');
  assert.deepEqual(entry.uses.map((use) => use.ref), [`${KEY}:1:2`, `${KEY}:1:3`]);
  assert.match(entry.uses[0].css.image, /object-fit:cover/);
  assert.match(entry.uses[1].css.image, /width:200%;height:100%;left:-100%;top:0%/);
  assert.equal(calls.fills, 1);
  assert.equal(calls.images, 0);
});

test('css исходника: плитка с масштабом, поворот не выражается', () => {
  const box = { w: 100, h: 50 };
  assert.match(placementCss({ scaleMode: 'TILE', scalingFactor: 0.5 }, box, 40, 20).wrapper, /background-size:20px 10px/);
  assert.equal(placementCss({ scaleMode: 'CROP', transform: [[0, 1, 0], [-1, 0, 1]] }, box, 40, 20), null);
});

test('placed: мелкий исходник не растягивается, явный масштаб - растягивает и говорит об этом', async () => {
  const { client } = design(await halves(150, 75), [{ fills: [image()] }]);
  const cacheDir = await cache();
  const auto = await exportImages([`${KEY}:1:1`], { client, cacheDir });
  assert.deepEqual(auto.images.map((item) => item.size), ['100x50', '150x75']);
  assert.match(auto.images[1].note, /ограничен исходником/);
  const forced = await exportImages([`${KEY}:1:1`], { client, cacheDir, scales: [3], upscale: true });
  assert.equal(forced.images[0].size, '300x150');
  assert.match(forced.images[0].note, /растянут/);
});

test('placed: поворот кадра рисует Figma, скругление лимита REST не тратит', async () => {
  const { client, calls } = design(await halves(), [
    { name: 'Turned', fills: [image({ scaleMode: 'STRETCH', imageTransform: [[0, 1, 0], [-1, 0, 1]] })] },
    { name: 'Round', cornerRadius: 12, fills: [image()] },
  ]);
  const out = await exportImages([`${KEY}:1:1`], { client, cacheDir: await cache(), scales: [1] });
  const turned = out.images.find((item) => item.refs.includes(`${KEY}:1:2`));
  assert.equal(turned.by, 'render');
  assert.equal(calls.images, 1, 'один запрос рендера - только за повёрнутый кадр');
  const round = out.images.find((item) => item.refs.includes(`${KEY}:1:3`));
  assert.equal(round.by, 'crop');
  assert.match(round.note, /скругление/);
});

test('placed: маска соседним слоем названа вместе с узлом для рендера', async () => {
  const { client } = design(await halves(), [{ name: 'Mask', isMask: true, fills: [] }, { fills: [image()] }]);
  const out = await exportImages([`${KEY}:1:1`], { client, cacheDir: await cache(), scales: [1] });
  assert.match(out.images[0].note, /маска 1:2.*kind: "render" по Hp643KdLLp21ZZe4xAS2fz:1:1/);
});
