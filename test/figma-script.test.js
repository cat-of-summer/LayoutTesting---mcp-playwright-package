/**
 * figma_script: чтение макета скриптом, запись заблокирована. Поддельный window.figma в настоящем
 * chromium - прокси, геттеры классов и замороженные массивы ведут себя как в редакторе Figma.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildExpression, BUILTIN, checkScript } from '../src/figma/scripts.js';

const enabled = process.env.LT_BROWSER_TESTS === '1';
const options = { skip: enabled ? false : 'LT_BROWSER_TESTS=1 включает тесты с браузером' };

/* Мини-Figma: узлы-классы с геттерами и сеттерами, как Plugin API; запись шлёт documentchange. */
const FAKE = () => {
  const handlers = [];
  const fire = () => handlers.forEach((h) => h({ documentChanges: [{ type: 'PROPERTY_CHANGE' }] }));
  const mixed = Symbol('mixed');
  class Node {
    constructor(id, name, type, kids = []) {
      this._id = id;
      this._name = name;
      this._type = type;
      this._kids = kids;
      this.parent = null;
      for (const kid of kids) kid.parent = this;
    }
    get id() { return this._id; }
    get type() { return this._type; }
    get name() { return this._name; }
    set name(value) { this._name = value; fire(); }
    get children() { return Object.freeze([...this._kids]); }
    get visible() { return true; }
    get x() { return 10; }
    get y() { return 20; }
    get width() { return 375; }
    get height() { return 120.456; }
    get fills() { return Object.freeze([Object.freeze({ type: 'SOLID', visible: true, opacity: 1, color: Object.freeze({ r: 1, g: 0.5, b: 0 }) })]); }
    get strokes() { return Object.freeze([]); }
    get effects() { return Object.freeze([]); }
    get opacity() { return 1; }
    get layoutMode() { return this._type === 'FRAME' ? 'VERTICAL' : 'NONE'; }
    get itemSpacing() { return 16; }
    get paddingTop() { return 8; }
    get paddingRight() { return 12; }
    get paddingBottom() { return 8; }
    get paddingLeft() { return 12; }
    get primaryAxisAlignItems() { return 'MIN'; }
    get counterAxisAlignItems() { return 'CENTER'; }
    get cornerRadius() { return 6; }
    get boundVariables() { return {}; }
    get characters() { return this._type === 'TEXT' ? 'Привет' : undefined; }
    get fontName() { return { family: 'Manrope', style: 'Bold' }; }
    get fontSize() { return 20; }
    get fontWeight() { return 700; }
    get lineHeight() { return { unit: 'PIXELS', value: 28 }; }
    get letterSpacing() { return { unit: 'PIXELS', value: 0 }; }
    get textCase() { return 'ORIGINAL'; }
    get textDecoration() { return 'NONE'; }
    get textAlignHorizontal() { return 'LEFT'; }
    get textAlignVertical() { return 'TOP'; }
    get textAutoResize() { return 'HEIGHT'; }
    get textStyleId() { return ''; }
    remove() { fire(); }
    resize() { fire(); }
    findAll(cb) {
      const out = [];
      const walk = (n) => { for (const k of n._kids) { if (cb(k)) out.push(k); walk(k); } };
      walk(this);
      return out;
    }
    async getCSSAsync() { return { width: '375px' }; }
    async exportAsync() { return { document: { id: this._id, name: this._name, children: this._kids.map((k) => ({ id: k._id, children: [] })) } }; }
  }
  const title = new Node('1:2', 'Заголовок', 'TEXT');
  const button = new Node('1:3', 'Кнопка', 'RECTANGLE');
  const frame = new Node('1:1', 'Карточка', 'FRAME', [title, button]);
  /* Как в редакторе: узлы и сам figma заморожены, свойства - геттеры на прототипе. */
  for (const n of [title, button, frame]) Object.freeze(n);
  const nodes = { '1:1': frame, '1:2': title, '1:3': button };
  window.__undone = 0;
  window.figma = Object.freeze({
    mixed,
    currentPage: frame,
    getNodeByIdAsync: async (id) => nodes[id] ?? null,
    getStyleByIdAsync: async () => null,
    getLocalPaintStylesAsync: async () => [Object.freeze({ id: 'S:1,', key: 'k1', name: 'Default BB', paints: Object.freeze([{ type: 'GRADIENT_LINEAR', visible: true, opacity: 1, gradientTransform: [[0, 1, 0], [-1, 0, 1]], gradientStops: [{ color: { r: 0, g: 0, b: 0, a: 1 }, position: 0 }, { color: { r: 1, g: 1, b: 1, a: 1 }, position: 1 }] }]) })],
    getLocalTextStylesAsync: async () => [],
    getLocalEffectStylesAsync: async () => [],
    getLocalGridStylesAsync: async () => [],
    on: (event, h) => handlers.push(h),
    off: () => handlers.splice(0),
    triggerUndo: () => { window.__undone += 1; },
    variables: { getVariableByIdAsync: async () => null, getLocalVariableCollectionsAsync: async () => [], setValueForMode: () => fire() },
    createRectangle: () => { fire(); return new Node('9:9', 'new', 'RECTANGLE'); },
  });
};

let browser = null;
let page = null;

test.before(async () => {
  if (!enabled) return;
  const { chromium } = await import('playwright');
  browser = await chromium.launch({ args: ['--no-sandbox'] });
  page = await browser.newPage();
  await page.evaluate(FAKE);
});

test.after(async () => {
  await browser?.close();
});

const run = async (code, { nodeId = '1:1', args = {} } = {}) => JSON.parse(await page.evaluate(buildExpression({ code, nodeId, args })));

test('статический запрет: выход из песочницы не доходит до вкладки', () => {
  for (const code of ['return window.figma.root', 'globalThis.figma', 'return node.constructor', 'eval("1")', 'new Function("return 1")', 'return Reflect.get(node, "x")']) {
    assert.throws(() => checkScript(code), /только читает макет/, code);
  }
  assert.equal(checkScript('node.name'), 'return (node.name\n);');
  assert.match(checkScript('const a = 1; return a;'), /^const a/);
  /* parent - свойство узла, его запрещать нельзя. */
  assert.doesNotThrow(() => checkScript('return node.parent && node.parent.name'));
  for (const [name, item] of Object.entries(BUILTIN)) assert.doesNotThrow(() => checkScript(item.code), name);
});

test('чтение: свойства, дети, колбэки, замороженные массивы, помощники', options, async () => {
  const res = await run('return { name: node.name, kids: node.children.map((k) => k.name), found: node.findAll((n) => n.type === "TEXT").map((n) => n.id), color: node.fills[0].color.g, css: await node.getCSSAsync(), page: figma.currentPage.name };');
  assert.equal(res.error, undefined);
  assert.deepEqual(res.result, { name: 'Карточка', kids: ['Заголовок', 'Кнопка'], found: ['1:2'], color: 0.5, css: { width: '375px' }, page: 'Карточка' });

  const props = await run(BUILTIN.props.code);
  assert.equal(props.result.layout.mode, 'VERTICAL');
  assert.deepEqual(props.result.layout.padding, [8, 12, 8, 12]);
  assert.equal(props.result.fills[0].color, '#ff8000');
  assert.equal(props.result.h, 120.46);

  const tree = await run(BUILTIN.layout.code, { args: { depth: 1 } });
  assert.equal(tree.error, undefined);
  assert.equal(tree.result.root.children.length, 2);
  const text = tree.result.root.children.find((kid) => kid.type === 'TEXT');
  assert.deepEqual(text.text, { chars: 'Привет', family: 'Manrope', style: 'Bold', size: 20, weight: 700, lineHeight: '28px', autoResize: 'HEIGHT' });

  /* Узел целиком не сериализуется - вместо него подсказка, а не пустой объект. */
  const raw = await run('return node');
  assert.match(raw.result.hint, /helpers\.props/);

  /* Свой результат можно собирать и править: запрет касается только объектов Figma. */
  const own = await run('const list = node.children.map((k) => ({ id: k.id })); list.push({ id: "x" }); list[0].extra = 1; return list;');
  assert.equal(own.error, undefined, own.error);
  assert.equal(own.result.length, 3);
  assert.equal(own.result[0].extra, 1);
});

test('запись: свойства, методы и API Figma заблокированы, документ не тронут', options, async () => {
  for (const code of ['node.name = "x"; return 1;', 'node.children[0].remove(); return 1;', 'node.resize(1, 1); return 1;', 'figma.createRectangle(); return 1;', 'figma.variables.setValueForMode(); return 1;', 'delete node.name; return 1;', 'node.findAll((n) => { n.name = "y"; return true; }); return 1;', 'node.children.map((k) => k)[0].remove(); return 1;', 'for (const k of node.children) k.remove(); return 1;', 'node.children.filter(Boolean)[1].resize(1, 1); return 1;', 'const [first] = node.children; first.remove(); return 1;', 'const kids = node.children; kids.sort(); kids[0].name = "z"; return 1;']) {
    const res = await run(code);
    assert.match(res.error || '', /только читает макет/, code);
  }
  assert.equal(await page.evaluate(() => window.__undone), 0);
  assert.equal(await page.evaluate(async () => (await window.figma.getNodeByIdAsync('1:1')).name), 'Карточка');
});

test('страховка: изменение мимо прокси откатывается, результат не отдаётся', options, async () => {
  /* Обход прокси без запрещённых слов: helpers получает узлы как есть, а здесь - через замыкание
     Array.prototype нельзя, поэтому имитируем изменение событием документа напрямую. */
  const expression = buildExpression({ code: 'return 1;', nodeId: '1:1' }).replace('const __user = async', 'figma.currentPage.remove();\n  const __user = async');
  const res = JSON.parse(await page.evaluate(expression));
  assert.ok(res.changed >= 1);
  assert.match(res.error, /изменил документ/);
  assert.ok((await page.evaluate(() => window.__undone)) >= 1);
});

test('узла нет - понятная ошибка', options, async () => {
  const res = await run('return 1', { nodeId: '5:5' });
  assert.match(res.error, /Узла 5:5 в файле нет/);
});

test('styles: градиентный стиль со стопами, углом, id и key', options, async () => {
  const res = await run(BUILTIN.styles.code, { nodeId: null });
  assert.equal(res.error, undefined, res.error);
  const [style] = res.result.paint;
  assert.equal(style.id, 'S:1,');
  assert.equal(style.key, 'k1');
  assert.deepEqual(style.paints[0].stops, [{ color: '#000000', pos: 0 }, { color: '#ffffff', pos: 1 }]);
  /* Матрица [[0,1,0],[-1,0,1]] - поворот на 90deg: градиент идёт сверху вниз, в CSS это 180deg. */
  assert.equal(style.paints[0].angle, 180);
});
