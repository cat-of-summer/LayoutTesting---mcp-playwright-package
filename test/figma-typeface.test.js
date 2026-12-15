/**
 * figma_compare mode: "typeface" - начертание текстового узла против элемента страницы.
 *
 * Разбор файлов шрифта, выбор @font-face, геометрия чернил и вывод проверяются без браузера.
 * Сквозная часть (LT_BROWSER_TESTS=1): поддельный редактор Figma в chromium отдаёт "рендер узла" -
 * настоящий рендер DejaVu Sans Bold с прозрачным фоном в 2x, страница рисует тот же текст
 * разными способами подключения шрифта: правильный файл, синтетический bold поверх обычного,
 * @font-face без font-weight на жирном файле.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import zlib from 'node:zlib';
import {
  fontFileInfo,
  inkMap,
  measureInk,
  parseFontFaces,
  pickFace,
  typefaceVerdict,
  weightRange,
  FIGMA_TYPEFACE,
} from '../src/figma/typeface.js';
import { checkScript } from '../src/figma/scripts.js';

const enabled = process.env.LT_BROWSER_TESTS === '1';
const options = { skip: enabled ? false : 'LT_BROWSER_TESTS=1 включает тесты с браузером' };

const DEJAVU = '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf';
const DEJAVU_BOLD = '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf';
const fonts = { skip: fs.existsSync(DEJAVU_BOLD) ? false : 'нет DejaVu Sans (fonts-dejavu): тест для образа стенда' };

/* ---------- WOFF и WOFF2 из TTF: кодировщики только для теста ---------- */

function sfntTables(buf) {
  const count = buf.readUInt16BE(4);
  const out = [];
  for (let i = 0; i < count; i += 1) {
    const at = 12 + i * 16;
    out.push({ tag: buf.toString('latin1', at, at + 4), data: buf.subarray(buf.readUInt32BE(at + 8), buf.readUInt32BE(at + 8) + buf.readUInt32BE(at + 12)) });
  }
  return out;
}

function toWoff(ttf) {
  const tables = sfntTables(ttf);
  const head = Buffer.alloc(44 + tables.length * 20);
  head.write('wOFF', 0, 'latin1');
  head.writeUInt32BE(ttf.readUInt32BE(0), 4);
  head.writeUInt16BE(tables.length, 12);
  const parts = [];
  let offset = head.length;
  tables.forEach((table, i) => {
    const packed = zlib.deflateSync(table.data);
    const body = packed.length < table.data.length ? packed : table.data;
    const at = 44 + i * 20;
    head.write(table.tag, at, 'latin1');
    head.writeUInt32BE(offset, at + 4);
    head.writeUInt32BE(body.length, at + 8);
    head.writeUInt32BE(table.data.length, at + 12);
    const padded = Buffer.concat([body, Buffer.alloc((4 - (body.length % 4)) % 4)]);
    parts.push(padded);
    offset += padded.length;
  });
  const out = Buffer.concat([head, ...parts]);
  out.writeUInt32BE(out.length, 8);
  return out;
}

const KNOWN = ['cmap', 'head', 'hhea', 'hmtx', 'maxp', 'name', 'OS/2', 'post', 'cvt ', 'fpgm', 'glyf', 'loca', 'prep'];
function toWoff2(ttf) {
  const tables = sfntTables(ttf);
  const dir = [];
  const base128 = (value) => {
    const bytes = [value & 0x7f];
    for (let v = Math.floor(value / 128); v > 0; v = Math.floor(v / 128)) bytes.unshift((v & 0x7f) | 0x80);
    return bytes;
  };
  for (const table of tables) {
    const index = KNOWN.indexOf(table.tag);
    /* glyf и loca - нулевое преобразование (версия 3), остальные - версия 0. */
    const version = table.tag === 'glyf' || table.tag === 'loca' ? 3 : 0;
    if (index === -1) dir.push((version << 6) | 63, ...Buffer.from(table.tag, 'latin1'));
    else dir.push((version << 6) | index);
    dir.push(...base128(table.data.length));
  }
  const stream = zlib.brotliCompressSync(Buffer.concat(tables.map((table) => table.data)));
  const head = Buffer.alloc(48);
  head.write('wOF2', 0, 'latin1');
  head.writeUInt32BE(ttf.readUInt32BE(0), 4);
  head.writeUInt16BE(tables.length, 12);
  head.writeUInt32BE(stream.length, 20);
  const out = Buffer.concat([head, Buffer.from(dir), stream]);
  out.writeUInt32BE(out.length, 8);
  return out;
}

/* ---------- без браузера ---------- */

test('файл шрифта: TTF, WOFF и WOFF2 дают одно и то же имя, начертание и вес', fonts, () => {
  const ttf = fs.readFileSync(DEJAVU_BOLD);
  const want = { family: 'DejaVu Sans', subfamily: 'Bold', postScriptName: 'DejaVuSans-Bold', weightClass: 700 };
  for (const [format, buf] of [['ttf', ttf], ['woff', toWoff(ttf)], ['woff2', toWoff2(ttf)]]) {
    const info = fontFileInfo(buf);
    assert.equal(info.format, format);
    for (const [key, value] of Object.entries(want)) assert.equal(info[key], value, `${format}: ${key}`);
  }
  assert.equal(fontFileInfo(fs.readFileSync(DEJAVU)).weightClass, 400);
  assert.throws(() => fontFileInfo(Buffer.from('<html>not a font</html>')), /не шрифт/);
});

test('@font-face: src относительно таблицы, вес по умолчанию 400, выбор по весу и символам', () => {
  const css = `@font-face{font-family:"Manrope";font-style:normal;font-weight:700;src:url(m-cyr.woff2) format("woff2");unicode-range:U+0400-045F,U+0490-0491}
    @font-face{font-family:"Manrope";font-style:normal;font-weight:700;src:url(m-lat.woff2) format("woff2");unicode-range:U+0000-00FF}
    @font-face{font-family:'Manrope';font-weight:400;src:local('Manrope Regular'),url('/f/m-400.woff2')}
    @font-face{font-family:Var;font-weight:100 900;src:url(v.woff2)}
    @font-face{font-family:Plain;src:url(p.ttf)}`;
  const faces = parseFontFaces(css, 'https://fonts.example/css/style.css');
  assert.equal(faces.length, 5);
  assert.equal(faces[0].urls[0].url, 'https://fonts.example/css/m-cyr.woff2');
  assert.equal(faces[2].urls[0].url, 'https://fonts.example/f/m-400.woff2');
  assert.deepEqual(faces[2].locals, ['Manrope Regular']);
  assert.deepEqual(weightRange(faces[4].weight), { min: 400, max: 400, declared: false });
  assert.deepEqual(weightRange(faces[3].weight), { min: 100, max: 900, declared: true });

  const manrope = faces.filter((face) => face.family === 'Manrope');
  assert.match(pickFace(manrope, { weight: 700, text: 'Привет' })[0].urls[0].url, /m-cyr/);
  assert.match(pickFace(manrope, { weight: 700, text: 'Hello' })[0].urls[0].url, /m-lat/);
  /* 600 при наличии 400 и 700: ближайший тяжелее. 300 - ближайший легче нет, берётся 400. */
  assert.equal(pickFace(manrope.slice(1), { weight: 600, text: 'Hi' })[0].weight, '700');
  assert.equal(pickFace(manrope.slice(1), { weight: 300, text: 'Hi' })[0].weight, '400');
});

test('чернила: толщина штриха не зависит от длины, базовая линия - по телу, а не по выносным', () => {
  const width = 400;
  const height = 60;
  const map = (bars) => {
    const ink = new Float32Array(width * height);
    for (const { x, w, top, bottom } of bars) for (let y = top; y < bottom; y += 1) for (let i = x; i < x + w; i += 1) ink[y * width + i] = 1;
    return { ink, width, height };
  };
  const thin = measureInk(map([{ x: 10, w: 3, top: 5, bottom: 45 }, { x: 30, w: 3, top: 5, bottom: 45 }]));
  const thick = measureInk(map([{ x: 10, w: 5, top: 5, bottom: 45 }, { x: 30, w: 5, top: 5, bottom: 45 }, { x: 50, w: 5, top: 5, bottom: 45 }]));
  /* 2·площадь/периметр занижает толщину на торцах штриха, но одинаково для обеих сторон: важно отношение. */
  assert.ok(Math.abs(thin.stroke - 3) < 0.4, `тонкий штрих ${thin.stroke}`);
  assert.ok(Math.abs(thick.stroke - 5) < 0.7, `толстый штрих ${thick.stroke}`);
  assert.ok(Math.abs(thick.stroke / thin.stroke - 5 / 3) < 0.12, `отношение ${thick.stroke / thin.stroke}`);
  /* Пять "букв" до 40-го ряда и одна с хвостом до 52-го: базовая линия - 40. */
  const letters = [0, 1, 2, 3, 4].map((i) => ({ x: 10 + i * 20, w: 10, top: 20, bottom: 40 }));
  const tail = measureInk(map([...letters, { x: 120, w: 3, top: 20, bottom: 52 }]));
  assert.equal(tail.baseline, 40);
  assert.equal(tail.lines, 1);

  /* Прозрачный фон - чернила по альфе, цвет текста не важен (белый текст). */
  const data = Buffer.alloc(4 * 4 * 4, 255);
  for (let i = 0; i < 16; i += 1) data[i * 4 + 3] = i === 5 ? 255 : 0;
  const alpha = inkMap({ data, width: 4, height: 4, channels: 4 });
  assert.equal(alpha.ink[5], 1);
  assert.equal(alpha.ink[0], 0);
  assert.equal(alpha.background, null);
});

test('вывод: двойной bold, синтетический bold, совпадение и растеризация', () => {
  const design = { font: { family: 'Manrope', style: 'Bold' }, weight: 700, size: 16, lineHeight: 24, letterSpacing: 0 };
  const style = { fontFamily: 'Manrope, sans-serif', fontWeight: '700', fontSize: '16px', lineHeight: '24px', letterSpacing: 'normal', fontVariationSettings: 'normal', fontSynthesis: 'auto' };
  const used = [{ family: 'Manrope', postScriptName: 'Manrope-Bold', custom: true, glyphs: 6 }];
  const heavy = { stroke: { figma: 1.8, page: 2.3, diffPct: 27.8 }, inkWidth: { figma: 50, page: 52, diffPct: 4 }, baseline: { shift: 0 }, lines: { figma: 1, page: 1 } };

  const double = typefaceVerdict({
    design,
    page: { style, used, font: { file: { subfamily: 'Bold', weightClass: 700 }, faceWeight: weightRange(null) } },
    metrics: heavy,
  });
  assert.match(double.summary, /тяжелее примерно на 27.8%/);
  assert.match(double.causes.join(' '), /без font-weight \(значит 400\), а файл жирный.*font-weight: 700/);
  assert.doesNotMatch(double.causes.join(' '), /Синтетический/);

  const synthetic = typefaceVerdict({
    design,
    page: { style, used: [{ family: 'Manrope', postScriptName: 'Manrope-Regular', custom: true, glyphs: 6 }], font: { file: { subfamily: 'Regular', weightClass: 400 }, faceWeight: weightRange('400') } },
    metrics: heavy,
  });
  assert.match(synthetic.causes.join(' '), /Синтетический bold/);
  assert.match(synthetic.causes.join(' '), /Начертание файла Regular, в макете Bold/);

  const same = typefaceVerdict({
    design,
    page: { style, used, font: { file: { subfamily: 'Bold', weightClass: 700 }, faceWeight: weightRange('700') } },
    metrics: { ...heavy, stroke: { figma: 1.8, page: 1.85, diffPct: 2.8 }, inkWidth: { figma: 50, page: 50.2, diffPct: 0.4 } },
  });
  assert.match(same.summary, /Толщина штриха совпадает/);
  assert.deepEqual(same.causes, []);

  const raster = typefaceVerdict({ design, page: { style, used, font: { file: { subfamily: 'Bold', weightClass: 700 }, faceWeight: weightRange('700') } }, metrics: heavy });
  assert.match(raster.causes[0], /растеризация/);

  const fallback = typefaceVerdict({ design, page: { style, used: [{ family: 'DejaVu Sans', custom: false, glyphs: 6 }], font: { system: 'DejaVu Sans' } }, metrics: heavy });
  assert.match(fallback.causes[0], /Другой файл: в CSS Manrope.*DejaVu Sans \(системный\)/);

  // Живой случай topgun.ru: CDP называет файл полным именем "Bebas Neue Bold", правило @font-face
  // семейства Bebas Neue указывает на этот же файл - веб-шрифт загружен, "другого файла" нет.
  const bebas = typefaceVerdict({
    design: { font: { family: 'Bebas Neue Ru', style: 'Regular' }, weight: 400, size: 24, letterSpacing: 0 },
    page: {
      style: { ...style, fontFamily: '"Bebas Neue", sans-serif' },
      used: [{ family: 'Bebas Neue Bold', postScriptName: 'BebasNeueBold', custom: true, glyphs: 10 }],
      font: { cssFamily: 'Bebas Neue', face: { weight: '700', locals: ['Bebas Neue Bold', 'BebasNeueBold'] }, file: { postScriptName: 'BebasNeueBold', subfamily: 'Bold', weightClass: 700 }, faceWeight: weightRange('700') },
    },
    metrics: heavy,
  });
  assert.doesNotMatch(bebas.causes.join(' '), /Другой файл|Другое семейство/);
  assert.match(bebas.causes.join(' '), /font-weight: в макете 400/);

  const variable = typefaceVerdict({
    design: { ...design, font: { family: 'Inter', style: 'Medium', variation: { wght: 550 } }, weight: 500 },
    page: { style: { ...style, fontFamily: 'Inter', fontWeight: '500' }, used: [{ family: 'Inter', custom: true, glyphs: 3 }], font: { file: { subfamily: 'Regular', axes: { wght: { min: 100, default: 400, max: 900 } } }, faceWeight: weightRange('100 900') } },
    metrics: heavy,
  });
  assert.match(variable.causes.join(' '), /Ось wght: в макете 550, в браузере 500/);
});

test('скрипт редактора проходит статическую проверку figma_script', () => {
  assert.doesNotThrow(() => checkScript(FIGMA_TYPEFACE));
});

/* ---------- сквозная часть ---------- */

/* Поддельная Figma: текстовый узел внутри кадра, exportAsync отдаёт готовый PNG. */
const FAKE = ({ png, w, h, missing }) => {
  const bytes = Uint8Array.from(atob(png), (ch) => ch.charCodeAt(0));
  const handlers = [];
  const frozen = (o) => Object.freeze(o);
  const pageNode = frozen({ id: '0:1', type: 'PAGE', name: 'Page', parent: null });
  const frame = { id: '1:1', type: 'FRAME', name: 'Кадр', width: 800, height: 600, parent: pageNode };
  const text = {
    id: '1:2',
    type: 'TEXT',
    name: 'Заголовок',
    characters: 'Привет мир',
    fontName: frozen({ family: 'DejaVu Sans', style: 'Bold' }),
    fontWeight: 700,
    fontSize: 32,
    lineHeight: frozen({ unit: 'PIXELS', value: 40 }),
    letterSpacing: frozen({ unit: 'PERCENT', value: 0 }),
    textCase: 'ORIGINAL',
    textAlignHorizontal: 'LEFT',
    textAutoResize: 'WIDTH_AND_HEIGHT',
    fills: frozen([frozen({ type: 'SOLID', visible: true, opacity: 1, color: frozen({ r: 0.1, g: 0.1, b: 0.1 }) })]),
    width: w,
    height: h,
    hasMissingFont: missing,
    parent: frame,
    getStyledTextSegments: () => frozen([frozen({ characters: 'Привет мир', fontName: frozen({ family: 'DejaVu Sans', style: 'Bold' }), fontWeight: 700, fontSize: 32, lineHeight: frozen({ unit: 'PIXELS', value: 40 }), letterSpacing: frozen({ unit: 'PERCENT', value: 0 }) })]),
    exportAsync: async (settings) => {
      if (settings.format !== 'PNG' || !settings.useAbsoluteBounds) throw new Error('ожидался PNG с useAbsoluteBounds');
      return bytes;
    },
  };
  frame.findAllWithCriteria = () => frozen([Object.freeze(text)]);
  const nodes = { '1:1': Object.freeze(frame), '1:2': Object.freeze(text) };
  window.figma = Object.freeze({
    getNodeByIdAsync: async (id) => nodes[id] ?? null,
    getStyleByIdAsync: async () => null,
    listAvailableFontsAsync: async () => frozen(['Book', 'Bold', 'Oblique'].map((style) => frozen({ fontName: frozen({ family: 'DejaVu Sans', style }) }))),
    getFontFamilyVariationAxes: () => null,
    on: (event, h) => handlers.push(h),
    off: () => handlers.splice(0),
    triggerUndo: () => {},
  });
};

let browser = null;
let server = null;
let base = null;

const fontCss = (family, file, weight) => `@font-face{font-family:'${family}';src:url(/${file}) format('truetype')${weight ? `;font-weight:${weight}` : ''}}`;
const PAGES = {
  /* Правильно: файл Bold объявлен с весом 700. */
  '/right.html': `${fontCss('Dj', 'bold.ttf', 700)}h1{font:700 32px/40px Dj;margin:0}`,
  /* Синтетический bold: есть только обычное начертание. */
  '/synthetic.html': `${fontCss('Dj', 'regular.ttf', 400)}h1{font:700 32px/40px Dj;margin:0}`,
  /* Двойной bold: жирный файл без font-weight - браузер считает его обычным и утолщает. */
  '/double.html': `${fontCss('Dj', 'bold.ttf')}h1{font:700 32px/40px Dj;margin:0}`,
};

test.before(async () => {
  if (!enabled || fonts.skip) return;
  const { chromium } = await import('playwright');
  browser = await chromium.launch({ args: ['--no-sandbox'] });
  server = http.createServer((req, res) => {
    const url = req.url.split('?')[0];
    if (url === '/bold.ttf' || url === '/regular.ttf') {
      res.writeHead(200, { 'Content-Type': 'font/ttf' });
      res.end(fs.readFileSync(url === '/bold.ttf' ? DEJAVU_BOLD : DEJAVU));
      return;
    }
    const css = PAGES[url];
    if (!css) {
      res.writeHead(404);
      res.end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><meta charset="utf-8"><style>body{margin:24px;background:#fff;color:#1a1a1a}${css}</style><p>Над заголовком</p><h1>Привет мир</h1><p style="height:1200px">Под ним</p>`);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  await browser?.close();
  if (server) await new Promise((resolve) => server.close(resolve));
});

/** "Рендер Figma": тот же текст настоящим DejaVu Sans Bold, прозрачный фон, 2x. */
async function designRender() {
  const context = await browser.newContext({ deviceScaleFactor: 2 });
  const page = await context.newPage();
  await page.goto(`${base}/right.html`);
  await page.evaluate(() => document.fonts.ready);
  await page.addStyleTag({ content: 'html,body{background:transparent!important} p{display:none} h1{display:inline-block;white-space:nowrap}' });
  const box = await page.locator('h1').boundingBox();
  const png = await page.locator('h1').screenshot({ omitBackground: true });
  await context.close();
  return { png: png.toString('base64'), w: box.width, h: box.height };
}

async function fakeEditor({ missing = false } = {}) {
  const render = await designRender();
  const page = await browser.newPage();
  await page.evaluate(FAKE, { ...render, missing });
  return {
    usable: async () => true,
    why: async () => null,
    script: async (fileKey, expression) => JSON.parse(await page.evaluate(expression)),
  };
}

async function runOn(file, { selector = 'h1', editor, figma = 'AbcdEfghIjklMnop:1:2' } = {}) {
  const { compareTypeface } = await import('../src/figma/typeface.js');
  const context = await browser.newContext({ viewport: { width: 800, height: 600 } });
  const page = await context.newPage();
  await page.goto(`${base}${file}`);
  try {
    return await compareTypeface({ figma, selector, editor, withPage: (width, fn) => fn(page, { width }) });
  } finally {
    await context.close();
  }
}

test('правильный файл: штрих совпадает, файл браузера назван по таблицам самого шрифта', { ...options, ...(fonts.skip ? fonts : {}) }, async () => {
  const editor = await fakeEditor();
  const res = await runOn('/right.html', { editor });
  assert.equal(res.mode, 'typeface');
  assert.equal(res.scale, 2);
  assert.ok(Math.abs(res.metrics.stroke.diffPct) < 6, `штрих ${JSON.stringify(res.metrics.stroke)}`);
  assert.ok(Math.abs(res.metrics.inkWidth.diffPct) < 2, `ширина ${JSON.stringify(res.metrics.inkWidth)}`);
  assert.ok(Math.abs(res.metrics.baseline.shift) <= 1, `базовая линия ${JSON.stringify(res.metrics.baseline)}`);
  assert.match(res.verdict, /Толщина штриха совпадает/);
  assert.deepEqual(res.causes, []);
  assert.equal(res.page.rendered[0].postScriptName, 'DejaVuSans-Bold');
  assert.equal(res.page.rendered[0].custom, true);
  assert.equal(res.page.file.file.postScriptName, 'DejaVuSans-Bold');
  assert.equal(res.page.file.file.weightClass, 700);
  assert.match(res.page.file.url, /\/bold\.ttf$/);
  assert.equal(res.figma.family, 'DejaVu Sans');
  assert.equal(res.figma.weight, 700);
  assert.equal(res.figma.lineHeight, '40px');
  assert.deepEqual(res.figma.file.styles, ['Book', 'Bold', 'Oblique']);
  assert.match(res.figma.file.source, /есть в редакторе стенда/);
  assert.ok(fs.existsSync(res.image.path), 'картинка сравнения записана');
  const sharp = (await import('sharp')).default;
  const meta = await sharp(res.image.path).metadata();
  assert.ok(meta.width >= 300 && meta.height > 3 * 80, `картинка ${meta.width}x${meta.height}`);
});

test('синтетический bold поверх обычного файла: тяжелее или нет - причина названа', { ...options, ...(fonts.skip ? fonts : {}) }, async () => {
  const editor = await fakeEditor();
  const res = await runOn('/synthetic.html', { editor });
  assert.equal(res.page.file.file.postScriptName, 'DejaVuSans');
  assert.match(res.causes.join(' '), /Синтетический bold/);
  assert.match(res.causes.join(' '), /Начертание файла Book, в макете Bold/);
  assert.ok(Number.isFinite(res.metrics.stroke.diffPct));
});

test('жирный файл без font-weight: Chromium не утолщает второй раз, но правило названо неверным', { ...options, ...(fonts.skip ? fonts : {}) }, async () => {
  const editor = await fakeEditor();
  const res = await runOn('/double.html', { editor });
  assert.equal(res.page.file.file.weightClass, 700);
  assert.ok(Math.abs(res.metrics.stroke.diffPct) < 6, `штрих ${JSON.stringify(res.metrics.stroke)}`);
  assert.match(res.causes.join(' '), /без font-weight.*файл жирный/);
});

test('без selector элемент находится по тексту узла; не текстовый узел - список текстов', { ...options, ...(fonts.skip ? fonts : {}) }, async () => {
  const editor = await fakeEditor({ missing: true });
  const res = await runOn('/right.html', { editor, selector: null });
  assert.equal(res.page.matchedBy, 'text');
  assert.equal(res.page.candidates, 1);
  assert.equal(res.page.selector, 'html > body > h1');
  assert.match(res.causes[0], /нет шрифта макета/);
  await assert.rejects(runOn('/right.html', { editor, figma: 'AbcdEfghIjklMnop:1:1' }), /FRAME "Кадр".*1:2 "Привет мир"/);
});

test('runTypeface: своя сессия по url шириной кадра', { ...options, ...(fonts.skip ? fonts : {}) }, async () => {
  const { runTypeface } = await import('../src/figma/typeface.js');
  const pool = await import('../src/browser/pool.js');
  const editor = await fakeEditor();
  try {
    const res = await runTypeface({ figma: 'AbcdEfghIjklMnop:1:2', url: `${base}/right.html` }, { editor });
    assert.equal(res.page.matchedBy, 'text');
    assert.ok(res.navigation, 'навигация своей сессии в ответе');
    await assert.rejects(runTypeface({ figma: 'AbcdEfghIjklMnop:1:2' }, { editor }), /sessionId.*или url/);
    await assert.rejects(
      runTypeface({ figma: 'AbcdEfghIjklMnop:1:2', url: base }, { editor: { ...editor, usable: async () => false, why: async () => 'вход не выполнен' } }),
      /редакторе стенда.*вход не выполнен/,
    );
  } finally {
    await pool.closeAll();
  }
});
