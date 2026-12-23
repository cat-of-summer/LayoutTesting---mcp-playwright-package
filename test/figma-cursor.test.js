/**
 * Отметки истории, отпечатки вида узла, попутное снятие и чистка кэша макетов.
 *
 * figma_history проверяется целиком, через MCP-клиент; Figma подменена на уровне fetch.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

process.env.FIGMA_TOKEN = 'test';
process.env.FIGMA_EDITOR = 'off';
process.env.FIGMA_SEAT = 'view';

const { DIRS } = await import('../src/constants.js');
DIRS.figma = await fs.mkdtemp(path.join(os.tmpdir(), 'figma-cursor-'));
DIRS.state = await fs.mkdtemp(path.join(os.tmpdir(), 'figma-state-'));
const { visualHashes } = await import('../src/figma/hash.js');
const { exportRender } = await import('../src/figma/export.js');
const { syncFigma } = await import('../src/figma/snapshot.js');
const { diffSnapshots, storedBefore } = await import('../src/figma/history.js');
const { pruneFigmaCache } = await import('../src/figma/prune.js');
const { paintNotes, wideCss } = await import('../src/figma/css.js');

const KEY = 'Hp643KdLLp21ZZe4xAS2fz';
const box = (x, y, width, height) => ({ x, y, width, height });
const frame = (id, title, extra = {}) => ({
  id,
  type: 'FRAME',
  name: 'Экран',
  absoluteBoundingBox: box(0, 0, 300, 200),
  children: [{ id: `${id}0`, type: 'TEXT', name: 'Заголовок', characters: title, style: { fontFamily: 'Inter', fontSize: 16 }, absoluteBoundingBox: box(10, 10, 100, 20) }],
  ...extra,
});

/* ── figma_history ─────────────────────────────────────────────────────────── */

const figma = { version: '1000001', title: 'Было', down: false, calls: [] };
const realFetch = globalThis.fetch;

async function connect(t) {
  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    if (url.hostname !== 'api.figma.com') return realFetch(input);
    const name = url.pathname.split('/').slice(4).join('/') || 'file';
    figma.calls.push(name);
    if (figma.down && name !== 'meta') return new Response('{"err":"нет связи"}', { status: 500 });
    const id = url.searchParams.get('ids');
    const body = {
      meta: { file: { name: 'Макет', version: figma.version } },
      versions: { versions: [{ id: figma.version, created_at: new Date().toISOString(), user: { handle: 'designer' } }], pagination: {} },
      comments: { comments: [] },
      nodes: { name: 'Макет', version: figma.version, nodes: { [id]: { document: frame('1:1', figma.title) } } },
    }[name];
    return Response.json(body ?? {}, { status: body ? 200 : 404 });
  };
  const { createServer } = await import('../src/server.js');
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
  const [a, b] = InMemoryTransport.createLinkedPair();
  await (await createServer()).connect(b);
  const client = new Client({ name: 'cursor-test', version: '1' });
  await client.connect(a);
  t.after(async () => {
    globalThis.fetch = realFetch;
    await client.close();
  });
  return async (args) => {
    figma.calls.length = 0;
    const res = await client.callTool({ name: 'figma_history', arguments: { figma: `${KEY}:1:1`, ...args } });
    assert.ok(!res.isError, res.content[0].text);
    return JSON.parse(res.content[0].text);
  };
}

/** Дизайнер сохранил новую версию; опись файла считается устаревшей. */
async function edit(version, title) {
  Object.assign(figma, { version, title });
  const file = path.join(DIRS.figma, KEY, 'meta.json');
  const meta = JSON.parse(await fs.readFile(file, 'utf8'));
  await fs.writeFile(file, JSON.stringify({ ...meta, checkedAt: '2020-01-01T00:00:00Z' }));
}

test('отметка: правки после неё, чтение её не двигает, у каждого имени своя', async (t) => {
  const history = await connect(t);

  const first = await history({ since: 'last', cursor: 'site' });
  assert.match(first.cursor.note, /ещё нет/);

  const marked = await history({ mark: true, cursor: 'site' });
  assert.ok(marked.cursor.marked);

  await edit('1000002', 'Стало');
  for (let i = 0; i < 2; i += 1) {
    const seen = await history({ since: 'last', cursor: 'site' });
    assert.deepEqual(seen.diff.changed.items?.[0]?.changes.text ?? seen.diff.changed[0].changes.text, { from: 'Было', to: 'Стало' });
    assert.equal(figma.calls.filter((name) => name === 'nodes').length, i ? 0 : 1, 'tier 1 - только на новое состояние узла');
  }
  assert.match((await history({ since: 'last', cursor: 'другой проект' })).cursor.note, /ещё нет/);

  const moved = await history({ since: 'last', mark: true, cursor: 'site' });
  assert.equal(moved.cursor.from, marked.cursor.marked);
  const after = await history({ since: 'last', cursor: 'site' });
  assert.ok(!(after.diff.changed.items ?? after.diff.changed).length, 'разобранные правки больше не показываются');

  figma.down = true;
  const offline = await history({ since: 'last', cursor: 'site', refresh: true });
  figma.down = false;
  assert.ok(offline.historyError);
  assert.ok(offline.diff);
});

/* ── Отпечатки и кэш ───────────────────────────────────────────────────────── */

test('отпечаток меняется от вида, а не от места на холсте; вектор без геометрии его не имеет', () => {
  const look = (doc, geometry) => visualHashes(doc, geometry)[doc.id];
  const base = frame('1:1', 'Текст');
  const moved = structuredClone(base);
  for (const node of [moved, moved.children[0]]) node.absoluteBoundingBox.x += 500;
  assert.equal(look(moved), look(base));

  const shifted = structuredClone(base);
  shifted.children[0].absoluteBoundingBox.x += 5;
  assert.notEqual(look(shifted), look(base));
  assert.notEqual(look(frame('1:1', 'Другой')), look(base));

  const icon = frame('1:1', 'Текст', { children: [{ id: '1:9', type: 'VECTOR', name: 'i', absoluteBoundingBox: box(0, 0, 9, 9) }] });
  assert.equal(look(icon), undefined);
  assert.notEqual(look(icon, { '1:9': 'a' }), look(icon, { '1:9': 'b' }));
});

test('рендер переживает новую версию файла, если узел прежний; устаревшие кадры снимаются пачкой', async () => {
  const sharp = (await import('sharp')).default;
  const png = await sharp({ create: { width: 300, height: 200, channels: 3, background: '#fff' } }).png().toBuffer();
  const cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'figma-looks-'));
  const state = { version: '2000001', title: 'Б', at: Date.now(), nodes: [], renders: 0 };
  const client = {
    usable: async () => true,
    tier1Note: async () => null,
    budget: async () => ({ tiers: { 1: { perMonth: 20 } } }),
    fileMeta: async () => ({ file: { version: state.version } }),
    fileNodes: async (key, ids) => {
      state.nodes.push(ids);
      return { version: state.version, nodes: Object.fromEntries(ids.map((id) => [id, { document: frame(id, id === '2:2' ? state.title : 'А') }])) };
    },
    images: async (key, ids) => {
      state.renders += 1;
      return { images: Object.fromEntries(ids.map((id) => [id, 'x'])) };
    },
    download: async () => png,
  };
  const now = () => state.at;
  const refs = [`${KEY}:1:1`, `${KEY}:2:2`];
  await syncFigma(refs, { client, cacheDir, now });
  await exportRender(refs, { client, cacheDir, scale: 1 });
  assert.equal(state.renders, 1);

  Object.assign(state, { version: '2000002', title: 'Б2', at: state.at + 60 * 60 * 1000 });
  await syncFigma([refs[0]], { client, cacheDir, now });
  assert.deepEqual(state.nodes.at(-1), ['1:1', '2:2'], 'второй кадр снят тем же запросом');
  await syncFigma([refs[1]], { client, cacheDir, now });
  assert.equal(state.nodes.length, 2);

  await exportRender([refs[0]], { client, cacheDir, scale: 1 });
  assert.equal(state.renders, 1, 'узел не менялся - рендер из кэша');
  await exportRender([refs[1]], { client, cacheDir, scale: 1 });
  assert.equal(state.renders, 2, 'узел изменился - рендер новый');

  const stored = await storedBefore(KEY, '2:20', state.at - 1, { cacheDir });
  assert.equal(stored.nodes['2:20'].text.chars, 'Б', 'прошлый снимок годится как точка отсчёта');
});

test('поля, которых прежний снимок не знал, за правку не считаются', () => {
  const snap = (paint) => ({ nodes: { '1:1': { id: '1:1', name: 'n', fills: [paint] } } });
  const color = { r: 255, g: 0, b: 0, a: 1 };
  const p3 = (r) => ({ space: 'DISPLAY_P3', r, g: 0, b: 0 });
  const changed = (a, b) => diffSnapshots(snap(a), snap(b), '1:1').changed.length;
  assert.equal(changed({ kind: 'solid', color }, { kind: 'solid', color, source: p3(1) }), 0);
  assert.equal(changed({ kind: 'solid', color, source: p3(0.9) }, { kind: 'solid', color, source: p3(1) }), 1);
});

test('чистка: старые версии уходят, текущая, исходники и отметки остаются', async () => {
  const cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'figma-prune-'));
  const root = path.join(cacheDir, KEY);
  const old = new Date('2026-01-01');
  const put = async (name, date = old) => {
    const file = path.join(root, name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, 'данные');
    await fs.utimes(file, date, date);
  };
  const keep = ['3000003/1-1.json', '3000002/2-2.json', 'images/abc', 'marks/x/1-1.json', 'comments.json'];
  const gone = ['3000001/1-1.json', 'v3000000/1-1.json', 'local-2026-01-01-10-00/1-1.json', '3000002/renders/2-2@1x.png', 'renders/1-1-old@1x.png'];
  for (const name of [...keep, ...gone]) await put(name);
  await put('3000004/1-1.json', new Date());
  await put('renders/1-1-new@1x.png', new Date());
  await fs.writeFile(path.join(root, 'meta.json'), JSON.stringify({ version: '3000003', roots: { '1:1': { file: '3000003/1-1.json' }, '2:2': { file: '3000002/2-2.json' } } }));
  await fs.mkdir(path.join(cacheDir, 'без описи', '1000000'), { recursive: true });

  assert.equal((await pruneFigmaCache({ cacheDir, days: 0 })).bytes, 0);
  await pruneFigmaCache({ cacheDir, days: 30 });
  const there = (name) => fs.access(path.join(root, name)).then(() => true, () => false);
  for (const name of [...keep, '3000004/1-1.json', 'renders/1-1-new@1x.png']) assert.ok(await there(name), `${name} должен остаться`);
  for (const name of gone) assert.ok(!(await there(name)), `${name} должен уйти`);
});

test('цвет шире sRGB и поворот в 3D названы в заметках узла', () => {
  assert.equal(wideCss({ space: 'DISPLAY_P3', r: 1, g: 0.25, b: 0 }, 0.5), 'color(display-p3 1 0.25 0 / 0.5)');
  assert.equal(wideCss({ space: 'SRGB', r: 1, g: 0, b: 0 }), null);
  const notes = paintNotes({
    fills: [{ kind: 'solid', color: { r: 255, g: 64, b: 0, a: 1 }, source: { space: 'OKLCH', l: 0.7, c: 0.2, h: 40 } }],
    transform3d: { type: 'FIXED_ORDER', translateZ: 40, rotateX: 0, rotateY: 30, rotateZ: 0 },
  });
  assert.match(notes[0], /#ff4000 - oklch\(0\.7 0\.2 40\)/);
  assert.match(notes[1], /translateZ\(40px\) rotateY\(30deg\)/);
});
