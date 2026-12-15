/**
 * Копии кадра в файле: где лежат, чем отличаются и какая, вероятно, основная.
 *
 * В файле отделений почти каждый кадр жил трижды: на страницах Design, "Описание" и "Описание 2".
 * Стенд не говорил ни что копии есть, ни какая из них основная, и агент сверял примечание и
 * машинку во всех трёх руками. Здесь два слоя:
 *
 *   - пометка без запросов: по индексу кадров файла (meta.frames, его пишет figma_sync) кадр
 *     верхнего уровня с тем же именем и шириной на другой странице - вероятная копия. Её несут
 *     figma_sync, figma_inspect и figma_find;
 *   - сравнение по вызову (figma_variants с copies: true): скрипт в редакторе находит узлы с тем
 *     же именем на всех страницах, отпечаток текстов отделяет копию от тёзки, а разница по
 *     потомкам - та же, что у пары вариантов (diffVariants): тексты, краска, размеры, состав.
 *
 * Дат изменения отдельного кадра Figma не отдаёт ни в Plugin API, ни в REST (версия - на файл
 * целиком), поэтому основная выбирается по признакам: Dev Mode, служебное имя страницы, хвост
 * "copy" в имени, запись в карте страниц, связи прототипа, порядок страниц.
 */
import { diffVariants } from './variants.js';
import { ensureNodes, findNode, frameIndex, strip } from './snapshot.js';
import { readRoutes } from './routes.js';
import { refOf } from './url.js';
import { DIRS } from '../constants.js';

const COPY_TAIL = /\s*\(?\s*(?:copy|копия)(?:\s*\d+)?\s*\)?\s*$/i;

/** Имя без хвоста копии: "Footer copy 2", "Главная (копия)" -> "footer", "главная". Номер в имени остаётся: "Mobile 1" и "Mobile" - разные кадры. */
export const copyName = (name) => {
  let text = String(name || '').trim();
  for (let i = 0; i < 3 && COPY_TAIL.test(text); i += 1) text = text.replace(COPY_TAIL, '');
  return text.toLowerCase().replace(/\s+/g, ' ').trim();
};
const hasCopyTail = (name) => COPY_TAIL.test(String(name || ''));

/**
 * Вероятные копии кадра по индексу файла, без запросов. Тот же кадр - то же имя и та же ширина
 * (±2px), на другой странице или с хвостом "copy": два одноимённых кадра на одной странице чаще
 * состояния экрана, чем копии.
 */
export function copiesInIndex(index, nodeId, fileKey) {
  const self = index?.[nodeId];
  const name = copyName(self?.name);
  if (!name) return [];
  return Object.entries(index)
    .filter(([id, frame]) => {
      if (id === nodeId || copyName(frame.name) !== name) return false;
      if (self.w && frame.w && Math.abs(self.w - frame.w) > 2) return false;
      return frame.page !== self.page || hasCopyTail(frame.name) || hasCopyTail(self.name);
    })
    .map(([id, frame]) => strip({ ref: refOf(fileKey, id), page: frame.page }));
}

export const COPIES_HINT = 'Чем отличаются и какая основная - figma_variants(figma: кадр, copies: true).';

/** Пометка о копиях для ответа: { copies: [...], copiesNote } или {}. */
export async function copiesNote(fileKey, nodeIds, { cacheDir = DIRS.figma } = {}) {
  const index = await frameIndex(fileKey, { cacheDir });
  const out = [];
  for (const id of nodeIds) {
    const copies = copiesInIndex(index, id, fileKey);
    if (copies.length) out.push({ frame: refOf(fileKey, id), ...(index[id]?.page ? { page: index[id].page } : {}), copies: copies.slice(0, 5) });
  }
  return out.length ? { copies: out, copiesNote: COPIES_HINT } : {};
}

/**
 * Копии среди найденного figma_find: одна и та же пара "кадр - текст" на нескольких страницах.
 * Совпадения внутри копий иначе выглядели тремя независимыми находками.
 */
export function copiesInHits(hits) {
  const groups = new Map();
  for (const hit of hits) {
    const frame = hit.frame || (hit.type === 'FRAME' ? { id: hit.id, name: hit.name } : null);
    if (!frame?.name || !hit.page) continue;
    const key = copyName(frame.name);
    const group = groups.get(key) || { name: frame.name, pages: new Set(), frames: new Set() };
    group.pages.add(hit.page);
    group.frames.add(frame.id);
    groups.set(key, group);
  }
  return [...groups.values()]
    .filter((group) => group.pages.size > 1 && group.frames.size > 1)
    .map((group) => ({ frame: group.name, pages: [...group.pages], frames: [...group.frames] }));
}

/*
 * Скрипт для канала редактора (buildExpression с nodeId): узлы того же типа и имени на всех
 * страницах с отпечатком текстов. Только чтение, как любой figma_script.
 */
export const FIND_COPIES = String.raw`
const base = (s) => {
  let t = String(s || '').trim();
  const tail = /\s*\(?\s*(?:copy|копия)(?:\s*\d+)?\s*\)?\s*$/i;
  for (let i = 0; i < 3 && tail.test(t); i++) t = t.replace(tail, '');
  return t.toLowerCase().replace(/\s+/g, ' ').trim();
};
const print = (n) => {
  const out = new Set();
  if (n.type === 'TEXT') { out.add(String(n.characters || '').trim().toLowerCase().replace(/\s+/g, ' ')); return out; }
  if (typeof n.findAllWithCriteria !== 'function') return out;
  for (const t of n.findAllWithCriteria({ types: ['TEXT'] })) {
    const c = String(t.characters || '').trim().toLowerCase().replace(/\s+/g, ' ');
    if (c) out.add(c);
    if (out.size >= 120) break;
  }
  return out;
};
await figma.loadAllPagesAsync();
const want = base(node.name);
const own = print(node);
const pageOf = (n) => { let up = n; while (up && up.type !== 'PAGE') up = up.parent; return up; };
const pages = figma.root.children;
const ownPage = pageOf(node);
const dev = (n) => { try { return n.devStatus ? n.devStatus.type : null; } catch { return null; } };
const candidates = [];
for (let i = 0; i < pages.length && candidates.length < 30; i++) {
  for (const n of pages[i].findAllWithCriteria({ types: [node.type] })) {
    if (n.id === node.id || base(n.name) !== want) continue;
    const other = print(n);
    let common = 0;
    for (const t of other) if (own.has(t)) common++;
    const size = Math.max(own.size, other.size);
    candidates.push({
      id: n.id, name: n.name, page: pages[i].name, pageIndex: i,
      w: Math.round(n.width), h: Math.round(n.height),
      similarity: size ? Math.round((common / size) * 100) / 100 : 1,
      dev: dev(n),
    });
    if (candidates.length >= 30) break;
  }
}
return {
  page: ownPage ? ownPage.name : null,
  pageIndex: ownPage ? pages.findIndex((p) => p.id === ownPage.id) : -1,
  dev: dev(node),
  candidates,
};`;

/** Копия или тёзка: почти тот же набор текстов либо тот же размер у кадра без текстов. */
const SIMILAR = 0.5;

const SERVICE_PAGE =
  /описан|объясн|поясн|архив|(^|[\s_(-])old([\s_)-]|$)|draft|черновик|copy|копи|wip|trash|корзин|(^|\s)test|тест|перевод|notes|заметк|annotat|аннотац|backup|бэкап|презент|present|explan/i;
const READY = new Set(['READY_FOR_DEV', 'COMPLETED']);

/**
 * Какая из копий основная - по признакам. frames: [{ ref, name, page, pageIndex, dev,
 * interactions, inRoute }]. Отдаёт { ref, page, why, confident }.
 */
export function guessMain(frames) {
  const minPage = Math.min(...frames.map((frame) => (frame.pageIndex >= 0 ? frame.pageIndex : Infinity)));
  const scored = frames.map((frame) => {
    const why = [];
    let score = 0;
    if (READY.has(frame.dev)) {
      score += 3;
      why.push('Dev Mode: готово к разработке');
    }
    if (frame.inRoute) {
      score += 2;
      why.push(`записан в карте страниц (${frame.inRoute})`);
    }
    if (frame.page && SERVICE_PAGE.test(frame.page)) {
      score -= 2;
      why.push(`служебная страница «${frame.page}»`);
    }
    if (hasCopyTail(frame.name)) {
      score -= 2;
      why.push('хвост copy в имени');
    }
    if (frame.interactions > 0) {
      score += 1;
      why.push('есть связи прототипа');
    }
    if (frame.pageIndex === minPage && Number.isFinite(minPage)) {
      score += 1;
      why.push('страница раньше остальных в файле');
    }
    return { frame, score, why };
  });
  scored.sort((a, b) => b.score - a.score);
  const [best, next] = scored;
  return strip({
    ref: best.frame.ref,
    page: best.frame.page,
    why: best.why.length ? best.why : ['признаков нет: первая по порядку'],
    confident: !next || best.score - next.score >= 2,
  });
}

const PAINT = new Set(['fills', 'strokes', 'effects', 'radius', 'opacity', 'visible', 'font']);

/** Разница кадра и копии: тексты, краска, размеры, состав. Сдвиги - только числом: их тянет за собой любой размер. */
export function copyDiff(snapA, rootA, snapB, rootB, { limit = 10 } = {}) {
  const diff = diffVariants(snapA, rootA, snapB, rootB);
  const pick = (test) => diff.changes.filter(test).slice(0, limit).map(({ node, prop, from, to }) => ({ node, prop, from, to }));
  const count = (test) => diff.changes.filter(test).length;
  const texts = pick((c) => c.prop === 'text');
  const paint = pick((c) => PAINT.has(c.prop));
  const sizes = pick((c) => c.prop === 'size');
  const moved = count((c) => c.prop === 'position');
  const differs = strip({
    texts: count((c) => c.prop === 'text') || undefined,
    paint: count((c) => PAINT.has(c.prop)) || undefined,
    sizes: count((c) => c.prop === 'size') || undefined,
    moved: moved || undefined,
    onlyInFrame: diff.onlyFrom.length || undefined,
    onlyInCopy: diff.onlyTo.length || undefined,
  });
  if (!Object.keys(differs).length) return { same: true };
  return strip({
    differs,
    texts,
    paint,
    sizes,
    onlyInFrame: diff.onlyFrom.slice(0, limit),
    onlyInCopy: diff.onlyTo.slice(0, limit),
  });
}

const interactionsOf = (snapshot) => Object.values(snapshot.nodes).filter((node) => node.interactions).length;

/**
 * Копии узла и их разница - тело figma_variants с copies: true.
 *
 * deps: { editor, buildExpression, client, cacheDir }. Кандидаты ищет редактор по всем
 * страницам; без него - индекс кадров файла (только кадры верхнего уровня) и уже снятое.
 */
export async function compareCopies({ fileKey, nodeId, snapshot, limit = 10 }, { editor = null, buildExpression = null, client, cacheDir = DIRS.figma } = {}) {
  const node = snapshot.nodes[nodeId];
  let found = null;
  let source = 'editor';
  if (editor && buildExpression && (await editor.usable(fileKey).catch(() => false))) {
    const res = await editor.script(fileKey, buildExpression({ code: FIND_COPIES, nodeId }));
    if (res.error) throw new Error(`Поиск копий в редакторе отказал: ${res.error}`);
    found = res.result;
  } else {
    source = 'index';
    const index = await frameIndex(fileKey, { cacheDir });
    if (!index[nodeId]) {
      throw new Error(
        'Канал редактора недоступен, а кадра нет в индексе файла: копии без редактора ищутся только среди кадров верхнего уровня из списка figma_sync по ссылке без node-id.',
      );
    }
    const pages = [...new Set(Object.values(index).map((frame) => frame.page))];
    found = {
      page: index[nodeId].page,
      pageIndex: pages.indexOf(index[nodeId].page),
      dev: node.devStatus || null,
      candidates: copiesInIndex(index, nodeId, fileKey).map((copy) => {
        const id = copy.ref.slice(fileKey.length + 1);
        return { id, name: index[id].name, page: index[id].page, pageIndex: pages.indexOf(index[id].page), w: index[id].w, h: index[id].h, similarity: null };
      }),
    };
  }

  const sameSize = (c) => node.box && c.w && Math.abs(c.w - node.box.w) <= 2 && Math.abs(c.h - node.box.h) <= 2;
  const likely = found.candidates.filter((c) => c.similarity === null || c.similarity >= SIMILAR || (c.similarity === 0 && sameSize(c)));
  const namesakes = found.candidates.filter((c) => !likely.includes(c));

  /* Снимки копий: редактором - бесплатно; без него только то, что уже снято, REST не тратится. */
  const snaps = new Map();
  const notSynced = [];
  if (likely.length) {
    if (source === 'editor') {
      const { found: got } = await ensureNodes(fileKey, likely.map((c) => c.id), { client, cacheDir, editor });
      for (const [id, hit] of got) snaps.set(id, hit.snapshot);
    } else {
      for (const c of likely) {
        const hit = await findNode(fileKey, c.id, { cacheDir });
        if (hit) snaps.set(c.id, hit.snapshot);
        else notSynced.push(refOf(fileKey, c.id));
      }
    }
  }

  const routes = await readRoutes(fileKey, { cacheDir });
  const routeOf = (id) => routes.find((entry) => entry.frames.some((frame) => frame.ref === refOf(fileKey, id)))?.route;
  const copies = likely.map((c) =>
    strip({
      ref: refOf(fileKey, c.id),
      name: c.name !== node.name ? c.name : undefined,
      page: c.page,
      size: c.w ? `${c.w}x${c.h}` : undefined,
      similarity: c.similarity ?? undefined,
      ...(snaps.has(c.id) ? copyDiff(snapshot, nodeId, snaps.get(c.id), c.id, { limit }) : {}),
    }),
  );
  const pageOfRoot = snapshot.ancestors?.find((item) => item.type === 'PAGE')?.name;
  const main = likely.length
    ? guessMain([
        { ref: refOf(fileKey, nodeId), name: node.name, page: found.page || pageOfRoot, pageIndex: found.pageIndex, dev: found.dev, interactions: interactionsOf(snapshot), inRoute: routeOf(nodeId) },
        ...likely.map((c) => ({
          ref: refOf(fileKey, c.id),
          name: c.name,
          page: c.page,
          pageIndex: c.pageIndex,
          dev: c.dev,
          interactions: snaps.has(c.id) ? interactionsOf(snaps.get(c.id)) : 0,
          inRoute: routeOf(c.id),
        })),
      ])
    : null;

  return strip({
    mode: 'copies',
    frame: strip({ ref: refOf(fileKey, nodeId), name: node.name, page: found.page || pageOfRoot, size: node.box ? `${Math.round(node.box.w)}x${Math.round(node.box.h)}` : undefined }),
    source: source === 'editor' ? 'editor: все страницы файла' : 'индекс кадров файла: только кадры верхнего уровня',
    copies,
    ...(namesakes.length
      ? { namesakes: namesakes.slice(0, 10).map((c) => strip({ ref: refOf(fileKey, c.id), page: c.page, size: c.w ? `${c.w}x${c.h}` : undefined, similarity: c.similarity })) }
      : {}),
    main,
    notSynced,
    note: likely.length
      ? 'Сравнение - с запрошенным кадром: texts, paint и sizes - что в копии иначе, onlyInFrame и onlyInCopy - узлы только с одной стороны. Дат изменения отдельных кадров Figma не отдаёт, main выбран по признакам (why); confident: false - вопрос человеку.'
      : 'Копий не найдено: узлов с тем же именем и похожим набором текстов в файле нет.',
  });
}
