/**
 * Выгрузка из макета: рендеры, SVG и растровые заливки.
 *
 * Три вещи, которые в прошлый раз делались руками:
 *
 *   - ссылки на ассеты жили семь дней, и всё приходилось скачивать сразу. Здесь файл сразу
 *     ложится в артефакты и в кэш по версии макета;
 *   - полностраничный рендер мобильного кадра 380×3782 пришёл шириной 91 px. Здесь масштаб
 *     подбирается под читаемую ширину, а высокий кадр режется на части;
 *   - иллюстрацию приходилось вырезать ImageMagick по процентам из CSS. Здесь заливка
 *     кадрируется по imageTransform так же, как в макете.
 *
 * Растровая заливка отдаётся как исходник, кадрированный по рамке узла. Трансформация узла
 * (отражение, поворот — у него самого или у предков) и поворот картинки в заливке в файл не
 * попадают сами: Figma рисует Vector с matrix(-1 0 0 1) зеркально, а выгрузка отдавала картинку
 * как есть и молчала. Теперь у такой картинки в ответе transform, а applyTransform: true
 * применяет его к файлу.
 *
 * Канал тот же, что у снимка: редактор, если в него есть вход (лимита нет), иначе REST. Отказ
 * редактора не роняет выгрузку, а переводит её в REST с пометкой editorFallback.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import sharp from 'sharp';
import { DIRS } from '../constants.js';
import { artifactRef, newRunId, runDir, slug } from '../artifacts.js';
import { round } from './css.js';
import { getRestClient } from './rest.js';
import { addRequests, childNodes, ensureNodes, orientationOf, safeId, strip, walk } from './snapshot.js';
import { groupRefs, refOf } from './url.js';

const exists = (file) =>
  fs.access(file).then(
    () => true,
    () => false,
  );

async function writeFile(file, data) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, data);
}

/** Масштаб, при котором кадр читается: около тысячи точек по ширине, но не мельче исходника. */
export function autoScale(width) {
  if (!width || width >= 1000) return 1;
  return Math.min(4, Math.ceil((1000 / width) * 2) / 2);
}

/**
 * Высокий кадр → части.
 *
 * Картинка в 380×3782, ужатая под окно просмотра, нечитаема целиком. Части по полторы ширины с
 * перекрытием дают кадр, где виден и шрифт, и стык соседних блоков.
 */
export async function sliceTiles(file, dir, base, { ratio = 2.2, tileRatio = 1.4, overlap = 40 } = {}) {
  const { width, height } = await sharp(file).metadata();
  if (!width || !height || height <= width * ratio) return null;
  const tileHeight = Math.round(width * tileRatio);
  const tiles = [];
  for (let top = 0, index = 1; top < height; index += 1) {
    const h = Math.min(tileHeight, height - top);
    const out = path.join(dir, `${base}.part-${String(index).padStart(2, '0')}.png`);
    await sharp(file).extract({ left: 0, top, width, height: h }).png().toFile(out);
    tiles.push({ index, top, height: h, out });
    if (top + h >= height) break;
    top += h - overlap;
  }
  return tiles;
}

/**
 * Части по дочерним фреймам верхнего уровня: одна часть — одна секция макета.
 *
 * Резка по полторы ширины отдаёт 25 кусков на длинный мобильный кадр, и стык секции попадает
 * посередине куска. Агент прочитал шесть и додумал остальное. Часть, совпадающая с секцией и
 * подписанная её узлом, читается как оглавление: видно, что это за блок и где он в дереве.
 */
export async function sliceByChildren(file, dir, base, snapshot, node, scale) {
  const { width, height } = await sharp(file).metadata();
  if (!width || !height || !node?.box) return null;
  const kids = childNodes(snapshot, node)
    .filter((kid) => kid.visible !== false && kid.box && kid.box.h >= 8)
    .sort((a, b) => a.box.y - b.box.y);
  if (!kids.length) return null;
  const tiles = [];
  for (const [index, kid] of kids.entries()) {
    const top = Math.max(0, Math.min(height - 1, Math.round((kid.box.y - node.box.y) * scale)));
    const h = Math.min(height - top, Math.max(1, Math.round(kid.box.h * scale)));
    if (h <= 0) continue;
    const out = path.join(dir, `${base}.part-${String(index + 1).padStart(2, '0')}.png`);
    await sharp(file).extract({ left: 0, top, width, height: h }).png().toFile(out);
    tiles.push({ index: index + 1, top, height: h, out, node: kid.id, name: kid.name });
  }
  return tiles.length ? tiles : null;
}

/**
 * Попробовать редактор, при отказе — REST.
 *
 * viaEditor получает управление первым и возвращает true, если справился. Ошибка редактора
 * записывается в state.fallback и не мешает REST; если REST недоступен, она поднимается как есть.
 */
async function withChannels({ editor, client, state, fileKey = null }, viaEditor, viaRest) {
  let skipped = null;
  if (editor && (await editor.usable(fileKey))) {
    try {
      await viaEditor();
      state.channel = 'editor';
      return;
    } catch (err) {
      if (!(await client.usable?.()) && client.usable) throw err;
      state.fallback = err.message;
    }
  } else if (editor?.why) {
    skipped = await editor.why(fileKey);
  }
  try {
    await viaRest();
  } catch (err) {
    /* Отказ REST без причины отказа редактора отправлял агента в редактор снова. */
    const why = state.fallback || skipped;
    if (why && !err.message.includes(why)) err.message = `${err.message} Канал редактора: ${why}`;
    throw err;
  }
  state.channel = 'rest';
}

/** Подпись плитки контакт-листа: SVG поверх картинки, шрифт стенда. */
const escapeXml = (value) => String(value).replace(/[<>&"]/g, (ch) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' })[ch]);

/**
 * Контакт-лист: миниатюры плиток сеткой, у каждой подпись «id имя».
 *
 * Страница Figma — россыпь секций по холсту, а не колонка: целиком при scale 0.5 она выходит
 * 7928×3862 и нечитаема, а резка полосами режет секции поперёк. Лист показывает, что где лежит,
 * а сами плитки — в полном размере рядом.
 */
export async function contactSheet(tiles, out, { thumb = 360, columns = 4, label = 28 } = {}) {
  const cells = [];
  for (const tile of tiles) {
    const image = await sharp(tile.file).resize({ width: thumb, height: thumb, fit: 'inside' }).png().toBuffer();
    const meta = await sharp(image).metadata();
    cells.push({ image, w: meta.width, h: meta.height, text: `${tile.id} ${tile.name || ''}`.slice(0, 48) });
  }
  /* Высота ряда — по самой высокой плитке: широкие кадры анимации иначе тонут в пустых полях. */
  const rowTops = [8];
  for (let i = 0; i < cells.length; i += columns) {
    const tallest = Math.max(...cells.slice(i, i + columns).map((cell) => cell.h));
    rowTops.push(rowTops.at(-1) + label + tallest + 8);
  }
  const width = columns * (thumb + 8) + 8;
  const height = rowTops.at(-1);
  const composites = [];
  cells.forEach((cell, i) => {
    const left = 8 + (i % columns) * (thumb + 8);
    const top = rowTops[Math.floor(i / columns)];
    composites.push({ input: cell.image, left, top: top + label });
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${thumb}" height="${label}"><rect width="100%" height="100%" fill="#222"/><text x="6" y="${label - 9}" font-family="sans-serif" font-size="14" fill="#fff">${escapeXml(cell.text)}</text></svg>`;
    composites.push({ input: Buffer.from(svg), left, top });
  });
  await sharp({ create: { width, height, channels: 3, background: '#f0f0f0' } }).composite(composites).png().toFile(out);
  return out;
}

/**
 * Узел, который рисуется плиткой: страница целиком или явный parts: tiles.
 * Каждый видимый дочерний узел — отдельный рендер со своим масштабом, плюс контакт-лист.
 */
async function renderTiles(group, id, found, options, dir) {
  const { snapshot, node } = found.get(id);
  const kids = childNodes(snapshot, node).filter((kid) => kid.visible !== false && kid.box && kid.box.w >= 8 && kid.box.h >= 8);
  const ref = refOf(group.fileKey, id);
  if (!kids.length) return { entry: strip({ ref, name: node.name, error: 'У узла нет видимых дочерних узлов — рисовать плиткой нечего.' }) };
  const inner = await exportRender(
    kids.map((kid) => refOf(group.fileKey, kid.id)),
    { ...options, parts: 'auto', clip: null },
  );
  const tiles = inner.renders.filter((render) => render.image).map((render) => ({
    id: String(render.ref).split(':').slice(1).join(':'),
    name: render.name,
    file: render.image.path,
  }));
  const sheet = tiles.length ? await contactSheet(tiles, path.join(dir, `${slug(node.name) || 'page'}-${safeId(id)}.sheet.png`)) : null;
  return {
    entry: strip({
      ref,
      name: node.name,
      type: node.type,
      ...(sheet ? { sheet: artifactRef(sheet) } : {}),
      tiles: inner.renders,
      tilesNote: 'Узел нарисован плиткой: каждый дочерний узел отдельно в своём масштабе, sheet — контакт-лист с подписями id и имени.',
    }),
    inner,
  };
}

/**
 * Пачки рендера для канала редактора: по числу узлов и по площади в пикселях.
 *
 * Plugin API оборвать нельзя, поэтому операция, не уложившаяся в editorJobMs, закрывает вкладку.
 * Холст ТОПГАН в 11.5 тыс. узлов одной операцией не успел за 120 с и потерял весь результат. Узел
 * крупнее предела идёт отдельной пачкой: дробить его не на что.
 */
export function renderBatches(items, { size = 5, maxPixels = 16_000_000 } = {}) {
  const batches = [];
  let batch = [];
  let pixels = 0;
  for (const item of items) {
    const area = (item.node?.box?.w ?? 0) * (item.node?.box?.h ?? 0) * (item.scale ?? 1) ** 2;
    if (batch.length && (batch.length >= size || pixels + area > maxPixels)) {
      batches.push(batch);
      batch = [];
      pixels = 0;
    }
    batch.push(item);
    pixels += area;
  }
  if (batch.length) batches.push(batch);
  return batches;
}

export async function exportRender(refs, { client = getRestClient(), cacheDir = DIRS.figma, editor = null, scale, clip, parts = 'auto', tiles: sliced = true } = {}) {
  const runId = newRunId('figma-render');
  const dir = await runDir(runId);
  const requests = { tier1: 0 };
  const state = {};
  const renders = [];

  for (const group of groupRefs(refs)) {
    if (!group.nodeIds.length) throw new Error('Для render нужны узлы: ссылка с node-id или запись ключ:id.');
    const { found, requests: spent } = await ensureNodes(group.fileKey, group.nodeIds, { client, cacheDir, editor });
    addRequests(requests, spent);

    /* Страница Figma (CANVAS) — всегда плиткой: целиком она нечитаема и режется поперёк секций. */
    const tiled = group.nodeIds.filter((id) => !clip && (parts === 'tiles' || found.get(id).node.type === 'CANVAS'));
    for (const id of tiled) {
      const { entry, inner } = await renderTiles(group, id, found, { client, cacheDir, editor, scale }, dir);
      if (inner) {
        addRequests(requests, inner.requests);
        state.channel ??= inner.channel;
        state.fallback ??= inner.editorFallback;
      }
      renders.push(entry);
    }
    group.nodeIds = group.nodeIds.filter((id) => !tiled.includes(id));
    if (!group.nodeIds.length) continue;

    const plan = group.nodeIds.map((id) => {
      const { snapshot, node } = found.get(id);
      const s = scale ?? autoScale(clip?.width ?? node.box?.w);
      return {
        id,
        node,
        snapshot,
        scale: s,
        cached: path.join(cacheDir, group.fileKey, snapshot.version, 'renders', `${safeId(id)}@${s}x.png`),
        /* По виду узла, а не по версии: правка в другом углу макета рендер не сбрасывает. */
        byLook: snapshot.looks?.[id] ? path.join(cacheDir, group.fileKey, 'renders', `${safeId(id)}-${snapshot.looks[id]}@${s}x.png`) : null,
      };
    });
    for (const item of plan) {
      if (!item.byLook) continue;
      if (await exists(item.byLook)) {
        /* Отметка времени - по ней чистка кэша видит, что рендер нужен. */
        await fs.utimes(item.byLook, new Date(), new Date()).catch(() => {});
        item.cached = item.byLook;
      } else if (!(await exists(item.cached))) item.cached = item.byLook;
    }

    const missing = [];
    for (const item of plan) if (!(await exists(item.cached))) missing.push(item);

    if (missing.length) {
      await withChannels(
        { editor, client, state, fileKey: group.fileKey },
        async () => {
          let done = 0;
          for (const batch of renderBatches(missing)) {
            let res;
            try {
              res = await editor.render(
                group.fileKey,
                batch.map((item) => ({ id: item.id, scale: item.scale, format: 'png' })),
              );
            } catch (err) {
              /* Ничего не снято — обычный переход на REST. Снятое терять нельзя: оно уже в кэше. */
              if (!done) throw err;
              for (const item of missing.slice(done)) {
                item.error = `Редактор отказал после ${done} из ${missing.length} узлов: ${err.message}`;
                item.hint = 'Уже снятые узлы в ответе. Остальные запросите отдельным вызовом, по несколько кадров.';
              }
              return;
            }
            for (const item of batch) {
              if (res[item.id]?.base64) await writeFile(item.cached, Buffer.from(res[item.id].base64, 'base64'));
              else {
                item.error = `Редактор не отрисовал узел: ${res[item.id]?.error || 'нет ответа'}.`;
                item.hint = hiddenHint(item.snapshot, item.id);
              }
            }
            done += batch.length;
          }
        },
        async () => {
          const byScale = new Map();
          for (const item of missing) byScale.set(item.scale, [...(byScale.get(item.scale) || []), item]);
          for (const [s, items] of byScale) {
            const res = await client.images(group.fileKey, items.map((item) => item.id), { format: 'png', scale: s });
            requests.tier1 += 1;
            for (const item of items) {
              const url = res.images?.[item.id];
              if (!url) {
                item.error = res.err || 'Figma не отрисовала узел: он пустой, скрыт или больше 32 мегапикселей.';
                item.hint = hiddenHint(item.snapshot, item.id);
                continue;
              }
              delete item.error;
              delete item.hint;
              await writeFile(item.cached, await client.download(url));
            }
          }
        },
      );
    }

    for (const item of plan) {
      const ref = refOf(group.fileKey, item.id);
      if (item.error) {
        renders.push(strip({ ref, error: item.error, hint: item.hint }));
        continue;
      }
      const base = `${slug(item.node.name) || 'node'}-${safeId(item.id)}@${item.scale}x`;
      const file = path.join(dir, `${base}.png`);
      if (clip) {
        const meta = await sharp(item.cached).metadata();
        const left = Math.max(0, Math.round(clip.x * item.scale));
        const top = Math.max(0, Math.round(clip.y * item.scale));
        const width = Math.min(meta.width - left, Math.round(clip.width * item.scale));
        const height = Math.min(meta.height - top, Math.round(clip.height * item.scale));
        if (width <= 0 || height <= 0) throw new Error(`clip выходит за узел ${item.id} размером ${item.node.box?.w}x${item.node.box?.h}.`);
        await sharp(item.cached).extract({ left, top, width, height }).png().toFile(file);
      } else {
        await fs.copyFile(item.cached, file);
      }
      const meta = await sharp(file).metadata();
      const entry = strip({
        ref,
        name: item.node.name,
        scale: item.scale,
        size: `${meta.width}x${meta.height}`,
        image: artifactRef(file),
        ...(clip ? {} : clipHint(item.snapshot, item.id)),
        ...(clip ? {} : oversizedHint(item.node, meta, item.scale)),
      });
      const tiles = !sliced
        ? null
        : parts === 'children' && !clip
          ? await sliceByChildren(file, dir, base, item.snapshot, item.node, item.scale)
          : await sliceTiles(file, dir, base);
      if (tiles) {
        entry.parts = tiles.map((tile) =>
          strip({
            index: tile.index,
            node: tile.node,
            name: tile.name,
            cssTop: round(tile.top / item.scale),
            cssHeight: round(tile.height / item.scale),
            image: artifactRef(tile.out),
          }),
        );
        if (parts === 'children') entry.partsNote = 'Части нарезаны по дочерним фреймам верхнего уровня: node и name у каждой — это узел секции.';
      } else if (parts === 'children') {
        entry.partsNote = 'У узла нет видимых дочерних фреймов, резать по секциям не по чему — отдан один файл.';
      }
      renders.push(entry);
    }
  }
  return strip({ runId, renders, channel: state.channel, editorFallback: state.fallback, requests });
}

/**
 * SVG из Figma → файл, который можно положить в спрайт.
 *
 * Одноцветная иконка получает currentColor: цвет в вёрстке задаётся родителем, и захардкоженный
 * #082344 пришлось бы вычищать руками. id внутри файла получают префикс: два SVG с одинаковым
 * paint0_linear на одной странице молча красят друг друга.
 */
export function normalizeSvg(svg, { prefix = 'icon' } = {}) {
  let out = String(svg)
    .replace(/<\?xml[^>]*\?>/g, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .trim();
  const referenced = new Set([...out.matchAll(/url\(#([^)]+)\)|href="#([^"]+)"/g)].map((m) => m[1] || m[2]));
  out = out
    .replace(/\s+id="([^"]+)"/g, (full, id) => (referenced.has(id) ? ` id="${prefix}-${id}"` : ''))
    .replace(/url\(#([^)]+)\)/g, (full, id) => `url(#${prefix}-${id})`)
    .replace(/href="#([^"]+)"/g, (full, id) => `href="#${prefix}-${id}"`);

  const colors = new Set(
    [...out.matchAll(/\s(?:fill|stroke)="([^"]+)"/g)]
      .map((m) => m[1].toLowerCase())
      .filter((value) => value !== 'none' && !value.startsWith('url(')),
  );
  const monochrome = colors.size === 1 && referenced.size === 0;
  if (monochrome) {
    const [color] = colors;
    out = out.replace(/(\s(?:fill|stroke)=")([^"]+)(")/g, (full, head, value, tail) =>
      value.toLowerCase() === color ? `${head}currentColor${tail}` : full,
    );
  }
  const width = /<svg[^>]*\swidth="([\d.]+)"/.exec(out);
  const height = /<svg[^>]*\sheight="([\d.]+)"/.exec(out);
  return {
    svg: out,
    monochrome,
    colors: [...colors],
    /* Цвет, который ушёл под currentColor: без него в вёрстке иконка наследует цвет текста и
       становится чёрной. Отдаём его рядом, чтобы color на обёртке брали отсюда, а не «по смыслу». */
    color: monochrome ? [...colors][0] : null,
    width: width ? Number(width[1]) : null,
    height: height ? Number(height[1]) : null,
  };
}

/**
 * Что из узла видно в макете, если предок его обрезает.
 *
 * Рендер делается по узлу и не знает об обрезке родителем: кнопка-вкладка, из которой в макете
 * торчат 45px, отрисовалась целиком, и смещение за край прочли как небрежность и «исправили».
 * Здесь считается пересечение box узла с box каждого предка, у которого clips: true; если
 * пересечение меньше узла — в ответе появляется clipped с видимой частью и стороной обрезки.
 */
export function clipHint(snapshot, id) {
  const node = snapshot?.nodes?.[id];
  if (!node?.box) return {};
  let visible = { ...node.box };
  let by = null;
  for (let current = snapshot.nodes[node.parent]; current; current = snapshot.nodes[current.parent]) {
    if (!current.clips || !current.box) continue;
    const left = Math.max(visible.x, current.box.x);
    const top = Math.max(visible.y, current.box.y);
    const right = Math.min(visible.x + visible.w, current.box.x + current.box.w);
    const bottom = Math.min(visible.y + visible.h, current.box.y + current.box.h);
    const next = { x: left, y: top, w: Math.max(0, right - left), h: Math.max(0, bottom - top) };
    if (next.w < visible.w - 0.5 || next.h < visible.h - 0.5) {
      by = by || { id: current.id, name: current.name };
      visible = next;
    }
  }
  if (!by) return {};
  const sides = [];
  if (visible.x > node.box.x + 0.5) sides.push('left');
  if (visible.x + visible.w < node.box.x + node.box.w - 0.5) sides.push('right');
  if (visible.y > node.box.y + 0.5) sides.push('top');
  if (visible.y + visible.h < node.box.y + node.box.h - 0.5) sides.push('bottom');
  const hidden = visible.w <= 0 || visible.h <= 0;
  return {
    clipped: {
      by: by.id,
      byName: by.name,
      visible: hidden ? 'ничего' : `${round(visible.w)}x${round(visible.h)} из ${round(node.box.w)}x${round(node.box.h)}`,
      sides,
      offset: { x: round(visible.x - node.box.x), y: round(visible.y - node.box.y) },
      note: hidden
        ? 'В макете узел целиком за краем родителя с clip: рендер сделан без обрезки и показывает то, чего на холсте не видно.'
        : 'В макете виден не весь узел: родитель обрезает его (clipsContent), а рендер сделан без обрезки. Смещение за край — задумка (вкладка, выезжающий элемент), пока узел не доказал обратное.',
    },
  };
}

/**
 * Рендер выше или шире рамки узла — содержимое выходит за кадр.
 *
 * Мобильный кадр 380×6376 отрисовался высотой 12141: у кадра выключен clipsContent, и дети
 * лежат ниже его рамки. Без пометки это читается как «кадр такой и есть», а в вёрстке
 * выясняется, что половина секций в макете стоит за пределами страницы.
 */
export function oversizedHint(node, meta, scale) {
  if (!node?.box || !meta?.width || !meta?.height || !scale) return {};
  const w = meta.width / scale;
  const h = meta.height / scale;
  if (w <= node.box.w * 1.02 && h <= node.box.h * 1.02) return {};
  return {
    oversized: {
      frame: `${round(node.box.w)}x${round(node.box.h)}`,
      rendered: `${round(w)}x${round(h)}`,
      note: 'Рендер больше рамки узла: содержимое выходит за кадр (clipsContent выключен). Координаты в figma_inspect по-прежнему от рамки; то, что ниже или правее неё, в макете лежит за пределами кадра.',
    },
  };
}

/**
 * Почему узел не выгрузился, если причина видна по снимку.
 *
 * Общее «пустой или скрыт» оставляло агента дорисовывать иконку на глаз — и с размерами из
 * головы. Скрытое Figma не рендерит ни в SVG, ни в PNG, но геометрия скрытого узла в снимке есть.
 */
export function hiddenHint(snapshot, id) {
  const node = snapshot?.nodes?.[id];
  if (!node) return undefined;
  let hidden = null;
  for (let current = node; current; current = snapshot.nodes[current.parent]) {
    if (current.visible === false) {
      hidden = current;
      break;
    }
  }
  const size = node.box ? `${round(node.box.w)}x${round(node.box.h)}` : null;
  if (hidden) {
    const who = hidden === node ? 'Узел скрыт в макете' : `Скрыт предок ${hidden.id} «${hidden.name ?? ''}»`;
    return `${who}: Figma скрытое не рендерит. Размеры${size ? ` (${size})` : ''}, обводку и заливку возьмите из figma_inspect с hidden: true — рисовать иконку на глаз не нужно.`;
  }
  const kids = node.children?.map((kid) => snapshot.nodes[kid]).filter(Boolean) || [];
  if (kids.length && kids.every((kid) => kid.visible === false)) {
    return `Все дети узла скрыты — рисовать нечего. Их геометрию и краску покажет figma_inspect с hidden: true${size ? `; размер узла ${size}` : ''}.`;
  }
  return undefined;
}

/**
 * SVG из геометрии заливки: {w, h, shapes: [{matrix, paths: [{d, rule}], color}]}.
 * Координаты путей — в системе узла, matrix переводит их в систему корня.
 */
export function svgFromGeometry({ w, h, shapes }) {
  const hex = (c) =>
    c ? `#${[c.r, c.g, c.b].map((v) => Math.round(v * 255).toString(16).padStart(2, '0')).join('')}` : '#000000';
  const body = shapes
    .flatMap((shape) => {
      const [a, b, c, d, e, f] = shape.matrix.map((v) => round(v, 4));
      const identity = a === 1 && b === 0 && c === 0 && d === 1;
      const transform = identity ? (e || f ? ` transform="translate(${e} ${f})"` : '') : ` transform="matrix(${a} ${b} ${c} ${d} ${e} ${f})"`;
      const opacity = shape.color && shape.color.a < 1 ? ` fill-opacity="${round(shape.color.a, 3)}"` : '';
      return shape.paths.map(
        (p) => `<path d="${p.d}"${p.rule === 'EVENODD' ? ' fill-rule="evenodd"' : ''} fill="${hex(shape.color)}"${opacity}${transform}/>`,
      );
    })
    .join('');
  const W = round(w, 3);
  const H = round(h, 3);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" fill="none">${body}</svg>`;
}

/** Геометрия из ответа REST с geometry=paths: у каждого узла fillGeometry и рамка. */
export function geometryFromRest(document) {
  const root = document.absoluteBoundingBox || { x: 0, y: 0, width: 0, height: 0 };
  const shapes = [];
  const visit = (node) => {
    if (node.visible === false) return;
    if (node.fillGeometry?.length && node.absoluteBoundingBox) {
      /* REST не отдаёт абсолютную матрицу: смещение берётся по рамке, поворот теряется. */
      const solid = (node.fills || []).find((p) => p.type === 'SOLID' && p.visible !== false);
      const rt = node.relativeTransform;
      const rotated = rt && (Math.abs(rt[0][1]) > 1e-6 || Math.abs(rt[1][0]) > 1e-6);
      shapes.push({
        matrix: [1, 0, 0, 1, node.absoluteBoundingBox.x - root.x, node.absoluteBoundingBox.y - root.y],
        paths: node.fillGeometry.map((g) => ({ d: g.path, rule: g.windingRule })),
        color: solid ? { ...solid.color, a: solid.opacity ?? solid.color?.a ?? 1 } : null,
        ...(rotated ? { rotated: true } : {}),
      });
    }
    for (const kid of node.children || []) visit(kid);
  };
  visit(document);
  return { w: root.width, h: root.height, shapes };
}

export async function exportSvg(refs, { client = getRestClient(), cacheDir = DIRS.figma, editor = null, geometry = 'render', dropBackground = false } = {}) {
  const runId = newRunId('figma-svg');
  const dir = await runDir(runId);
  const requests = { tier1: 0 };
  const state = {};
  const byHash = new Map();
  const files = [];
  const failed = [];
  const names = new Set();

  for (const group of groupRefs(refs)) {
    if (!group.nodeIds.length) throw new Error('Для svg нужны узлы: ссылка с node-id или запись ключ:id.');
    const { found, requests: spent } = await ensureNodes(group.fileKey, group.nodeIds, { client, cacheDir, editor });
    addRequests(requests, spent);

    const sources = {};
    if (geometry === 'fill') {
      await withChannels(
        { editor, client, state, fileKey: group.fileKey },
        async () => {
          const res = await editor.geometry(group.fileKey, group.nodeIds);
          for (const id of group.nodeIds) {
            sources[id] = res[id]?.shapes?.length ? { svg: svgFromGeometry(res[id]) } : { error: res[id]?.error || 'у узла нет геометрии заливки' };
          }
        },
        async () => {
          const res = await client.fileNodes(group.fileKey, group.nodeIds, { geometry: true });
          requests.tier1 += 1;
          for (const id of group.nodeIds) {
            const doc = res.nodes?.[id]?.document;
            const geo = doc ? geometryFromRest(doc) : null;
            sources[id] = geo?.shapes.length
              ? { svg: svgFromGeometry(geo), ...(geo.shapes.some((s) => s.rotated) ? { rotated: true } : {}) }
              : { error: 'у узла нет геометрии заливки' };
          }
        },
      );
    } else await withChannels(
      { editor, client, state, fileKey: group.fileKey },
      async () => {
        const res = await editor.render(group.fileKey, group.nodeIds.map((id) => ({ id, format: 'svg' })));
        for (const id of group.nodeIds) sources[id] = res[id]?.svg ? { svg: res[id].svg } : { error: res[id]?.error };
      },
      async () => {
        const res = await client.images(group.fileKey, group.nodeIds, { format: 'svg' });
        requests.tier1 += 1;
        for (const id of group.nodeIds) {
          const url = res.images?.[id];
          sources[id] = url ? { svg: (await client.download(url)).toString('utf8') } : { error: res.err };
        }
      },
    );

    for (const id of group.nodeIds) {
      const ref = refOf(group.fileKey, id);
      if (!sources[id]?.svg) {
        const { snapshot } = found.get(id);
        failed.push(strip({ ref, error: sources[id]?.error || 'Figma не выгрузила SVG: узел пустой или скрыт.', hint: hiddenHint(snapshot, id) }));
        continue;
      }
      const { node, snapshot } = found.get(id);
      const name = slug(node.name) || 'icon';
      const traced = tracedReason(snapshot, node);
      const stripped = traced && dropBackground ? dropBackgroundRect(sources[id].svg) : null;
      const clean = normalizeSvg(stripped ? stripped.svg : sources[id].svg, { prefix: name });
      const hash = crypto.createHash('sha1').update(clean.svg).digest('hex');
      const known = byHash.get(hash);
      if (known) {
        known.refs.push(ref);
        continue;
      }
      const fileName = names.has(name) ? `${name}-${safeId(id)}` : name;
      names.add(fileName);
      const file = path.join(dir, `${fileName}.svg`);
      await fs.writeFile(file, clean.svg, 'utf8');
      const entry = strip({
        refs: [ref],
        name: node.name,
        size: clean.width ? `${clean.width}x${clean.height}` : undefined,
        ...(geometry === 'fill' ? {} : svgOffset(node, clean)),
        monochrome: clean.monochrome,
        color: clean.color || undefined,
        colors: clean.monochrome ? undefined : clean.colors,
        ...(geometry === 'fill' ? { geometry: 'fill' } : {}),
        ...(traced
          ? {
              warning: stripped?.dropped
                ? `${traced}: подложка убрана (dropBackground)`
                : `${traced}. Выгрузите растром (kind: render) или повторите с dropBackground: true — подложка будет убрана`,
            }
          : {}),
        ...(sources[id].rotated
          ? { geometryNote: 'Часть узлов повёрнута, а REST не отдаёт их абсолютную матрицу: поворот потерян. Канал редактора такое рисует верно.' }
          : {}),
        file: artifactRef(file),
      });
      byHash.set(hash, entry);
      files.push(entry);
    }
  }
  const monochrome = files.filter((entry) => entry.monochrome).length;
  return strip({
    runId,
    files,
    failed,
    channel: state.channel,
    editorFallback: state.fallback,
    requests,
    /* Самое частое, что теряют после экспорта: currentColor без color на обёртке = чёрная иконка. */
    note: monochrome
      ? `${monochrome} иконок одноцветные и приходят с currentColor: у каждой задайте color на обёртке в CSS — значение в поле color записи. Без него иконка наследует цвет текста.`
      : undefined,
  });
}

/**
 * Видимое окно картинки при scaleMode CROP, в пикселях исходника.
 *
 * imageTransform - это доли исходника, попавшие в рамку: [[ширина, 0, левый край], [0, высота,
 * верхний край]]. Окно может выходить за картинку (в макете она меньше рамки или сдвинута): тогда
 * left и top отрицательные, а width и height больше исходника. Прижимать его к краям нельзя -
 * картинка сдвигалась и растягивалась. Поворот (ненулевые b и c) и отражение окном не
 * выражаются - тогда null.
 */
export function cropWindow(transform, imageWidth, imageHeight) {
  if (!transform?.[0] || !transform?.[1]) return null;
  const [[a, b, tx], [c, d, ty]] = transform;
  if (Math.abs(b) > 1e-6 || Math.abs(c) > 1e-6) return null;
  const window = {
    left: Math.round(tx * imageWidth),
    top: Math.round(ty * imageHeight),
    width: Math.round(a * imageWidth),
    height: Math.round(d * imageHeight),
  };
  if (window.width <= 0 || window.height <= 0) return null;
  /* Пиксель за краем - погрешность долей, а не пустое поле в макете. */
  for (const [at, size, full] of [['left', 'width', imageWidth], ['top', 'height', imageHeight]]) {
    if (window[at] === -1) window[at] = 0;
    if (window[at] + window[size] === full + 1) window[size] -= 1;
  }
  return window;
}

/**
 * Кадрирование с imageTransform.
 *
 * В редакторе этот режим зовётся CROP, а в форме REST — STRETCH, и отличить его от настоящего
 * растяжения можно только по наличию матрицы. Прогон на «Земском докторе» это и показал: сердце
 * пришло как STRETCH и без этой проверки резалось по центру, а не как в макете.
 */
export const isCropped = (paint) => paint.scaleMode === 'CROP' || (paint.scaleMode === 'STRETCH' && Boolean(paint.transform));

/** Размер исходника с учётом EXIF: снимок с телефона лежит боком, а Figma показывает его прямо. */
async function orientedSize(input) {
  const meta = await sharp(input).metadata();
  const turned = (meta.orientation || 1) >= 5;
  return { width: turned ? meta.height : meta.width, height: turned ? meta.width : meta.height, meta };
}

/**
 * Во сколько раз от рамки в исходнике хватает пикселей. Крупнее - уже растягивание: файл 400x200
 * приезжал как 2000x1000, мыльный и вдесятеро тяжелее.
 */
export function sourceScale(paint, box, width, height) {
  const byWidth = (value) => value / box.w;
  const byHeight = (value) => value / box.h;
  const window = isCropped(paint) ? cropWindow(paint.transform, width, height) : null;
  if (window) return Math.min(byWidth(window.width), byHeight(window.height));
  if (paint.scaleMode === 'FIT') return Math.max(byWidth(width), byHeight(height));
  return Math.min(byWidth(width), byHeight(height));
}

/** Окно, выходящее за картинку: видимая часть на своём месте, остальное прозрачно, как в Figma. */
async function extractWindow(input, window, iw, ih, w, h) {
  const left = Math.max(0, window.left);
  const top = Math.max(0, window.top);
  const right = Math.min(iw, window.left + window.width);
  const bottom = Math.min(ih, window.top + window.height);
  const background = { r: 0, g: 0, b: 0, alpha: 0 };
  if (right <= left || bottom <= top) return sharp({ create: { width: w, height: h, channels: 4, background } });
  const visible = sharp(input).autoOrient().extract({ left, top, width: right - left, height: bottom - top });
  if (right - left === window.width && bottom - top === window.height) return visible.resize(w, h, { fit: 'fill' });
  const kx = w / window.width;
  const ky = h / window.height;
  const x = Math.min(w - 1, Math.round((left - window.left) * kx));
  const y = Math.min(h - 1, Math.round((top - window.top) * ky));
  const pw = Math.min(w - x, Math.max(1, Math.round((right - left) * kx)));
  const ph = Math.min(h - y, Math.max(1, Math.round((bottom - top) * ky)));
  const part = await visible.resize(pw, ph, { fit: 'fill' }).png().toBuffer();
  return sharp({ create: { width: w, height: h, channels: 4, background } }).composite([{ input: part, left: x, top: y }]);
}

export async function cropImageFill(input, box, paint, scale) {
  const { width: iw, height: ih } = await orientedSize(input);
  const w = Math.max(1, Math.round(box.w * scale));
  const h = Math.max(1, Math.round(box.h * scale));
  let pipeline = sharp(input).autoOrient();
  if (isCropped(paint)) {
    const window = cropWindow(paint.transform, iw, ih);
    pipeline = window ? await extractWindow(input, window, iw, ih, w, h) : pipeline.resize(w, h, { fit: 'cover' });
  } else if (paint.scaleMode === 'FIT') {
    pipeline = pipeline.resize(w, h, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } });
  } else if (paint.scaleMode === 'STRETCH') {
    pipeline = pipeline.resize(w, h, { fit: 'fill' });
  } else if (paint.scaleMode !== 'TILE') {
    pipeline = pipeline.resize(w, h, { fit: 'cover' });
  }
  return pipeline.webp({ quality: 90 }).toBuffer();
}

/**
 * Имя файла картинки-заливки. Две заливки одного узла раньше ложились в один файл: вторая
 * перезаписывала первую, а в ответе было два элемента с одинаковым file. Номер заливки — по
 * видимым картинкам узла, с единицы.
 */
export function imageFileName(node, scale, fill = null) {
  return `${slug(node.name) || 'image'}-${safeId(node.id)}${fill == null ? '' : `-f${fill + 1}`}@${scale}x.webp`;
}

/**
 * На сколько svg больше узла и с какой стороны.
 *
 * Figma рисует svg по границам отрисовки: внешний штрих, тень и обводка контуром раздувают его,
 * и выноска приезжала с полями 2.67px, которые агент пересчитывал вручную. Поля берутся из
 * absoluteRenderBounds снимка; если их нет, а размер svg отличается от узла, — поровну по краям.
 * Ставить svg надо в (x − left, y − top) узла.
 */
export function svgOffset(node, svg) {
  if (!node?.box) return {};
  const box = `${round(node.box.w)}x${round(node.box.h)}`;
  if (node.render) {
    const pad = {
      left: round(node.box.x - node.render.x),
      top: round(node.box.y - node.render.y),
      right: round(node.render.x + node.render.w - (node.box.x + node.box.w)),
      bottom: round(node.render.y + node.render.h - (node.box.y + node.box.h)),
    };
    if (Object.values(pad).every((v) => Math.abs(v) < 0.5)) return {};
    return { box, offset: { ...pad, by: 'renderBounds' } };
  }
  if (!svg?.width || !svg?.height) return {};
  const dx = svg.width - node.box.w;
  const dy = svg.height - node.box.h;
  if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) return {};
  return { box, offset: { left: round(dx / 2), top: round(dy / 2), right: round(dx / 2), bottom: round(dy / 2), by: 'size' } };
}

/* Линейная часть матрицы [[a, c], [b, d]] из поворота (по часовой, градусы) и отражения снимка. */
export function linearOf({ rotation = 0, flip } = {}) {
  const rad = (rotation * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const sx = flip === 'x' ? -1 : 1;
  const sy = flip === 'y' ? -1 : 1;
  return [
    [cos * sx, -sin * sy],
    [sin * sx, cos * sy],
  ];
}

const mul = (p, q) => [
  [p[0][0] * q[0][0] + p[0][1] * q[1][0], p[0][0] * q[0][1] + p[0][1] * q[1][1]],
  [p[1][0] * q[0][0] + p[1][1] * q[1][0], p[1][0] * q[0][1] + p[1][1] * q[1][1]],
];

/**
 * Итоговая ориентация узла в снимке: его матрица, умноженная на матрицы предков до корня снимка.
 * Отражённая группа отражает и картинку внутри, хотя у самой картинки матрица единичная.
 */
export function orientationInSnapshot(snapshot, node) {
  let m = linearOf(node);
  for (let up = snapshot.nodes[node.parent]; up; up = snapshot.nodes[up.parent]) m = mul(linearOf(up), m);
  return orientationOf(m);
}

/**
 * Применить ориентацию к готовой картинке. sharp отражает всегда до поворота, а матрица снимка
 * раскладывается как rotate(θ) · scale(−1) — порядок совпадает.
 */
export async function orientImage(buffer, { rotation, flip, imageRotation } = {}) {
  let pipeline = sharp(buffer);
  if (flip === 'x') pipeline = pipeline.flop();
  if (flip === 'y') pipeline = pipeline.flip();
  const turn = (rotation || 0) + (imageRotation || 0);
  if (turn % 360) pipeline = pipeline.rotate(turn, { background: { r: 0, g: 0, b: 0, alpha: 0 } });
  return pipeline.webp({ quality: 90 }).toBuffer();
}

/**
 * Ориентация целевых узлов. Снимок с матрицами (канал редактора) отвечает сам, с учётом
 * предков. Снимок по REST матриц не несёт — без geometry=paths их нет, — и тогда матрицы
 * спрашиваются отдельно: у редактора абсолютные, у REST собственные узла (предки не учтены).
 */
async function orientations(group, targets, { editor, client, requests }) {
  const out = new Map();
  const missing = [];
  for (const target of targets) {
    if (target.snapshot.transforms) out.set(target.node.id, { ...orientationInSnapshot(target.snapshot, target.node), by: 'snapshot' });
    else missing.push(target.node.id);
  }
  const ids = [...new Set(missing)];
  if (!ids.length) return { out, unknown: [] };
  const state = {};
  try {
    await withChannels(
      { editor: editor?.transforms ? editor : null, client, state, fileKey: group.fileKey },
      async () => {
        const res = await editor.transforms(group.fileKey, ids);
        for (const id of ids) {
          if (!res[id]?.absolute) continue;
          const images = res[id].images || [];
          out.set(id, { ...orientationOf(res[id].absolute), by: 'editor', images });
        }
      },
      async () => {
        const res = await client.fileNodes(group.fileKey, ids, { geometry: true, depth: 1 });
        requests.tier1 += 1;
        for (const id of ids) {
          const doc = res.nodes?.[id]?.document;
          if (!doc?.relativeTransform) continue;
          out.set(id, { ...orientationOf(doc.relativeTransform), by: 'rest', ownOnly: true });
        }
      },
    );
  } catch {
    /* Матрицы не достались — картинки всё равно выгружаются, а ответ говорит, что ориентация неизвестна. */
  }
  return { out, unknown: ids.filter((id) => !out.has(id)) };
}

/**
 * Растровые заливки узлов и их исходники в кэше - общее для original и placed.
 * Исходник лежит по imageRef, то есть по содержимому: от версии макета он не зависит.
 */
async function imageSources(group, found, { client, cacheDir, editor, state, requests, withoutImages }) {
  const targets = [];
  for (const id of group.nodeIds) {
    const { snapshot } = found.get(id);
    const before = targets.length;
    walk(snapshot, id, (node) => {
      if (node.visible === false) return false;
      const own = node.box ? (node.fills || []).filter((paint) => paint.kind === 'image') : [];
      own.forEach((paint, fill) => targets.push({ node, paint, fill, fills: own.length, snapshot }));
      return true;
    });
    if (targets.length === before) withoutImages.push(refOf(group.fileKey, id));
  }
  const original = (ref) => path.join(cacheDir, group.fileKey, 'images', ref);
  const errors = {};
  const needed = [];
  for (const ref of new Set(targets.map((target) => target.paint.ref))) {
    if (!(await exists(original(ref)))) needed.push(ref);
  }
  if (needed.length) {
    await withChannels(
      { editor, client, state, fileKey: group.fileKey },
      async () => {
        const res = await editor.images(group.fileKey, needed);
        for (const ref of needed) {
          if (res[ref]?.base64) await writeFile(original(ref), Buffer.from(res[ref].base64, 'base64'));
          else errors[ref] = res[ref]?.error;
        }
      },
      async () => {
        const fills = await client.imageFills(group.fileKey);
        requests.tier2 += 1;
        const urls = fills.meta?.images ?? fills.images ?? {};
        for (const ref of needed) {
          if (urls[ref]) {
            delete errors[ref];
            await writeFile(original(ref), await client.download(urls[ref]));
          } else {
            errors[ref] = 'Figma не отдала файл заливки.';
          }
        }
      },
    );
  }
  return { targets, errors, original };
}

const EXT = { jpeg: 'jpg', svg: 'svg', heif: 'heic' };
const percent = (value) => `${round(value * 100)}%`;

/**
 * CSS, которым исходник ставится как в макете: рамка с overflow: hidden и картинка внутри неё.
 * Поворот кадрирования так не выразить - тогда css нет, а нужен kind: "placed".
 */
export function placementCss(paint, box, width, height) {
  if (isCropped(paint)) {
    const window = cropWindow(paint.transform, width, height);
    if (!window) return null;
    return {
      wrapper: 'position:relative;overflow:hidden',
      image: `position:absolute;max-width:none;width:${percent(width / window.width)};height:${percent(height / window.height)};left:${percent(-window.left / window.width)};top:${percent(-window.top / window.height)}`,
    };
  }
  if (paint.scaleMode === 'TILE') {
    const k = paint.scalingFactor ?? 1;
    return { wrapper: `background-repeat:repeat;background-size:${round(width * k)}px ${round(height * k)}px` };
  }
  const fit = { FIT: 'contain', STRETCH: 'fill' }[paint.scaleMode] ?? 'cover';
  return { image: `width:100%;height:100%;object-fit:${fit}` };
}

/**
 * Исходники заливок байт в байт: тот файл, который дизайнер положил в макет, без кадрирования,
 * пережатия и смены формата. Одна картинка в десяти местах - один файл и десять uses, у каждого
 * свой размер рамки и CSS, которым картинка встаёт как в макете.
 */
export async function exportOriginals(refs, { client = getRestClient(), cacheDir = DIRS.figma, editor = null } = {}) {
  const runId = newRunId('figma-original');
  const dir = await runDir(runId);
  const requests = { tier1: 0, tier2: 0 };
  const state = {};
  const failed = [];
  const withoutImages = [];
  const byRef = new Map();
  const names = new Set();

  for (const group of groupRefs(refs)) {
    if (!group.nodeIds.length) throw new Error('Для original нужны узлы: ссылка с node-id или запись ключ:id.');
    const { found, requests: spent } = await ensureNodes(group.fileKey, group.nodeIds, { client, cacheDir, editor });
    addRequests(requests, spent);
    const { targets, errors, original } = await imageSources(group, found, { client, cacheDir, editor, state, requests, withoutImages });

    for (const { node, paint, snapshot } of targets) {
      const ref = refOf(group.fileKey, node.id);
      const source = original(paint.ref);
      if (!(await exists(source))) {
        failed.push({ ref, error: `Нет файла заливки ${paint.ref}: ${errors[paint.ref] || 'не выгрузился'}` });
        continue;
      }
      let entry = byRef.get(paint.ref);
      if (!entry) {
        const { width, height, meta } = await orientedSize(source);
        const stem = slug(node.name) || 'image';
        const name = names.has(stem) ? `${stem}-${paint.ref.slice(0, 8)}` : stem;
        names.add(name);
        const file = path.join(dir, `${name}.${EXT[meta.format] || meta.format}`);
        await fs.copyFile(source, file);
        entry = strip({
          name: node.name,
          imageRef: paint.ref,
          format: meta.format,
          size: `${width}x${height}`,
          bytes: (await fs.stat(file)).size,
          frames: meta.pages > 1 ? meta.pages : undefined,
          note:
            (meta.orientation || 1) > 1
              ? `Поворот записан в EXIF (${meta.orientation}): браузер его применит, а при перекодировании без него картинка ляжет боком.`
              : undefined,
          file: artifactRef(file),
        });
        /* После strip: пустой список он бы выбросил. */
        entry.uses = [];
        entry.dims = { width, height };
        byRef.set(paint.ref, entry);
      }
      const turned = snapshot.transforms ? orientationInSnapshot(snapshot, node) : {};
      const css = placementCss(paint, node.box, entry.dims.width, entry.dims.height);
      entry.uses.push(
        strip({
          ref,
          box: `${round(node.box.w)}x${round(node.box.h)}`,
          scaleMode: paint.scaleMode,
          css: css ?? undefined,
          cssNote: css ? undefined : 'Кадрирование с поворотом или отражением: в CSS не выражается, возьмите kind: "placed".',
          opacity: paint.opacity,
          rotation: turned.rotation || undefined,
          flip: turned.flip,
        }),
      );
    }
  }
  const originals = [...byRef.values()].map(({ dims, ...entry }) => entry);
  return strip({
    runId,
    originals,
    failed,
    withoutImages,
    channel: state.channel,
    editorFallback: state.fallback,
    requests,
    note: 'Файлы - исходники из макета без обработки. Как картинка стоит в макете - в uses[].css; готовый кадр как в макете - kind: "placed".',
  });
}

/**
 * Чего кадрирование исходника не передаёт.
 *
 * need - без рендера узла картинка неверна (поворот кадрирования, цветокоррекция); want - файл
 * верен, но вид узла довершает CSS (скругление, прозрачность): рендер ради этого берётся, только
 * когда он бесплатен. Рендерить можно лишь узел без детей: у фона секции в файл попали бы тексты.
 */
export function placedNeeds(snapshot, node, paint, size) {
  const need = [];
  const want = [];
  if (isCropped(paint) && !cropWindow(paint.transform, size.width, size.height)) need.push('кадрирование с поворотом или отражением');
  if (paint.filters) need.push('цветокоррекция заливки');
  if (node.radius) want.push('скругление');
  if ((node.opacity ?? 1) < 1 || (paint.opacity ?? 1) < 1) want.push('прозрачность');
  if ((node.fills || []).length > 1) want.push('несколько заливок');
  const leaf = !childNodes(snapshot, node).some((kid) => kid.visible !== false);
  const siblings = snapshot.nodes[node.parent] ? childNodes(snapshot, snapshot.nodes[node.parent]) : [];
  const mask = siblings.slice(0, siblings.indexOf(node)).findLast((kid) => kid.isMask && kid.visible !== false);
  return { need, want, leaf, maskedBy: mask ? { mask: mask.id, parent: node.parent } : null };
}

export async function exportImages(
  refs,
  { client = getRestClient(), cacheDir = DIRS.figma, editor = null, scales = [1, 2], applyTransform = false, upscale = false } = {},
) {
  const runId = newRunId('figma-images');
  const dir = await runDir(runId);
  const requests = { tier1: 0, tier2: 0 };
  const state = {};
  const images = [];
  const failed = [];
  const withoutImages = [];
  const byHash = new Map();
  const byRender = [];
  let oriented = 0;
  const unknownOrientation = [];

  for (const group of groupRefs(refs)) {
    if (!group.nodeIds.length) throw new Error('Для image нужны узлы: ссылка с node-id или запись ключ:id.');
    const { found, requests: spent } = await ensureNodes(group.fileKey, group.nodeIds, { client, cacheDir, editor });
    addRequests(requests, spent);

    const { targets, errors, original } = await imageSources(group, found, { client, cacheDir, editor, state, requests, withoutImages });
    if (!targets.length) continue;

    const { out: orient, unknown } = await orientations(group, targets, { editor, client, requests });
    unknownOrientation.push(...unknown.map((id) => refOf(group.fileKey, id)));

    for (const { node, paint, fill, fills, snapshot } of targets) {
      const ref = refOf(group.fileKey, node.id);
      const o = orient.get(node.id);
      /* Поворот картинки внутри заливки — у редактора из самого узла, у снимка из краски. */
      const imageRotation = o?.images?.find((image) => image.ref === paint.ref)?.rotation ?? paint.rotation ?? 0;
      const transform =
        (o && (o.rotation || o.flip)) || imageRotation % 360
          ? strip({
              rotation: o?.rotation,
              flip: o?.flip,
              imageRotation: imageRotation % 360 ? imageRotation : undefined,
              by: o?.by,
              ownOnly: o?.ownOnly,
              css: [o?.rotation ? `rotate(${round(o.rotation)}deg)` : null, o?.flip === 'x' ? 'scaleX(-1)' : o?.flip === 'y' ? 'scaleY(-1)' : null].filter(Boolean).join(' ') || undefined,
              applied: applyTransform,
            })
          : null;
      if (!(await exists(original(paint.ref)))) {
        failed.push({ ref, error: `Нет файла заливки ${paint.ref}: ${errors[paint.ref] || 'не выгрузился'}` });
        continue;
      }
      const source = await orientedSize(original(paint.ref));
      const needs = placedNeeds(snapshot, node, paint, source);
      const masked = needs.maskedBy
        ? `В макете картинку обрезает маска ${needs.maskedBy.mask}: в файле обрезки нет. Вид с маской - kind: "render" по ${refOf(group.fileKey, needs.maskedBy.parent)}.`
        : null;
      const free = Boolean(editor && (await editor.usable(group.fileKey)));
      if (needs.leaf && fill === 0 && (needs.need.length || (needs.want.length && free && !transform))) {
        byRender.push({ ref, node, reasons: [...needs.need, ...needs.want], required: needs.need.length > 0, masked });
        if (needs.need.length) continue;
      }
      const enough = paint.scaleMode === 'TILE' ? 1 : sourceScale(paint, node.box, source.width, source.height);
      const wanted = [...new Set(scales.map((s) => (upscale || paint.scaleMode === 'TILE' ? s : Math.min(s, round(enough, 3)))))];
      for (const s of wanted) {
        let buffer = await cropImageFill(original(paint.ref), node.box, paint, s);
        if (transform && applyTransform) buffer = await orientImage(buffer, { rotation: transform.rotation, flip: transform.flip, imageRotation: transform.imageRotation });
        if (transform) oriented += 1;
        /* Одинаковые пиксели с разной ориентацией в макете — разные записи: у каждой свой transform. */
        const hash = crypto.createHash('sha1').update(buffer).update(JSON.stringify(transform)).digest('hex');
        const known = byHash.get(hash);
        if (known) {
          if (!known.refs.includes(ref)) known.refs.push(ref);
          continue;
        }
        const file = path.join(dir, imageFileName(node, s, fills > 1 ? fill : null));
        await fs.writeFile(file, buffer);
        const meta = await sharp(buffer).metadata();
        const remarks = [masked];
        if (isCropped(paint) && !cropWindow(paint.transform, source.width, source.height)) {
          remarks.push('Кадрирование с поворотом не выражается без трансформации: отдано заполнение по cover.');
        } else if (paint.scaleMode === 'TILE') {
          remarks.push('Плитка: отдан исходник, повтор задаётся в CSS.');
        } else if (s > enough * 1.01) {
          remarks.push(`Файл растянут: в исходнике пикселей хватает только на масштаб ${round(enough, 2)}.`);
        } else if (s < Math.max(...scales)) {
          remarks.push(`Масштаб ограничен исходником (${source.width}x${source.height}): крупнее было бы растягивание.`);
        }
        if (source.meta.pages > 1) remarks.push('Исходник анимирован, здесь только первый кадр. Анимация - kind: "original".');
        if (needs.want.length) remarks.push(`В файле нет: ${needs.want.join(', ')} - задайте в CSS.`);
        const note = remarks.filter(Boolean).join(' ') || undefined;
        const entry = strip({
          refs: [ref],
          name: node.name,
          by: 'crop',
          scaleMode: paint.scaleMode,
          ...(fills > 1 ? { fill: fill + 1, fills } : {}),
          scale: s,
          size: `${meta.width}x${meta.height}`,
          source: `${source.width}x${source.height}`,
          bytes: buffer.length,
          note,
          transform: transform || undefined,
          file: artifactRef(file),
        });
        byHash.set(hash, entry);
        images.push(entry);
      }
    }
  }
  /*
   * Узлы, вид которых кадрированием не передать, рисует сама Figma. Нужные обязательно - любым
   * каналом; довершающие (скругление, прозрачность) - только редактором, лимит REST на них не тратим.
   */
  if (byRender.length) {
    const drawn = [];
    for (const s of scales) {
      try {
        const res = await exportRender(byRender.map((item) => item.ref), { client, cacheDir, editor, scale: s, tiles: false });
        addRequests(requests, res.requests);
        state.channel ??= res.channel;
        const byRef = new Map(res.renders.map((render) => [render.ref, render]));
        for (const item of byRender) drawn.push({ ...byRef.get(item.ref), item, s });
      } catch (err) {
        for (const item of byRender) drawn.push({ item, s, error: err.message });
      }
    }
    for (const { item, s, image, size, error } of drawn) {
      if (image) {
        /* Рендер заменяет кадрированный вариант того же узла: два файла на одно место путают. */
        for (let i = images.length - 1; i >= 0; i -= 1) {
          if (images[i].by === 'crop' && images[i].refs.includes(item.ref) && images[i].refs.length === 1) images.splice(i, 1);
        }
        images.push(
          strip({
            refs: [item.ref],
            name: item.node.name,
            by: 'render',
            scale: s,
            size,
            note: [`Нарисован Figma целиком, вместе с: ${item.reasons.join(', ')}. В CSS этого не повторяйте.`, item.masked].filter(Boolean).join(' '),
            file: image,
          }),
        );
      } else if (item.required) {
        failed.push({ ref: item.ref, error: `Без рендера узла картинка неверна (${item.reasons.join(', ')}), а рендер не получен: ${error}` });
      }
    }
  }

  const notes = [];
  if (oriented) {
    notes.push(
      applyTransform
        ? 'Ориентация из макета применена к файлам (transform.applied): ставьте картинку без своего transform.'
        : 'У части картинок есть трансформация узла или заливки (transform): Figma рисует их отражёнными или повёрнутыми, а файл отдан как в исходнике. Либо повторите с applyTransform: true — ориентация войдёт в файл, — либо задайте элементу transform из transform.css.',
    );
  }
  if (images.some((image) => image.transform?.ownOnly)) notes.push('Ориентация взята из матрицы самого узла (REST): отражение или поворот предков в ней не учтены.');
  if (unknownOrientation.length) notes.push(`Ориентацию узлов ${unknownOrientation.join(', ')} узнать не удалось (матрицы не пришли): сверьте картинку с рендером (kind: render).`);
  return strip({
    runId,
    images,
    failed,
    withoutImages,
    channel: state.channel,
    editorFallback: state.fallback,
    requests,
    ...(notes.length ? { transformNote: notes.join(' ') } : {}),
  });
}

/*
 * Трейс растра: «Traced Image» или кадр со светлой сплошной заливкой и вектором поверх.
 *
 * Логотип «РКЦ «Прогресс»» был узлом Traced Image — белая заливка кадра плюс векторный трейс со
 * смещением −0.96px. svg-экспорт отдал белый rect под путём: на тёмном фоне по краю тонкая белая
 * линия, а вид инвертирован относительно макета. Такой узел по умолчанию выгружают растром, а
 * если нужен svg — без подложки (dropBackground).
 */
const isLight = (paint) => paint?.kind === 'solid' && (paint.color.a ?? 1) > 0.9 && paint.color.r > 230 && paint.color.g > 230 && paint.color.b > 230;

export function tracedReason(snapshot, node) {
  if (/traced image|трассир/i.test(node.name || '')) return 'трейс растра (Traced Image): под вектором подложка кадра, svg отдаст её прямоугольником';
  if (!['FRAME', 'GROUP', 'COMPONENT', 'INSTANCE'].includes(node.type) || !node.box) return null;
  const fills = node.fills || [];
  if (!fills.length || !isLight(fills[fills.length - 1])) return null;
  const kids = (node.children || []).map((id) => snapshot.nodes[id]).filter(Boolean);
  const vectors = kids.filter((kid) => ['VECTOR', 'BOOLEAN_OPERATION'].includes(kid.type) && kid.box);
  if (!vectors.length || vectors.length !== kids.length) return null;
  const area = node.box.w * node.box.h;
  const covered = Math.max(...vectors.map((kid) => kid.box.w * kid.box.h));
  return area && covered / area > 0.7 ? 'белая подложка кадра под вектором: на тёмном фоне svg даст белый прямоугольник и кромку' : null;
}

/** Убрать светлый прямоугольник-подложку во весь viewBox — первый такой элемент в файле. */
export function dropBackgroundRect(svg) {
  const view = /viewBox="\s*[-\d.]+\s+[-\d.]+\s+([\d.]+)\s+([\d.]+)"/.exec(svg);
  const [w, h] = view ? [Number(view[1]), Number(view[2])] : [null, null];
  let dropped = false;
  const out = svg.replace(/<rect\b[^>]*\/>/g, (tag) => {
    if (dropped) return tag;
    const fill = /fill="([^"]+)"/.exec(tag)?.[1]?.toLowerCase();
    const rw = Number(/width="([\d.]+)"/.exec(tag)?.[1]);
    const rh = Number(/height="([\d.]+)"/.exec(tag)?.[1]);
    const light = fill && /^(white|#fff|#ffffff|#fefefe|#fdfdfd)$/.test(fill);
    const full = !w || (Math.abs(rw - w) < 2 && Math.abs(rh - h) < 2);
    if (light && full) {
      dropped = true;
      return '';
    }
    return tag;
  });
  return { svg: out, dropped };
}
