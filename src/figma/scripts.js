/**
 * figma_script: скрипты на JS против Plugin API во вкладке редактора стенда - только чтение.
 *
 * Зачем: готовые инструменты отвечают на заранее придуманные вопросы, а вёрстке то и дело нужно
 * своё - min/max ширины у всех детей ряда, стили текстов по сегментам, какие переменные висят на
 * отступах. Plugin API отдаёт всё это без лимита REST; скрипт - способ спросить ровно то, что
 * нужно, одним вызовом.
 *
 * Только чтение - решение пользователя: макет чужой, и запись в него недопустима. Защита в три слоя:
 *   1. статический запрет того, чем выходят из песочницы: window, globalThis, self, eval,
 *      Function, constructor, prototype, import();
 *   2. figma и все объекты Plugin API приходят через прокси: присваивания и удаления свойств
 *      бросают ошибку, у объектов Figma (узлы, переменные, стили, сам figma) разрешены только
 *      методы чтения (get*, find*, export*, load*, is*, has*, listAvailableFontsAsync), колбэки получают такие же прокси;
 *   3. страховка: на время скрипта подписка на изменения документа. Если документ всё же
 *      изменился, результат не отдаётся, изменения откатываются (triggerUndo), а ответ говорит об этом.
 *
 * Сохранённые скрипты лежат в state/figma/scripts/<имя>.js, встроенные - здесь же (BUILTIN).
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { DIRS } from '../constants.js';

export const SCRIPTS_DIR = path.join(DIRS.state, 'figma', 'scripts');
const NAME = /^[a-z0-9][a-z0-9_-]{0,39}$/i;

/** Чем выходят из песочницы прокси. Слово parent здесь не запрещено: это свойство узла. */
const FORBIDDEN = [
  [/\bwindow\b/, 'window'],
  [/\bglobalThis\b/, 'globalThis'],
  [/\bself\b/, 'self'],
  [/\bdocument\b/, 'document'],
  [/\beval\s*\(/, 'eval'],
  [/\bFunction\b/, 'Function'],
  [/\bconstructor\b/, 'constructor'],
  [/\bprototype\b/, 'prototype'],
  [/__proto__/, '__proto__'],
  [/\bimport\s*\(/, 'import()'],
  [/\bReflect\b/, 'Reflect'],
];

export function checkScript(code) {
  const text = String(code || '');
  if (!text.trim()) throw new Error('Нужен script: тело асинхронной функции с return или одно выражение.');
  if (text.length > 20_000) throw new Error('Скрипт длиннее 20 000 знаков: разбейте его или сохраните частями.');
  const hits = FORBIDDEN.filter(([re]) => re.test(text)).map(([, word]) => word);
  if (hits.length) {
    throw new Error(
      `figma_script только читает макет, и в скрипте нельзя: ${hits.join(', ')}. Узлы и API доступны как node, figma и helpers; window.figma напрямую обошёл бы защиту от записи.`,
    );
  }
  /* Одно выражение без return - вернуть его значение, как browser_eval. */
  return /\breturn\b/.test(text) ? text : `return (${text}\n);`;
}

/*
 * Среда выполнения во вкладке: прокси, помощники, страховка. Строка, а не функция: собирается
 * вместе с кодом пользователя в одно выражение для page.evaluate - CDP выполняет его в обход CSP
 * страницы, а new Function внутри Figma CSP мог бы запретить.
 */
const RUNTIME = String.raw`
const __targets = new WeakMap();
/*
 * Что пришло из Plugin API: сам figma, узлы, их свойства, элементы их массивов, результаты методов
 * чтения. Признак передаётся по происхождению, а не угадывается по форме: объект { id } из
 * скрипта - данные агента, их можно править; узел, полученный через children, - нет.
 */
const __api = new WeakSet();
const __READ = /^(get|find|export|load|is|has|listAvailableFonts|toString|toJSON|valueOf|next)/;
/* Методы массива, которые отдают его же элементы: результат остаётся объектами Figma. */
const __ELEMENTS = new Set(['filter', 'slice', 'find', 'findLast', 'at', 'concat', 'flat', 'reverse', 'sort', 'toSorted', 'toReversed', 'toSpliced', 'splice', 'values', 'entries', 'keys']);
const __deny = (what) => { throw new Error('figma_script только читает макет: ' + what + ' изменил бы файл.'); };
const __unwrap = (v) => (v && (typeof v === 'object' || typeof v === 'function') && __targets.has(v) ? __targets.get(v) : v);
function __ro(value, api) {
  if (value === null || typeof value !== 'object') return value;
  if (__targets.has(value)) return value;
  if (typeof value.then === 'function') return Promise.resolve(value).then((v) => __ro(v, api));
  /*
   * Цель прокси - не сам объект. Figma замораживает figma, узлы и массивы, а у замороженной цели
   * инвариант Proxy требует отдавать её собственные свойства как есть: методы figma
   * (createRectangle, variables.setValueForMode) и элементы children прошли бы мимо запрета.
   * Поэтому объект прячется за пустой оболочкой и читается напрямую, а массив - копия:
   * Array.isArray должен видеть массив, а элементы - оборачиваться.
   */
  const real = Array.isArray(value) ? [...value] : value;
  const shell = Array.isArray(value) ? real : {};
  if (api) __api.add(real);
  const fromApi = () => __api.has(real);
  const proxy = new Proxy(shell, {
    get(t, key) {
      const v = Reflect.get(real, key, real);
      if (typeof v === 'function') {
        const isArray = Array.isArray(real);
        if (fromApi() && !isArray && typeof key === 'string' && !__READ.test(key)) return () => __deny(key + '()');
        /* Чей результат: метод объекта Figma или "элементный" метод его массива - Figma; map, reduce
           и прочее, что собирает скрипт, - данные агента. */
        const resultApi = fromApi() && (!isArray || typeof key === 'symbol' || __ELEMENTS.has(key));
        /* Результат колбэка не разворачивается: map(k => k) иначе вынес бы сырые узлы в свой массив. */
        return (...args) => {
          const raw = args.map((a) => (typeof a === 'function' ? (...xs) => a(...xs.map((x) => __ro(x, fromApi()))) : __unwrap(a)));
          return __ro(v.apply(real, raw), resultApi);
        };
      }
      return __ro(v, fromApi());
    },
    has(t, key) { return Reflect.has(real, key); },
    ownKeys() { return Reflect.ownKeys(real); },
    getOwnPropertyDescriptor(t, key) {
      if (shell === real) return Reflect.getOwnPropertyDescriptor(real, key);
      const d = Reflect.getOwnPropertyDescriptor(real, key);
      return d ? { ...d, configurable: true } : undefined;
    },
    getPrototypeOf() { return Reflect.getPrototypeOf(real); },
    /* Запись в объект Figma меняет файл; копии и данные скрипта править можно. */
    set(t, key, v) { return fromApi() ? __deny('запись ' + String(key)) : Reflect.set(real, key, __unwrap(v)); },
    defineProperty(t, key, d) { return fromApi() ? __deny('запись ' + String(key)) : Reflect.defineProperty(real, key, d); },
    deleteProperty(t, key) { return fromApi() ? __deny('удаление ' + String(key)) : Reflect.deleteProperty(real, key); },
    setPrototypeOf() { return __deny('смена прототипа'); },
  });
  __targets.set(proxy, real);
  return proxy;
}

const __r = (v, d = 2) => (typeof v === 'number' ? Math.round(v * 10 ** d) / 10 ** d : v);
const __mixed = (v) => (typeof v === 'symbol' ? 'mixed' : v);
const __hex = (c, a = 1) => {
  const h = (x) => Math.round(x * 255).toString(16).padStart(2, '0');
  const alpha = __r((c.a ?? 1) * a, 3);
  return '#' + h(c.r) + h(c.g) + h(c.b) + (alpha < 1 ? h(alpha) : '');
};
const __varNames = new Map();
async function __varName(id) {
  if (!__varNames.has(id)) {
    let v = null;
    try { v = await figma.variables.getVariableByIdAsync(id); } catch { v = null; }
    __varNames.set(id, v ? v.name : id);
  }
  return __varNames.get(id);
}
async function __bound(bv) {
  if (!bv || typeof bv !== 'object') return undefined;
  const out = {};
  for (const [field, value] of Object.entries(bv)) {
    if (Array.isArray(value)) {
      const names = [];
      for (const item of value) if (item && item.id) names.push(await __varName(item.id));
      if (names.length) out[field] = names;
    } else if (value && value.id) out[field] = await __varName(value.id);
    else if (value && typeof value === 'object') {
      const nested = await __bound(value);
      if (nested) out[field] = nested;
    }
  }
  return Object.keys(out).length ? out : undefined;
}
/*
 * Угол CSS linear-gradient из gradientTransform: матрица переводит координаты узла в пространство
 * градиента, где он идёт от (0, 0.5) к (1, 0.5). Обратная матрица даёт эти точки в долях узла;
 * угол - в долях, без поправки на пропорции узла (у стиля узла нет). 0deg - вверх, по часовой.
 */
function __angle(m) {
  const [[a, b, c], [d, e, f]] = m;
  const det = a * e - b * d;
  if (!det) return null;
  const at = (x, y) => [(e * (x - c) - b * (y - f)) / det, (a * (y - f) - d * (x - c)) / det];
  const [x0, y0] = at(0, 0.5);
  const [x1, y1] = at(1, 0.5);
  return __r(((Math.atan2(x1 - x0, -(y1 - y0)) * 180) / Math.PI + 360) % 360, 1);
}
async function __paints(list) {
  if (!Array.isArray(list)) return list === undefined ? undefined : __mixed(list);
  const out = [];
  for (const p of list) {
    if (p.visible === false) continue;
    const o = { type: p.type };
    if (p.type === 'SOLID') o.color = __hex(p.color, p.opacity ?? 1);
    else if (p.type && p.type.startsWith('GRADIENT')) o.stops = p.gradientStops.map((s) => ({ color: __hex(s.color, p.opacity ?? 1), pos: __r(s.position, 3) }));
    if (p.type === 'GRADIENT_LINEAR' && p.gradientTransform) o.angle = __angle(p.gradientTransform);
    else if (p.type === 'IMAGE') Object.assign(o, { imageHash: p.imageHash, scaleMode: p.scaleMode });
    if (p.blendMode && p.blendMode !== 'NORMAL') o.blend = p.blendMode;
    const vars = await __bound(p.boundVariables);
    if (vars) o.vars = vars;
    out.push(o);
  }
  return out.length ? out : undefined;
}
const __styleNames = new Map();
async function __styleName(id) {
  if (!id || typeof id !== 'string') return __mixed(id) || undefined;
  if (!__styleNames.has(id)) {
    let s = null;
    try { s = await figma.getStyleByIdAsync(id); } catch { s = null; }
    __styleNames.set(id, s ? s.name : id);
  }
  return __styleNames.get(id);
}
const __clean = (o) => { for (const k of Object.keys(o)) if (o[k] === undefined || o[k] === null || o[k] === '' || (Array.isArray(o[k]) && !o[k].length)) delete o[k]; return o; };

/* Свойства узла для вёрстки: размеры, раскладка, краска, текст, переменные и стили - плоско. */
async function __props(input) {
  const n = __unwrap(input);
  if (!n) return null;
  const o = { id: n.id, name: n.name, type: n.type };
  if (n.visible === false) o.visible = false;
  if ('width' in n) Object.assign(o, { x: __r(n.x), y: __r(n.y), w: __r(n.width), h: __r(n.height) });
  if (n.absoluteBoundingBox) { const b = n.absoluteBoundingBox; o.abs = { x: __r(b.x), y: __r(b.y), w: __r(b.width), h: __r(b.height) }; }
  if (n.rotation) o.rotation = __r(n.rotation);
  if ('opacity' in n && n.opacity !== 1) o.opacity = __r(n.opacity, 3);
  if (n.blendMode && !['PASS_THROUGH', 'NORMAL'].includes(n.blendMode)) o.blend = n.blendMode;
  if ('layoutMode' in n && n.layoutMode !== 'NONE') {
    o.layout = __clean({
      mode: n.layoutMode, wrap: n.layoutWrap === 'WRAP' || undefined, gap: __r(n.itemSpacing),
      crossGap: n.layoutWrap === 'WRAP' ? __r(n.counterAxisSpacing) : undefined,
      padding: [n.paddingTop, n.paddingRight, n.paddingBottom, n.paddingLeft].map((v) => __r(v)),
      main: n.primaryAxisAlignItems, cross: n.counterAxisAlignItems, contentAlign: n.counterAxisAlignContent !== 'AUTO' ? n.counterAxisAlignContent : undefined,
      primarySizing: n.primaryAxisSizingMode, counterSizing: n.counterAxisSizingMode,
      reverseZ: n.itemReverseZIndex || undefined, strokesIncluded: n.strokesIncludedInLayout || undefined,
      grid: n.layoutMode === 'GRID' ? { columns: n.gridColumnCount, rows: n.gridRowCount, columnGap: n.gridColumnGap, rowGap: n.gridRowGap } : undefined,
    });
  }
  if ('layoutSizingHorizontal' in n && n.parent && 'layoutMode' in n.parent && n.parent.layoutMode !== 'NONE') {
    o.item = __clean({
      sizingH: n.layoutSizingHorizontal, sizingV: n.layoutSizingVertical, grow: n.layoutGrow || undefined,
      align: n.layoutAlign !== 'INHERIT' ? n.layoutAlign : undefined, absolute: n.layoutPositioning === 'ABSOLUTE' || undefined,
    });
  }
  const minmax = __clean({ minW: n.minWidth, maxW: n.maxWidth, minH: n.minHeight, maxH: n.maxHeight });
  if (Object.keys(minmax).length) o.minmax = minmax;
  if (n.constraints && !(n.parent && n.parent.layoutMode && n.parent.layoutMode !== 'NONE')) o.constraints = n.constraints;
  if ('clipsContent' in n && n.clipsContent) o.clips = true;
  if ('fills' in n) o.fills = await __paints(n.fills);
  if ('strokes' in n && n.strokes.length) {
    o.strokes = await __paints(n.strokes);
    o.stroke = __clean({
      weight: __mixed(n.strokeWeight), align: n.strokeAlign,
      sides: typeof n.strokeWeight === 'symbol' ? [n.strokeTopWeight, n.strokeRightWeight, n.strokeBottomWeight, n.strokeLeftWeight] : undefined,
      dashes: n.dashPattern && n.dashPattern.length ? n.dashPattern : undefined,
    });
  }
  if ('cornerRadius' in n) {
    o.radius = typeof n.cornerRadius === 'symbol' ? [n.topLeftRadius, n.topRightRadius, n.bottomRightRadius, n.bottomLeftRadius] : n.cornerRadius || undefined;
  }
  if ('effects' in n && n.effects.length) {
    o.effects = n.effects.filter((e) => e.visible !== false).map((e) => __clean({
      type: e.type, x: e.offset ? __r(e.offset.x) : undefined, y: e.offset ? __r(e.offset.y) : undefined,
      blur: __r(e.radius), spread: e.spread ? __r(e.spread) : undefined, color: e.color ? __hex(e.color) : undefined,
    }));
  }
  if (n.type === 'TEXT' && typeof n.characters === 'string' && n.fontName && n.lineHeight && n.letterSpacing) {
    o.text = __clean({
      chars: n.characters.length > 500 ? n.characters.slice(0, 500) + '…' : n.characters,
      family: typeof n.fontName === 'symbol' ? 'mixed' : n.fontName.family, style: typeof n.fontName === 'symbol' ? undefined : n.fontName.style,
      size: __mixed(n.fontSize), weight: __mixed(n.fontWeight),
      lineHeight: typeof n.lineHeight === 'symbol' ? 'mixed' : n.lineHeight.unit === 'AUTO' ? 'auto' : n.lineHeight.unit === 'PIXELS' ? __r(n.lineHeight.value) + 'px' : __r(n.lineHeight.value) + '%',
      letterSpacing: typeof n.letterSpacing === 'symbol' ? 'mixed' : n.letterSpacing.value ? __r(n.letterSpacing.value) + (n.letterSpacing.unit === 'PIXELS' ? 'px' : '%') : undefined,
      case: n.textCase !== 'ORIGINAL' ? __mixed(n.textCase) : undefined, decoration: n.textDecoration !== 'NONE' ? __mixed(n.textDecoration) : undefined,
      align: n.textAlignHorizontal !== 'LEFT' ? n.textAlignHorizontal : undefined, alignV: n.textAlignVertical !== 'TOP' ? n.textAlignVertical : undefined,
      autoResize: n.textAutoResize, truncate: n.textTruncation === 'ENDING' || undefined, maxLines: n.maxLines || undefined,
      paragraphSpacing: n.paragraphSpacing || undefined, listSpacing: n.listSpacing || undefined,
      textStyle: await __styleName(n.textStyleId),
    });
  }
  const styles = __clean({ fill: 'fillStyleId' in n ? await __styleName(n.fillStyleId) : undefined, stroke: 'strokeStyleId' in n ? await __styleName(n.strokeStyleId) : undefined, effect: 'effectStyleId' in n ? await __styleName(n.effectStyleId) : undefined, grid: 'gridStyleId' in n ? await __styleName(n.gridStyleId) : undefined });
  if (Object.keys(styles).length) o.styles = styles;
  const vars = await __bound(n.boundVariables);
  if (vars) o.vars = vars;
  if (n.type === 'INSTANCE') {
    let main = null;
    try { main = await n.getMainComponentAsync(); } catch { main = null; }
    o.component = __clean({ id: main && main.id, name: main && main.name, set: main && main.parent && main.parent.type === 'COMPONENT_SET' ? main.parent.name : undefined, props: n.componentProperties && Object.keys(n.componentProperties).length ? Object.fromEntries(Object.entries(n.componentProperties).map(([k, v]) => [k.replace(/#[^#]*$/, ''), v.value])) : undefined });
  }
  if ('children' in n) o.children = n.children.length;
  return __clean(o);
}

/* Дерево свойств: depth уровней, limit узлов, скрытые - по запросу. */
async function __tree(input, { depth = 3, limit = 300, hidden = false } = {}) {
  let count = 0;
  let truncated = false;
  const visit = async (n, level) => {
    if (count >= limit) { truncated = true; return null; }
    count += 1;
    const o = await __props(n);
    if ('children' in n && n.children.length) {
      if (level >= depth) o.children = n.children.length;
      else {
        const kids = [];
        for (const child of n.children) {
          if (!hidden && child.visible === false) continue;
          const k = await visit(child, level + 1);
          if (k) kids.push(k);
        }
        o.children = kids;
      }
    }
    return o;
  };
  const root = await visit(__unwrap(input), 0);
  return truncated ? { root, truncated: 'Показаны первые ' + limit + ' узлов: сузьте узел, depth или поднимите limit.' } : { root };
}

/* Тексты поддерева с сегментами оформления: жирное слово, ссылка другим цветом. */
async function __texts(input, { limit = 100 } = {}) {
  const n = __unwrap(input);
  const nodes = n.type === 'TEXT' ? [n] : 'findAllWithCriteria' in n ? n.findAllWithCriteria({ types: ['TEXT'] }) : [];
  const out = [];
  for (const t of nodes.slice(0, limit)) {
    const segments = t.getStyledTextSegments(['fontName', 'fontSize', 'fontWeight', 'lineHeight', 'letterSpacing', 'textCase', 'textDecoration', 'fills', 'hyperlink', 'textStyleId', 'boundVariables']);
    const segs = [];
    for (const s of segments.slice(0, 30)) {
      segs.push(__clean({
        text: s.characters.length > 200 ? s.characters.slice(0, 200) + '…' : s.characters,
        family: s.fontName.family, style: s.fontName.style, size: s.fontSize, weight: s.fontWeight,
        lineHeight: s.lineHeight.unit === 'AUTO' ? 'auto' : s.lineHeight.unit === 'PIXELS' ? __r(s.lineHeight.value) + 'px' : __r(s.lineHeight.value) + '%',
        letterSpacing: s.letterSpacing.value ? __r(s.letterSpacing.value) + (s.letterSpacing.unit === 'PIXELS' ? 'px' : '%') : undefined,
        case: s.textCase !== 'ORIGINAL' ? s.textCase : undefined, decoration: s.textDecoration !== 'NONE' ? s.textDecoration : undefined,
        fills: await __paints(s.fills), link: s.hyperlink ? s.hyperlink.value : undefined,
        textStyle: await __styleName(s.textStyleId), vars: await __bound(s.boundVariables),
      }));
    }
    out.push({ id: t.id, name: t.name, chars: t.characters.length > 300 ? t.characters.slice(0, 300) + '…' : t.characters, segments: segs });
  }
  return { texts: out, total: nodes.length };
}

/* CSS, который считает сама Figma, по поддереву. */
async function __css(input, { depth = 2, limit = 60 } = {}) {
  const out = [];
  const visit = async (n, level) => {
    if (out.length >= limit) return;
    try { out.push({ id: n.id, name: n.name, css: await n.getCSSAsync() }); } catch { /* у части узлов CSS нет */ }
    if (level < depth && 'children' in n) for (const child of n.children) if (child.visible !== false) await visit(child, level + 1);
  };
  await visit(__unwrap(input), 0);
  return out;
}

/* Узел в форме ответа REST (/nodes) с обрезкой глубины: замена REST без лимита. */
async function __rest(input, { depth = null } = {}) {
  const res = await __unwrap(input).exportAsync({ format: 'JSON_REST_V1' });
  if (depth == null) return res;
  const prune = (n, level) => {
    if (!n.children) return;
    if (level >= depth) { n.childrenCount = n.children.length; delete n.children; return; }
    for (const c of n.children) prune(c, level + 1);
  };
  prune(res.document, 0);
  return res;
}

/* Помощники отдают простые данные, узлы принимают и через прокси, и как есть. */
const helpers = { props: __props, tree: __tree, texts: __texts, css: __css, rest: __rest, hex: __hex, paints: __paints };
`;

/** Выражение для page.evaluate: среда, страховка от записи, код пользователя, JSON на выход. */
export function buildExpression({ code, nodeId = null, args = {} }) {
  const body = checkScript(code);
  return `(async () => {
${RUNTIME}
const __started = Date.now();
let __changes = 0;
const __onChange = (event) => { __changes += (event && event.documentChanges ? event.documentChanges.length : 1); };
let __off = () => {};
try {
  figma.on('documentchange', __onChange);
  __off = () => figma.off('documentchange', __onChange);
} catch {
  try {
    figma.currentPage.on('nodechange', __onChange);
    __off = () => figma.currentPage.off('nodechange', __onChange);
  } catch { /* без подписки остаются прокси и статический запрет */ }
}
let __result;
let __error = null;
try {
  const __node = ${nodeId ? `await figma.getNodeByIdAsync(${JSON.stringify(nodeId)})` : 'null'};
  ${nodeId ? `if (!__node) throw new Error('Узла ${String(nodeId).replace(/[^0-9:;I-]/g, '')} в файле нет.');` : ''}
  const __user = async (figma, node, args, helpers) => {
${body}
  };
  __result = await __user(__ro(figma, true), __node ? __ro(__node, true) : null, ${JSON.stringify(args ?? {})}, helpers);
} catch (err) {
  __error = String((err && err.message) || err);
}
await new Promise((resolve) => setTimeout(resolve, 50));
__off();
if (__changes) {
  try { figma.triggerUndo(); } catch { /* откатить нечем - тем важнее сказать */ }
  return JSON.stringify({ changed: __changes, error: 'Скрипт изменил документ (' + __changes + ' изменений): результат не отдан, изменения откачены. figma_script только читает макет.' });
}
const __replacer = (key, value) => {
  value = __unwrap(value);
  if (typeof value === 'symbol') return 'mixed';
  if (value && typeof value === 'object' && typeof value.id === 'string' && typeof value.type === 'string' && 'parent' in value) {
    return { id: value.id, name: value.name, type: value.type, hint: 'узел целиком не сериализуется: helpers.props(node) отдаёт его свойства' };
  }
  return value;
};
try {
  return JSON.stringify({ ms: Date.now() - __started, ...(__error ? { error: __error } : { result: __result === undefined ? null : __result }) }, __replacer);
} catch (err) {
  return JSON.stringify({ ms: Date.now() - __started, error: 'Результат не сериализуется в JSON: ' + String((err && err.message) || err) + '. Верните простые данные: числа, строки, массивы, объекты.' });
}
})()`;
}

/*
 * Встроенные скрипты - под вопросы вёрстки. Каждый - обычный скрипт на тех же помощниках:
 * агент видит их код в list и может взять за основу своего.
 */
export const BUILTIN = {
  props: {
    description: 'Свойства узла для вёрстки: размеры, auto layout, sizing, min/max, краска с переменными, текст, стили, компонент',
    code: 'return helpers.props(node);',
  },
  layout: {
    description: 'Дерево свойств поддерева (args: depth = 3, limit = 300, hidden)',
    code: 'return helpers.tree(node, { depth: args.depth ?? 3, limit: args.limit ?? 300, hidden: args.hidden ?? false });',
  },
  typography: {
    description: 'Тексты поддерева по сегментам оформления: шрифт, кегль, интерлиньяж, трекинг, цвет, ссылка, стиль, переменные (args: limit = 100)',
    code: 'return helpers.texts(node, { limit: args.limit ?? 100 });',
  },
  css: {
    description: 'CSS, который считает сама Figma, по поддереву (args: depth = 2, limit = 60)',
    code: 'return helpers.css(node, { depth: args.depth ?? 2, limit: args.limit ?? 60 });',
  },
  rest: {
    description: 'Узел в форме ответа REST /v1/files/:key/nodes без лимита REST (args: depth - обрезать глубину)',
    code: 'return helpers.rest(node, { depth: args.depth ?? null });',
  },
  variables: {
    description: 'Все локальные переменные файла по коллекциям: значения по режимам, алиасы по именам, scopes, CSS-синтаксис (args: collection - имя коллекции)',
    code: `const collections = await figma.variables.getLocalVariableCollectionsAsync();
const out = [];
const names = new Map();
const nameOf = async (id) => {
  if (!names.has(id)) { const v = await figma.variables.getVariableByIdAsync(id); names.set(id, v ? v.name : id); }
  return names.get(id);
};
for (const c of collections) {
  if (args.collection && c.name !== args.collection) continue;
  const vars = [];
  for (const id of c.variableIds) {
    const v = await figma.variables.getVariableByIdAsync(id);
    if (!v) continue;
    const values = {};
    for (const m of c.modes) {
      const val = v.valuesByMode[m.modeId];
      values[m.name] = val && val.type === 'VARIABLE_ALIAS' ? { alias: await nameOf(val.id) } : val && typeof val === 'object' && 'r' in val ? helpers.hex(val, val.a ?? 1) : val;
    }
    vars.push({ name: v.name, type: v.resolvedType, values, scopes: v.scopes, css: v.codeSyntax && v.codeSyntax.WEB, description: v.description || undefined });
  }
  out.push({ collection: c.name, modes: c.modes.map((m) => m.name), defaultMode: (c.modes.find((m) => m.modeId === c.defaultModeId) || {}).name, variables: vars });
}
return out;`,
  },
  styles: {
    description: 'Локальные стили файла со значениями, id и key: цвета и градиенты (стопы, угол), тексты, эффекты, сетки',
    code: `const paint = await figma.getLocalPaintStylesAsync();
const text = await figma.getLocalTextStylesAsync();
const effect = await figma.getLocalEffectStylesAsync();
const grid = await figma.getLocalGridStylesAsync();
return {
  paint: await Promise.all(paint.map(async (s) => ({ name: s.name, id: s.id, key: s.key, paints: await helpers.paints(s.paints), css: s.paints.length === 1 && s.paints[0].type === 'SOLID' ? helpers.hex(s.paints[0].color, s.paints[0].opacity ?? 1) : undefined }))),
  text: text.map((s) => ({ name: s.name, id: s.id, key: s.key, family: s.fontName.family, style: s.fontName.style, size: s.fontSize, lineHeight: s.lineHeight.unit === 'AUTO' ? 'auto' : s.lineHeight.value + (s.lineHeight.unit === 'PIXELS' ? 'px' : '%'), letterSpacing: s.letterSpacing.value + (s.letterSpacing.unit === 'PIXELS' ? 'px' : '%'), case: s.textCase, decoration: s.textDecoration })),
  effect: effect.map((s) => ({ name: s.name, id: s.id, key: s.key, effects: s.effects.map((e) => ({ type: e.type, x: e.offset && e.offset.x, y: e.offset && e.offset.y, blur: e.radius, spread: e.spread, color: e.color && helpers.hex(e.color) })) })),
  grid: grid.map((s) => ({ name: s.name, id: s.id, key: s.key, grids: s.layoutGrids })),
};`,
  },
  components: {
    description: 'Компоненты и наборы вариантов в поддереве: свойства компонента с вариантами и значениями по умолчанию (args: limit = 50)',
    code: `const root = node || figma.currentPage;
const found = root.findAllWithCriteria({ types: ['COMPONENT_SET', 'COMPONENT'] }).filter((c) => c.type === 'COMPONENT_SET' || !(c.parent && c.parent.type === 'COMPONENT_SET'));
return found.slice(0, args.limit ?? 50).map((c) => ({
  id: c.id, name: c.name, type: c.type,
  props: Object.fromEntries(Object.entries(c.componentPropertyDefinitions || {}).map(([k, d]) => [k.replace(/#[^#]*$/, ''), { type: d.type, default: d.defaultValue, options: d.variantOptions }])),
  variants: c.type === 'COMPONENT_SET' ? c.children.map((v) => v.name).slice(0, 40) : undefined,
}));`,
  },
};

const scriptPath = (name) => path.join(SCRIPTS_DIR, `${name}.js`);

function checkName(name) {
  if (!NAME.test(String(name || ''))) throw new Error('Имя скрипта: латиница, цифры, - и _, до 40 знаков, с буквы или цифры.');
  if (BUILTIN[name]) throw new Error(`«${name}» - встроенный скрипт: сохраните свой под другим именем.`);
}

export async function saveScript(name, code, description = null) {
  checkName(name);
  checkScript(code);
  await fs.mkdir(SCRIPTS_DIR, { recursive: true });
  const head = description ? `// ${String(description).replace(/\n/g, ' ').slice(0, 200)}\n` : '';
  await fs.writeFile(scriptPath(name), head + code, 'utf8');
}

export async function loadScript(name) {
  if (BUILTIN[name]) return { name, builtin: true, ...BUILTIN[name] };
  checkName(name);
  try {
    const text = await fs.readFile(scriptPath(name), 'utf8');
    const description = /^\/\/ (.*)\n/.exec(text)?.[1] ?? null;
    return { name, code: description ? text.slice(text.indexOf('\n') + 1) : text, description };
  } catch {
    throw new Error(`Скрипта «${name}» нет. Встроенные: ${Object.keys(BUILTIN).join(', ')}; свои - action: "list".`);
  }
}

export async function listScripts() {
  let own = [];
  try {
    own = (await fs.readdir(SCRIPTS_DIR)).filter((file) => file.endsWith('.js')).map((file) => file.slice(0, -3));
  } catch {
    own = [];
  }
  const saved = [];
  for (const name of own.sort()) {
    const script = await loadScript(name).catch(() => null);
    if (script) saved.push({ name, description: script.description ?? undefined, code: script.code });
  }
  return {
    builtin: Object.entries(BUILTIN).map(([name, item]) => ({ name, description: item.description, code: item.code })),
    saved,
  };
}

export async function removeScript(name) {
  checkName(name);
  await fs.rm(scriptPath(name), { force: true });
}
