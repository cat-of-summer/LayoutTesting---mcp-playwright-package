/**
 * Начертание текста: макет против вёрстки на одной картинке и в числах.
 *
 * Вопрос "в вёрстке толще?" раньше стоил десятка шагов: скачать шрифт, разобрать таблицы TTF,
 * собрать плашки вручную. Здесь он закрывается одним вызовом (figma_compare с mode: "typeface"):
 * рендер текстового узла из редактора Figma и тот же текст в браузере в одном масштабе, наложение
 * по базовой линии, толщина штриха и ширина строки, параметры шрифта с обеих сторон и файл, которым
 * браузер на самом деле рисовал.
 *
 * Рендер Figma - только канал редактора (exportAsync PNG с useAbsoluteBounds: рамка узла, а не
 * чернила): REST на Starter слишком дорог для вопроса про одну строку.
 *
 * Файл шрифта со стороны браузера определяется по CDP: CSS.getPlatformFontsForNode называет
 * шрифт, которым реально нарисованы глифы (имя, PostScript-имя, веб-шрифт или системный), а
 * @font-face из всех таблиц стилей, включая чужие домены (Google Fonts), - откуда он взят. Сам файл
 * скачивается и читается: имя, начертание и usWeightClass из таблиц name и OS/2, оси из fvar. Так
 * видны частые источники "жирнее макета": синтетический bold поверх обычного файла, вес
 * в @font-face, не совпадающий с файлом, и подмена веб-шрифта системным.
 *
 * Со стороны Figma путь к файлу Plugin API не отдаёт: известно семейство и начертание, есть ли
 * шрифт в редакторе стенда и какие начертания семейства там доступны (listAvailableFontsAsync),
 * оси вариативного шрифта и hasMissingFont - без шрифта Figma рисует подменой, и картинке верить
 * нельзя.
 */
import zlib from 'node:zlib';
import path from 'node:path';
import fs from 'node:fs/promises';
import sharp from 'sharp';
import { artifactRef, newRunId, runDir } from '../artifacts.js';
import { buildExpression } from './scripts.js';
import { parseFigmaRef, refOf } from './url.js';
import { familyKey, firstFamily } from './compare.js';
import { editorChannel } from './editor.js';
import { gotoAndSettle, sessionAt, withSession } from '../browser/pool.js';

const round = (value, digits = 2) => (Number.isFinite(value) ? Math.round(value * 10 ** digits) / 10 ** digits : value);
const MAX_FONT_BYTES = 8 * 1024 * 1024;
/* Поля вокруг текста в CSS px: выносные элементы глифов выходят за рамку строки. */
const PAD = 4;

/* ------------------------------------------------------------------------------------------ */
/* Файл шрифта: TTF/OTF, WOFF, WOFF2 → имя, начертание, вес, оси.                               */
/* ------------------------------------------------------------------------------------------ */

/* Известные таблицы WOFF2 по индексу флага (спецификация WOFF2, 5.1). */
const WOFF2_TAGS = [
  'cmap', 'head', 'hhea', 'hmtx', 'maxp', 'name', 'OS/2', 'post', 'cvt ', 'fpgm', 'glyf', 'loca', 'prep', 'CFF ', 'VORG', 'EBDT',
  'EBLC', 'gasp', 'hdmx', 'kern', 'LTSH', 'PCLT', 'VDMX', 'vhea', 'vmtx', 'BASE', 'GDEF', 'GPOS', 'GSUB', 'EBSC', 'JSTF', 'MATH',
  'CBDT', 'CBLC', 'COLR', 'CPAL', 'SVG ', 'sbix', 'acnt', 'avar', 'bdat', 'bloc', 'bsln', 'cvar', 'fdsc', 'feat', 'fmtx', 'fvar',
  'gvar', 'hsty', 'just', 'lcar', 'mort', 'morx', 'opbd', 'prop', 'trak', 'Zapf', 'Silf', 'Glat', 'Gloc', 'Feat', 'Sill',
];

const tagAt = (buf, at) => buf.toString('latin1', at, at + 4);

/** Нужные таблицы шрифта как отдельные буферы: name, OS/2, fvar. */
export function fontTables(input, wanted = ['name', 'OS/2', 'fvar']) {
  const buf = Buffer.from(input);
  const signature = tagAt(buf, 0);
  const out = {};
  if (signature === 'wOFF') {
    const count = buf.readUInt16BE(12);
    for (let i = 0; i < count; i += 1) {
      const at = 44 + i * 20;
      const tag = tagAt(buf, at);
      if (!wanted.includes(tag)) continue;
      const offset = buf.readUInt32BE(at + 4);
      const compLength = buf.readUInt32BE(at + 8);
      const origLength = buf.readUInt32BE(at + 12);
      const data = buf.subarray(offset, offset + compLength);
      out[tag] = compLength < origLength ? zlib.inflateSync(data) : Buffer.from(data);
    }
    return { format: 'woff', tables: out };
  }
  if (signature === 'wOF2') {
    if (tagAt(buf, 4) === 'ttcf') throw new Error('коллекция шрифтов в WOFF2 не разбирается');
    const count = buf.readUInt16BE(12);
    const compressed = buf.readUInt32BE(20);
    let at = 48;
    const base128 = () => {
      let value = 0;
      for (let i = 0; i < 5; i += 1) {
        const byte = buf[at];
        at += 1;
        value = value * 128 + (byte & 0x7f);
        if (!(byte & 0x80)) return value;
      }
      throw new Error('битый UIntBase128 в WOFF2');
    };
    const dir = [];
    for (let i = 0; i < count; i += 1) {
      const flags = buf[at];
      at += 1;
      const index = flags & 0x3f;
      let tag = WOFF2_TAGS[index];
      if (index === 63) {
        tag = tagAt(buf, at);
        at += 4;
      }
      const version = flags >> 6;
      const origLength = base128();
      /* glyf и loca преобразованы при версии 0, остальные таблицы - при ненулевой. */
      const transformed = tag === 'glyf' || tag === 'loca' ? version !== 3 : version !== 0;
      const length = transformed ? base128() : origLength;
      dir.push({ tag, length });
    }
    const stream = zlib.brotliDecompressSync(buf.subarray(at, at + compressed));
    let offset = 0;
    for (const { tag, length } of dir) {
      if (wanted.includes(tag)) out[tag] = stream.subarray(offset, offset + length);
      offset += length;
    }
    return { format: 'woff2', tables: out };
  }
  const sfnt = buf.readUInt32BE(0);
  if (sfnt !== 0x00010000 && signature !== 'OTTO' && signature !== 'true') throw new Error(`не шрифт: сигнатура ${JSON.stringify(signature)}`);
  const count = buf.readUInt16BE(4);
  for (let i = 0; i < count; i += 1) {
    const at = 12 + i * 16;
    const tag = tagAt(buf, at);
    if (!wanted.includes(tag)) continue;
    const offset = buf.readUInt32BE(at + 8);
    const length = buf.readUInt32BE(at + 12);
    out[tag] = buf.subarray(offset, offset + length);
  }
  return { format: signature === 'OTTO' ? 'otf' : 'ttf', tables: out };
}

function nameRecords(table) {
  if (!table || table.length < 6) return {};
  const count = table.readUInt16BE(2);
  const strings = table.readUInt16BE(4);
  const best = {};
  for (let i = 0; i < count; i += 1) {
    const at = 6 + i * 12;
    if (at + 12 > table.length) break;
    const platform = table.readUInt16BE(at);
    const language = table.readUInt16BE(at + 4);
    const id = table.readUInt16BE(at + 6);
    const length = table.readUInt16BE(at + 8);
    const offset = strings + table.readUInt16BE(at + 10);
    const raw = table.subarray(offset, offset + length);
    let value;
    /* Windows (3) и Unicode (0) - UTF-16BE, Mac (1) - однобайтовая латиница. */
    if (platform === 3 || platform === 0) {
      const swapped = Buffer.from(raw.subarray(0, raw.length - (raw.length % 2)));
      swapped.swap16();
      value = swapped.toString('utf16le');
    } else if (platform === 1) value = raw.toString('latin1');
    else continue;
    /* Английская запись Windows - лучшая, остальные - запасные. */
    const rank = platform === 3 && language === 0x409 ? 3 : platform === 3 ? 2 : 1;
    if (!best[id] || best[id].rank < rank) best[id] = { rank, value };
  }
  return Object.fromEntries(Object.entries(best).map(([id, entry]) => [id, entry.value]));
}

/** Что написано в самом файле шрифта: имена, вес, курсив, оси вариативного шрифта. */
export function fontFileInfo(input) {
  const { format, tables } = fontTables(input);
  const names = nameRecords(tables.name);
  const os2 = tables['OS/2'];
  const info = {
    format,
    family: names[16] || names[1],
    subfamily: names[17] || names[2],
    fullName: names[4],
    postScriptName: names[6],
  };
  if (os2 && os2.length >= 64) {
    info.weightClass = os2.readUInt16BE(4);
    info.widthClass = os2.readUInt16BE(6);
    const selection = os2.readUInt16BE(62);
    if (selection & 1) info.italic = true;
  }
  const fvar = tables.fvar;
  if (fvar && fvar.length >= 16) {
    const offset = fvar.readUInt16BE(4);
    const count = fvar.readUInt16BE(8);
    const size = fvar.readUInt16BE(10);
    const axes = {};
    for (let i = 0; i < count; i += 1) {
      const at = offset + i * size;
      if (at + 16 > fvar.length) break;
      axes[tagAt(fvar, at)] = {
        min: round(fvar.readInt32BE(at + 4) / 65536),
        default: round(fvar.readInt32BE(at + 8) / 65536),
        max: round(fvar.readInt32BE(at + 12) / 65536),
      };
    }
    if (Object.keys(axes).length) info.axes = axes;
  }
  return Object.fromEntries(Object.entries(info).filter(([, value]) => value !== undefined && value !== ''));
}

/* ------------------------------------------------------------------------------------------ */
/* @font-face: разбор правил и выбор того, что браузер взял для веса, стиля и символов.         */
/* ------------------------------------------------------------------------------------------ */

const unquote = (value) => String(value || '').trim().replace(/^["']|["']$/g, '');

/** @font-face из текста таблицы стилей. base - адрес таблицы: относительно него src. */
export function parseFontFaces(cssText, base) {
  const faces = [];
  const re = /@font-face\s*\{([^}]*)\}/gi;
  let match;
  while ((match = re.exec(cssText))) {
    const body = match[1];
    const prop = (name) => {
      const found = new RegExp(`(?:^|[;\\s])${name}\\s*:\\s*([^;]+)`, 'i').exec(body);
      return found ? found[1].trim() : null;
    };
    const src = prop('src') || '';
    const urls = [];
    const locals = [];
    for (const part of src.split(/,(?![^(]*\))/)) {
      const url = /url\(\s*(['"]?)([^'")]+)\1\s*\)/i.exec(part);
      const local = /local\(\s*(['"]?)([^'")]+)\1\s*\)/i.exec(part);
      const format = /format\(\s*['"]?([^'")]+)['"]?\s*\)/i.exec(part);
      if (url) {
        let resolved = url[2];
        try {
          resolved = new URL(url[2], base).href;
        } catch {
          /* адрес без базы остаётся как есть */
        }
        urls.push({ url: resolved, ...(format ? { format: format[1] } : {}) });
      } else if (local) locals.push(local[2]);
    }
    const weight = prop('font-weight');
    faces.push({
      family: unquote(prop('font-family')),
      weight: weight || null,
      style: prop('font-style') || 'normal',
      ...(prop('unicode-range') ? { unicodeRange: prop('unicode-range') } : {}),
      urls,
      ...(locals.length ? { locals } : {}),
    });
  }
  return faces;
}

/** Диапазон веса из дескриптора: normal → 400, bold → 700, "100 900" у вариативного. */
export function weightRange(value) {
  if (value === null || value === undefined || value === '') return { min: 400, max: 400, declared: false };
  const words = String(value).trim().split(/\s+/).map((word) => (word === 'normal' ? 400 : word === 'bold' ? 700 : Number(word)));
  const nums = words.filter(Number.isFinite);
  if (!nums.length) return { min: 400, max: 400, declared: false };
  return { min: Math.min(...nums), max: Math.max(...nums), declared: true };
}

function rangeCovers(range, code) {
  if (!range) return true;
  return range.split(',').some((part) => {
    const token = part.trim().replace(/^u\+/i, '');
    if (!token) return false;
    if (token.includes('?')) {
      const low = parseInt(token.replace(/\?/g, '0'), 16);
      const high = parseInt(token.replace(/\?/g, 'F'), 16);
      return code >= low && code <= high;
    }
    const [from, to] = token.split('-').map((hex) => parseInt(hex, 16));
    return to === undefined ? code === from : code >= from && code <= to;
  });
}

/**
 * Правило @font-face, которое браузер выберет для веса, стиля и символов текста.
 *
 * Упрощённый алгоритм CSS Fonts 4: сначала стиль, потом покрытие символов (Google Fonts режет
 * семейство на кириллицу и латиницу с одинаковым весом), потом вес - точное попадание в диапазон,
 * иначе для 500 и выше ближайший тяжелее, для 400 и ниже ближайший легче.
 */
export function pickFace(faces, { weight = 400, italic = false, text = '' } = {}) {
  if (!faces.length) return [];
  const codes = [...new Set([...String(text)].filter((ch) => ch.trim()).map((ch) => ch.codePointAt(0)))];
  const styled = faces.filter((face) => /italic|oblique/i.test(face.style) === italic);
  let pool = styled.length ? styled : faces;
  if (codes.length) {
    const score = (face) => codes.filter((code) => rangeCovers(face.unicodeRange, code)).length;
    const best = Math.max(...pool.map(score));
    pool = pool.filter((face) => score(face) === best);
  }
  const distance = (face) => {
    const { min, max } = weightRange(face.weight);
    if (weight >= min && weight <= max) return 0;
    const heavier = min > weight;
    const gap = heavier ? min - weight : weight - max;
    if (weight > 500) return heavier ? gap : 1000 + gap;
    if (weight < 400) return heavier ? 1000 + gap : gap;
    /* 400-500: сначала тяжелее до 500, потом легче, потом тяжелее 500. */
    if (heavier && min <= 500) return gap;
    return heavier ? 2000 + gap : 1000 + gap;
  };
  return [...pool].sort((a, b) => distance(a) - distance(b));
}

/* ------------------------------------------------------------------------------------------ */
/* Чернила: карта, толщина штриха, базовая линия.                                               */
/* ------------------------------------------------------------------------------------------ */

const parseRgb = (value) => {
  const m = /rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,\s/]+([\d.]+%?))?/i.exec(String(value || ''));
  if (m) return [Number(m[1]), Number(m[2]), Number(m[3])];
  const hex = /^#([0-9a-f]{6})/i.exec(String(value || ''));
  if (hex) return [0, 2, 4].map((i) => parseInt(hex[1].slice(i, i + 2), 16));
  return null;
};

const medianOf = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length ? sorted[Math.floor(sorted.length / 2)] : 0;
};

/**
 * Карта чернил 0..1 из RGBA-растра.
 *
 * Прозрачный фон (рендер узла Figma) - чернила это альфа, цвет текста не важен: белый текст
 * читается так же, как чёрный. Непрозрачный (скриншот страницы) - проекция на отрезок "фон →
 * цвет текста", фон берётся медианой по краю кадра.
 */
export function inkMap({ data, width, height, channels = 4 }, { color = null } = {}) {
  const at = (x, y) => (y * width + x) * channels;
  const border = [];
  for (let x = 0; x < width; x += 1) border.push(at(x, 0), at(x, height - 1));
  for (let y = 0; y < height; y += 1) border.push(at(0, y), at(width - 1, y));
  const transparent = channels === 4 && medianOf(border.map((i) => data[i + 3])) < 128;
  const ink = new Float32Array(width * height);
  const bg = [0, 1, 2].map((c) => medianOf(border.map((i) => data[i + c])));
  if (transparent) {
    for (let i = 0; i < width * height; i += 1) ink[i] = data[i * channels + 3] / 255;
  } else {
    let fg = parseRgb(color);
    const dist = (i, ref) => Math.hypot(data[i] - ref[0], data[i + 1] - ref[1], data[i + 2] - ref[2]);
    if (!fg || Math.hypot(fg[0] - bg[0], fg[1] - bg[1], fg[2] - bg[2]) < 40) {
      /* Цвет текста не годится (градиент, совпал с фоном): самый далёкий от фона пиксель. */
      let far = 0;
      for (let i = 0; i < width * height; i += 1) {
        const d = dist(i * channels, bg);
        if (d > far) {
          far = d;
          fg = [data[i * channels], data[i * channels + 1], data[i * channels + 2]];
        }
      }
    }
    const d = [fg[0] - bg[0], fg[1] - bg[1], fg[2] - bg[2]];
    const norm = d[0] ** 2 + d[1] ** 2 + d[2] ** 2 || 1;
    for (let i = 0; i < width * height; i += 1) {
      const p = i * channels;
      const v = ((data[p] - bg[0]) * d[0] + (data[p + 1] - bg[1]) * d[1] + (data[p + 2] - bg[2]) * d[2]) / norm;
      ink[i] = Math.max(0, Math.min(1, v));
    }
  }
  /* Полупрозрачный текст и неполный контраст: насыщенность чернил приводится к единице. */
  const strong = [];
  for (let i = 0; i < ink.length; i += 1) if (ink[i] > 0.05) strong.push(ink[i]);
  strong.sort((a, b) => a - b);
  const top = strong.length ? strong[Math.floor(strong.length * 0.98)] : 1;
  const scale = Math.max(top, 0.25);
  for (let i = 0; i < ink.length; i += 1) ink[i] = Math.min(1, ink[i] / scale);
  return { ink, width, height, background: transparent ? null : bg };
}

/**
 * Геометрия чернил: рамка, площадь, средняя толщина штриха, строки и базовая линия первой.
 *
 * Толщина штриха - 2·площадь/периметр бинарной маски: для тонких штрихов это их средняя ширина,
 * и от длины текста она не зависит - "толще" видно в пикселях, а не на глаз.
 */
export function measureInk({ ink, width, height }) {
  const on = (x, y) => x >= 0 && y >= 0 && x < width && y < height && ink[y * width + x] >= 0.5;
  let area = 0;
  let perimeter = 0;
  let sum = 0;
  let left = width;
  let right = -1;
  let top = height;
  let bottom = -1;
  const rows = new Array(height).fill(0);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      sum += ink[y * width + x];
      if (!on(x, y)) continue;
      area += 1;
      rows[y] += 1;
      if (!on(x - 1, y)) perimeter += 1;
      if (!on(x + 1, y)) perimeter += 1;
      if (!on(x, y - 1)) perimeter += 1;
      if (!on(x, y + 1)) perimeter += 1;
      if (x < left) left = x;
      if (x > right) right = x;
      if (y < top) top = y;
      if (y > bottom) bottom = y;
    }
  }
  if (!area) return { empty: true };
  /* Строки - полосы непустых рядов; щель меньше трети полосы (точка над ё, акут) их не делит. */
  let bands = [];
  for (let y = 0; y < height; y += 1) {
    if (!rows[y]) continue;
    const last = bands.at(-1);
    if (last && last.end === y - 1) last.end = y;
    else bands.push({ start: y, end: y });
  }
  const merged = [];
  for (const band of bands) {
    const last = merged.at(-1);
    const gap = last ? band.start - last.end - 1 : Infinity;
    const tall = last ? Math.max(last.end - last.start, band.end - band.start) + 1 : 0;
    if (last && gap < Math.max(2, tall * 0.35)) last.end = band.end;
    else merged.push({ ...band });
  }
  bands = merged;
  /* Базовая линия - нижний ряд, где чернил ещё много: выносные (у, р, д) дают узкий хвост. */
  const baselineOf = (band) => {
    let peak = 0;
    for (let y = band.start; y <= band.end; y += 1) peak = Math.max(peak, rows[y]);
    for (let y = band.end; y >= band.start; y -= 1) if (rows[y] >= peak * 0.35) return y + 1;
    return band.end + 1;
  };
  return {
    box: { x: left, y: top, w: right - left + 1, h: bottom - top + 1 },
    area,
    sum,
    stroke: (2 * area) / perimeter,
    lines: bands.length,
    baseline: baselineOf(bands[0]),
    bandTop: bands[0].start,
  };
}

/**
 * Наложение двух карт чернил по левому краю и базовой линии первой строки: красное - только
 * макет, синее - только браузер, тёмное - совпало.
 */
export function overlayInk(a, ma, b, mb) {
  const ax = Math.max(0, mb.box.x - ma.box.x);
  const bx = Math.max(0, ma.box.x - mb.box.x);
  const ay = Math.max(0, mb.baseline - ma.baseline);
  const by = Math.max(0, ma.baseline - mb.baseline);
  const width = Math.max(a.width + ax, b.width + bx);
  const height = Math.max(a.height + ay, b.height + by);
  const out = Buffer.alloc(width * height * 3, 255);
  const sample = (map, ox, oy, x, y) => {
    const sx = x - ox;
    const sy = y - oy;
    return sx >= 0 && sy >= 0 && sx < map.width && sy < map.height ? map.ink[sy * map.width + sx] : 0;
  };
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const da = sample(a, ax, ay, x, y);
      const db = sample(b, bx, by, x, y);
      const p = (y * width + x) * 3;
      out[p] = Math.round(255 * (1 - db));
      out[p + 1] = Math.round(255 * (1 - da) * (1 - db));
      out[p + 2] = Math.round(255 * (1 - da));
    }
  }
  return { data: out, width, height, shift: { x: ax - bx, y: ay - by } };
}

/* ------------------------------------------------------------------------------------------ */
/* Сторона Figma: скрипт в редакторе.                                                          */
/* ------------------------------------------------------------------------------------------ */

/*
 * Выполняется через figma_script-среду (buildExpression): только чтение, export* и
 * listAvailableFontsAsync разрешены. Слово document в коде запрещено средой - его здесь нет.
 */
export const FIGMA_TYPEFACE = String.raw`
const n = node;
if (n.type !== 'TEXT') {
  const texts = 'findAllWithCriteria' in n ? n.findAllWithCriteria({ types: ['TEXT'] }).slice(0, 12).map((t) => ({ id: t.id, text: t.characters.slice(0, 60) })) : [];
  return { notText: n.type, name: n.name, texts };
}
const isMixed = (v) => typeof v === 'symbol';
const px = (v, size, auto) => (!v || typeof v !== 'object' ? null : v.unit === 'PIXELS' ? v.value : v.unit === 'PERCENT' ? (size * v.value) / 100 : auto);
const fontOf = (f) => ({ family: f.family, style: f.style, ...(f.variationSettings ? { variation: { ...f.variationSettings } } : {}) });
const segments = n.getStyledTextSegments(['fontName', 'fontWeight', 'fontSize', 'lineHeight', 'letterSpacing']).slice(0, 12).map((s) => ({
  text: s.characters.slice(0, 40), ...fontOf(s.fontName), weight: s.fontWeight, size: s.fontSize,
  lineHeight: px(s.lineHeight, s.fontSize, 'auto'), letterSpacing: px(s.letterSpacing, s.fontSize, 0),
}));
const main = segments.slice().sort((a, b) => b.text.length - a.text.length)[0] || {};
const family = isMixed(n.fontName) ? main.family : n.fontName.family;
let styles = null;
try {
  const all = await figma.listAvailableFontsAsync();
  styles = all.filter((f) => f.fontName.family === family).map((f) => f.fontName.style);
} catch (err) { styles = null; }
let axes = null;
try { axes = figma.getFontFamilyVariationAxes ? figma.getFontFamilyVariationAxes(family) : null; } catch (err) { axes = null; }
let top = n;
while (top.parent && !['PAGE', 'DOCUMENT', 'SECTION'].includes(top.parent.type)) top = top.parent;
const fill = Array.isArray(n.fills) ? n.fills.find((p) => p.visible !== false && p.type === 'SOLID') : null;
const scale = args.scale || (n.width * 2 <= 2400 && n.height * 2 <= 1600 ? 2 : 1);
const bytes = await n.exportAsync({ format: 'PNG', constraint: { type: 'SCALE', value: scale }, useAbsoluteBounds: true });
let bin = '';
const len = bytes.length;
for (let i = 0; i < len; i += 1) bin += String.fromCharCode(bytes[i]);
return {
  id: n.id, name: n.name, chars: n.characters.slice(0, 500),
  box: { w: n.width, h: n.height }, frameWidth: top.width,
  font: isMixed(n.fontName) ? { family: main.family, style: main.style, variation: main.variation, mixed: true } : fontOf(n.fontName),
  weight: isMixed(n.fontWeight) ? main.weight : n.fontWeight,
  size: isMixed(n.fontSize) ? main.size : n.fontSize,
  lineHeight: isMixed(n.lineHeight) ? main.lineHeight : px(n.lineHeight, n.fontSize, 'auto'),
  letterSpacing: isMixed(n.letterSpacing) ? main.letterSpacing : px(n.letterSpacing, n.fontSize, 0),
  textCase: isMixed(n.textCase) ? 'mixed' : n.textCase,
  align: n.textAlignHorizontal, autoResize: n.textAutoResize,
  color: fill ? helpers.hex(fill.color, fill.opacity ?? 1) : null,
  segments: segments.length > 1 ? segments : undefined,
  missing: Boolean(n.hasMissingFont),
  styles, axes, scale, png: btoa(bin),
};`;

/** Что известно о файле шрифта у Figma: путь Plugin API не отдаёт, источник - косвенно. */
export function figmaFontFile(design) {
  const style = design.font?.style;
  const available = Array.isArray(design.styles) ? design.styles.length > 0 : null;
  const out = {
    family: design.font?.family,
    style,
    ...(design.font?.variation ? { variation: design.font.variation } : {}),
    ...(design.axes?.length ? { axes: design.axes } : {}),
    ...(design.styles ? { styles: design.styles.slice(0, 30) } : {}),
    missing: design.missing,
  };
  if (design.missing) {
    out.source = 'В редакторе стенда этого шрифта нет: Figma нарисовала узел подменой, и картинке макета верить нельзя. Начертание из макета - только числами.';
  } else if (available === false) {
    out.source = 'Семейства нет в списке шрифтов редактора стенда, но узел отрисован: шрифт пришёл с файлом (командный или локальный у автора).';
  } else if (style && design.styles && !design.styles.includes(style)) {
    out.source = `Начертания ${style} нет среди доступных (${design.styles.slice(0, 8).join(', ')}): Figma могла подобрать ближайшее.`;
  } else {
    out.source = 'Шрифт есть в редакторе стенда: файл отдаёт Figma (каталог Google Fonts или шрифты команды). Путь к файлу и его версию Plugin API не отдаёт.';
  }
  return out;
}

/* ------------------------------------------------------------------------------------------ */
/* Сторона браузера.                                                                           */
/* ------------------------------------------------------------------------------------------ */

/** В странице: элемент по селектору или по тексту узла, его рамки и computed style. */
export function probeTypeface({ selector, text }) {
  const norm = (value) => String(value || '').replace(/\s+/g, ' ').trim().toLowerCase();
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    const s = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
  };
  const cssPath = (el) => {
    if (el.id) return `#${CSS.escape(el.id)}`;
    const parts = [];
    let node = el;
    while (node && node.nodeType === 1 && parts.length < 8) {
      if (node.id) {
        parts.unshift(`#${CSS.escape(node.id)}`);
        break;
      }
      let part = node.tagName.toLowerCase();
      const parent = node.parentElement;
      if (parent) {
        const same = Array.from(parent.children).filter((child) => child.tagName === node.tagName);
        if (same.length > 1) part += `:nth-of-type(${same.indexOf(node) + 1})`;
      }
      parts.unshift(part);
      node = parent;
    }
    return parts.join(' > ');
  };
  let el = null;
  let matchedBy = 'selector';
  let candidates = 1;
  if (selector) {
    el = document.querySelector(selector);
    if (!el) return { error: `На странице нет элемента ${selector}.` };
  } else {
    const want = norm(text);
    const all = Array.from(document.body.querySelectorAll('*')).filter((node) => !['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE'].includes(node.tagName));
    const deepest = (list) => list.filter((node) => !list.some((other) => other !== node && node.contains(other)));
    let found = deepest(all.filter((node) => norm(node.textContent) === want)).filter(visible);
    matchedBy = 'text';
    if (!found.length && want.length >= 3) {
      found = deepest(all.filter((node) => norm(node.textContent).includes(want))).filter(visible);
      matchedBy = 'text-contains';
    }
    if (!found.length) return { error: `Текста узла "${String(text).slice(0, 60)}" на странице нет: передайте selector элемента.` };
    found.sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top || a.getBoundingClientRect().left - b.getBoundingClientRect().left);
    el = found[0];
    candidates = found.length;
  }
  el.scrollIntoView({ block: 'center', inline: 'nearest' });
  let path = selector || cssPath(el);
  if (!selector && document.querySelector(path) !== el) {
    el.setAttribute('data-lt-typeface', '1');
    path = '[data-lt-typeface="1"]';
  }
  const s = getComputedStyle(el);
  const rect = el.getBoundingClientRect();
  const num = (v) => parseFloat(v) || 0;
  const content = {
    x: rect.left + num(s.borderLeftWidth) + num(s.paddingLeft),
    y: rect.top + num(s.borderTopWidth) + num(s.paddingTop),
    w: rect.width - num(s.borderLeftWidth) - num(s.borderRightWidth) - num(s.paddingLeft) - num(s.paddingRight),
    h: rect.height - num(s.borderTopWidth) - num(s.borderBottomWidth) - num(s.paddingTop) - num(s.paddingBottom),
  };
  const range = document.createRange();
  range.selectNodeContents(el);
  const rects = Array.from(range.getClientRects()).filter((r) => r.width && r.height);
  const box = rects.length
    ? rects.reduce((acc, r) => ({ l: Math.min(acc.l, r.left), t: Math.min(acc.t, r.top), r: Math.max(acc.r, r.right), b: Math.max(acc.b, r.bottom) }), { l: Infinity, t: Infinity, r: -Infinity, b: -Infinity })
    : { l: content.x, t: content.y, r: content.x + content.w, b: content.y + content.h };
  const tops = rects.map((r) => r.top).sort((a, b) => a - b);
  const lines = tops.filter((top, i) => i === 0 || top - tops[i - 1] > 2).length || 1;
  const lineHeight = parseFloat(s.lineHeight);
  /* Рамка строки, как у текстового узла Figma: для блока - контент, для строчного - по интерлиньяжу. */
  const inline = s.display === 'inline';
  const lineTop = inline && Number.isFinite(lineHeight) ? rect.top - (lineHeight - rect.height) / 2 : content.y;
  const lineBottom = inline && Number.isFinite(lineHeight) ? lineTop + lineHeight * lines : content.y + content.h;
  return {
    selector: path,
    matchedBy,
    candidates,
    text: el.textContent.replace(/\s+/g, ' ').trim().slice(0, 200),
    scroll: { x: window.scrollX, y: window.scrollY, h: window.innerHeight },
    textBox: { x: box.l, y: box.t, w: box.r - box.l, h: box.b - box.t },
    lineBox: { y: lineTop, h: lineBottom - lineTop },
    lines,
    style: {
      fontFamily: s.fontFamily,
      fontSize: s.fontSize,
      fontWeight: s.fontWeight,
      fontStyle: s.fontStyle,
      fontStretch: s.fontStretch,
      lineHeight: s.lineHeight,
      letterSpacing: s.letterSpacing,
      fontVariationSettings: s.fontVariationSettings,
      fontFeatureSettings: s.fontFeatureSettings,
      fontSynthesis: s.fontSynthesisWeight || s.fontSynthesis,
      textTransform: s.textTransform,
      color: s.color,
    },
    loaded: Array.from(document.fonts)
      .filter((face) => face.status === 'loaded')
      .map((face) => ({ family: face.family.replace(/^["']|["']$/g, ''), weight: face.weight, style: face.style }))
      .slice(0, 40),
  };
}

/** Шрифты, которыми нарисованы глифы элемента и потомков (CDP CSS.getPlatformFontsForNode). */
async function platformFonts(cdp, selector) {
  const { root } = await cdp.send('DOM.getDocument', { depth: 0 });
  const { nodeId } = await cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector });
  if (!nodeId) return [];
  const ids = [nodeId];
  try {
    const { nodeIds } = await cdp.send('DOM.querySelectorAll', { nodeId, selector: '*' });
    ids.push(...nodeIds.slice(0, 30));
  } catch {
    /* потомков нет */
  }
  const total = new Map();
  for (const id of ids) {
    const { fonts } = await cdp.send('CSS.getPlatformFontsForNode', { nodeId: id }).catch(() => ({ fonts: [] }));
    for (const font of fonts) {
      const key = `${font.familyName}|${font.postScriptName || ''}|${font.isCustomFont}`;
      const entry = total.get(key) || { family: font.familyName, ...(font.postScriptName ? { postScriptName: font.postScriptName } : {}), custom: font.isCustomFont, glyphs: 0 };
      entry.glyphs += font.glyphCount;
      total.set(key, entry);
    }
  }
  return [...total.values()].sort((a, b) => b.glyphs - a.glyphs);
}

/** @font-face из всех таблиц стилей страницы, включая чужие домены: CSS.getStyleSheetText. */
async function fontFaceRules(cdp, headers, pageUrl) {
  const faces = [];
  for (const header of headers.slice(0, 60)) {
    let text;
    try {
      ({ text } = await cdp.send('CSS.getStyleSheetText', { styleSheetId: header.styleSheetId }));
    } catch {
      continue;
    }
    if (!/@font-face/i.test(text)) continue;
    const base = header.sourceURL && !header.isInline ? header.sourceURL : pageUrl;
    for (const face of parseFontFaces(text, base)) faces.push({ ...face, sheet: header.sourceURL || 'inline' });
  }
  return faces;
}

async function fetchFont(page, url) {
  if (url.startsWith('data:')) {
    const comma = url.indexOf(',');
    const meta = url.slice(5, comma);
    const body = url.slice(comma + 1);
    return meta.includes(';base64') ? Buffer.from(body, 'base64') : Buffer.from(decodeURIComponent(body), 'latin1');
  }
  const res = await page.context().request.get(url, { timeout: 15000, failOnStatusCode: true });
  const body = await res.body();
  if (body.length > MAX_FONT_BYTES) throw new Error(`файл больше ${MAX_FONT_BYTES / 1024 / 1024} МБ`);
  return body;
}

/**
 * Какой файл браузер взял: семейство из стека, у которого есть @font-face и веб-шрифт в
 * getPlatformFontsForNode, лучшее правило по весу и символам. Если CDP назвал PostScript-имя,
 * правило проверяется по самому файлу - и при несовпадении перебираются соседние правила.
 */
async function usedFontFile(page, { style, used, faces, text }) {
  const custom = used.find((font) => font.custom);
  if (!custom) return { system: used[0]?.family ?? null };
  const stack = String(style.fontFamily).split(',').map((name) => unquote(name.trim()));
  const weight = Number(style.fontWeight) || 400;
  const italic = /italic|oblique/.test(style.fontStyle);
  for (const family of stack) {
    const own = faces.filter((face) => face.family.toLowerCase() === family.toLowerCase());
    if (!own.length) continue;
    const ranked = pickFace(own, { weight, italic, text });
    const tried = [];
    for (const face of ranked.slice(0, 4)) {
      const src = face.urls[0];
      if (!src) continue;
      let file;
      try {
        file = fontFileInfo(await fetchFont(page, src.url));
      } catch (err) {
        tried.push({ url: src.url, error: err.message });
        continue;
      }
      const entry = { cssFamily: family, face: { weight: face.weight ?? '(не задан, значит 400)', style: face.style, ...(face.unicodeRange ? { unicodeRange: face.unicodeRange.slice(0, 80) } : {}), ...(face.locals ? { locals: face.locals } : {}) }, url: src.url, file };
      if (!custom.postScriptName || !file.postScriptName || file.postScriptName === custom.postScriptName) {
        return { ...entry, faceWeight: weightRange(face.weight), ...(tried.length ? { tried } : {}) };
      }
      tried.push({ url: src.url, postScriptName: file.postScriptName });
    }
    return { cssFamily: family, unresolved: `Браузер рисует ${custom.postScriptName || custom.family}, а в правилах @font-face семейства ${family} такого файла не нашлось.`, tried };
  }
  return { unresolved: `Веб-шрифт ${custom.family} подключён правилом @font-face, которое не удалось прочитать.` };
}

async function pagePart(page, { selector, design, scale }) {
  await page.evaluate(() => document.fonts.ready.then(() => true)).catch(() => null);
  const probe = await page.evaluate(probeTypeface, { selector: selector ?? null, text: design.chars });
  if (probe.error) throw new Error(probe.error);
  const cdp = await page.context().newCDPSession(page);
  try {
    const headers = [];
    cdp.on('CSS.styleSheetAdded', ({ header }) => headers.push(header));
    await cdp.send('DOM.enable');
    await cdp.send('CSS.enable');
    const used = await platformFonts(cdp, probe.selector);
    const faces = await fontFaceRules(cdp, headers, page.url());
    const font = await usedFontFile(page, { style: probe.style, used, faces, text: probe.text });
    /* Кадр строки с полями: тот же PAD, что и вокруг рендера Figma. */
    const clip = {
      x: probe.textBox.x - PAD + probe.scroll.x,
      y: probe.lineBox.y - PAD + probe.scroll.y,
      width: Math.max(1, probe.textBox.w + PAD * 2),
      height: Math.max(1, probe.lineBox.h + PAD * 2),
      scale,
    };
    /* Элемент прокручен в центр окна; за пределы окна снимается только текст выше окна. */
    const beyond = clip.height > probe.scroll.h;
    const { data } = await cdp.send('Page.captureScreenshot', { format: 'png', clip, captureBeyondViewport: beyond });
    return { probe, used, font, png: Buffer.from(data, 'base64') };
  } finally {
    await page.evaluate(() => document.querySelector('[data-lt-typeface]')?.removeAttribute('data-lt-typeface')).catch(() => null);
    await cdp.detach().catch(() => null);
  }
}

/* ------------------------------------------------------------------------------------------ */
/* Вывод.                                                                                      */
/* ------------------------------------------------------------------------------------------ */

const pct = (a, b) => (b ? round((a / b - 1) * 100, 1) : null);

/** Короткий вывод и вероятные причины по числам обеих сторон. */
export function typefaceVerdict({ design, page, metrics }) {
  const causes = [];
  const summary = [];
  const stroke = metrics.stroke?.diffPct;
  if (stroke !== null && stroke !== undefined) {
    if (Math.abs(stroke) < 6) summary.push(`Толщина штриха совпадает (${metrics.stroke.figma} и ${metrics.stroke.page} px).`);
    else summary.push(`В браузере начертание ${stroke > 0 ? 'тяжелее' : 'легче'} примерно на ${Math.abs(stroke)}%: штрих ${metrics.stroke.page} px против ${metrics.stroke.figma} px в макете.`);
  }
  const wide = metrics.inkWidth?.diffPct;
  if (wide !== null && wide !== undefined && Math.abs(wide) >= 2) {
    summary.push(`Строка ${wide > 0 ? 'шире' : 'уже'} на ${Math.abs(wide)}% (${metrics.inkWidth.page} против ${metrics.inkWidth.figma} px).`);
  }
  if (metrics.baseline && Math.abs(metrics.baseline.shift) >= 1) {
    summary.push(`Базовая линия в браузере ${metrics.baseline.shift > 0 ? 'ниже' : 'выше'} на ${Math.abs(metrics.baseline.shift)} px от верха строки.`);
  }
  if (metrics.lines && metrics.lines.figma !== metrics.lines.page) {
    summary.push(`Строк: ${metrics.lines.figma} в макете, ${metrics.lines.page} в браузере - перенос разный, ширину по наложению не сравнить.`);
  }

  if (design.missing) causes.push('В редакторе стенда нет шрифта макета: Figma нарисовала подменой, сравнивать картинку бессмысленно - только числа.');
  const style = page.style;
  const used = page.used || [];
  const custom = used.find((font) => font.custom);
  const designKey = familyKey(design.font?.family);
  const usedKey = familyKey(custom?.family || used[0]?.family);
  /*
   * CDP называет шрифт полным именем файла ("Bebas Neue Bold"), в нём есть начертание. Если глифы
   * нарисованы тем самым файлом, на который указывает найденное правило @font-face, у файла есть
   * ещё два имени: семейство из правила и семейство из таблиц файла. Совпало любое - семейство то же.
   */
  const fromFace = custom && page.font?.cssFamily
    && (page.font.file?.postScriptName === custom.postScriptName || (page.font.face?.locals || []).includes(custom.family));
  const usedKeys = [usedKey, ...(fromFace ? [familyKey(page.font.cssFamily), familyKey(page.font.file?.family)] : [])].filter(Boolean);
  if (designKey && usedKey && !usedKeys.includes(designKey)) {
    const declared = familyKey(firstFamily(style.fontFamily));
    causes.push(
      declared === designKey
        ? `Другой файл: в CSS ${firstFamily(style.fontFamily)}, а глифы нарисованы ${custom?.family || used[0]?.family}${custom ? '' : ' (системный)'} - веб-шрифт не загрузился или не покрывает эти символы.`
        : `Другое семейство: в макете ${design.font.family}, в браузере ${custom?.family || used[0]?.family}.`,
    );
  }
  const weight = Number(style.fontWeight) || 400;
  if (design.weight && design.weight !== weight) causes.push(`font-weight: в макете ${design.weight} (${design.font?.style}), в браузере ${weight}.`);
  const file = page.font?.file;
  const face = page.font?.faceWeight;
  const synthesis = !/none/.test(String(style.fontSynthesis || ''));
  /*
   * Chromium утолщает синтетикой, только если и правило, и сам файл легче 600: жирный файл под
   * правилом без font-weight он узнаёт по OS/2 и второй раз не утолщает (проверено тестом).
   */
  if (face && weight >= 600 && face.max < 600 && file?.weightClass >= 600) {
    causes.push(`@font-face объявлен ${face.declared ? `с font-weight ${face.max}` : 'без font-weight (значит 400)'}, а файл жирный (${file.subfamily || ''}, usWeightClass ${file.weightClass}). Chromium узнаёт это по файлу и второй раз не утолщает, но правило неверное: файл того же семейства с тем же объявленным весом перекроет этот. Поставьте font-weight: ${file.weightClass}.`);
  } else if (face && synthesis && weight >= 600 && face.max < 600) {
    causes.push(`Синтетический bold: для font-weight ${weight} подключено только начертание ${face.max}${file?.subfamily ? ` (${file.subfamily})` : ''}, браузер утолщает его сам. Подключите файл нужного веса или font-synthesis: none.`);
  } else if (face && file?.weightClass && !file.axes?.wght && file.weightClass !== face.max && face.min === face.max) {
    causes.push(`@font-face объявлен с весом ${face.declared ? face.max : '400 (не задан)'}, а в файле ${file.subfamily || ''} usWeightClass ${file.weightClass}: подключён не тот файл или не тот вес.`);
  }
  if (design.font?.style && file?.subfamily && !file.axes) {
    const want = String(design.font.style).toLowerCase().replace(/\s+/g, '');
    const have = String(file.subfamily).toLowerCase().replace(/\s+/g, '');
    if (want !== have && !(want === 'regular' && have === 'normal')) causes.push(`Начертание файла ${file.subfamily}, в макете ${design.font.style}.`);
  }
  const wantWght = design.font?.variation?.wght;
  if (wantWght !== undefined) {
    const explicit = /"wght"\s+([\d.]+)/.exec(String(style.fontVariationSettings || ''));
    const have = explicit ? Number(explicit[1]) : weight;
    if (Math.abs(have - wantWght) >= 1) causes.push(`Ось wght: в макете ${wantWght}, в браузере ${have}${explicit ? ' (font-variation-settings)' : ' (по font-weight)'}.`);
  }
  const size = parseFloat(style.fontSize);
  if (design.size && Math.abs(design.size - size) > 0.25) causes.push(`font-size: в макете ${design.size}px, в браузере ${style.fontSize}.`);
  const letter = parseFloat(style.letterSpacing) || 0;
  if (Math.abs((design.letterSpacing || 0) - letter) > 0.1) causes.push(`letter-spacing: в макете ${round(design.letterSpacing || 0)}px, в браузере ${style.letterSpacing}.`);
  const lh = parseFloat(style.lineHeight);
  if (typeof design.lineHeight === 'number' && Number.isFinite(lh) && Math.abs(design.lineHeight - lh) > 0.5) {
    causes.push(`line-height: в макете ${round(design.lineHeight)}px, в браузере ${style.lineHeight} - отсюда сдвиг базовой линии.`);
  }
  if (!causes.length && stroke !== null && stroke !== undefined && Math.abs(stroke) >= 6) {
    causes.push('Семейство, вес, кегль и файл совпадают: остаток - растеризация (сглаживание и хинтинг Figma и Chrome различаются), правка CSS тут не поможет.');
  }
  return { summary: summary.join(' '), causes };
}

/* ------------------------------------------------------------------------------------------ */
/* Сборка.                                                                                     */
/* ------------------------------------------------------------------------------------------ */

const escapeXml = (value) => String(value).replace(/[<>&"]/g, (ch) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' })[ch]);

async function labelled(rows, file, background) {
  const LABEL = 24;
  const GAP = 10;
  /* Подпись не обрезается: около 8 px на знак шрифтом 13 px. */
  const width = Math.max(420, ...rows.map((row) => Math.max(row.width + GAP * 2, Math.ceil(row.label.length * 8 + 16))));
  const composites = [];
  let top = GAP;
  for (const row of rows) {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${LABEL}"><rect width="100%" height="100%" fill="#222"/><text x="8" y="${LABEL - 7}" font-family="DejaVu Sans, sans-serif" font-size="13" fill="#fff">${escapeXml(row.label)}</text></svg>`;
    composites.push({ input: Buffer.from(svg), left: 0, top });
    top += LABEL + 4;
    composites.push({ input: row.input, left: GAP, top, ...(row.raw ? { raw: row.raw } : {}) });
    top += row.height + GAP;
  }
  await sharp({ create: { width, height: top, channels: 3, background } }).composite(composites).png().toFile(file);
  return file;
}

const lineHeightText = (value) => (typeof value === 'number' ? `${round(value)}px` : value || 'auto');

/**
 * Начертание узла и элемента: картинка рядом и наложением, параметры обеих сторон, метрики,
 * вывод. withPage(frameWidth, fn) даёт страницу Playwright: ширина кадра нужна своей сессии, а
 * узнаётся только из редактора. editor - канал редактора (в тестах - подделка).
 */
export async function compareTypeface({ figma, withPage, selector = null, editor, scale = null, runId = newRunId('figma-typeface') }) {
  const { fileKey, nodeId } = parseFigmaRef(figma);
  if (!nodeId) throw new Error('Для mode: "typeface" нужен текстовый узел: ссылка с node-id или ключ:id.');
  const res = await editor.script(fileKey, buildExpression({ code: FIGMA_TYPEFACE, nodeId, args: scale ? { scale } : {} }));
  if (res.error) throw new Error(`Редактор не отдал узел: ${res.error}`);
  const design = res.result;
  if (design.notText) {
    const list = design.texts?.length ? ` Тексты внутри: ${design.texts.map((t) => `${refOf(fileKey, t.id)} "${t.text}"`).join('; ')}.` : '';
    throw new Error(`mode: "typeface" сравнивает текстовый узел, а ${refOf(fileKey, nodeId)} - ${design.notText} "${design.name}".${list}`);
  }
  const s = design.scale;
  const dir = await runDir(runId);
  const figmaRaw = Buffer.from(design.png, 'base64');
  const pad = Math.round(PAD * s);
  const figmaPng = await sharp(figmaRaw).extend({ top: pad, bottom: pad, left: pad, right: pad, background: { r: 0, g: 0, b: 0, alpha: 0 } }).png().toBuffer();
  let extra = {};
  const side = await withPage(Math.round(design.frameWidth || 1440), async (page, more = {}) => {
    extra = more;
    return pagePart(page, { selector, design, scale: s });
  });

  const raw = async (buf) => {
    const { data, info } = await sharp(buf).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    return { data, width: info.width, height: info.height, channels: info.channels };
  };
  const figmaMap = inkMap(await raw(figmaPng));
  const pageMap = inkMap(await raw(side.png), { color: side.probe.style.color });
  const mf = measureInk(figmaMap);
  const mp = measureInk(pageMap);
  if (mf.empty) throw new Error('В рендере узла из Figma нет чернил: узел скрыт, пуст или текст прозрачный.');
  if (mp.empty) throw new Error(`На скриншоте ${side.probe.selector} текста не видно: элемент перекрыт, прозрачен или вне экрана.`);
  const css = (value) => round(value / s);
  const metrics = {
    box: { figma: `${round(design.box.w)}x${round(design.box.h)}`, page: `${round(side.probe.textBox.w)}x${round(side.probe.lineBox.h)}` },
    inkWidth: { figma: css(mf.box.w), page: css(mp.box.w), diffPct: pct(mp.box.w, mf.box.w) },
    inkHeight: { figma: css(mf.box.h), page: css(mp.box.h), diffPct: pct(mp.box.h, mf.box.h) },
    stroke: { figma: css(mf.stroke), page: css(mp.stroke), diffPct: pct(mp.stroke, mf.stroke) },
    ink: { diffPct: pct(mp.sum, mf.sum), note: 'сумма чернил: насколько текст темнее в целом (толщина и ширина вместе)' },
    baseline: { figma: css(mf.baseline - pad), page: css(mp.baseline - pad), shift: round(css(mp.baseline - pad) - css(mf.baseline - pad), 1) },
    lines: { figma: mf.lines, page: mp.lines },
  };

  /* Картинка: Figma на фоне страницы, браузер, наложение. */
  const bg = pageMap.background ? { r: pageMap.background[0], g: pageMap.background[1], b: pageMap.background[2] } : { r: 255, g: 255, b: 255 };
  const figmaOnBg = await sharp(figmaPng).flatten({ background: bg }).png().toBuffer();
  const overlay = overlayInk(figmaMap, mf, pageMap, mp);
  const overlayPng = await sharp(overlay.data, { raw: { width: overlay.width, height: overlay.height, channels: 3 } }).png().toBuffer();
  const pageMeta = await sharp(side.png).metadata();
  const figmaMeta = await sharp(figmaOnBg).metadata();
  const used = side.used.find((font) => font.custom) || side.used[0];
  const st = side.probe.style;
  const figmaLabel = `Figma: ${design.font.family} ${design.font.style}, ${design.weight}, ${design.size}/${lineHeightText(design.lineHeight)}${design.letterSpacing ? `, ls ${round(design.letterSpacing)}px` : ''}${design.font.variation ? `, ${Object.entries(design.font.variation).map(([k, v]) => `${k} ${v}`).join(' ')}` : ''}`;
  const pageLabel = `Браузер: ${used ? used.postScriptName || used.family : firstFamily(st.fontFamily)}${used && !used.custom ? ' (системный)' : ''}, ${st.fontWeight}, ${st.fontSize}/${st.lineHeight}${parseFloat(st.letterSpacing) ? `, ls ${st.letterSpacing}` : ''}`;
  const image = path.join(dir, 'typeface.png');
  await labelled(
    [
      { label: `${figmaLabel}  (x${s})`, input: figmaOnBg, width: figmaMeta.width, height: figmaMeta.height },
      { label: pageLabel, input: side.png, width: pageMeta.width, height: pageMeta.height },
      { label: 'Наложение по базовой линии: красное - только Figma, синее - только браузер', input: overlayPng, width: overlay.width, height: overlay.height },
    ],
    image,
    bg,
  );
  await fs.writeFile(path.join(dir, 'figma.png'), figmaRaw);
  await fs.writeFile(path.join(dir, 'page.png'), side.png);

  const designOut = {
    family: design.font.family,
    style: design.font.style,
    weight: design.weight,
    size: design.size,
    lineHeight: lineHeightText(design.lineHeight),
    letterSpacing: `${round(design.letterSpacing || 0)}px`,
    ...(design.font.variation ? { variationSettings: design.font.variation } : {}),
    ...(design.textCase && design.textCase !== 'ORIGINAL' ? { textCase: design.textCase } : {}),
    ...(design.color ? { color: design.color } : {}),
    ...(design.segments ? { segments: design.segments } : {}),
    file: figmaFontFile(design),
  };
  const pageOut = {
    selector: side.probe.selector,
    ...(selector ? {} : { matchedBy: side.probe.matchedBy, candidates: side.probe.candidates }),
    fontFamily: st.fontFamily,
    fontWeight: st.fontWeight,
    fontStyle: st.fontStyle,
    fontSize: st.fontSize,
    lineHeight: st.lineHeight,
    letterSpacing: st.letterSpacing,
    ...(st.fontVariationSettings && st.fontVariationSettings !== 'normal' ? { fontVariationSettings: st.fontVariationSettings } : {}),
    ...(st.fontFeatureSettings && st.fontFeatureSettings !== 'normal' ? { fontFeatureSettings: st.fontFeatureSettings } : {}),
    ...(st.fontSynthesis ? { fontSynthesis: st.fontSynthesis } : {}),
    ...(st.textTransform !== 'none' ? { textTransform: st.textTransform } : {}),
    color: st.color,
    rendered: side.used,
    file: side.font,
  };
  const verdict = typefaceVerdict({ design, page: { style: st, used: side.used, font: side.font }, metrics });
  return {
    mode: 'typeface',
    ref: refOf(fileKey, nodeId),
    node: { name: design.name, text: design.chars.slice(0, 120) },
    scale: s,
    image: artifactRef(image),
    figmaImage: artifactRef(path.join(dir, 'figma.png')),
    pageImage: artifactRef(path.join(dir, 'page.png')),
    verdict: verdict.summary,
    causes: verdict.causes,
    metrics,
    figma: designOut,
    page: pageOut,
    ...extra,
  };
}

/**
 * Тело figma_compare с mode: "typeface": открытая сессия или своя шириной кадра. Только канал
 * редактора: рендер одной строки не стоит запроса tier 1 из двадцати в месяц.
 */
export async function runTypeface({ figma, sessionId, url, selector }, { editor = editorChannel } = {}) {
  if (!figma) throw new Error('Для mode: "typeface" нужен figma: ссылка на текстовый узел (node-id) или ключ:id.');
  if (!sessionId && !url) throw new Error('Нужен sessionId открытой сессии или url страницы.');
  const { fileKey } = parseFigmaRef(figma);
  if (!(await editor.usable(fileKey))) {
    throw new Error(`Начертание сверяется по рендеру узла в редакторе стенда (Plugin API), а для файла ${fileKey} он недоступен: ${await editor.why(fileKey)}. REST на это не тратится: файл и узел - figma_status.`);
  }
  const withPage = sessionId
    ? async (width, fn) => {
        const { session, navigation } = await sessionAt(sessionId, url);
        return fn(session.page, navigation ? { navigation } : {});
      }
    : (width, fn) =>
        withSession({ viewport: `${Math.max(320, width)}x900` }, async (session) => {
          const navigation = await gotoAndSettle(session, url);
          return fn(session.page, { navigation });
        });
  return compareTypeface({ figma, withPage, selector, editor });
}
