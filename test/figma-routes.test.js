/**
 * Карта страниц (адрес -> кадры по ширинам) и копии кадров на других страницах файла.
 *
 * Отзыв агента, верставшего отделения: "сам ищу, что /branches/... - это 5:2753 и 5:4505" и
 * "в файле три копии почти всех кадров: Design, Описание, Описание 2 - стенд не говорит, какая
 * основная". Данные синтетические: кэш снимков в каталоге теста, редактор - подделка с тем же
 * интерфейсом usable/script, что у editorChannel.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  expandRefs,
  findRoute,
  frameForPage,
  isPageAddress,
  parseRoute,
  pickFrame,
  readRoutes,
  routeScore,
  saveRoute,
} from '../src/figma/routes.js';
import { compareCopies, copiesInHits, copiesInIndex, copiesNote, copyDiff, copyName, FIND_COPIES, guessMain } from '../src/figma/duplicates.js';
import { MODEL } from '../src/figma/snapshot.js';
import { buildExpression } from '../src/figma/scripts.js';

const KEY = 'aBcDeFgHiJkLmNoPqRsT12';
const OTHER = 'zYxWvUtSrQpOnMlKjIhG98';

const tmp = () => fs.mkdtemp(path.join(os.tmpdir(), 'lt-routes-'));

test('route: путь, шаблон и полный адрес; ссылка Figma и слово - ошибка', () => {
  assert.deepEqual(parseRoute('/branches/*'), { route: '/branches/*', origin: null });
  assert.deepEqual(parseRoute('/about/'), { route: '/about', origin: null });
  assert.deepEqual(parseRoute('http://host.docker.internal:3000/branches/*?x=1'), {
    route: '/branches/*',
    origin: 'http://host.docker.internal:3000',
  });
  assert.throws(() => parseRoute('https://www.figma.com/design/abc/x'), /не ссылка на Figma/);
  assert.throws(() => parseRoute('branches'), /путь страницы от корня/);
  assert.equal(isPageAddress('/x'), true);
  assert.equal(isPageAddress('http://localhost:8080/'), true);
  assert.equal(isPageAddress('https://figma.com/design/abc'), false);
  assert.equal(isPageAddress('mobile'), false);
});

test('точный путь сильнее шаблона, длинный шаблон сильнее короткого', () => {
  assert.ok(routeScore('/branches/msk', '/branches/msk/') > routeScore('/branches/*', '/branches/msk'));
  assert.ok(routeScore('/branches/*', '/branches/msk') > routeScore('/*', '/branches/msk'));
  assert.equal(routeScore('/branches/*', '/news/1'), -1);
  /* Шаблон с хвостом подходит и самому списку. */
  assert.ok(routeScore('/branches/*', '/branches') >= 0);
  assert.equal(routeScore('/about', '/about/team'), -1);
});

test('карта: запись, замена, поиск по адресу, выбор кадра по ширине и роли, удаление', async () => {
  const cacheDir = await tmp();
  const frames = [
    { id: '5:4505', width: 375, name: 'Отделения mobile' },
    { id: '5:2753', width: 1440, name: 'Отделения' },
  ];
  const { saved } = await saveRoute(KEY, '/branches/*', frames, { cacheDir });
  assert.deepEqual(
    saved.frames.map((frame) => [frame.ref, frame.role, frame.width]),
    [
      [`${KEY}:5:2753`, 'desktop', 1440],
      [`${KEY}:5:4505`, 'mobile', 375],
    ],
  );
  /* Повторная запись того же пути заменяет, а не дописывает. */
  await saveRoute(KEY, '/branches/*', frames, { cacheDir });
  await saveRoute(KEY, '/', [{ id: '1:1', width: 1440 }], { cacheDir });
  assert.equal((await readRoutes(KEY, { cacheDir })).length, 2);

  const entry = await findRoute('http://host.docker.internal:3000/branches/moscow-1?tab=map', { cacheDir });
  assert.equal(entry.route, '/branches/*');
  assert.equal(entry.fileKey, KEY);
  assert.equal(pickFrame(entry, { width: 390 }).frame.ref, `${KEY}:5:4505`);
  assert.equal(pickFrame(entry, {}).frame.ref, `${KEY}:5:2753`, 'без ширины и роли - самый широкий кадр');
  assert.equal(pickFrame(entry, { role: 'mobile' }).frame.ref, `${KEY}:5:4505`);
  assert.throws(() => pickFrame(entry, { role: 'tablet' }), /нет кадра tablet/);

  const viaSession = await frameForPage({ url: 'http://h:3000/branches/2', width: 375, cacheDir });
  assert.equal(viaSession.figma, `${KEY}:5:4505`);
  assert.equal(viaSession.route.route, '/branches/*');
  assert.deepEqual(viaSession.route.others.map((frame) => frame.role), ['desktop']);
  const byRole = await frameForPage({ figma: 'desktop', url: 'http://h:3000/branches/2', cacheDir });
  assert.equal(byRole.figma, `${KEY}:5:2753`);
  const byAddress = await frameForPage({ figma: '/branches/2', width: 1440, cacheDir });
  assert.equal(byAddress.figma, `${KEY}:5:2753`);
  /* Ссылка на узел идёт как есть, карту не трогает. */
  assert.deepEqual(await frameForPage({ figma: `${KEY}:9:9`, url: '/nowhere', cacheDir }), { figma: `${KEY}:9:9`, route: null });
  await assert.rejects(frameForPage({ url: 'http://h/news', cacheDir }), /в карте страниц нет записи.*figma_sync/);
  await assert.rejects(frameForPage({ figma: 'wide', url: 'http://h/branches/1', cacheDir }), /роль кадра/);

  const expanded = await expandRefs(['http://h/branches/1', `${KEY}:7:7`], { cacheDir });
  assert.deepEqual(expanded.refs, [`${KEY}:5:2753`, `${KEY}:5:4505`, `${KEY}:7:7`]);
  assert.deepEqual(expanded.routes, ['/branches/*']);

  const { removed } = await saveRoute(KEY, '/branches/*', [], { cacheDir });
  assert.equal(removed, '/branches/*');
  assert.equal(await findRoute('/branches/1', { cacheDir }), null);
});

test('карта: одинаковый путь у двух файлов - решает origin, без него ошибка', async () => {
  const cacheDir = await tmp();
  await saveRoute(KEY, 'http://host.docker.internal:3000/', [{ id: '1:1', width: 1440 }], { cacheDir });
  await saveRoute(OTHER, 'http://host.docker.internal:5173/', [{ id: '2:2', width: 1440 }], { cacheDir });
  assert.equal((await findRoute('http://host.docker.internal:5173/', { cacheDir })).fileKey, OTHER);
  await saveRoute(OTHER, '/about', [{ id: '3:3', width: 1440 }], { cacheDir });
  await saveRoute(KEY, '/about', [{ id: '4:4', width: 1440 }], { cacheDir });
  await assert.rejects(findRoute('/about', { cacheDir }), /разных файлов/);
  assert.equal((await findRoute('/about', { fileKey: KEY, cacheDir })).frames[0].ref, `${KEY}:4:4`);
});

test('карта: параллельные записи не теряют друг друга', async () => {
  const cacheDir = await tmp();
  await Promise.all(Array.from({ length: 8 }, (_, i) => saveRoute(KEY, `/p${i}`, [{ id: `${i}:1`, width: 1440 }], { cacheDir })));
  assert.equal((await readRoutes(KEY, { cacheDir })).length, 8);
});

/* --- копии --- */

test('имя копии: хвост copy и (копия) снимается, номер кадра остаётся', () => {
  assert.equal(copyName('Footer copy 2'), 'footer');
  assert.equal(copyName('Главная (копия)'), 'главная');
  assert.equal(copyName('Отделения'), 'отделения');
  assert.notEqual(copyName('Mobile 1'), copyName('Mobile'));
});

const INDEX = {
  '5:2753': { name: 'Отделения', page: 'Design', w: 1440, h: 3200 },
  '588:10': { name: 'Отделения', page: 'Описание', w: 1440, h: 3300 },
  '700:10': { name: 'Отделения', page: 'Описание 2', w: 1440, h: 3200 },
  '5:4505': { name: 'Отделения', page: 'Design', w: 375, h: 6000 },
  '5:9': { name: 'Каталог', page: 'Design', w: 1440, h: 2000 },
  '5:10': { name: 'Каталог', page: 'Design', w: 1440, h: 2100 },
};

test('пометка о копиях по индексу: та же ширина на другой странице; одноимённые на одной странице - не копии', async () => {
  assert.deepEqual(
    copiesInIndex(INDEX, '5:2753', KEY).map((copy) => copy.page),
    ['Описание', 'Описание 2'],
  );
  assert.deepEqual(copiesInIndex(INDEX, '5:9', KEY), [], 'два «Каталога» на одной странице - состояния, а не копии');
  const cacheDir = await tmp();
  await fs.mkdir(path.join(cacheDir, KEY), { recursive: true });
  await fs.writeFile(path.join(cacheDir, KEY, 'meta.json'), JSON.stringify({ fileKey: KEY, frames: INDEX }));
  const note = await copiesNote(KEY, ['5:2753', '5:9'], { cacheDir });
  assert.equal(note.copies.length, 1);
  assert.equal(note.copies[0].frame, `${KEY}:5:2753`);
  assert.match(note.copiesNote, /copies: true/);
});

test('figma_find: одно совпадение в копиях кадра на разных страницах сводится в группу', () => {
  const hits = [
    { id: '5:100', type: 'TEXT', page: 'Design', frame: { id: '5:2753', name: 'Отделения' } },
    { id: '588:100', type: 'TEXT', page: 'Описание', frame: { id: '588:10', name: 'Отделения' } },
    { id: '5:200', type: 'TEXT', page: 'Design', frame: { id: '5:9', name: 'Каталог' } },
  ];
  assert.deepEqual(copiesInHits(hits), [{ frame: 'Отделения', pages: ['Design', 'Описание'], frames: ['5:2753', '588:10'] }]);
});

test('основная копия: Dev Mode и служебная страница перевешивают порядок', () => {
  const main = guessMain([
    { ref: 'k:1', name: 'A', page: 'Описание', pageIndex: 0 },
    { ref: 'k:2', name: 'A', page: 'Design', pageIndex: 1, dev: 'READY_FOR_DEV' },
    { ref: 'k:3', name: 'A copy', page: 'Описание 2', pageIndex: 2 },
  ]);
  assert.equal(main.ref, 'k:2');
  assert.equal(main.confident, true);
  assert.ok(main.why.some((why) => /Dev Mode/.test(why)));
  const unsure = guessMain([
    { ref: 'k:1', name: 'A', page: 'Page 1', pageIndex: 0 },
    { ref: 'k:2', name: 'A', page: 'Page 2', pageIndex: 1 },
  ]);
  assert.equal(unsure.ref, 'k:1');
  assert.equal(unsure.confident, false);
});

/* Снимок кадра «Отделения»: заголовок, примечание, машинка. Копии отличаются текстом, краской и составом. */
const node = (id, parent, type, name, extra = {}) => ({ id, parent, type, name, ...extra });
function snapshotOf(root, { note = 'Примечание: работаем без выходных', car = '#ffcc00', extra = false, h = 3200 } = {}) {
  const nodes = {
    [root]: node(root, null, 'FRAME', 'Отделения', { box: { x: 0, y: 0, w: 1440, h }, children: [`${root}t`, `${root}n`, `${root}c`, ...(extra ? [`${root}x`] : [])] }),
    [`${root}t`]: node(`${root}t`, root, 'TEXT', 'Title', { box: { x: 0, y: 0, w: 400, h: 40 }, text: { chars: 'Отделения банка' } }),
    [`${root}n`]: node(`${root}n`, root, 'TEXT', 'Note', { box: { x: 0, y: 60, w: 400, h: 40 }, text: { chars: note } }),
    [`${root}c`]: node(`${root}c`, root, 'RECTANGLE', 'Car', { box: { x: 0, y: 120, w: 200, h: 100 }, fills: [{ kind: 'solid', color: { ...hexRgb(car), a: 1 } }] }),
  };
  if (extra) nodes[`${root}x`] = node(`${root}x`, root, 'TEXT', 'Пояснение', { box: { x: 0, y: 300, w: 400, h: 40 }, text: { chars: 'Тут машинка едет' } });
  return { fileKey: KEY, root, version: 'v1', channel: 'editor', fetchedAt: '2026-12-15T10:00:00.000Z', nodes };
}
function hexRgb(hex) {
  return { r: parseInt(hex.slice(1, 3), 16), g: parseInt(hex.slice(3, 5), 16), b: parseInt(hex.slice(5, 7), 16) };
}

test('разница копий: текст примечания, краска машинки, лишний узел; одинаковые - same', () => {
  const a = snapshotOf('1:1');
  const b = snapshotOf('2:1', { note: 'Примечание: суббота до 15:00', car: '#ff0000', extra: true, h: 3300 });
  const diff = copyDiff(a, '1:1', b, '2:1');
  assert.equal(diff.differs.texts, 1);
  assert.match(diff.texts[0].to, /суббота/);
  assert.equal(diff.differs.paint, 1);
  assert.equal(diff.paint[0].prop, 'fills');
  assert.deepEqual(diff.onlyInCopy, ['/Пояснение']);
  assert.equal(diff.differs.sizes, 1);
  assert.deepEqual(copyDiff(a, '1:1', snapshotOf('3:1'), '3:1'), { same: true });
});

async function writeCache(cacheDir, snapshots, frames = {}) {
  const roots = {};
  for (const snap of snapshots) {
    const rel = `v1/${snap.root.replace(/:/g, '-')}.json`;
    await fs.mkdir(path.join(cacheDir, KEY, 'v1'), { recursive: true });
    await fs.writeFile(path.join(cacheDir, KEY, rel), JSON.stringify(snap));
    roots[snap.root] = { version: 'v1', model: MODEL, file: rel, fetchedAt: snap.fetchedAt, channel: 'editor' };
  }
  await fs.writeFile(path.join(cacheDir, KEY, 'meta.json'), JSON.stringify({ fileKey: KEY, version: 'v1', checkedAt: new Date().toISOString(), roots, frames }));
}

test('figma_variants copies: редактор находит копии, тёзка с чужими текстами отделён, основная - по признакам', async () => {
  const cacheDir = await tmp();
  const original = snapshotOf('5:2753');
  const copy = snapshotOf('588:10', { note: 'Примечание: суббота до 15:00', extra: true });
  const same = snapshotOf('700:10');
  await writeCache(cacheDir, [original, copy, same]);
  await saveRoute(KEY, '/branches/*', [{ id: '5:2753', width: 1440 }], { cacheDir });
  const scripts = [];
  const editor = {
    usable: async () => true,
    script: async (fileKey, expression) => {
      scripts.push(expression);
      return {
        result: {
          page: 'Design',
          pageIndex: 0,
          dev: null,
          candidates: [
            { id: '588:10', name: 'Отделения', page: 'Описание 2', pageIndex: 2, w: 1440, h: 3200, similarity: 0.67, dev: null },
            { id: '700:10', name: 'Отделения', page: 'Описание', pageIndex: 1, w: 1440, h: 3200, similarity: 1, dev: null },
            { id: '900:1', name: 'Отделения', page: 'Архив', pageIndex: 3, w: 375, h: 900, similarity: 0.1, dev: null },
          ],
        },
      };
    },
  };
  const out = await compareCopies({ fileKey: KEY, nodeId: '5:2753', snapshot: original }, { editor, buildExpression, cacheDir });
  assert.equal(scripts.length, 1);
  assert.match(scripts[0], /findAllWithCriteria/);
  assert.equal(out.mode, 'copies');
  assert.deepEqual(out.copies.map((item) => item.ref), [`${KEY}:588:10`, `${KEY}:700:10`]);
  assert.equal(out.copies[0].differs.texts, 1);
  assert.deepEqual(out.copies[0].onlyInCopy, ['/Пояснение']);
  assert.equal(out.copies[1].same, true);
  assert.deepEqual(out.namesakes.map((item) => item.ref), [`${KEY}:900:1`]);
  /* Запрошенный кадр записан в карте страниц и лежит на первой странице, копии - на служебных. */
  assert.equal(out.main.ref, `${KEY}:5:2753`);
  assert.ok(out.main.why.some((why) => /карте страниц/.test(why)));
  assert.match(out.note, /Дат изменения/);
});

test('figma_variants copies без редактора: кандидаты из индекса, неснятое - в notSynced, REST не тратится', async () => {
  const cacheDir = await tmp();
  const original = snapshotOf('5:2753');
  await writeCache(cacheDir, [original], INDEX);
  const out = await compareCopies({ fileKey: KEY, nodeId: '5:2753', snapshot: original }, { editor: { usable: async () => false }, cacheDir });
  assert.match(out.source, /индекс/);
  assert.deepEqual(out.copies.map((item) => item.page), ['Описание', 'Описание 2']);
  assert.deepEqual(out.notSynced, [`${KEY}:588:10`, `${KEY}:700:10`]);
  assert.equal(out.main.ref, `${KEY}:5:2753`, 'страница Design не служебная, копии - на «Описании»');
});

test('скрипт поиска копий проходит проверку figma_script: только чтение', () => {
  assert.doesNotThrow(() => buildExpression({ code: FIND_COPIES, nodeId: '5:2753' }));
});

/* Скрипт поиска копий в браузере под прокси figma_script: замороженные узлы, как в редакторе. */
const browserTests = process.env.LT_BROWSER_TESTS === '1';

test('скрипт поиска копий: страницы, тексты, тёзка и Dev Mode под прокси только для чтения', { skip: browserTests ? false : 'нужен LT_BROWSER_TESTS=1' }, async () => {
  const { chromium } = await import('playwright');
  const browser = await chromium.launch({ args: ['--no-sandbox'] });
  try {
    const page = await browser.newPage();
    await page.evaluate(() => {
      class Node {
        constructor(id, name, type, { w = 1440, h = 900, text = '', dev = null, kids = [] } = {}) {
          Object.assign(this, { _id: id, _name: name, _type: type, _w: w, _h: h, _text: text, _dev: dev, _kids: kids, parent: null });
          for (const kid of kids) kid.parent = this;
        }
        get id() { return this._id; }
        get name() { return this._name; }
        get type() { return this._type; }
        get width() { return this._w; }
        get height() { return this._h; }
        get characters() { return this._text; }
        get devStatus() { return this._dev ? { type: this._dev } : null; }
        get children() { return Object.freeze([...this._kids]); }
        findAllWithCriteria({ types }) {
          const out = [];
          const walk = (n) => { for (const k of n._kids) { if (types.includes(k._type)) out.push(k); walk(k); } };
          walk(this);
          return Object.freeze(out);
        }
      }
      const texts = (prefix, list) => list.map((t, i) => new Node(`${prefix}:${i + 10}`, 'T', 'TEXT', { text: t }));
      const frame = (id, name, list, extra = {}) => new Node(id, name, 'FRAME', { ...extra, kids: texts(id.split(':')[0], list) });
      const design = new Node('0:1', 'Design', 'PAGE', { kids: [frame('5:1', 'Отделения', ['Отделения банка', 'Примечание', 'Машинка'], { dev: 'READY_FOR_DEV' })] });
      const notes = new Node('0:2', 'Описание', 'PAGE', {
        kids: [frame('6:1', 'Отделения copy', ['Отделения банка', 'Примечание', 'Машинка', 'Пояснение']), frame('6:2', 'Отделения', ['Совсем другое'], { w: 375 })],
      });
      const all = [design, notes];
      const nodes = {};
      const index = (n) => { nodes[n._id] = n; n._kids.forEach(index); };
      all.forEach(index);
      Object.values(nodes).forEach((n) => Object.freeze(n));
      window.figma = Object.freeze({
        root: Object.freeze({ children: Object.freeze(all) }),
        loadAllPagesAsync: async () => {},
        getNodeByIdAsync: async (id) => nodes[id] ?? null,
        on: () => {},
        off: () => {},
      });
    });
    const res = JSON.parse(await page.evaluate(buildExpression({ code: FIND_COPIES, nodeId: '5:1' })));
    assert.equal(res.error, undefined, res.error);
    assert.equal(res.result.page, 'Design');
    assert.equal(res.result.dev, 'READY_FOR_DEV');
    const byId = Object.fromEntries(res.result.candidates.map((c) => [c.id, c]));
    assert.equal(byId['6:1'].page, 'Описание');
    assert.equal(byId['6:1'].similarity, 0.75);
    assert.equal(byId['6:2'].similarity, 0);
    assert.equal(byId['6:2'].w, 375);
  } finally {
    await browser.close();
  }
});
