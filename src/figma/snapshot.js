/**
 * Снимок макета: единая модель узлов и кэш на диске.
 *
 * Весь разбор — структура, компоненты, токены, брейкпоинты — идёт по снимку, а не по Figma.
 * Иначе каждый вопрос к макету стоил бы запроса из лимита, и разбор кончался бы раньше вёрстки.
 *
 * Модель одна для обоих каналов (REST и редактор) и заметно компактнее ответа Figma: из узла
 * уходит всё, что не влияет на вёрстку, цвета приводятся к 0–255, значения по умолчанию
 * выбрасываются. Поля узла:
 *
 *   id, parent, type, name, visible (только false), children[]
 *   box {x,y,w,h} — абсолютные координаты; render — видимые границы, если отличаются
 *   rotation — градусы по часовой стрелке, как в CSS; flip — x или y, если узел отражён
 *   opacity, blend, clips
 *   layout {mode row|column|grid, gap, crossGap, wrap, padding[t,r,b,l], main, cross, grid}
 *   item {sizingH, sizingV: FIXED|HUG|FILL, absolute, grow, min{w,h}, max{w,h}}
 *   fills[], strokes[] — {kind solid|linear|radial|angular|diamond|image, …}
 *   stroke {weight, weights[t,r,b,l], align, dashes}, radius, effects[]
 *   text {chars, autoResize, truncate, maxLines, style, link, runs[] с link} — link {url} или {node}
 *   component {id, name, set, key, props} у инстанса; {definition: true} у самого компонента
 *   vars — привязки к переменным Figma, styles — имена стилей
 *   interactions, scrollBehavior, overflow, annotations, devStatus, vectorHash
 *
 * Кэш: figma/<fileKey>/meta.json и figma/<fileKey>/<version>/<id>.json на каждый снятый корень.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { DIRS } from '../constants.js';
import { round } from './css.js';
import { getRestClient } from './rest.js';
import { visualHashes } from './hash.js';
import { readCopy } from './copies.js';
import { noteStale } from './progress.js';
import { groupRefs, parseFigmaRef, refOf } from './url.js';

/**
 * Номер модели снимка. Поднимается, когда в снимок начинают класть то, чего старые не несут:
 * иначе кэш по неизменной версии файла молча отдавал бы узлы без нового поля — и агент решал бы,
 * что в макете его нет. 2 — гиперссылки текстов (text.link, runs[].link) и рамки предков корня.
 * 3 — отражение узла (flip) отдельно от поворота, поворот картинки в заливке, признак transforms.
 */
export const MODEL = 3;

/** Как часто сверять версию файла. Макет редко меняется посреди разбора, а сверка стоит запроса. */
const META_TTL_MS = 10 * 60 * 1000;

const LAYOUT_MODE = { HORIZONTAL: 'row', VERTICAL: 'column', GRID: 'grid' };
const GRADIENT = {
  GRADIENT_LINEAR: 'linear',
  GRADIENT_RADIAL: 'radial',
  GRADIENT_ANGULAR: 'angular',
  GRADIENT_DIAMOND: 'diamond',
};
const EFFECT = { DROP_SHADOW: 'drop', INNER_SHADOW: 'inner', LAYER_BLUR: 'blur', BACKGROUND_BLUR: 'backdrop' };

export const safeId = (id) => String(id).replace(/:/g, '-').replace(/;/g, '_');

/** Без undefined, null, пустых массивов и пустых объектов: снимок читают, и шум в нём дорог. */
export function strip(obj) {
  const out = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value === undefined || value === null) continue;
    if (Array.isArray(value) && !value.length) continue;
    if (typeof value === 'object' && !Array.isArray(value) && !Object.keys(value).length) continue;
    out[key] = value;
  }
  return out;
}

const rgba = (c, opacity = 1) =>
  c
    ? {
        r: Math.round(c.r * 255),
        g: Math.round(c.g * 255),
        b: Math.round(c.b * 255),
        a: round((c.a ?? 1) * opacity, 3),
      }
    : null;

const rect = (r) => (r ? { x: round(r.x), y: round(r.y), w: round(r.width), h: round(r.height) } : undefined);

function aliases(bound) {
  if (!bound || typeof bound !== 'object') return undefined;
  const out = {};
  for (const [field, value] of Object.entries(bound)) {
    if (Array.isArray(value)) {
      const ids = value.map((v) => v?.id).filter(Boolean);
      if (ids.length) out[field] = ids;
    } else if (value?.id) {
      out[field] = value.id;
    } else if (value && typeof value === 'object') {
      const nested = aliases(value);
      if (nested) out[field] = nested;
    }
  }
  return Object.keys(out).length ? out : undefined;
}

export function normalizePaint(paint) {
  if (!paint || paint.visible === false) return null;
  const opacity = paint.opacity ?? 1;
  const vars = aliases(paint.boundVariables);
  const extra = vars ? { vars } : {};
  if (paint.type === 'SOLID') return { kind: 'solid', color: rgba(paint.color, opacity), ...extra };
  if (GRADIENT[paint.type]) {
    return {
      kind: GRADIENT[paint.type],
      handles: (paint.gradientHandlePositions || []).map(({ x, y }) => ({ x: round(x, 4), y: round(y, 4) })),
      stops: (paint.gradientStops || []).map((s) => ({ color: rgba(s.color, opacity), pos: round(s.position, 4) })),
      ...extra,
    };
  }
  if (paint.type === 'IMAGE') {
    return strip({
      kind: 'image',
      ref: paint.imageRef,
      scaleMode: paint.scaleMode,
      transform: paint.imageTransform,
      rotation: paint.rotation ? round(paint.rotation) : undefined,
      scalingFactor: paint.scaleMode === 'TILE' && paint.scalingFactor ? round(paint.scalingFactor, 4) : undefined,
      filters: Object.values(paint.filters || {}).some(Boolean) ? paint.filters : undefined,
      opacity: opacity < 1 ? round(opacity, 3) : undefined,
      ...extra,
    });
  }
  return null;
}

const paints = (list) => {
  const out = (list || []).map(normalizePaint).filter(Boolean);
  return out.length ? out : undefined;
};

function normalizeEffect(effect) {
  if (!effect || effect.visible === false) return null;
  const type = EFFECT[effect.type];
  if (!type) return null;
  const out = { type, blur: round(effect.radius ?? 0) };
  if (type === 'drop' || type === 'inner') {
    Object.assign(out, {
      x: round(effect.offset?.x ?? 0),
      y: round(effect.offset?.y ?? 0),
      spread: round(effect.spread ?? 0),
      color: rgba(effect.color),
    });
  }
  return out;
}

export function normalizeTypeStyle(s, { partial = false } = {}) {
  if (!s) return undefined;
  let lineHeight;
  if (s.lineHeightUnit === 'PIXELS' && s.lineHeightPx != null) {
    lineHeight = { unit: 'px', value: round(s.lineHeightPx) };
  } else if (s.lineHeightUnit === 'FONT_SIZE_%' && s.lineHeightPercentFontSize != null) {
    lineHeight = { unit: '%', value: round(s.lineHeightPercentFontSize) };
  } else if (s.lineHeightUnit === 'INTRINSIC_%' || (!partial && s.lineHeightPx != null)) {
    lineHeight = strip({ unit: 'auto', px: s.lineHeightPx ? round(s.lineHeightPx) : undefined });
  }
  return strip({
    family: s.fontFamily,
    weight: s.fontWeight,
    size: s.fontSize,
    italic: s.italic || undefined,
    lineHeight,
    letterSpacing: s.letterSpacing ? round(s.letterSpacing) : undefined,
    case: s.textCase && s.textCase !== 'ORIGINAL' ? s.textCase : undefined,
    decoration: s.textDecoration && s.textDecoration !== 'NONE' ? s.textDecoration : undefined,
    align: s.textAlignHorizontal && s.textAlignHorizontal !== 'LEFT' ? s.textAlignHorizontal : undefined,
    alignV: s.textAlignVertical && s.textAlignVertical !== 'TOP' ? s.textAlignVertical : undefined,
    paragraphSpacing: s.paragraphSpacing || undefined,
    autoResize: partial ? undefined : s.textAutoResize,
    truncate: s.textTruncation === 'ENDING' || undefined,
    maxLines: s.maxLines || undefined,
    vars: aliases(s.boundVariables),
  });
}

/**
 * Гиперссылка текста: на адрес или на узел того же файла. Дизайнеры прячут в подписях ссылки на
 * референсы анимаций и эталонные сайты — без этого поля они видны только как подчёркнутый текст.
 */
function linkOf(link) {
  if (!link) return undefined;
  if (link.url) return { url: link.url };
  const node = link.nodeID ?? link.nodeId ?? link.value;
  return node ? { node } : undefined;
}

function textOf(raw) {
  const chars = raw.characters ?? '';
  const { autoResize, truncate, maxLines, ...style } = normalizeTypeStyle(raw.style) || {};
  const out = strip({ chars, autoResize: raw.textAutoResize ?? autoResize, truncate, maxLines, style, link: linkOf(raw.style?.hyperlink) });

  /* Смешанное оформление внутри строки: жирное слово, ссылка другим цветом. Без него «один
     текст» из макета превращается в один span, и акцент теряется. */
  const overrides = raw.characterStyleOverrides;
  const table = raw.styleOverrideTable;
  if (overrides?.length && table) {
    const runs = [];
    let current = null;
    for (let i = 0; i < chars.length; i += 1) {
      const id = overrides[i] ?? 0;
      if (!current || current.id !== id) {
        current = { id, start: i, end: i + 1 };
        runs.push(current);
      } else {
        current.end = i + 1;
      }
    }
    const styled = runs
      .filter((run) => run.id && table[run.id])
      .slice(0, 50)
      .map((run) =>
        strip({
          start: run.start,
          end: run.end,
          text: chars.slice(run.start, run.end),
          style: normalizeTypeStyle(table[run.id], { partial: true }),
          fills: paints(table[run.id].fills),
          link: linkOf(table[run.id].hyperlink),
        }),
      );
    if (styled.length) out.runs = styled;
  }
  return out;
}

function layoutOf(raw) {
  const mode = LAYOUT_MODE[raw.layoutMode];
  if (!mode) return undefined;
  return strip({
    mode,
    gap: round(raw.itemSpacing || 0),
    crossGap: raw.counterAxisSpacing != null ? round(raw.counterAxisSpacing) : undefined,
    wrap: raw.layoutWrap === 'WRAP' || undefined,
    padding: [raw.paddingTop, raw.paddingRight, raw.paddingBottom, raw.paddingLeft].map((v) => round(v || 0)),
    main: raw.primaryAxisAlignItems || 'MIN',
    cross: raw.counterAxisAlignItems || 'MIN',
    grid:
      mode === 'grid'
        ? strip({
            columns: raw.gridColumnCount,
            rows: raw.gridRowCount,
            columnGap: raw.gridColumnGap,
            rowGap: raw.gridRowGap,
          })
        : undefined,
    reverseZ: raw.itemReverseZIndex || undefined,
  });
}

function itemOf(raw) {
  return strip({
    sizingH: raw.layoutSizingHorizontal,
    sizingV: raw.layoutSizingVertical,
    absolute: raw.layoutPositioning === 'ABSOLUTE' || undefined,
    grow: raw.layoutGrow || undefined,
    min: strip({ w: raw.minWidth, h: raw.minHeight }),
    max: strip({ w: raw.maxWidth, h: raw.maxHeight }),
  });
}

function strokeOf(raw) {
  if (!raw.strokes?.some((paint) => paint.visible !== false)) return undefined;
  const w = raw.individualStrokeWeights;
  return strip({
    weight: raw.strokeWeight,
    weights: w ? [w.top, w.right, w.bottom, w.left] : undefined,
    align: raw.strokeAlign,
    dashes: raw.strokeDashes,
  });
}

function radiusOf(raw) {
  const radii = raw.rectangleCornerRadii;
  if (radii?.length === 4) {
    return radii.every((r) => r === radii[0]) ? radii[0] || undefined : radii.map((r) => round(r));
  }
  return raw.cornerRadius || undefined;
}

/**
 * Поворот из матрицы.
 *
 * Отдельного поля rotation у REST-узлов нет — угол есть только в relativeTransform, а он
 * приходит лишь с geometry=paths. Экранные координаты растут вниз, поэтому atan2 здесь сразу
 * даёт угол по часовой стрелке, как у CSS rotate().
 */
function rotationOf(raw) {
  return orientationOf(raw.relativeTransform).rotation;
}

/**
 * Поворот и отражение из матрицы [[a, c, e], [b, d, f]].
 *
 * Отражение — отрицательный определитель. Отзыв с вёрстки: Vector с relativeTransform
 * matrix(-1 0 0 1) Figma рисует зеркально, а снимок называл это поворотом на 180° — то есть
 * переворотом вверх ногами, — и выгрузка картинки молчала. Матрица с отражением раскладывается как
 * rotate(θ) · scaleX(-1); отражение с поворотом на 180° — это scaleY(-1).
 */
export function orientationOf(m) {
  if (!m?.[0] || !m?.[1]) return {};
  const a = m[0][0];
  const c = m[0][1];
  const b = m[1][0];
  const d = m[1][1];
  const mirrored = a * d - b * c < 0;
  let deg = round(((mirrored ? Math.atan2(-b, -a) : Math.atan2(b, a)) * 180) / Math.PI);
  if (deg <= -180) deg += 360;
  if (mirrored && Math.abs(Math.abs(deg) - 180) < 0.5) return { flip: 'y' };
  return strip({ rotation: Math.abs(deg) >= 0.5 ? deg : undefined, flip: mirrored ? 'x' : undefined });
}

function componentOf(raw, context) {
  if (raw.type === 'INSTANCE') {
    const meta = context.components?.[raw.componentId];
    const set = meta?.componentSetId ? context.componentSets?.[meta.componentSetId] : null;
    const props = {};
    for (const [name, prop] of Object.entries(raw.componentProperties || {})) {
      props[name.replace(/#[^#]*$/, '')] = prop?.value ?? prop;
    }
    /* setId — чтобы figma_variants по экземпляру нашёл весь набор вариантов, а не гадал по имени. */
    return strip({ id: raw.componentId, name: meta?.name, set: set?.name, setId: meta?.componentSetId, key: meta?.key, props });
  }
  if (raw.type === 'COMPONENT') return strip({ definition: true, setId: context.components?.[raw.id]?.componentSetId });
  if (raw.type === 'COMPONENT_SET') return { definition: true };
  return undefined;
}

function stylesOf(raw, context) {
  if (!raw.styles) return undefined;
  const out = {};
  for (const [kind, id] of Object.entries(raw.styles)) out[kind] = context.styles?.[id]?.name ?? id;
  return out;
}

/**
 * Связи прототипа без пустых действий.
 *
 * В JSON_REST_V1 у реакции бывает actions: [null] — триггер задан, действие не выбрано. Такой
 * null валил figma_behavior и figma_tokens на всём кадре («reading 'transition'»), и агент
 * оставался без интеракций десктопа. Триггер при этом сохраняем: элемент помечен как
 * интерактивный, даже если действие не назначено.
 */
function interactionsOf(list) {
  if (!list?.length) return undefined;
  const out = list.filter(Boolean).map((interaction) => ({
    ...interaction,
    ...(Array.isArray(interaction.actions) ? { actions: interaction.actions.filter(Boolean) } : {}),
  }));
  return out.length ? out : undefined;
}

function vectorHash(raw) {
  const geometry = raw.fillGeometry?.length ? raw.fillGeometry : raw.strokeGeometry;
  if (!geometry?.length) return undefined;
  return crypto.createHash('sha1').update(JSON.stringify(geometry.map((g) => g.path))).digest('hex').slice(0, 12);
}

/**
 * Дерево REST → плоская карта узлов.
 *
 * context — то, что /nodes отдаёт рядом с document: components, componentSets, styles. Без них
 * инстанс знает только id главного компонента, а не его имя и набор вариантов.
 */
export function normalizeRestTree(document, context = {}) {
  const nodes = {};
  const visit = (raw, parent) => {
    const node = strip({
      id: raw.id,
      parent,
      type: raw.type,
      name: raw.name,
      visible: raw.visible === false ? false : undefined,
      box: rect(raw.absoluteBoundingBox),
      render:
        raw.absoluteRenderBounds &&
        JSON.stringify(rect(raw.absoluteRenderBounds)) !== JSON.stringify(rect(raw.absoluteBoundingBox))
          ? rect(raw.absoluteRenderBounds)
          : undefined,
      rotation: rotationOf(raw),
      flip: orientationOf(raw.relativeTransform).flip,
      opacity: raw.opacity != null && raw.opacity < 1 ? round(raw.opacity, 3) : undefined,
      blend: raw.blendMode && !['PASS_THROUGH', 'NORMAL'].includes(raw.blendMode) ? raw.blendMode : undefined,
      clips: raw.clipsContent || undefined,
      isMask: raw.isMask || undefined,
      layout: layoutOf(raw),
      item: itemOf(raw),
      constraints: raw.constraints,
      fills: paints(raw.fills),
      strokes: paints(raw.strokes),
      stroke: strokeOf(raw),
      radius: radiusOf(raw),
      effects: (raw.effects || []).map(normalizeEffect).filter(Boolean),
      text: raw.type === 'TEXT' ? textOf(raw) : undefined,
      component: componentOf(raw, context),
      vars: aliases(raw.boundVariables),
      styles: stylesOf(raw, context),
      interactions: interactionsOf(raw.interactions),
      scrollBehavior: raw.scrollBehavior && raw.scrollBehavior !== 'SCROLLS' ? raw.scrollBehavior : undefined,
      overlay: raw.overlayPositionType
        ? strip({
            position: raw.overlayPositionType,
            background: raw.overlayBackground?.type,
            interaction: raw.overlayBackgroundInteraction,
          })
        : undefined,
      overflow: raw.overflowDirection && raw.overflowDirection !== 'NONE' ? raw.overflowDirection : undefined,
      annotations: raw.annotations,
      devStatus: raw.devStatus?.type,
      vectorHash: vectorHash(raw),
    });
    nodes[raw.id] = node;
    if (raw.children?.length) {
      node.children = [];
      for (const child of raw.children) {
        visit(child, raw.id);
        node.children.push(child.id);
      }
    }
  };
  visit(document, null);
  return nodes;
}

export const childNodes = (snapshot, node) => (node.children || []).map((id) => snapshot.nodes[id]).filter(Boolean);

/** Обход поддерева. fn вернул false — вглубь этого узла не идём. */
export function walk(snapshot, rootId, fn) {
  const stack = [rootId];
  while (stack.length) {
    const node = snapshot.nodes[stack.pop()];
    if (!node) continue;
    if (fn(node) === false) continue;
    for (const id of [...(node.children || [])].reverse()) stack.push(id);
  }
}

export function guessBreakpoint(width) {
  if (!width) return undefined;
  if (width < 600) return 'mobile';
  if (width < 1024) return 'tablet';
  return 'desktop';
}

export function summarize(snapshot) {
  const root = snapshot.nodes[snapshot.root];
  const counts = { nodes: 0, texts: 0, instances: 0, images: 0, interactions: 0, hidden: 0 };
  for (const node of Object.values(snapshot.nodes)) {
    counts.nodes += 1;
    if (node.type === 'TEXT') counts.texts += 1;
    if (node.type === 'INSTANCE') counts.instances += 1;
    if (node.fills?.some((paint) => paint.kind === 'image')) counts.images += 1;
    if (node.interactions) counts.interactions += 1;
    if (node.visible === false) counts.hidden += 1;
  }
  const where = pathOf(snapshot, root.id);
  return strip({
    ref: refOf(snapshot.fileKey, root.id),
    name: root.name,
    type: root.type,
    path: where.path,
    parent: where.parent ? strip({ ref: refOf(snapshot.fileKey, where.parent.id), name: where.parent.name }) : undefined,
    size: root.box ? `${round(root.box.w)}x${round(root.box.h)}` : undefined,
    breakpoint: guessBreakpoint(root.box?.w),
    channel: snapshot.channel,
    counts,
    variables: snapshot.variables ? Object.keys(snapshot.variables).length : undefined,
  });
}

export function addRequests(total, part) {
  for (const [key, value] of Object.entries(part || {})) total[key] = (total[key] || 0) + value;
  return total;
}

async function readJson(file) {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch {
    return null;
  }
}

async function writeJson(file, data) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify(data), 'utf8');
}

const metaPath = (cacheDir, fileKey) => path.join(cacheDir, fileKey, 'meta.json');

export function readMeta(fileKey, { cacheDir = DIRS.figma } = {}) {
  return readJson(metaPath(cacheDir, fileKey));
}

/**
 * Узел ищется не только среди снятых корней, но и внутри них: карточка внутри снятого экрана
 * уже есть в снимке, и снимать её отдельно — лишний запрос.
 */
export async function findNode(fileKey, nodeId, { cacheDir = DIRS.figma } = {}) {
  const meta = await readMeta(fileKey, { cacheDir });
  if (!meta?.roots || !meta.version) return null;
  const roots = Object.keys(meta.roots);
  const order = meta.roots[nodeId] ? [nodeId, ...roots.filter((id) => id !== nodeId)] : roots;
  for (const rootId of order) {
    const entry = meta.roots[rootId];
    if (entry.version !== meta.version || entry.model !== MODEL) continue;
    const snapshot = await readJson(path.join(cacheDir, fileKey, entry.file));
    if (snapshot?.nodes?.[nodeId]) return { snapshot, node: snapshot.nodes[nodeId], fileKey };
  }
  return null;
}

/**
 * Снимки файла, свежие первыми, по одному: обход обычно кончается на первых же.
 *
 * Снимок узла через REST не знает своих родителей, а снимок страницы, где этот узел лежит, знает.
 * Версия тут не фильтр: в кэше живут снятия разных дней, а на каком экране стоит узел, от правки
 * макета почти не зависит. Для значений узла такой снимок не годится, для этого вопроса годится.
 */
export async function* knownSnapshots(fileKey, { cacheDir = DIRS.figma } = {}) {
  const meta = await readMeta(fileKey, { cacheDir });
  const entries = Object.values(meta?.roots || {})
    .filter((entry) => entry.model === MODEL)
    .sort((a, b) => String(b.fetchedAt).localeCompare(String(a.fetchedAt)));
  for (const entry of entries) {
    const snapshot = await readJson(path.join(cacheDir, fileKey, entry.file));
    if (snapshot?.nodes) yield snapshot;
  }
}

/** Имена кадров и их страниц, известные по снятиям файла: id → { name, page }. */
export async function frameIndex(fileKey, { cacheDir = DIRS.figma } = {}) {
  return (await readMeta(fileKey, { cacheDir }))?.frames || {};
}

export async function loadSnapshot(fileKey, rootId, { cacheDir = DIRS.figma } = {}) {
  const meta = await readMeta(fileKey, { cacheDir });
  const entry = meta?.roots?.[rootId];
  return entry ? readJson(path.join(cacheDir, fileKey, entry.file)) : null;
}

/**
 * Версия снимка, снятого редактором без токена REST: узнать настоящую версию файла неоткуда.
 * Такой снимок считается устаревшим по сроку, а не по версии — перснятие через редактор бесплатно.
 */
const localVersion = (ms) => `local-${new Date(ms).toISOString().slice(0, 16).replace(/[:T]/g, '-')}`;
const isLocal = (version) => String(version || '').startsWith('local-');

/**
 * Цвет в исходном пространстве к нормализованной краске. Невидимые краски нормализация выбрасывает,
 * и редактор отдаёт список уже без них - порядок совпадает.
 */
function attachSource(list, sources) {
  (sources || []).forEach((source, i) => {
    if (!source || !list?.[i]) return;
    if (Array.isArray(source)) source.forEach((stop, k) => stop && list[i].stops?.[k] && (list[i].stops[k].source = stop));
    else if (list[i].kind === 'solid') list[i].source = source;
  });
}

/** Что редактор принёс сверх REST: CSS от Figma, анимации и значения переменных. */
function attachExtras(snapshot, extras) {
  for (const [id, wide] of Object.entries(extras.wide || {})) {
    attachSource(snapshot.nodes[id]?.fills, wide.fills);
    attachSource(snapshot.nodes[id]?.strokes, wide.strokes);
  }
  for (const [id, value] of Object.entries(extras.transform3d || {})) if (snapshot.nodes[id]) snapshot.nodes[id].transform3d = value;
  for (const [id, css] of Object.entries(extras.css || {})) if (snapshot.nodes[id]) snapshot.nodes[id].css = css;
  for (const [id, motion] of Object.entries(extras.motion || {})) if (snapshot.nodes[id]) snapshot.nodes[id].motion = motion;
  const variables = {};
  const add = (id) => {
    if (variables[id] || !extras.variables?.[id]) return;
    variables[id] = extras.variables[id];
    for (const value of Object.values(extras.variables[id].modes || {})) {
      if (value?.type === 'VARIABLE_ALIAS') add(value.id);
    }
  };
  for (const id of new Set(JSON.stringify(snapshot.nodes).match(/VariableID:[^"\\]+/g) || [])) add(id);
  if (Object.keys(variables).length) snapshot.variables = variables;
  if (typeof extras.motionSupported === 'string') snapshot.motionUnsupported = extras.motionSupported;
  if (extras.ancestors?.[snapshot.root]?.length) snapshot.ancestors = extras.ancestors[snapshot.root];
}

/**
 * Путь до узла: страница и предки снятого корня (их знает только редактор) плюс цепочка внутри
 * снимка. Отвечает на «это кадр или дочерний узел?» без перебора соседних id.
 */
export function pathOf(snapshot, nodeId) {
  const inside = [];
  for (let current = snapshot.nodes[nodeId]; current; current = snapshot.nodes[current.parent]) inside.unshift(current);
  const outside = snapshot.ancestors || [];
  const names = [...outside, ...inside].map((node) => node.name || node.id);
  const known = outside.length > 0;
  return {
    path: names.join(' / '),
    /* Без предков корня путь начинается с самого корня, и «кадр это или узел внутри кадра» по
       нему не ответить. */
    ...(known ? {} : { pathNote: 'Родители снятого корня известны только каналу редактора: путь начинается с корня снимка.' }),
    parent: inside.length > 1 ? { id: inside[inside.length - 2].id, name: inside[inside.length - 2].name } : outside.at(-1) ?? null,
  };
}

/**
 * Недавно снятые кадры, устаревшие вместе с версией файла.
 *
 * Запрос узлов стоит один tier 1, сколько бы их ни было, а у места View таких запросов двадцать в
 * месяц. После правки макета кадры перезапрашивались по одному, и страница из шести экранов
 * съедала треть лимита. Там, где предел минутный, лишнего не берём: ответ крупнее, а выгоды нет.
 */
async function staleRoots(meta, wanted, client, at, { max = 8, days = 7 } = {}) {
  const budget = client.budget ? await client.budget().catch(() => null) : null;
  if (!budget?.tiers?.[1]?.perMonth) return [];
  return Object.entries(meta.roots)
    .filter(([id, entry]) => !wanted.includes(id) && entry.version !== meta.version && at - Date.parse(entry.fetchedAt) < days * 24 * 60 * 60 * 1000)
    .sort((a, b) => String(b[1].fetchedAt).localeCompare(String(a[1].fetchedAt)))
    .slice(0, max)
    .map(([id]) => id);
}

async function syncFile({ fileKey, nodeIds, wholeFile }, ctx) {
  const { refresh, client, cacheDir, now, spent, editor, channel, css } = ctx;
  /* page и offset в ctx относятся к списку кадров файла (wholeFile) и читаются ниже. */
  const meta = (await readMeta(fileKey, { cacheDir })) || { fileKey, roots: {} };
  meta.roots ||= {};
  const out = { fileKey };
  const stamp = () => new Date(now()).toISOString();
  const noteVersion = (version) => {
    if (!version) return;
    const next = String(version);
    if (meta.version && meta.version !== next && !isLocal(meta.version) && !isLocal(next)) {
      out.changed = { from: meta.version, to: next };
    }
    meta.version = next;
  };

  /*
   * Выбор канала. auto берёт редактор, когда в него есть вход: у него нет лимита. REST остаётся
   * запасным путём и единственным источником версии файла. Явный канал не подменяется молча:
   * «снимал редактором» и «снимал REST» различаются тем, что попало в снимок.
   */
  const tokenOk = client.usable ? await client.usable() : true;
  /*
   * Закрыт ли tier 1 (узлы, рендеры, файл) прямо сейчас. Токен есть, а запросы к файлам не
   * уходят - это не "REST доступен": отказ редактора тогда отправлял вызов в заведомый 429, и
   * агент видел две разные ошибки вместо одной сводной.
   */
  const tier1 = tokenOk && client.tier1Note ? await client.tier1Note().catch(() => null) : null;
  const tier1Closed = Boolean(tier1 && (tier1.blockedUntil || tier1.remaining === 0));
  const restOk = channel !== 'editor' && tokenOk && !tier1Closed;
  const editorOk = channel !== 'rest' && Boolean(editor) && (await editor.usable(fileKey));
  /* Причина отказа редактора — по этому файлу: «только просмотр» и «вход не удался» лечатся по-разному. */
  const editorWhy = async () => (editor?.why ? await editor.why(fileKey) : null) || 'figma_status покажет причину и что с ней делать.';
  const restWhy = () => (tier1Closed ? `REST: ${tier1.note}` : 'токена REST нет');
  if (channel === 'editor' && !editorOk) {
    throw new Error(`Канал редактора недоступен: ${await editorWhy()}`);
  }
  if (!restOk && !editorOk) {
    if (channel === 'rest' && tier1Closed) throw new Error(`Figma недоступна по REST: ${tier1.note}`);
    throw new Error(
      editor && channel !== 'rest'
        ? `Figma недоступна обоими каналами. ${restWhy()}; канал редактора: ${await editorWhy()}`
        : 'Figma недоступна: нет ни токена REST (FIGMA_TOKEN), ни входа в редактор (FIGMA_EMAIL и FIGMA_PASSWORD или сохранённое состояние). Подробности — figma_status.',
    );
  }
  const wantCss = css && editorOk;
  if (css && !editorOk) out.cssUnavailable = 'CSS от самой Figma даёт только канал редактора, а он сейчас недоступен.';

  const fresh = meta.checkedAt && now() - Date.parse(meta.checkedAt) < META_TTL_MS;
  if ((refresh || !fresh) && nodeIds.some((id) => meta.roots[id]) && !wholeFile) {
    if (tokenOk) {
      const res = await client.fileMeta(fileKey);
      spent.tier3 += 1;
      const file = res.file || res;
      noteVersion(file.version);
      meta.name = file.name ?? meta.name;
      meta.lastModified = file.last_touched_at ?? meta.lastModified;
    } else {
      meta.version = localVersion(now());
    }
    meta.checkedAt = stamp();
  }

  if (wholeFile) {
    /* Файл целиком обычно огромен, а человеку нужен список кадров, чтобы выбрать. Глубина 2 —
       это страницы и их кадры верхнего уровня. */
    let pages;
    /* Редактор первым: список кадров у него бесплатный, а REST тратит запрос tier 1 из двадцати
       в месяц. REST - запасной путь, если редактор отказал. */
    if (editorOk) {
      try {
        pages = await editor.pages(fileKey);
        out.channel = 'editor';
      } catch (err) {
        if (!restOk) throw tier1Closed ? Object.assign(err, { message: `${err.message} ${restWhy()}` }) : err;
        out.editorFallback = err.message;
      }
    }
    if (!pages) {
      /* Сюда доходят, только когда REST годится: иначе отказ выше. */
      const res = await client.file(fileKey, { depth: 2 });
      spent.tier1 += 1;
      noteVersion(res.version);
      meta.name = res.name ?? meta.name;
      meta.lastModified = res.lastModified ?? meta.lastModified;
      pages = (res.document?.children || []).map((page) => ({
        id: page.id,
        name: page.name,
        frames: (page.children || [])
          .filter((frame) => frame.visible !== false)
          .map((frame) => ({
            id: frame.id,
            name: frame.name,
            type: frame.type,
            w: frame.absoluteBoundingBox?.width,
            h: frame.absoluteBoundingBox?.height,
          })),
      }));
    }
    meta.checkedAt = stamp();
    /* Имена кадров и страниц — по всему файлу, а не по отданному срезу: по ним комментарий на
       неснятом кадре называет, где он стоит, без figma_sync по каждому кадру. */
    /* Ширина и высота - для пометки о копиях кадра (duplicates.js): тот же кадр на другой странице. */
    meta.frames = Object.fromEntries(
      pages.flatMap((page) => page.frames.map((frame) => [frame.id, strip({ name: frame.name, page: page.name, w: frame.w ? Math.round(frame.w) : undefined, h: frame.h ? Math.round(frame.h) : undefined })])),
    );
    /*
     * Страница с сотней кадров режется, и хвост должен быть достижим: без page и offset агент
     * искал нужный кадр перебором соседних id. Одна страница по имени или id отдаётся с
     * постраничным продолжением; без page — все страницы, но по сотне кадров на каждую.
     */
    const wantedPage = ctx.page ? String(ctx.page).trim().toLowerCase() : null;
    const selected = wantedPage
      ? pages.filter((page) => page.id === ctx.page || String(page.name || '').trim().toLowerCase() === wantedPage)
      : pages;
    if (wantedPage && !selected.length) {
      out.pageNotFound = `Страницы «${ctx.page}» в файле нет. Есть: ${pages.map((page) => page.name).join(', ')}.`;
    }
    const offset = wantedPage ? Math.max(0, ctx.offset || 0) : 0;
    const limit = wantedPage ? 200 : 100;
    out.pages = selected.map((page) => {
      const slice = page.frames.slice(offset, offset + limit);
      const shown = offset + slice.length;
      return strip({
        id: page.id,
        name: page.name,
        total: page.frames.length,
        frames: slice.map((frame) =>
          strip({
            ref: refOf(fileKey, frame.id),
            name: frame.name,
            type: frame.type,
            size: frame.w ? `${round(frame.w)}x${round(frame.h)}` : undefined,
            breakpoint: guessBreakpoint(frame.w),
          }),
        ),
        ...(shown < page.frames.length
          ? {
              more: page.frames.length - shown,
              note: `Показано ${slice.length} из ${page.frames.length}${offset ? `, начиная с ${offset}` : ''}. Дальше — figma_sync по той же ссылке с page: "${page.name}" и offset: ${shown}.`,
            }
          : {}),
      });
    });
  }

  const missing = nodeIds.filter(
    (id) => wantCss || !meta.version || meta.roots[id]?.version !== meta.version || meta.roots[id]?.model !== MODEL,
  );
  const hits = nodeIds.filter((id) => !missing.includes(id));
  const notFound = [];

  if (missing.length) {
    let fetched = null;
    /* Попутно снятые кадры: в ответ не идут, но следующий запрос по ним уже ничего не стоит. */
    let extra = [];
    if (editorOk) {
      try {
        const dump = await editor.dump(fileKey, missing, { css: wantCss });
        let version = meta.version && !isLocal(meta.version) && fresh ? meta.version : null;
        if (!version && tokenOk) {
          try {
            const res = await client.fileMeta(fileKey);
            spent.tier3 += 1;
            const file = res.file || res;
            version = file.version ? String(file.version) : null;
            meta.name = file.name ?? meta.name;
            meta.lastModified = file.last_touched_at ?? meta.lastModified;
          } catch {
            version = null;
          }
        }
        fetched = { channel: 'editor', version: version || localVersion(now()), entries: dump.nodes || {}, extras: dump };
      } catch (err) {
        if (channel === 'editor' || !restOk) {
          if (tier1Closed && channel !== 'editor' && !err.message.includes(tier1.note)) err.message = `${err.message} ${restWhy()}`;
          throw err;
        }
        out.editorFallback = err.message;
      }
    }
    if (!fetched) {
      let res;
      try {
        res = await client.fileNodes(fileKey, [...missing, ...(extra = await staleRoots(meta, nodeIds, client, now()))]);
      } catch (err) {
        /* Причина отказа редактора иначе терялась: агент видел только отказ REST и шёл в редактор снова. */
        const why = out.editorFallback || (!editorOk && channel !== 'rest' && editor?.why ? await editor.why(fileKey) : null);
        if (why && !err.message.includes(why)) err.message = `${err.message} Канал редактора: ${why}`;
        throw err;
      }
      spent.tier1 += 1;
      meta.name = res.name ?? meta.name;
      meta.lastModified = res.lastModified ?? meta.lastModified;
      meta.editorType = res.editorType ?? meta.editorType;
      fetched = { channel: 'rest', version: res.version, entries: res.nodes || {} };
    }
    noteVersion(fetched.version);
    meta.checkedAt = stamp();
    out.channel = fetched.channel;
    if (fetched.channel === 'editor') {
      /* Снято с копии в черновиках: дизайнер правит оригинал, и копия отстаёт молча. */
      const copy = await readCopy(fileKey, { cacheDir });
      if (copy) {
        const stale = Boolean(copy.sourceVersion && meta.version && !isLocal(meta.version) && copy.sourceVersion !== meta.version);
        out.copy = strip({
          key: copy.copyKey,
          stale: stale || undefined,
          note: stale
            ? `Снято с копии ${copy.copyKey}, а оригинал с тех пор изменился (версия ${copy.sourceVersion} → ${meta.version}). Свежая копия — figma_sync с duplicate: "<команда>".`
            : `Снято с копии ${copy.copyKey} в черновиках аккаунта стенда: оригинал открыт только на просмотр.`,
        });
      }
    }

    for (const id of [...missing, ...extra]) {
      const entry = fetched.entries[id];
      if (!entry?.document) {
        if (!extra.includes(id)) notFound.push(id);
        continue;
      }
      const snapshot = {
        fileKey,
        root: id,
        version: meta.version,
        model: MODEL,
        fetchedAt: meta.checkedAt,
        channel: fetched.channel,
        nodes: normalizeRestTree(entry.document, entry),
        /* Матрицы узлов пришли: без них (REST без geometry) поворот и отражение неизвестны, а не нулевые. */
        ...(entry.document.relativeTransform ? { transforms: true } : {}),
        /* Отпечатки вида: по ним рендер переживает смену версии, если сам узел не менялся. */
        looks: visualHashes(entry.document, fetched.extras?.geometry),
      };
      if (fetched.extras) attachExtras(snapshot, fetched.extras);
      const rel = `${meta.version}/${safeId(id)}.json`;
      await writeJson(path.join(cacheDir, fileKey, rel), snapshot);
      meta.roots[id] = { version: meta.version, model: MODEL, file: rel, fetchedAt: meta.checkedAt, channel: fetched.channel };
      const page = snapshot.ancestors?.find((item) => item.type === 'PAGE')?.name;
      const box = snapshot.nodes[id]?.box;
      meta.frames = {
        ...meta.frames,
        [id]: strip({
          ...meta.frames?.[id],
          name: snapshot.nodes[id]?.name,
          page: page ?? meta.frames?.[id]?.page,
          w: box ? Math.round(box.w) : meta.frames?.[id]?.w,
          h: box ? Math.round(box.h) : meta.frames?.[id]?.h,
        }),
      };
    }
  }

  await writeJson(metaPath(cacheDir, fileKey), meta);

  Object.assign(out, strip({ name: meta.name, version: meta.version, lastModified: meta.lastModified }));
  if (nodeIds.length) {
    out.cache = { hit: hits, fetched: missing.filter((id) => !notFound.includes(id)) };
    out.frames = [];
    for (const id of nodeIds) {
      if (notFound.includes(id)) continue;
      const snapshot = await loadSnapshot(fileKey, id, { cacheDir });
      if (snapshot) out.frames.push(summarize(snapshot));
    }
  }
  if (notFound.length) out.notFound = notFound;
  return out;
}

/**
 * Снять узлы в снимок.
 *
 * Все узлы одного файла — одним запросом /nodes, уже снятые берутся из кэша. Версия файла
 * сверяется не чаще раза в десять минут отдельным запросом tier 3: он стоит впятеро дешевле
 * по лимиту, чем повторное снятие узлов.
 */
export async function syncFigma(
  refs,
  {
    refresh = false,
    client = getRestClient(),
    cacheDir = DIRS.figma,
    now = () => Date.now(),
    editor = null,
    channel = 'auto',
    css = false,
    page = null,
    offset = 0,
  } = {},
) {
  const spent = { tier1: 0, tier2: 0, tier3: 0 };
  const files = [];
  for (const group of groupRefs(refs)) {
    files.push(await syncFile(group, { refresh, client, cacheDir, now, spent, editor, channel, css, page, offset }));
  }
  return { files, requests: spent };
}

/**
 * Снятия, которые идут прямо сейчас: ключ — файл и набор узлов.
 *
 * Параллельные вызовы по одному узлу (агент шлёт пачку figma_inspect) раньше снимали его
 * каждый заново: столько же выгрузок в редакторе или запросов tier 1, а в памяти — столько же
 * копий одного дерева. Второй и следующие теперь ждут первое снятие.
 */
const inflight = new Map();

function syncOnce(fileKey, ids, options) {
  const key = `${options.cacheDir}|${fileKey}|${[...ids].sort().join(',')}`;
  let job = inflight.get(key);
  if (!job) {
    job = syncFigma(
      ids.map((id) => refOf(fileKey, id)),
      options,
    ).finally(() => inflight.delete(key));
    inflight.set(key, job);
    return job;
  }
  /* Подсевший вызов ничего не потратил: счётчик запросов принадлежит первому. */
  return job.then(() => ({ requests: null }));
}

/**
 * Узел в нынешнем виде, а не в том, что лежит в кэше.
 *
 * ensureNodes отдаёт снятое, пока версия в описи прежняя, а сама опись об изменении файла не
 * узнаёт. Поэтому сначала версия - запрос tier 3, у него нет месячного предела, - и лишь если файл
 * правили, узел снимается заново. Без REST версию узнать неоткуда: снимает редактор.
 */
export async function freshNode(fileKey, nodeId, { client = getRestClient(), cacheDir = DIRS.figma, editor = null, now = () => Date.now() } = {}) {
  const requests = { tier1: 0, tier2: 0, tier3: 0 };
  const meta = await readMeta(fileKey, { cacheDir });
  if (client.usable && !(await client.usable())) {
    addRequests(requests, (await syncFigma([refOf(fileKey, nodeId)], { refresh: true, client, cacheDir, editor, now })).requests);
  } else if (meta && !(meta.checkedAt && now() - Date.parse(meta.checkedAt) < META_TTL_MS)) {
    const res = await client.fileMeta(fileKey);
    requests.tier3 += 1;
    const file = res.file || res;
    if (file.version) meta.version = String(file.version);
    meta.name = file.name ?? meta.name;
    meta.lastModified = file.last_touched_at ?? meta.lastModified;
    meta.checkedAt = new Date(now()).toISOString();
    await writeJson(metaPath(cacheDir, fileKey), meta);
  }
  const { found, requests: spent, stale } = await ensureNodes(fileKey, [nodeId], { client, cacheDir, editor });
  addRequests(requests, spent);
  return { ...found.get(nodeId), requests, ...(stale ? { staleNote: stale[0]?.note } : {}) };
}

/** Узлы одного файла из кэша, недостающие — одним снятием. */
export async function ensureNodes(fileKey, nodeIds, { client = getRestClient(), cacheDir = DIRS.figma, editor = null } = {}) {
  const found = new Map();
  const missing = [];
  for (const id of nodeIds) {
    const hit = await findNode(fileKey, id, { cacheDir });
    if (hit) found.set(id, hit);
    else missing.push(id);
  }
  let requests = null;
  if (missing.length) {
    try {
      ({ requests } = await syncOnce(fileKey, missing, { client, cacheDir, editor }));
    } catch (err) {
      /* Оба канала отказали: старый снимок с возрастом лучше отказа - вёрстка редко ждёт
         последней правки дизайнера, а REST может быть закрыт на сутки. Не нашлось - отказ как был. */
      const old = await staleNodes(fileKey, missing, { cacheDir, reason: err.message });
      if (!old) throw err;
      for (const [id, hit] of old) {
        found.set(id, hit);
        noteStale(hit.stale);
      }
      return { found, requests, stale: [...old.values()].map((hit) => hit.stale) };
    }
    for (const id of missing) {
      const hit = await findNode(fileKey, id, { cacheDir });
      if (!hit) throw new Error(`Узел ${id} не найден в файле ${fileKey}: неверный id, либо узел удалён из макета.`);
      found.set(id, hit);
    }
  }
  return { found, requests };
}

/**
 * Узлы из любых снимков кэша, без оглядки на версию: свежие первыми. Всё или ничего - половина
 * узлов из прошлой недели и отказ по остальным запутали бы сильнее честного отказа.
 */
export async function staleNodes(fileKey, ids, { cacheDir = DIRS.figma, reason = null, now = Date.now() } = {}) {
  const out = new Map();
  for await (const snapshot of knownSnapshots(fileKey, { cacheDir })) {
    for (const id of ids) {
      if (out.has(id) || !snapshot.nodes[id]) continue;
      const ageHours = snapshot.fetchedAt ? Math.round(((now - Date.parse(snapshot.fetchedAt)) / 3600000) * 10) / 10 : null;
      out.set(id, {
        snapshot,
        node: snapshot.nodes[id],
        fileKey,
        stale: strip({
          node: refOf(fileKey, id),
          fetchedAt: snapshot.fetchedAt,
          ageHours,
          version: snapshot.version,
          channel: snapshot.channel,
          note: `Figma сейчас недоступна, узел взят из снимка от ${String(snapshot.fetchedAt || '?').slice(0, 16).replace('T', ' ')} UTC${ageHours != null ? ` (${ageHours} ч назад)` : ''}: правки дизайнера после этого в нём не видны. Свежий снимок — figma_sync с refresh, когда канал оживёт.`,
          reason: reason ? String(reason).slice(0, 400) : undefined,
        }),
      });
    }
    if (out.size === ids.length) return out;
  }
  return null;
}

export async function ensureNode(input, options = {}) {
  const { fileKey, nodeId } = parseFigmaRef(input);
  if (!nodeId) throw new Error('Нужен узел, а не файл целиком: ссылка с node-id или запись ключ:id.');
  const { found, requests, stale } = await ensureNodes(fileKey, [nodeId], options);
  return { ...found.get(nodeId), fileKey, nodeId, requests, ...(stale ? { stale: stale[0] } : {}) };
}

/* Сколько сырых совпадений собирает поиск: ранжирование и limit — уже после, в rankHits. */
const HIT_CAP = 2000;

const mainOfInstance = (component) =>
  component?.id ? strip({ id: component.id, name: component.name, set: component.set, setId: component.setId }) : undefined;

/**
 * Совпадения поиска в порядке пользы.
 *
 * Текст «Детали миссии» встречается в UI-ките один раз — в определении карточки, — и десятки раз
 * в её экземплярах на макетах. Страницы макетов в файле идут раньше UI-кита, и поиск по порядку
 * отдавал одни экземпляры, а компонент так и не показывал. Поэтому: сначала определения (набор,
 * вариант, компонент и всё внутри них), потом экземпляры, свёрнутые по главному компоненту,
 * потом остальное.
 */
export function rankHits(hits, limit = 30) {
  const definitions = [];
  const groups = new Map();
  const other = [];
  for (const hit of hits) {
    if (hit.set || hit.component || hit.type === 'COMPONENT' || hit.type === 'COMPONENT_SET') definitions.push(hit);
    else if (hit.instance?.main?.id) {
      const key = hit.instance.main.id;
      const group = groups.get(key) || { mainComponent: hit.instance.main, instances: new Set(), hits: 0, sample: [], text: hit.text, page: hit.page };
      group.instances.add(hit.instance.id);
      group.hits += 1;
      if (group.sample.length < 3) group.sample.push(hit.id);
      groups.set(key, group);
    } else other.push(hit);
  }
  const grouped = [...groups.values()].map(({ instances, ...group }) => strip({ ...group, instances: instances.size }));
  const rows = [...definitions, ...grouped, ...other];
  return { results: rows.slice(0, limit), total: rows.length, definitions: definitions.length, instanceGroups: grouped.length };
}

/**
 * Поиск по снятому: имя слоя или текст во всех снимках файла текущей версии. Без редактора и без
 * запросов — но только по тому, что уже снималось.
 */
export async function searchCached(fileKey, query, { limit = HIT_CAP, cacheDir = DIRS.figma } = {}) {
  const meta = await readMeta(fileKey, { cacheDir });
  if (!meta?.roots || !meta.version) return { results: [], roots: 0 };
  const q = String(query).toLowerCase();
  const results = [];
  const seen = new Set();
  let roots = 0;
  for (const entry of Object.values(meta.roots)) {
    if (entry.version !== meta.version || entry.model !== MODEL) continue;
    const snapshot = await readJson(path.join(cacheDir, fileKey, entry.file));
    if (!snapshot?.nodes) continue;
    roots += 1;
    const page = snapshot.ancestors?.find((item) => item.type === 'PAGE')?.name;
    for (const node of Object.values(snapshot.nodes)) {
      if (results.length >= limit) break;
      if (seen.has(node.id)) continue;
      const hit = String(node.name || '').toLowerCase().includes(q) || String(node.text?.chars || '').toLowerCase().includes(q);
      if (!hit) continue;
      seen.add(node.id);
      let variant = null;
      let set = null;
      let component = null;
      let instance = null;
      for (let up = node; up; up = snapshot.nodes[up.parent]) {
        const parent = snapshot.nodes[up.parent];
        if (up.type === 'COMPONENT' && parent?.type === 'COMPONENT_SET') {
          variant = up;
          set = parent;
          break;
        }
        if (up.type === 'COMPONENT_SET') {
          set = up;
          break;
        }
        if (up.type === 'COMPONENT') {
          component = up;
          break;
        }
        if (up.type === 'INSTANCE') instance = up;
      }
      if (component || set) instance = null;
      const root = snapshot.nodes[snapshot.root];
      results.push(
        strip({
          id: node.id,
          name: node.name,
          type: node.type,
          page,
          frame: root && root.id !== node.id ? { id: root.id, name: root.name } : undefined,
          text: node.text?.chars ? node.text.chars.slice(0, 80) : undefined,
          set: set
            ? strip({
                id: set.id,
                name: set.name,
                variant: variant?.name,
                variantId: variant?.id,
                variants: (set.children || []).map((id) => snapshot.nodes[id]?.name).filter(Boolean).slice(0, 12),
              })
            : undefined,
          component: component ? { id: component.id, name: component.name } : undefined,
          instance: instance ? strip({ id: instance.id, main: mainOfInstance(instance.component) }) : undefined,
        }),
      );
    }
  }
  return { results, roots };
}

/** Тот же поиск по сырому документу REST (file целиком). */
export function searchRestDocument(document, query, { limit = HIT_CAP, components = {}, componentSets = {} } = {}) {
  const q = String(query).toLowerCase();
  const results = [];
  const visit = (node, trail) => {
    if (results.length >= limit || !node) return;
    const hit = String(node.name || '').toLowerCase().includes(q) || (node.type === 'TEXT' && String(node.characters || '').toLowerCase().includes(q));
    if (hit && node.type !== 'DOCUMENT' && node.type !== 'CANVAS') {
      const page = trail.find((item) => item.type === 'CANVAS');
      const frame = trail[trail.indexOf(page) + 1];
      const variantIndex = trail.findLastIndex((item, i) => item.type === 'COMPONENT' && trail[i - 1]?.type === 'COMPONENT_SET');
      const set = variantIndex > 0 ? trail[variantIndex - 1] : trail.findLast((item) => item.type === 'COMPONENT_SET');
      const variant = variantIndex > 0 ? trail[variantIndex] : node.type === 'COMPONENT' && trail.at(-1)?.type === 'COMPONENT_SET' ? node : null;
      const chain = [...trail, node];
      const component = set ? null : chain.findLast((item) => item.type === 'COMPONENT');
      /* Самый внешний экземпляр: карточка на странице, а не кнопка внутри неё. */
      const instance = set || component ? null : chain.find((item) => item.type === 'INSTANCE');
      const meta = instance ? components[instance.componentId] : null;
      results.push(
        strip({
          id: node.id,
          name: node.name,
          type: node.type,
          page: page?.name,
          frame: frame && frame !== node ? { id: frame.id, name: frame.name } : undefined,
          text: node.type === 'TEXT' ? String(node.characters).slice(0, 80) : undefined,
          set: set
            ? strip({ id: set.id, name: set.name, variant: variant?.name, variantId: variant?.id, variants: (set.children || []).map((c) => c.name).slice(0, 12) })
            : undefined,
          component: component ? { id: component.id, name: component.name } : undefined,
          instance: instance
            ? strip({
                id: instance.id,
                main: instance.componentId
                  ? strip({
                      id: instance.componentId,
                      name: meta?.name,
                      set: meta?.componentSetId ? componentSets[meta.componentSetId]?.name : undefined,
                      setId: meta?.componentSetId,
                      remote: meta?.remote || undefined,
                    })
                  : undefined,
              })
            : undefined,
        }),
      );
    }
    for (const child of node.children || []) visit(child, [...trail, node]);
  };
  visit(document, []);
  return results;
}
