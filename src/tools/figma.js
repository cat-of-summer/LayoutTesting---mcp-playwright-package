/**
 * Инструменты: макеты Figma.
 *
 * Группа держится на одном правиле — макет снимается один раз. Лимит REST API на Starter — десять
 * запросов в минуту к файлам, у места View/Collab двадцать в месяц, и разбор, который ходит в Figma
 * на каждый вопрос, кончается раньше, чем начинается вёрстка. Поэтому figma_sync складывает узлы в
 * снимок, остальные инструменты читают снимок и докачивают только то, чего в нём нет.
 *
 * Каналов два: редактор в браузере стенда (Plugin API, без лимита) и REST. Выбирает стенд, агент
 * про вход и токены не знает ничего, кроме того, что показывает figma_status.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';
import { z } from 'zod';
import { d } from '../i18n-params.js';
import { t } from '../i18n.js';
import { CONFIG, DIRS, FIGMA } from '../config.js';
import { capped, json, linkBlocks, statesSchema } from './shared.js';
import { pageReady } from '../checks/ready.js';
import { comparedFrames, frameRuns, recordBehavior, recordFrame } from '../runs.js';
import { inlineImage } from '../checks/visual.js';
import { checkFigmaApi } from '../figma/api-check.js';
import { issueTokenNow, lastTokenIssue, resolveToken } from '../figma/auth.js';
import { editorChannel, editorLogin, editorLogout, editorStatus } from '../figma/editor.js';
import { channelAdvice, chooseCopyTeam, fileAccess, rememberTeam } from '../figma/access.js';
import { progressServer } from '../figma/progress.js';
import { BUILTIN, buildExpression, listScripts, loadScript, removeScript, saveScript } from '../figma/scripts.js';
import { MISSING as UI_MISSING, parsePanel } from '../figma/ui.js';
import { exportImages, exportOriginals, exportRender, exportSvg } from '../figma/export.js';
import { cssItems, outlineLines, textItems, unresolvedOf, usedVariables } from '../figma/inspect.js';
import { assetInventory } from '../figma/assets.js';
import { getRestClient } from '../figma/rest.js';
import { addRequests, childNodes, ensureNode, ensureNodes, findNode, frameIndex, freshNode, pathOf, rankHits, readMeta, searchCached, searchRestDocument, strip, syncFigma, knownSnapshots, MODEL as SNAPSHOT_MODEL } from '../figma/snapshot.js';
import { compareHover, diffVariants, isStateVariant, pairSiblings, pickPair, stateBase } from '../figma/variants.js';
import { hoverStyleDiff } from '../checks/interaction.js';
import { groupRefs, parseFigmaRef, refOf } from '../figma/url.js';
import { diffSnapshots, fetchVersions, parseMoment, pickVersions, snapshotAt, storedBefore } from '../figma/history.js';
import { DEFAULT_CURSOR, readMark, setMark } from '../figma/marks.js';
import { loadProject, projectSummary } from '../figma/project.js';
import { expandRefs, findRoute, frameForPage, isNodeRef, parseRoute, readRoutes, saveRoute } from '../figma/routes.js';
import { compareCopies, copiesInHits, copiesNote, COPIES_HINT } from '../figma/duplicates.js';
import { browserChrome } from '../figma/analyze/common.js';
import { round } from '../figma/css.js';
import { inferStructure } from '../figma/analyze/structure.js';
import { findComponents, sameBlocks } from '../figma/analyze/components.js';
import { collectTokens, statePalette } from '../figma/analyze/tokens.js';
import { compareBreakpoints } from '../figma/analyze/breakpoints.js';
import {
  baseName,
  buildThreads,
  collectAnnotations,
  colorWordHint,
  commentsDigest,
  fetchComments,
  missingFrames,
  placeThreads,
  readCachedComments,
} from '../figma/analyze/comments.js';
import { blockingOf, describeBehavior, uiKitTarget } from '../figma/analyze/behavior.js';
import { compactCompare, compareWithDesign, compareWithImage, probePage, scrollbarGutter } from '../figma/compare.js';
import { runTypeface } from '../figma/typeface.js';
import { compareMotion, motionTracks } from '../figma/motion.js';
import { capturePage, captureProto } from '../figma/motion-capture.js';
import { artifactRef, newRunId, runDir } from '../artifacts.js';
import { loadSource } from '../media/source.js';
import { alignHints, measurePairs, measureSpacing, pageBoxes } from '../figma/spacing.js';
import { gotoAndSettle, sessionAt, withSession } from '../browser/pool.js';

/* /v1/me стоит запроса tier 3. figma_status зовут, когда что-то не работает, — то есть подряд. */
const ME_TTL_MS = 10 * 60 * 1000;
let meCache = null;

async function whoami(client, refresh) {
  if (!refresh && meCache && Date.now() - meCache.at < ME_TTL_MS) return meCache.value;
  const me = await client.me();
  /* Почта аккаунта стенда - в editor.account: её задаёт FIGMA_EMAIL, и она нужна, чтобы позвать
     аккаунт в файл. Отсюда - только имя: почта владельца токена может отличаться. */
  meCache = { at: Date.now(), value: { handle: me.handle ?? null } };
  return meCache.value;
}

/**
 * Что о файле уже лежит в снимках: корни, их возраст, версия и канал. Без этого при закрытом
 * REST было непонятно, есть ли нужный файл среди закэшированных и насколько он свежий.
 */
export async function cacheOf(fileKey, { now = Date.now() } = {}) {
  const meta = await readMeta(fileKey);
  const roots = Object.entries(meta?.roots || {});
  if (!roots.length) return { roots: 0 };
  const ageH = (iso) => Math.round(((now - Date.parse(iso)) / 3600000) * 10) / 10;
  const list = roots
    .sort(([, a], [, b]) => String(b.fetchedAt).localeCompare(String(a.fetchedAt)))
    .slice(0, 15)
    .map(([id, entry]) =>
      strip({
        ref: refOf(fileKey, id),
        name: meta.frames?.[id]?.name,
        version: entry.version,
        current: entry.version === meta.version && entry.model === SNAPSHOT_MODEL ? undefined : false,
        channel: entry.channel,
        ageHours: entry.fetchedAt ? ageH(entry.fetchedAt) : undefined,
      }),
    );
  return strip({ roots: roots.length, version: meta.version, checkedAt: meta.checkedAt, shown: roots.length > list.length ? list.length : undefined, list });
}

async function cachedFiles() {
  try {
    const entries = await fs.readdir(DIRS.figma, { withFileTypes: true });
    return entries.filter((entry) => entry.isDirectory()).length;
  } catch {
    return 0;
  }
}

/** Сколько записей в каждом поле-списке или поле-объекте ответа. */
export const countsOf = (result) =>
  Object.fromEntries(
    Object.entries(result).flatMap(([key, value]) => {
      if (Array.isArray(value)) return [[key, value.length]];
      return value && typeof value === 'object' ? [[key, Object.keys(value).length]] : [];
    }),
  );

/**
 * Компактный ответ: полный результат в артефакт, в контекст — счётчики и его адрес.
 *
 * figma_export семи мобильных кадров с нарезкой отдавал больше 50 тыс. знаков, а figma_behavior и
 * figma_tokens по холсту не влезали в лимит ответа вовсе. head — то, что нельзя прятать в файл:
 * например blocking у figma_behavior.
 */
export async function compactReply(kind, result, head = {}) {
  const runId = newRunId(kind);
  const file = path.join(await runDir(runId), `${kind}.json`);
  await fs.writeFile(file, JSON.stringify(result, null, 1));
  return { compact: true, runId, full: artifactRef(file).uri, counts: countsOf(result), ...head };
}

/** Строка рендера без четырёх адресов на каждую часть: адрес ресурса и число частей. */
const diffLists = (changes, limit) => ({
  added: changes.added.slice(0, 40),
  removed: changes.removed.slice(0, 40),
  changed: capped(changes.changed, { limit: limit ?? 60, offset: 0 }),
});

export const compactRender = (render) =>
  strip({
    ref: render.ref,
    name: render.name,
    size: render.size,
    image: render.image?.uri,
    sheet: render.sheet?.uri,
    parts: render.parts?.length,
    tiles: render.tiles?.length,
    clipped: render.clipped,
    error: render.error,
    hint: render.hint,
  });

/**
 * Предупреждение о малом остатке запросов к файлам — в ответ инструмента, который их только что
 * потратил. Без трат молчит: при работающем редакторе остаток REST никого не касается.
 */
async function restBudgetNote(client, requests) {
  if (!requests?.tier1 || !client.tier1Note) return {};
  const note = await client.tier1Note().catch(() => null);
  return note ? { restBudget: note } : {};
}

/**
 * Подсказка про канал ui к отказу: файл на просмотр, копии нет.
 *
 * Раньше auto уходил в ui сам и молчал: figma_inspect так висел 300 с, пока клиент его не
 * оборвал. Канал ui - секунды на узел и минута на открытие файла, это решение агента, а не
 * стенда: отказ приходит сразу, с ценой медленного пути. null - ui тут не поможет.
 */
async function uiHint(fileKey, { exporting = false } = {}) {
  const status = await editorChannel.fileStatus(fileKey).catch(() => null);
  if (status?.state !== 'view_only' || status.copy) return null;
  return (
    `Остался медленный путь - канал ui: ${exporting ? 'выгрузка кнопкой Export интерфейса Figma' : 'значения с панели свойств интерфейса Figma'}, ` +
    `около минуты на открытие файла и секунды на узел, потолок ${Math.round(FIGMA.uiMaxMs / 1000)} с за вызов. Сам стенд в него не уходит: ` +
    `вызовите ${exporting ? 'figma_export' : 'figma_inspect'} с channel: "ui".`
  );
}

/** Дописать подсказку про ui к отказу снимка и бросить его дальше. */
async function withUiHint(err, fileKey, options) {
  const hint = await uiHint(fileKey, options);
  if (hint && !err.message.includes('channel: "ui"')) err.message = `${err.message} ${hint}`;
  return err;
}

/** Узел и потомки с панели свойств — figma_inspect с channel: "ui" или как запасной путь. */
async function runUiInspect(figma, { depth = 1, limit = 25, why = null } = {}) {
  const { fileKey, nodeId } = parseFigmaRef(figma);
  if (!nodeId) throw new Error('Каналу ui нужна ссылка на узел, с node-id: файл целиком он не обходит.');
  const res = await editorChannel.uiInspect(fileKey, nodeId, { depth, maxNodes: limit });
  const nodes = res.nodes.map((item) =>
    strip({
      ref: refOf(fileKey, item.id),
      depth: item.depth,
      parent: item.parent ? refOf(fileKey, item.parent) : undefined,
      ...parsePanel(item.snapshot),
    }),
  );
  return {
    source: 'ui',
    ...(why ? { why } : {}),
    nodes,
    ...(res.truncated
      ? {
          truncated:
            res.truncated === 'time'
              ? `Вызов упёрся в потолок ${Math.round(FIGMA.uiMaxMs / 1000)} с (FIGMA_UI_MAX_MS): показано снятое за это время. Остальное — figma_inspect с channel: "ui" по ссылке нужного потомка.`
              : `Показаны первые ${limit} узлов: глубже — figma_inspect с channel: "ui" по ссылке нужного потомка.`,
        }
      : {}),
    missing: UI_MISSING,
  };
}

/** Рендеры с кнопки Export панели — figma_export с channel: "ui" или как запасной путь. */
async function runUiExport(refs, { kind = 'render', scale = 1, why = null } = {}) {
  const format = kind === 'svg' ? 'SVG' : 'PNG';
  const renders = [];
  for (const figma of refs) {
    const { fileKey, nodeId } = parseFigmaRef(figma);
    if (!nodeId) {
      renders.push({ ref: figma, error: 'Каналу ui нужна ссылка на узел, с node-id.' });
      continue;
    }
    try {
      const file = await editorChannel.uiExport(fileKey, nodeId, { scale: kind === 'svg' ? 1 : scale, format });
      const meta = format === 'PNG' ? await sharp(file.path).metadata().catch(() => null) : null;
      renders.push(
        strip({
          ref: refOf(fileKey, nodeId),
          file: { name: file.name, bytes: file.bytes, path: file.path, uri: file.uri, url: file.url },
          ...(meta ? { width: meta.width, height: meta.height, scale } : {}),
        }),
      );
    } catch (err) {
      renders.push({ ref: refOf(fileKey, nodeId), error: err.message });
    }
  }
  return { channel: 'ui', ...(why ? { why } : {}), renders };
}

/**
 * Копии файлов в черновики перед снятием — figma_sync с duplicate.
 *
 * Версия оригинала запоминается в копии: по ней снимок потом говорит, что копия отстала. Её
 * знает только REST (/meta, tier 3); без токена копия просто не проверяется на свежесть.
 */
async function duplicateFiles(refs, team) {
  const keys = [...new Set(refs.map((ref) => parseFigmaRef(ref).fileKey))];
  const out = {};
  for (const fileKey of keys) {
    const access = await fileAccess(fileKey, { refresh: true });
    /* Команда не названа - тот же порядок, что у неявной копии: сохранённый выбор, единственная команда. */
    const res = await editorChannel.duplicate(fileKey, {
      team: team.trim() || null,
      sourceVersion: access?.version ?? null,
      choose: team.trim() ? null : (teams) => chooseCopyTeam(fileKey, teams),
    });
    /* Названная человеком команда запоминается: следующие копии идут туда без вопроса. */
    if (res.needed && res.copy.team) await rememberTeam(res.copy.team);
    out[fileKey] = res.needed ? { copy: res.copy.copyKey, name: res.copy.name, team: res.copy.team } : { note: res.note };
  }
  return out;
}

const refsSchema = z
  .array(z.string())
  .min(1)
  .describe(d('Ссылки figma.com или записи ключ:id. Узлы одного файла уходят одним запросом'));

const projectSchema = z
  .object({ url: z.string().optional(), css: z.string().optional(), scss: z.string().optional() })
  .optional()
  .describe(d('Проект для сверки: url страницы — стенд сам заберёт её CSS, либо текст CSS или SCSS'));

/** Кадры для разбора: из кэша, недостающие докачиваются одним снятием на файл. */
/*
 * Переменные файла целиком - тем же встроенным скриптом, что у figma_script. Снимки знают только
 * переменные, привязанные к снятым узлам, и токен с другого экрана в :root не попадал. Только
 * редактор: REST /variables закрыт для мест ниже Enterprise. Без редактора поле не появляется.
 */
async function fileVariables(frames) {
  const keys = [...new Set(frames.map((frame) => parseFigmaRef(frame.ref).fileKey))];
  const out = {};
  for (const fileKey of keys) {
    if (!(await editorChannel.usable(fileKey).catch(() => false))) continue;
    try {
      const res = await editorChannel.script(fileKey, buildExpression({ code: BUILTIN.variables.code }));
      if (res.error || !Array.isArray(res.result) || !res.result.length) continue;
      out[fileKey] = res.result;
    } catch {
      /* Переменные - дополнение к токенам: их отказ не роняет ответ. */
    }
  }
  if (!Object.keys(out).length) return {};
  const total = Object.values(out).flat().reduce((sum, c) => sum + c.variables.length, 0);
  return {
    fileVariables: keys.length === 1 ? out[keys[0]] : out,
    fileVariablesNote: `Все локальные переменные файла (${total}), а не только привязанные к этим кадрам: значения по режимам, алиасы - по именам. Отдельно и с фильтром по коллекции - figma_script с name: "variables".`,
  };
}

async function loadFrames(refs, client) {
  const frames = [];
  const requests = { tier1: 0, tier2: 0, tier3: 0 };
  for (const group of groupRefs(refs)) {
    if (!group.nodeIds.length) throw new Error('Нужны узлы, а не файл целиком: ссылка с node-id или запись ключ:id.');
    const { found, requests: spent } = await ensureNodes(group.fileKey, group.nodeIds, { client, editor: editorChannel });
    addRequests(requests, spent);
    for (const id of group.nodeIds) {
      const { snapshot } = found.get(id);
      const node = snapshot.nodes[id];
      frames.push({ snapshot, rootId: id, ref: refOf(group.fileKey, id), width: node.box?.w, name: node.name });
    }
  }
  return { frames, requests };
}

/**
 * Кадры, в которых стоят комментарии, но которых нет среди снимков запрошенных узлов.
 *
 * Комментарий на кнопке Figma хранит как «кадр верхнего уровня + смещение», и чтобы понять, что
 * он на кнопке внутри запрошенной карточки, нужен снимок этого кадра. Сначала ищем в кэше — это
 * бесплатно. Докачиваем (одним запросом на файл) только когда по снимкам запрошенных узлов не
 * видно их предков: снимок REST их не знает, а снимок редактора знает, и тогда чужой кадр
 * заведомо не наш — тратить на него запрос незачем.
 */
const COMMENT_FRAMES_MAX = 20;

async function commentFrames(fileKey, comments, own, { client, resolved = false, requests = null, sync = false } = {}) {
  const frames = [];
  let missing = [];
  for (const id of missingFrames(comments, own, { resolved })) {
    const hit = await findNode(fileKey, id);
    if (hit) frames.push({ snapshot: hit.snapshot, rootId: id, ref: refOf(fileKey, id), context: true });
    else missing.push(id);
  }
  const blind = own.some((frame) => !frame.snapshot.ancestors?.length);
  /*
   * Копии запрошенных кадров на других страницах («Объяснение» с узлами 588:*): дизайнер пишет
   * замечания на них. Предки таких кадров запрошенному узлу не родня, и без имени кадра их
   * отбрасывали как чужие. Имя берётся из индекса кадров файла; если кадров в нём нет — индекс
   * снимается одним запросом списка кадров файла.
   */
  let copies = [];
  if (sync && missing.length) {
    let index = await frameIndex(fileKey);
    if (missing.some((id) => !index[id])) {
      const listed = await syncFigma([fileKey], { client, editor: editorChannel }).catch(() => null);
      if (listed && requests) addRequests(requests, listed.requests);
      index = await frameIndex(fileKey);
    }
    const wanted = new Set(own.map((frame) => baseName(frame.snapshot.nodes[frame.rootId]?.name)).filter(Boolean));
    copies = missing.filter((id) => index[id] && wanted.has(baseName(index[id].name)));
  }
  if (sync && (blind || copies.length) && missing.length) {
    const batch = (blind ? [...new Set([...copies, ...missing])] : copies).slice(0, COMMENT_FRAMES_MAX);
    const result = await syncFigma(
      batch.map((id) => refOf(fileKey, id)),
      { client, editor: editorChannel },
    );
    if (requests) addRequests(requests, result.requests);
    for (const id of batch) {
      const hit = await findNode(fileKey, id);
      if (hit) frames.push({ snapshot: hit.snapshot, rootId: id, ref: refOf(fileKey, id), context: true });
    }
    /* Кадр, удалённый из макета, остаётся в комментариях: это не ошибка, а просто не наш случай. */
    missing = missing.filter((id) => !frames.some((frame) => frame.rootId === id));
  }
  if (!blind) missing = [];
  return { frames, notSynced: missing.slice(0, 10) };
}

/*
 * Комментарии узла для figma_inspect и figma_spec. Кэш старше COMMENTS_STALE_MS обновляется
 * одним запросом: комментарии - tier 2 без месячного потолка, а кэш без срока отдавал
 * трёхнедельные замечания как текущие. Не вышло (нет токена, 429) - кэш с его датой. Списка нет
 * вовсе - так и говорим, с тем, чем его получить.
 */
const COMMENTS_STALE_MS = 6 * 60 * 60 * 1000;

async function commentsOf(fileKey, snapshot, nodeId) {
  let cached = await readCachedComments(fileKey);
  if (!cached || Date.now() - Date.parse(cached.fetchedAt) > COMMENTS_STALE_MS) {
    cached = (await fetchComments(fileKey, { refresh: true }).catch(() => null)) ?? cached;
  }
  if (!cached) {
    return { unknown: true, how: 'figma_comments по этому узлу: список комментариев ещё не загружался' };
  }
  const own = [{ snapshot, rootId: nodeId, ref: refOf(fileKey, nodeId) }];
  const { frames } = await commentFrames(fileKey, cached.comments, own);
  return commentsDigest(cached.comments, [...own, ...frames], nodeId, { fetchedAt: cached.fetchedAt });
}

/**
 * Ширины для прогонов — из ширин снятых кадров.
 *
 * Макет обычно даёт две точки, а вёрстку проверяли ровно в них: «планшетного макета нет —
 * между ними clamp()», и clamp() так и не сделали. Подсказка стоит здесь, в ответе снятия, потому
 * что именно тут впервые видны все ширины задачи, — дальше её берут layout_stress и layout_audit.
 */
const STANDARD_WIDTHS = [320, 375, 768, 1024, 1280, 1440, 1920];

/**
 * Годится ли снятый узел как экран: только такой задаёт ширину вёрстки.
 *
 * Ссылки задачи ведут и на тексты, и на секции-пояснения: раньше в suggested попадали 52, 104,
 * 154 и 5273 — ширины подписей и холста «Объяснение», и прогон по ним был бессмыслен.
 */
export function screenReason(frame) {
  const w = Number(String(frame.size || '').split('x')[0]);
  if (!(w > 0)) return 'нет размера';
  if (frame.type && !['FRAME', 'COMPONENT', 'INSTANCE'].includes(frame.type)) return `не кадр: ${frame.type}`;
  if (w < 320) return 'уже 320px — элемент, а не экран';
  if (w > 2560) return 'шире 2560px — холст или секция, а не экран';
  return null;
}

/** Нарисованная строка браузера в ответе figma_spec: сколько вычитать из y узлов потока. */
export function chromeNote(chrome) {
  if (!chrome) return null;
  return {
    ...chrome,
    note: t({
      ru: `Похоже на нарисованную строку браузера: страница в браузере начинается под ней. Вычитайте ${round(chrome.height)}px из y узлов потока; fixed-узлы считаются от окна, им вычитать не нужно.`,
      en: `Looks like a drawn browser bar: in the browser the page starts below it. Subtract ${round(chrome.height)}px from the y of flow nodes; fixed nodes count from the window and need no correction.`,
    }),
  };
}

export function suggestWidths(result) {
  const all = (result.files || []).flatMap((file) => file.frames || []);
  const ignored = all
    .map((frame) => ({ frame, reason: screenReason(frame) }))
    .filter(({ reason }) => reason && reason !== 'нет размера')
    .map(({ frame, reason }) => ({ node: frame.ref, name: frame.name, width: Number(String(frame.size).split('x')[0]), reason }));
  const design = [
    ...new Set(
      all
        .filter((frame) => !screenReason(frame))
        .map((frame) => Number(String(frame.size || '').split('x')[0])),
    ),
  ].sort((a, b) => a - b);
  if (design.length < 2) return ignored.length ? { widths: { design, ignored: ignored.slice(0, 10) } } : {};
  const [min, max] = [design[0], design[design.length - 1]];
  const suggested = [...new Set([...design, ...STANDARD_WIDTHS.filter((w) => w > min && w < max)])].sort((a, b) => a - b);
  return {
    widths: {
      design,
      suggested,
      ...(ignored.length ? { ignored: ignored.slice(0, 10) } : {}),
      note: t({
        ru: 'Две макетные ширины — не адаптив: вёрстка проверяется и между ними. Передайте suggested в layout_stress (widths) и layout_audit (widths); добавьте ширину на 1px выше каждого своего брейкпоинта.',
        en: 'Two design widths are not adaptivity: the layout is checked between them too. Pass suggested to layout_stress (widths) and layout_audit (widths); add the width 1px above each of your own breakpoints.',
      }),
    },
  };
}

/*
 * Покрытие сверки по кадру — что для него уже запускали, а что нет.
 *
 * semantic запускали восемь раз, pixel — ни разу, и «готово» написали по высотам секций. Реестр
 * ключуется кадром с версией: сверка старой версии макета покрытием новой не считается. Ответ
 * каждой сверки несёт, чего для этого кадра ещё не было. Хранится в журнале прогонов (runs.js):
 * в памяти процесса он терялся при каждом перезапуске стенда.
 */

/*
 * Экраны, снятые figma_sync: файл → кадр → имя и ширина.
 *
 * Десктопный подвал сверили, мобильный — ни разу, и покрытие этого не показало: оно знало только
 * про кадры, которые уже сравнивали. Теперь каждая сверка перечисляет снятые экраны того же
 * файла, по которым сверки ещё не было.
 */
const screens = new Map();

export function rememberScreens(result) {
  for (const file of result.files || []) {
    for (const frame of file.frames || []) {
      if (!frame.ref || screenReason(frame)) continue;
      const fileKey = String(frame.ref).split(':')[0];
      const known = screens.get(fileKey) || new Map();
      known.set(frame.ref, { name: frame.name, width: Number(String(frame.size).split('x')[0]), breakpoint: frame.breakpoint });
      screens.set(fileKey, known);
    }
  }
}

/* Время прогона в ответе: часы и минуты, полная дата лежит в журнале. */
const clock = (iso) => (iso ? String(iso).slice(11, 16) : null);

/**
 * Отметить сверку кадра и вернуть покрытие. result — ответ compareWithDesign: из него в журнал
 * идут итог и худшие секции, их потом показывает page_ready.
 */
export function noteCoverage(ref, version, { mode = 'both', sections = false, width = null, frameWidth = null, result = null } = {}) {
  const at = new Date().toISOString();
  const offWidth = width && frameWidth && Math.abs(width - frameWidth) > 2;
  const patch = { width: offWidth ? null : width };
  /* Сверка не в той ширине кадр не покрывает — так и пишется в widthWarning, и в журнал не идёт. */
  if (!offWidth) {
    if (mode !== 'pixel') patch.semantic = at;
    if (mode !== 'semantic') patch.pixel = at;
    if (sections) patch.sections = { at, ...sectionDigest(result) };
    if (result?.url) patch.url = result.url;
  }
  const entry = recordFrame(ref, version, patch);

  const missing = ['semantic', 'sections'].filter((kind) => !entry[kind]);
  const never = t({ ru: 'не запускался', en: 'not run' });
  const fileKey = String(ref).split(':')[0];
  const compared = comparedFrames();
  const notCompared = [...(screens.get(fileKey) || new Map())]
    .filter(([screen]) => !compared.has(screen))
    .map(([screen, info]) => ({ node: screen, name: info.name, width: info.width, ...(info.breakpoint ? { breakpoint: info.breakpoint } : {}) }));
  return {
    semantic: clock(entry.semantic) || never,
    pixel: clock(entry.pixel) || never,
    sections: clock(entry.sections?.at) || never,
    ...(entry.widths.length ? { widths: entry.widths } : {}),
    ...(missing.length
      ? {
          note: t({
            ru: `Для этого кадра ещё не было: ${missing.join(', ')}. Отчёт о готовности пишется после semantic и sections: true — картинка с картинкой по каждой секции; «высота секции совпала» — не критерий.`,
            en: `Not run for this frame yet: ${missing.join(', ')}. A "done" report follows semantic and sections: true — picture against picture per section; "the section height matches" is not a criterion.`,
          }),
        }
      : {}),
    ...(offWidth
      ? {
          widthWarning: t({
            ru: `Сверка шла в окне ${width}px, а кадр шириной ${frameWidth}px: такая сверка кадр не покрывает. Откройте сессию шириной кадра или передайте url — стенд откроет её сам.`,
            en: `The comparison ran in a ${width}px window while the frame is ${frameWidth}px wide: such a comparison does not cover the frame. Open a session at the frame width or pass url and the stand will open one itself.`,
          }),
        }
      : {}),
    ...(notCompared.length
      ? {
          notCompared: notCompared.slice(0, 10),
          notComparedNote: t({
            ru: `Снятые экраны этого файла, по которым сверки ещё не было: ${notCompared.length}. Отчёт о готовности пишется после сверки каждой ширины макета — мобильный кадр тоже.`,
            en: `Synced screens of this file that have not been compared yet: ${notCompared.length}. A "done" report follows a comparison at every design width — the mobile frame too.`,
          }),
        }
      : {}),
  };
}

/** Худшие секции сверки — для журнала и page_ready. */
export function sectionDigest(result) {
  const list = result?.sections?.sections;
  if (!Array.isArray(list)) return {};
  return {
    worst: list
      .filter((section) => section.compared !== false && typeof section.diffPercentage === 'number')
      .slice(0, 5)
      .map((section) => ({ node: section.node, name: section.name, diffPercentage: section.diffPercentage, match: section.match })),
    ...(Array.isArray(result.sections.seams) ? { seams: result.sections.seams.slice(0, 3) } : {}),
  };
}

const withProject = async (project) => (project && (project.url || project.css || project.scss) ? loadProject(project) : null);

/**
 * Сверка страницы с кадром — тело figma_compare. Вынесено, чтобы его же вызывал page_ready:
 * готовность догоняет недостающую посекционную сверку сама, а не советует её.
 */
export async function runFigmaCompare({ compact = false, mode, ...args }) {
  /* Начертание одного текстового узла: своя ветка, кадр и снимок ей не нужны. */
  if (mode === 'typeface') return runTypeface(args);
  /* Без figma кадр берётся из карты страниц; с image и без карты - сверка по картинке, как раньше. */
  const { figma, route } = await pageFrame(args).catch((err) => (args.image && !args.figma ? { figma: undefined, route: null } : Promise.reject(err)));
  const result = await compareFull({ ...args, figma, mode: mode ?? (compact ? 'semantic' : 'both') });
  const out = compact && result.ref ? compactCompare(result, sectionDigest(result)) : result;
  return route ? { ...out, route } : out;
}

/**
 * Кадр для сверки страницы: figma как есть, если это ссылка на узел, иначе из карты страниц
 * (routes.js) по адресу. Ширина окна открытой сессии выбирает кадр, когда роль не названа.
 */
async function pageFrame({ figma, sessionId, url }) {
  if (figma && isNodeRef(figma)) return { figma, route: null };
  let width = null;
  let address = url;
  if (sessionId) {
    const { session } = await sessionAt(sessionId);
    width = session.page.viewportSize()?.width ?? null;
    address ||= session.page.url();
  }
  return frameForPage({ figma, url: address, width });
}

/** Файл и узлы для записи карты страниц: один файл, проверенный путь. */
function routeTarget(figma, route) {
  parseRoute(route);
  const groups = groupRefs(figma);
  if (groups.length !== 1) throw new Error('route записывает кадры одного файла: передайте ссылки одного файла.');
  return groups[0];
}

/** Записать снятые кадры страницы в карту и сказать, как перенести её в проект. */
async function recordRoute(group, route, result) {
  const frames = (result.files || [])
    .filter((file) => file.fileKey === group.fileKey)
    .flatMap((file) => file.frames || [])
    .map((frame) => ({ id: parseFigmaRef(frame.ref).nodeId, width: Number(String(frame.size || '').split('x')[0]), name: frame.name }))
    .filter((frame) => group.nodeIds.includes(frame.id));
  if (!frames.length) throw new Error('route: ни один кадр не снялся, записывать нечего.');
  const { saved, routes } = await saveRoute(group.fileKey, route, frames);
  return {
    saved,
    total: routes.length,
    note: t({
      ru: 'Теперь figma_compare, figma_spacing, figma_breakpoints и page_ready берут кадр по url. Карта живёт в томе стенда; копию для проекта отдаёт figma_status с figma.',
      en: 'figma_compare, figma_spacing, figma_breakpoints and page_ready now take the frame by url. The map lives in the stand volume; figma_status with figma returns a copy for the project.',
    }),
  };
}

/** Пометка о копиях снятых кадров по индексу файла: без запросов. */
async function syncCopies(result) {
  const list = [];
  for (const file of result.files || []) {
    const ids = (file.frames || []).map((frame) => parseFigmaRef(frame.ref).nodeId).filter(Boolean);
    if (ids.length) list.push(...((await copiesNote(file.fileKey, ids)).copies || []));
  }
  return list.length ? { copies: list.slice(0, 20), copiesNote: COPIES_HINT } : {};
}

async function compareFull({ figma, sessionId, url, selector, mode, sections = false, tolerance, threshold, limit, image }) {
  const client = getRestClient();
  let found;
  try {
    found = await ensureNode(figma, { client, editor: editorChannel });
  } catch (err) {
    if (!image) throw err;
    if (mode !== 'pixel' || sections) {
      throw new Error(
        `${err.message} С image без снимка узла доступна только попиксельная сверка кадра целиком: mode: "pixel" без sections — тексты и геометрию сверять не с чем.`,
      );
    }
    return compareImageOnly({ image, sessionId, url, selector, threshold, snapshotError: err.message });
  }
  const { snapshot, node, fileKey } = found;
  const designImage = image ? await designImageFile(image, node.box?.w) : null;
  const imageNote = designImage ? { source: 'image', ...(designImage.note ? { imageNote: designImage.note } : {}) } : {};
  const ref = refOf(fileKey, node.id);
  const options = {
    figmaRef: ref,
    snapshot,
    rootId: node.id,
    selector,
    mode,
    sections,
    client,
    editor: editorChannel,
    ...(tolerance ? { tolerance } : {}),
    ...(threshold ? { threshold } : {}),
    ...(limit ? { limit } : {}),
    ...(designImage ? { designImage: designImage.path } : {}),
  };
  /* Предупреждать о ширине окна имеет смысл только для экрана: карточку сверяют в любом окне. */
  const frameWidth = screenReason({ type: node.type, size: `${node.box?.w}x${node.box?.h}` }) ? null : Math.round(node.box.w);
  /* Окно, расширенное на гуттер полосы прокрутки, по контенту той же ширины, что кадр. */
  const withCoverage = (result, page, widened = 0) => ({
    ...result,
    coverage: noteCoverage(ref, snapshot.version, {
      mode,
      sections,
      width: page.viewportSize() ? page.viewportSize().width - widened : null,
      frameWidth,
      result: { ...result, url: page.url() },
    }),
  });

  if (sessionId) {
    const { session, navigation } = await sessionAt(sessionId, url);
    const { page } = session;
    return { ...withCoverage(await compareWithDesign({ ...options, page }), page), ...(navigation ? { navigation } : {}), ...imageNote };
  }
  if (!url) throw new Error('Нужен sessionId открытой сессии или url страницы.');

  /* Своя сессия открывается шириной кадра: сравнивать десктопный макет с мобильной вёрсткой
     бессмысленно, а ширину по умолчанию агент задать забывает. */
  const width = Math.max(320, Math.round(node.box?.w || 1440));
  return withSession({ viewport: `${width}x900` }, async (session) => {
    const navigation = await gotoAndSettle(session, url);
    /* Полоса прокрутки страницы отнимает ширину: окно расширяется на неё, чтобы контент был шириной кадра. */
    const gutter = await session.page.evaluate(scrollbarGutter).catch(() => 0);
    if (gutter > 0) {
      await session.page.setViewportSize({ width: width + gutter, height: 900 });
      await session.page.waitForTimeout(150);
    }
    const result = await compareWithDesign({ ...options, page: session.page, widenedBy: gutter });
    return { ...withCoverage(result, session.page, gutter), navigation, ...imageNote };
  });
}

/**
 * Готовая картинка макета файлом для сверки: из артефактов или по http(s).
 *
 * Экспорт из Figma бывает в 2x и 3x, а сверка идёт в CSS-пикселях: картинка приводится к ширине
 * узла, если она известна по снимку. Без снимка ширину взять неоткуда — картинка берётся как есть.
 */
async function designImageFile(image, width = null) {
  const source = await loadSource(image);
  const dir = await runDir(newRunId('figma-image'));
  const file = path.join(dir, 'design.png');
  const scaled = width && Math.abs(source.meta.width - width) > 1;
  if (scaled) await sharp(source.buffer).resize({ width: Math.round(width) }).png().toFile(file);
  else await sharp(source.buffer).png().toFile(file);
  return {
    path: file,
    ...(scaled ? { note: `Картинка ${source.meta.width}px приведена к ширине узла ${Math.round(width)}px.` } : {}),
  };
}

/** Сверка без снимка узла: только пиксели кадра целиком против готовой картинки. */
async function compareImageOnly({ image, sessionId, url, selector, threshold, snapshotError }) {
  const designImage = await designImageFile(image);
  const note =
    'Снимка узла нет, поэтому сверка только попиксельная, по кадру целиком: тексты, отступы и краска по узлам не сверялись. ' +
    `Картинка берётся в 1x — экспорт в 2x сравнится с удвоенным кадром. Почему нет снимка: ${snapshotError}`;
  const run = async (page) => ({ ...(await compareWithImage({ designImage: designImage.path, page, selector, threshold: threshold ?? 0.1 })), source: 'image', note });
  if (sessionId) {
    const { session, navigation } = await sessionAt(sessionId, url);
    return { ...(await run(session.page)), ...(navigation ? { navigation } : {}) };
  }
  if (!url) throw new Error('Нужен sessionId открытой сессии или url страницы.');
  const { width } = await sharp(designImage.path).metadata();
  return withSession({ viewport: `${Math.max(320, width)}x900` }, async (session) => {
    const navigation = await gotoAndSettle(session, url);
    return { ...(await run(session.page)), navigation };
  });
}

/** Копии кадра на других страницах и их разница - figma_variants с copies: true (duplicates.js). */
async function runFigmaCopies({ figma, limit }) {
  if (!figma) throw new Error('copies: нужен figma - кадр, копии которого искать.');
  const client = getRestClient();
  const { snapshot, node, fileKey } = await ensureNode(figma, { client, editor: editorChannel });
  return compareCopies({ fileKey, nodeId: node.id, snapshot, limit: limit ?? 10 }, { editor: editorChannel, buildExpression, client });
}

/**
 * Разница вариантов компонента и, с sessionId, сверка ховера на странице с ней — тело
 * figma_variants.
 */
export async function runFigmaVariants({ figma, from, to, sessionId, selector, limit = 40 }) {
  const client = getRestClient();
  const opts = { client, editor: editorChannel };
  if (sessionId && !selector) throw new Error('Для сверки со страницей нужен selector элемента, на который наводить.');

  /* from/to ссылками на узлы — любая пара, а не только варианты одного набора. */
  const fromRef = nodeRefOf(from, figma);
  const toRef = nodeRefOf(to, figma);
  if (fromRef || toRef) {
    if (!figma && !(fromRef && toRef)) throw new Error('Вторую сторону пары передайте в figma или в from/to ссылкой на узел.');
    const a = await ensureNode(fromRef || figma, opts);
    const b = await ensureNode(toRef || figma, opts);
    if (a.fileKey === b.fileKey && a.node.id === b.node.id) throw new Error('from и to указывают на один и тот же узел: сравнивать нечего.');
    return withPage({ mode: 'nodes', from: nodeSide(a), to: nodeSide(b), ...diffOut(diffVariants(a.snapshot, a.node.id, b.snapshot, b.node.id), limit) }, { sessionId, selector, from: a, to: b });
  }

  if (!figma) throw new Error('Нужен figma: набор вариантов, вариант или экземпляр. Либо from и to ссылками на два узла.');
  const { snapshot, node, fileKey } = await ensureNode(figma, opts);
  let set = node;
  let setSnapshot = snapshot;
  let current = null;
  let wanted = to;
  if (node.type !== 'COMPONENT_SET') {
    if (node.type === 'INSTANCE') current = node.component?.id;
    if (node.type === 'COMPONENT') {
      current = node.id;
      /* Ссылка ведёт на сам вариант-состояние (Hover): он и есть «куда», «откуда» — базовый. */
      if (!from && !to && isStateVariant(node.name)) wanted = node.name;
    }
    const parent = snapshot.nodes[node.parent];
    const setId =
      node.component?.setId ||
      (parent?.type === 'COMPONENT_SET' ? parent.id : null) ||
      snapshot.ancestors?.findLast?.((item) => item.type === 'COMPONENT_SET')?.id;
    if (!setId) return standaloneVariants({ snapshot, node, fileKey, from, to, sessionId, selector, limit, opts });
    ({ node: set, snapshot: setSnapshot } = await ensureNode(refOf(fileKey, setId), opts));
  }
  const variants = childNodes(setSnapshot, set).filter((child) => child.type === 'COMPONENT');
  if (variants.length < 2) throw new Error(`В наборе «${set.name}» меньше двух вариантов — сравнивать нечего.`);
  const pair = pickPair(variants, { from, to: wanted, current });
  if (pair.error) throw new Error(`${pair.error}. Варианты набора: ${variants.map((variant) => variant.name).slice(0, 20).join('; ')}`);
  const setInfo = { ref: refOf(fileKey, set.id), name: set.name, variants: variants.map((variant) => variant.name).slice(0, 30) };

  if (pair.all) {
    /* Состояния рядом с базовым нет: базовый против каждого, по нескольку строк. */
    const others = pair.all.slice(0, 8);
    const each = Math.max(3, Math.floor(limit / others.length));
    return {
      set: setInfo,
      from: { ref: refOf(fileKey, pair.from.id), name: pair.from.name },
      against: others.map((variant) => {
        const diff = diffVariants(setSnapshot, pair.from.id, setSnapshot, variant.id);
        const { changed, changes } = diffOut(diff, each);
        return { variant: variant.name, ref: refOf(fileKey, variant.id), changed, changes };
      }),
      ...(pair.all.length > others.length ? { note: `Показано ${others.length} вариантов из ${pair.all.length}` } : {}),
      hint: 'Рядом с базовым нет варианта, который отличался бы одним свойством-состоянием. Полная разница с нужным вариантом — тот же вызов с to: имя варианта.',
    };
  }

  const diff = diffVariants(setSnapshot, pair.from.id, setSnapshot, pair.to.id);
  return withPage(
    { set: setInfo, from: { ref: refOf(fileKey, pair.from.id), name: pair.from.name }, to: { ref: refOf(fileKey, pair.to.id), name: pair.to.name }, ...diffOut(diff, limit) },
    { sessionId, selector, diff },
  );
}

/**
 * from/to как ссылка на узел: URL figma.com, ключ:id или голый id («176:6346») — тогда файл
 * берётся из figma. Имя варианта («Hover», «State=Hover») ссылкой не считается.
 */
function nodeRefOf(value, figma) {
  if (!value) return null;
  const text = String(value).trim();
  if (/^I?\d+[:-]\d+([;:-]\d+)*$/.test(text)) {
    if (!figma) throw new Error(`Узел ${text} без файла: передайте figma или ссылку целиком (ключ:id).`);
    return refOf(parseFigmaRef(figma).fileKey, text.replace(/-/g, ':'));
  }
  try {
    return parseFigmaRef(text).nodeId ? text : null;
  } catch {
    return null;
  }
}

/* Сторона пары в ответе: экземпляр называет свой главный компонент. */
const nodeSide = ({ node, fileKey }) =>
  strip({
    ref: refOf(fileKey, node.id),
    name: node.name,
    type: node.type,
    mainComponent:
      node.type === 'INSTANCE' && node.component?.id
        ? strip({ ref: refOf(fileKey, node.component.id), name: node.component.name, set: node.component.set })
        : undefined,
  });

/* Разница в ответе. Геометрия последней: смена радиуса или обводки двигает рамки всех
   потомков, и сдвиги заслоняют то, ради чего вариант нарисован, — краску. */
function diffOut(diff, limit) {
  const ordered = [...diff.changes.filter((c) => c.category !== 'geometry'), ...diff.changes.filter((c) => c.category === 'geometry')];
  return {
    changed: diff.changes.length,
    changes: ordered.slice(0, limit).map(({ text, ...change }) => change),
    ...(diff.changes.length > limit ? { note: `Показано ${limit} из ${diff.changes.length}: поднимите limit` } : {}),
    ...(diff.onlyFrom.length ? { onlyFrom: diff.onlyFrom } : {}),
    ...(diff.onlyTo.length ? { onlyTo: diff.onlyTo } : {}),
    _diff: diff,
  };
}

/** Ответ и, с sessionId, сверка ховера страницы с разницей. */
async function withPage(out, { sessionId, selector }) {
  const { _diff: diff, ...result } = out;
  if (!sessionId) {
    return {
      ...result,
      hint: 'Каждое изменение — и у корня, и у потомков — переносится в правило состояния. Сверить ховер на странице: тот же вызов с sessionId и selector.',
    };
  }
  const { session } = await sessionAt(sessionId);
  const hover = await hoverStyleDiff(session.page, selector);
  const page = compareHover(diff, hover.changes);
  return {
    ...result,
    page: {
      selector,
      verdict: page.missingOnPage.length ? 'ховер на странице не совпадает с вариантом' : 'ховер совпадает с вариантом',
      ...page,
      ...(hover.changes.length ? {} : { note: 'Наведение на странице не поменяло ничего из сверяемых свойств' }),
    },
  };
}

/**
 * Компонент без набора вариантов: ховер нарисован соседним компонентом («Card» и «Card Hover»).
 * Соседи — дети родителя, если он не страница целиком; иначе — поиск по имени без состояния.
 */
async function standaloneVariants({ snapshot, node, fileKey, from, to, sessionId, selector, limit, opts }) {
  const base = node.type === 'INSTANCE' && node.component?.id ? (await ensureNode(refOf(fileKey, node.component.id), opts).catch(() => null)) : { snapshot, node };
  if (!base || base.node.type !== 'COMPONENT') {
    throw new Error(
      `Узел ${refOf(fileKey, node.id)} (${node.type}) не принадлежит набору вариантов. Ховер, нарисованный отдельным узлом, ` +
        'сравнивается парой: from и to — ссылки на два узла (ключ:id или голый id с figma).',
    );
  }
  if (from || to) throw new Error(`«${base.node.name}» не в наборе вариантов: from и to здесь — только ссылки на узлы.`);
  let siblings = [];
  const inside = base.snapshot.nodes[base.node.parent];
  const outside = inside ? null : base.snapshot.ancestors?.at(-1);
  if (inside) siblings = childNodes(base.snapshot, inside);
  else if (outside && !/^(PAGE|CANVAS)$/.test(outside.type || '')) {
    /* Родитель снятого корня — фрейм или секция UI-кита: снимается одним запросом. Страницу
       целиком не снимаем — там поиск по имени дешевле. */
    const hit = await ensureNode(refOf(fileKey, outside.id), opts).catch(() => null);
    if (hit) siblings = childNodes(hit.snapshot, hit.node);
  }
  let pair = pairSiblings(base.node, siblings);
  if (!pair.from && !pair.candidates.length && stateBase(base.node.name)) {
    const found = await runFigmaFind({ figma: refOf(fileKey, base.node.id), query: stateBase(base.node.name), limit: 60 }).catch(() => null);
    const components = (found?.results || []).filter((item) => item.type === 'COMPONENT').map((item) => ({ id: item.id, name: item.name, type: item.type }));
    pair = pairSiblings(base.node, components);
  }
  if (!pair.from) {
    const list = pair.candidates.map((item) => ({ ref: refOf(fileKey, item.id), name: item.name }));
    throw new Error(
      `Компонент «${base.node.name}» (${refOf(fileKey, base.node.id)}) не входит в набор вариантов` +
        (list.length
          ? `, похожих соседей несколько: ${list.map((item) => `${item.name} — ${item.ref}`).join('; ')}. Выберите пару: from и to ссылками на узлы.`
          : ', соседа-состояния с тем же именем не нашлось. Передайте пару ссылками: from и to — ключ:id двух узлов (figma_find по тексту найдёт компонент).'),
    );
  }
  const a = pair.from.id === base.node.id ? base : await ensureNode(refOf(fileKey, pair.from.id), opts);
  const b = pair.to.id === base.node.id ? base : await ensureNode(refOf(fileKey, pair.to.id), opts);
  return withPage(
    {
      mode: 'nodes',
      pairedBy: `соседние компоненты с одним именем без состояния: «${a.node.name}» → «${b.node.name}»`,
      from: nodeSide({ node: a.node, fileKey }),
      to: nodeSide({ node: b.node, fileKey }),
      ...diffOut(diffVariants(a.snapshot, a.node.id, b.snapshot, b.node.id), limit),
    },
    { sessionId, selector },
  );
}

/** Поиск по всему файлу Figma по тексту или имени слоя — тело figma_find. */
export async function runFigmaFind({ figma, query, deep = false, limit = 30 }) {
  const { fileKey } = parseFigmaRef(figma);
  if (!String(query || '').trim()) throw new Error('Нужен query: текст или часть имени слоя.');
  const client = getRestClient();
  let results = null;
  let source = null;
  let fallback = null;
  if (await editorChannel.usable(fileKey)) {
    try {
      results = await editorChannel.find(fileKey, { query, limit });
      source = 'editor: все страницы файла';
    } catch (err) {
      fallback = err.message;
    }
  } else if (editorChannel.why) {
    fallback = await editorChannel.why(fileKey);
  }
  if (!results && deep) {
    let res;
    try {
      res = await client.file(fileKey);
    } catch (err) {
      if (fallback && !err.message.includes(fallback)) err.message = `${err.message} Канал редактора: ${fallback}`;
      throw err;
    }
    results = searchRestDocument(res.document, query, { components: res.components, componentSets: res.componentSets });
    source = 'rest: файл целиком';
  }
  let roots = null;
  if (!results) {
    const cached = await searchCached(fileKey, query);
    results = cached.results;
    roots = cached.roots;
    source = `снимки: ${cached.roots} снятых узлов`;
  }
  const ranked = rankHits(results, limit);
  const withRef = (item) => {
    if (item.mainComponent) {
      /* Экземпляры одного компонента — одна строка: сам компонент и несколько примеров. */
      const { id, setId, ...main } = item.mainComponent;
      return {
        ...item,
        mainComponent: { ref: refOf(fileKey, id), ...main, ...(setId ? { setRef: refOf(fileKey, setId) } : {}) },
        sample: item.sample.map((sampleId) => refOf(fileKey, sampleId)),
      };
    }
    const { instance, ...rest } = item;
    return {
      ref: refOf(fileKey, item.id),
      ...rest,
      ...(item.set ? { set: { ...item.set, ref: refOf(fileKey, item.set.id), ...(item.set.variantId ? { variantRef: refOf(fileKey, item.set.variantId) } : {}) } } : {}),
      ...(item.component ? { component: { ...item.component, ref: refOf(fileKey, item.component.id) } } : {}),
    };
  };
  return {
    query,
    source,
    found: ranked.total,
    ...(ranked.total > ranked.results.length ? { shown: ranked.results.length } : {}),
    results: ranked.results.map(withRef),
    ...(ranked.instanceGroups
      ? { order: 'сначала определения (набор, вариант, компонент), затем экземпляры, свёрнутые по главному компоненту, затем остальное' }
      : {}),
    ...(fallback ? { editorFallback: fallback } : {}),
    ...findCopies(results, fileKey),
    ...(roots !== null ? { note: await findNote(fileKey, { found: results.length > 0, editorFailed: Boolean(fallback), client }) } : {}),
  };
}

/** Одно и то же совпадение в копиях кадра на разных страницах - пометкой, а не тремя находками. */
function findCopies(results, fileKey) {
  const groups = copiesInHits(results);
  if (!groups.length) return {};
  return {
    copies: groups.slice(0, 10).map((group) => ({ ...group, frames: group.frames.map((id) => refOf(fileKey, id)) })),
    copiesNote: `Найденное лежит в копиях одного кадра на разных страницах. ${COPIES_HINT}`,
  };
}

/**
 * Что сказать, когда искали только по снимкам. Совет зависит от того, что реально доступно:
 * deep: true при исчерпанном REST и «канал редактора» при лежащем редакторе отправляли агента
 * в заведомый отказ.
 */
async function findNote(fileKey, { found, editorFailed, client }) {
  const head = found ? 'Искалось только по снятому.' : 'В снятом не нашлось.';
  const tier1 = client.tier1Note ? await client.tier1Note().catch(() => null) : null;
  const restOk = (await client.usable?.()) !== false && !(tier1 && (tier1.remaining === 0 || tier1.blockedUntil));
  const ways = [];
  if (!editorFailed) ways.push('канал редактора ищет по всем страницам');
  if (restOk) ways.push('deep: true — весь файл одним запросом REST, на больших файлах это дорого');
  if (ways.length) return `${head} Остальное: ${ways.join('; ')}.`;
  /* Совет «снимите кадры через figma_sync» здесь был бы ложным: снять их сейчас тоже нечем. */
  const advice = await channelAdvice(fileKey);
  return `${head} Искать по всему файлу сейчас нечем. ${advice || 'Ни редактор, ни REST не доступны.'}`;
}

/** Переход с анимацией у узла: нужный по to или первый с длительностью. */
export function animatedInteraction(node, toId = null) {
  for (const interaction of node?.interactions || []) {
    for (const action of (interaction.actions || []).filter(Boolean)) {
      if (!action.destinationId || !action.transition?.duration) continue;
      if (toId && action.destinationId !== toId) continue;
      return { trigger: interaction.trigger?.type, to: action.destinationId, transition: action.transition };
    }
  }
  return null;
}

/** Кадр верхнего уровня для плеера: первый FRAME под страницей или сам корень снимка. */
export function playerFrame(snapshot, node) {
  /* Снимок бывает и кадра, и целой страницы: тогда экран лежит в самом снимке, а не в ancestors. */
  const above = (snapshot.ancestors || []).find((item) => item.type === 'FRAME');
  /* В снимках постарше у предков нет рамки: тогда её дочитывает вызывающий по id. */
  if (above) return { id: above.id, box: above.box ?? null };
  let top = null;
  for (let current = node; current; current = snapshot.nodes[current.parent]) {
    if (['CANVAS', 'PAGE', 'SECTION'].includes(current.type)) break;
    top = current;
  }
  /* Вариант в наборе на экране не стоит: плеер его не откроет. */
  return top?.type === 'FRAME' && top.box ? { id: top.id, box: top.box } : null;
}

/** Экран для плеера: по снимку узла, а если он родителей не знает — по остальным снимкам файла. */
export async function screenOf(snapshot, node, fileKey, opts, snapshots = knownSnapshots) {
  const direct = playerFrame(snapshot, node);
  if (direct?.box) return direct;
  if (direct) {
    const box = (await ensureNode(refOf(fileKey, direct.id), opts).catch(() => null))?.node?.box;
    if (box) return { id: direct.id, box };
  }
  for await (const other of snapshots(fileKey)) {
    const same = other.nodes[node.id];
    const frame = same ? playerFrame(other, same) : null;
    if (frame?.box) return frame;
  }
  return null;
}

/**
 * Движение страницы само по себе, без макета: кадры после триггера и замер, когда картинка менялась.
 *
 * Раньше motion_frames без Figma не работал вовсе, и анимации по скроллу и hover проверяли
 * скриншотами в разных состояниях. Числовых треков тут нет — их даёт макет; зато видно, начало
 * и конец движения и контакт-лист.
 */
export async function runPageMotion({ url, selector, trigger = 'click', triggerSelector, fps = 12, durationMs = 1500, width }) {
  const step = 1000 / fps;
  const count = Math.min(60, Math.max(2, Math.round(durationMs / step)));
  const times = Array.from({ length: count + 1 }, (_, index) => Math.round(index * step));
  const target = triggerSelector || (trigger === 'scroll' ? selector : undefined);
  const page = await capturePage({ url, selector, trigger, triggerSelector: target, fps, width, segments: [{ times, texts: [] }], texts: [] });
  const [shot] = page.segments;
  return {
    reply: {
      url,
      trigger,
      fps,
      segments: [
        {
          times,
          page: { frames: shot.frames, sheet: shot.sheet.uri, measured: shot.measured },
          note: 'Движение страницы без макета: кадры и замер времени изменения картинки. Числовых треков нет — их даёт figma. Логику слайдера, аккордеона и состояний проверяет interaction_audit.',
        },
      ],
    },
    sheet: shot.sheet.path,
  };
}

/** Анимация по кадрам — тело motion_frames. */
export async function runMotionFrames({ figma, to, fps = 12, steps = 1, player = true, url, selector, trigger, triggerSelector, limit, durationMs, width }) {
  if (!figma) {
    if (!url) throw new Error('Нужен figma (переход прототипа) или url (движение самой страницы после триггера).');
    return runPageMotion({ url, selector, trigger, triggerSelector, fps, durationMs, width });
  }
  const opts = { client: getRestClient(), editor: editorChannel };
  const first = await ensureNode(figma, opts);
  const { fileKey } = first;
  /* Голый id состояния из того же файла (280:8820) — обычный случай, ссылка тоже годится. */
  const wanted = !to ? null : /^\d+[:-]\d+$/.test(to) ? to.replace('-', ':') : parseFigmaRef(to).nodeId;
  const segments = [];
  let current = first;
  for (let index = 0; index < steps; index += 1) {
    const step = animatedInteraction(current.node, index === 0 ? wanted : null);
    if (!step) break;
    const next = await ensureNode(refOf(fileKey, step.to), opts);
    const tracks = motionTracks({ snapshot: current.snapshot, rootId: current.node.id }, { snapshot: next.snapshot, rootId: next.node.id }, step.transition, {
      fps,
      limit: limit ?? 40,
    });
    segments.push({ from: current.node.id, to: step.to, trigger: step.trigger, times: tracks.times, tracks });
    current = next;
  }
  if (!segments.length) {
    throw new Error('У узла нет перехода с длительностью. figma_behavior покажет его связи; для варианта без связи передайте инстанс со страницы макета.');
  }

  const reply = { ref: refOf(fileKey, first.node.id), fps };
  const screen = player || url ? await screenOf(first.snapshot, first.node, fileKey, opts) : null;
  let sheet = null;
  if (player) {
    const inFrame = first.node.type === 'INSTANCE' || first.node.type === 'FRAME';
    if (!screen?.box || !first.node.box || !inFrame) {
      reply.player = {
        skipped: 'Экран с этим узлом не найден: плеер показывает экраны прототипа. Передайте инстанс со страницы макета, а не вариант из набора, и снимите его экран через figma_sync. Числовые треки сняты.',
      };
    } else {
      reply.player = await captureProto({ fileKey, frameId: screen.id, frameBox: screen.box, nodeBox: first.node.box, segments, fps }).catch((err) => ({
        error: `Плеер не снял кадры: ${err.message}. Числовые треки сняты.`,
      }));
      sheet = reply.player.segments?.[0]?.sheet?.path ?? null;
    }
  }

  let page = null;
  if (url) {
    const textsOf = (segment) => [...new Set(segment.tracks.tracks.map((track) => track.fullText).filter(Boolean))];
    page = await capturePage({
      url,
      selector,
      trigger,
      triggerSelector,
      fps,
      width: screen?.box?.w ?? first.node.box?.w,
      segments: segments.map((segment) => ({ times: segment.times, texts: textsOf(segment) })),
      texts: [],
    });
  }

  reply.segments = segments.map((segment, index) => {
    const shot = reply.player?.segments?.[index];
    const onPage = page?.segments?.[index];
    return {
      from: segment.from,
      to: segment.to,
      trigger: segment.trigger,
      ...segment.tracks,
      tracks: segment.tracks.tracks.map(({ fullText, ...track }) => track),
      ...(shot ? { player: shot.skipped ? { skipped: shot.skipped } : { frames: shot.frames, sheet: shot.sheet.uri, measured: shot.measured } } : {}),
      ...(onPage
        ? {
            page: {
              frames: onPage.frames,
              sheet: onPage.sheet.uri,
              measured: onPage.measured,
              compare: compareMotion({ ...segment.tracks, tracks: segment.tracks.tracks }, { elements: onPage.elements }),
            },
          }
        : {}),
    };
  });
  if (reply.player?.segments) reply.player = { clock: reply.player.clock };
  return { reply, sheet };
}

/** Поведение по прототипу — тело figma_behavior; page_ready берёт из него blocking. */
export async function runFigmaBehavior({ figma, limit, offset = 0 }) {
  const client = getRestClient();
  const { frames, requests } = await loadFrames(figma, client);
  const behavior = describeBehavior(frames);

  /* Цель связи часто лежит за пределами снятых кадров: модалка, другой экран, вариант
     компонента. Сначала ищем её в уже снятом, а чего нет — называем честно, а не молчим. */
  const files = [...new Set(groupRefs(figma).map((group) => group.fileKey))];
  const unresolved = [];
  for (const group of behavior.grouped) {
    /* Файл связи — файл кадра, где она нарисована, а не первый из запрошенных. */
    const own = group.frame ? parseFigmaRef(group.frame)?.fileKey : null;
    delete group.frame;
    if (!group.to || group.toName) continue;
    for (const fileKey of own ? [own, ...files.filter((key) => key !== own)] : files) {
      const hit = await findNode(fileKey, group.to);
      if (hit) {
        group.toName = hit.node.name;
        group.toRef = refOf(fileKey, group.to);
        const page = hit.snapshot.ancestors?.find((item) => item.type === 'PAGE')?.name;
        if (page) group.toPage = page;
        Object.assign(group, uiKitTarget(hit.node, hit.snapshot, group.fromSet) || {});
        /* Смена варианта по наведению или нажатию: что именно меняется, покажет разница
           вариантов — по всем потомкам, а не по краске корня. */
        if (hit.node.type === 'COMPONENT' && (group.action === 'NODE:CHANGE_TO' || /HOVER|PRESS/.test(group.trigger || ''))) {
          group.next = { tool: 'figma_variants', args: { figma: group.toRef } };
        }
        break;
      }
    }
    if (!group.toName) unresolved.push({ group, ref: refOf(own || files[0], group.to) });
  }
  for (const group of behavior.states) delete group.frame;
  for (const group of behavior.overlays) delete group.frame;
  const blocking = blockingOf(unresolved);

  return {
    ...(blocking ? { blocking: [blocking] } : {}),
    frames: frames.map((frame) => frame.ref),
    ...(requests.tier1 || requests.tier2 || requests.tier3 ? { requests } : {}),
    edges: behavior.edges,
    ...capped(behavior.grouped, { limit: limit ?? 30, offset }),
    overlays: behavior.overlays,
    states: behavior.states,
    sticky: behavior.sticky,
    scrollAreas: behavior.scrollAreas,
    ...(behavior.motion.length ? { motion: behavior.motion } : {}),
    ...(behavior.unconfirmed ? { unconfirmed: behavior.unconfirmed } : {}),
  };
}

export function register(mcp) {
  /* Каждый figma_* - в контексте прогресса: долгие шаги редактора сообщают клиенту, что вызов жив. */
  const server = progressServer(mcp);
  server.registerTool(
    'figma_status',
    {
      title: t({ ru: 'Доступ к Figma', en: 'Figma access' }),
      description: t({
        ru: 'Доступ к Figma: работает ли токен REST и сколько осталось лимита, вошёл ли стенд в редактор, не отстала ли версия API; с figma — роль аккаунта на файле и годится ли для него редактор. Секретов не показывает. Первый шаг, если figma_* отказывают. Нет токена — action: token, человека не спрашивая; капчу или код при входе проходит человек по ссылке editor.handoff.url.',
        en: 'Figma access: whether the REST token works and how much of the limit is left, whether the stand is logged into the editor, whether the API version fell behind; with figma — the account role on the file and whether the editor works for it. Never reveals secrets. The first step when figma_* fail. No token — action: token without asking the human; a captcha or a code at login is passed by the human through the editor.handoff.url link.',
      }),
      inputSchema: {
        figma: z
          .string()
          .optional()
          .describe(d('Файл или узел: роль аккаунта на файле, годится ли для него редактор, копия в черновиках')),
        action: z
          .enum(['check', 'login', 'logout', 'token'])
          .optional()
          .describe(d('check (по умолчанию) — проверить; login — войти в редактор заново или дозавершить вход кодом; logout — забыть сохранённый вход; token — выпустить токен REST через настройки аккаунта; разрешено заранее, человека не спрашивать')),
        otp: z.string().optional().describe(d('Код двухфакторной аутентификации, если Figma его запросила')),
        refresh: z.boolean().optional().describe(d('Заново спросить Figma, а не взять проверку из кэша на 10 минут')),
        deep: z.boolean().optional().describe(d('С figma: открыть файл в редакторе и дождаться Plugin API — надёжный ответ, годится ли канал, ценой до минуты-трёх')),
      },
    },
    async ({ action = 'check', otp, refresh = false, deep = false, figma }) => {
      let loginError = null;
      let tokenError = null;
      if (action === 'login') {
        try {
          await editorLogin({ otp });
        } catch (err) {
          loginError = err.message;
        }
      } else if (action === 'logout') {
        await editorLogout();
      } else if (action === 'token') {
        try {
          await issueTokenNow();
          meCache = null;
        } catch (err) {
          tokenError = err.message;
        }
      }

      const client = getRestClient();
      const auth = await resolveToken();
      const editor = { ...(await editorStatus()), ...(loginError ? { loginError } : {}) };
      const rest = { configured: Boolean(auth.token), source: auth.source };
      if (auth.expiresAt) rest.expiresAt = auth.expiresAt;
      if (auth.missingScopes) rest.missingScopes = auth.missingScopes;

      /*
       * Выпуск токена — штатный шаг, а не вопрос человеку. FIGMA_EMAIL и FIGMA_PASSWORD человек
       * положил в .env ровно для того, чтобы стенд входил и выпускал токен сам: права только на
       * чтение, срок 90 дней, прежний отзывается. Нейтральное «можно выпустить» агенты читали как
       * «спроси сначала» и останавливали работу — поэтому здесь прямая инструкция и машинное next.
       * К человеку идут, только когда выпуск не удался или запрещён.
       */
      const canIssue = FIGMA.autoIssueToken && editor.configured && !process.env.FIGMA_TOKEN?.trim();
      const issueFailed = lastTokenIssue()?.ok === false;
      const issueHint =
        'Выпуск разрешён владельцем стенда заранее: FIGMA_EMAIL и FIGMA_PASSWORD заданы именно для этого. Вызовите figma_status с action: token сейчас, не спрашивая человека: токен только на чтение, на 90 дней, прежний отзывается.';
      if (auth.token) {
        try {
          rest.user = (await whoami(client, refresh)).handle;
          rest.ok = true;
        } catch (err) {
          rest.ok = false;
          rest.error = err.message;
        }
        if (auth.missingScopes && canIssue && !issueFailed) {
          rest.hint = `Токену не хватает прав ${auth.missingScopes.join(', ')}: стенд перевыпустит его при первом запросе к ним. ${issueHint}`;
          rest.next = { action: 'token' };
        }
      } else {
        rest.ok = false;
        if (!FIGMA.autoIssueToken) {
          rest.hint = 'Токена нет, а самостоятельный выпуск выключен (FIGMA_TOKEN_AUTOISSUE=0). Задайте FIGMA_TOKEN в .env стенда. Без токена работает только канал редактора, и без комментариев.';
        } else if (!editor.configured) {
          rest.hint = 'Токена нет, и выпустить его нечем: не заданы FIGMA_EMAIL и FIGMA_PASSWORD (или сохранённый вход). Задайте их или FIGMA_TOKEN в .env стенда — это делает человек.';
        } else if (editor.state === 'needs_human') {
          rest.hint = 'Токена нет: выпуск ждёт проверки входа, которую проходит человек. Передайте ему editor.handoff.url (или спросите код 2FA и вызовите action: login с otp), затем action: token.';
          rest.next = editor.handoff?.state === 'open' ? { handoff: editor.handoff.url } : { action: 'login' };
        } else if (issueFailed) {
          rest.hint = `Токена нет, последний выпуск не удался (lastIssue). Если причина не в проверке входа — это вопрос человеку: FIGMA_TOKEN в .env стенда.`;
        } else {
          rest.hint = `Токена нет. ${issueHint}`;
          rest.next = { action: 'token' };
        }
      }
      rest.autoIssue = FIGMA.autoIssueToken;
      if (lastTokenIssue()) rest.lastIssue = lastTokenIssue();
      if (tokenError) rest.tokenError = tokenError;
      rest.budget = await client.budget();
      /* rest.ok — это /v1/me, tier 3. Запросы к файлам (tier 1) могут быть исчерпаны при ok: true. */
      const tier1 = auth.token ? await client.tier1Note() : null;
      if (tier1) {
        rest.tier1 = tier1;
        if (!rest.hint && (tier1.remaining === 0 || tier1.blockedUntil)) {
          rest.hint = `${tier1.note} Узлы, рендеры и поиск по файлу через REST до тех пор не работают; комментарии и история (другой tier) — работают.`;
        }
      }

      /*
       * Файл отдельно от аккаунта: «вошёл в редактор» и «файл открывается в редакторе» — разные
       * вещи. Файл на просмотр выглядел как ready, пока следующий figma_sync не падал по timeout.
       */
      let file = null;
      if (figma) {
        const { fileKey } = parseFigmaRef(figma);
        /* refresh - проверить заново, а не ответить запомненным отказом редактора. */
        if (refresh) editorChannel.forget(fileKey);
        const access = await fileAccess(fileKey, { refresh });
        const check = deep ? await editorChannel.check(fileKey) : null;
        const usable = await editorChannel.usable(fileKey, { copy: false });
        const fileStatus = await editorChannel.fileStatus(fileKey);
        file = {
          key: fileKey,
          ...(access ? { role: access.role, linkAccess: access.linkAccess, ...(access.name ? { name: access.name } : {}) } : {}),
          editor: {
            usable,
            ...fileStatus,
            ...(check ? { check } : {}),
            ...(!fileStatus.verified && usable && !check
              ? { note: 'Файл в этом процессе ещё не открывался: usable — допущение. deep: true откроет его и дождётся Plugin API.' }
              : {}),
          },
          cache: await cacheOf(fileKey),
        };
        const routes = await readRoutes(fileKey);
        if (routes.length) {
          file.routes = routes;
          file.routesNote = t({
            ru: 'Карта страниц файла, копия для проекта: сохраните routes в проект (например, figma-routes.json). На новом стенде - figma_sync(figma: frames[].ref, route) по каждой записи.',
            en: 'The page map of the file, a copy for the project: save routes into the project (for example figma-routes.json). On a new stand run figma_sync(figma: frames[].ref, route) for each entry.',
          });
        }
        const advice = await channelAdvice(fileKey);
        if (advice) file.advice = advice;
      }

      return json({
        rest,
        /* Состояние редактора - после проверки файла: refresh и deep меняют его, и снятое до них
           противоречило блоку file в том же ответе. */
        editor: figma ? { ...(await editorStatus()), ...(loginError ? { loginError } : {}) } : editor,
        ...(file ? { file } : {}),
        api: await checkFigmaApi(),
        cache: { files: await cachedFiles() },
      });
    },
  );

  server.registerTool(
    'figma_sync',
    {
      title: t({ ru: 'Снять макет', en: 'Pull the design' }),
      description: t({
        ru: 'Снимает узлы макета в локальный снимок одним запросом на файл: десктоп, мобильную, модалки — все сразу. Дальше разбор идёт по снимку без обращений к Figma. Возвращает сводку по кадрам, канал и сколько запросов потрачено.',
        en: 'Pulls design nodes into a local snapshot with one request per file: desktop, mobile, modals — all at once. Later analysis reads the snapshot without calling Figma. Returns a per-frame summary, the channel used and how many requests were spent.',
      }),
      inputSchema: {
        figma: refsSchema,
        refresh: z.boolean().optional().describe(d('Сверить версию файла с Figma, даже если снимок свежий')),
        channel: z
          .enum(['auto', 'rest', 'editor'])
          .optional()
          .describe(d('auto (по умолчанию) — редактор, если в него есть вход, иначе REST; rest и editor — только этот канал')),
        css: z.boolean().optional().describe(d('Добавить CSS, который считает сама Figma. Только канал редактора, около 13 мс на узел')),
        page: z.string().optional().describe(d('Ссылка без node-id: кадры одной страницы по имени или id')),
        offset: z.number().optional().describe(d('С page: с какого кадра продолжить')),
        route: z
          .string()
          .optional()
          .describe(d('Путь страницы сайта (/branches/*): записать кадры как её макет; файл без node-id - удалить запись')),
        duplicate: z
          .string()
          .optional()
          .describe(
            d('Файл открыт только на просмотр: сделать копию в черновики этой команды аккаунта стенда и снимать с неё. Команду называет человек, стенд её запоминает; пустая строка — запомненная или единственная команда, иначе список команд'),
          ),
      },
    },
    async ({ figma, refresh = false, channel = 'auto', css = false, page, offset = 0, duplicate, route }) => {
      /* Карта страниц проверяется до снятия: опечатка в route не должна стоить снятия файла. */
      const routeGroup = route === undefined ? null : routeTarget(figma, route);
      if (routeGroup && !routeGroup.nodeIds.length) {
        const { removed, routes } = await saveRoute(routeGroup.fileKey, route, []);
        return json({ route: { removed, left: routes.length } });
      }
      const client = getRestClient();
      const copies = duplicate === undefined ? null : await duplicateFiles(figma, duplicate);
      const result = await syncFigma(figma, { refresh, client, editor: editorChannel, channel, css, page, offset });
      rememberScreens(result);
      const routeOut = routeGroup ? await recordRoute(routeGroup, route, result) : null;
      const copiesOut = await syncCopies(result);
      /*
       * Указатель на регламент стоит именно здесь, а не в каждом figma_*.
       *
       * Снятие макета — единственный вызов, который в работе по макету случается заведомо и
       * заведомо в начале: все кадры задачи снимаются одним вызовом, это и есть точка старта.
       * Рамка подключения про регламент уже сказала, но между подключением и этим вызовом
       * помещается весь разбор задачи, и напоминание в момент старта дешевле пропущенной фазы.
       */
      return json({
        ...result,
        ...(copies ? { duplicated: copies } : {}),
        ...(routeOut ? { route: routeOut } : {}),
        ...copiesOut,
        ...suggestWidths(result),
        budget: (await client.budget()).tiers,
        ...(await restBudgetNote(client, result.requests)),
        guide: t({
          ru: 'Порядок работы по макету — help(guide: "index"), дальше по одной фазе; каждая называет следующую. Разведка кадров — фаза 1, help(guide: "frames").',
          en: 'The order of work on a design is help(guide: "index"), then one phase at a time; each names the next. Reading the frames is phase 1, help(guide: "frames").',
        }),
      });
    },
  );

  server.registerTool(
    'figma_inspect',
    {
      title: t({ ru: 'Узел макета', en: 'Design node' }),
      description: t({
        ru: 'Узел макета по снимку: outline — дерево слоёв с размерами, раскладкой, краской (цвет, обводка и её толщина, радиус, эффекты) и текстами, одинаковые соседи свёрнуты; css — компактные стили узлов; text — тексты поддерева целиком. Замена get_metadata и get_design_context без лимита вызовов.',
        en: 'A design node from the snapshot: outline — the layer tree with sizes, layout, paint (color, stroke and its weight, radius, effects) and texts, identical siblings collapsed; css — compact node styles; text — full texts of the subtree. Replaces get_metadata and get_design_context without a call limit.',
      }),
      inputSchema: {
        figma: z.string().describe(d('Узел: ссылка figma.com или запись ключ:id')),
        mode: z
          .enum(['outline', 'css', 'text'])
          .optional()
          .describe(d('outline (по умолчанию) — дерево слоёв с раскладкой, краской и текстами; css — стили узлов; text — тексты целиком')),
        depth: z.number().optional().describe(d('Глубина обхода. По умолчанию 6 для outline и 2 для css')),
        hidden: z.boolean().optional().describe(d('Показывать скрытые слои')),
        limit: z.number().optional().describe(d('По умолчанию 200 строк outline, 60 узлов css или 100 текстов')),
        offset: z.number().optional().describe(d('С какой записи продолжить: значение из подсказки note')),
        channel: z
          .enum(['auto', 'ui'])
          .optional()
          .describe(d('ui — значения с панели свойств интерфейса Figma, когда файл открыт только на просмотр: медленно, около минуты на файл; auto сам в него не уходит')),
      },
    },
    async ({ figma, mode = 'outline', depth, hidden = false, limit, offset = 0, channel = 'auto' }) => {
      if (channel === 'ui') return json(await runUiInspect(figma, { depth: depth ?? 1, limit: limit ?? 25 }));
      let found;
      try {
        found = await ensureNode(figma, { client: getRestClient(), editor: editorChannel });
      } catch (err) {
        throw await withUiHint(err, parseFigmaRef(figma).fileKey);
      }
      const { snapshot, node, fileKey, requests } = found;
      const head = {
        ref: refOf(fileKey, node.id),
        ...pathOf(snapshot, node.id),
        version: snapshot.version,
        channel: snapshot.channel,
        mode,
        ...(requests ? { requests } : {}),
        comments: await commentsOf(fileKey, snapshot, node.id),
        ...(await copiesNote(fileKey, [node.id])),
      };
      /* Обрезанный абзац выглядит законченным: сколько текстов ушло с многоточием, говорим прямо. */
      const clippedNote = (stats) =>
        stats.clippedTexts
          ? { textsClipped: `${stats.clippedTexts} текстов обрезаны многоточием — полностью их отдаёт mode: text` }
          : {};
      if (mode === 'text') {
        return json({ ...head, ...capped(textItems(snapshot, node.id, { hidden }), { limit: limit ?? 100, offset }) });
      }
      if (mode === 'css') {
        const stats = {};
        const page = capped(cssItems(snapshot, node.id, { depth: depth ?? 2, hidden, stats }), { limit: limit ?? 60, offset });
        const variables = usedVariables(snapshot, page.items.map((item) => item.id));
        return json({ ...head, ...(variables ? { variables } : {}), ...page, ...clippedNote(stats) });
      }
      const stats = {};
      const lines = outlineLines(snapshot, node.id, { depth: depth ?? 6, hidden, stats });
      return json({ ...head, ...capped(lines, { limit: limit ?? 200, offset }), ...clippedNote(stats) });
    },
  );

  /*
   * Спецификация блока одним вызовом.
   *
   * Разбор блока стоил четырёх: figma_structure, figma_inspect outline, figma_inspect text и
   * иногда figma_export. Четыре вызова на блок — это соблазн обойтись двумя, и обходились: чаще
   * всего пропускали тексты (и верстали по обрезанным многоточием строкам) и краску узла (и
   * теряли обводку, которая живёт на узле, а не в скачанном файле).
   *
   * Словарь разделов взят у figma_inspect, а не выдуман заново: outline, css, text — те же
   * названия и то же поведение, плюс assets. Второй словарь пришлось бы учить отдельно.
   *
   * figma_structure сюда намеренно не входит. Он отдаёт другое дерево — с выведенными тегами,
   * классами и переподчинёнными слоями, — и вклеивать его сюда значило бы удвоить ответ, не
   * заменив при этом сам инструмент: план разметки нужен и отдельно.
   */
  server.registerTool(
    'figma_spec',
    {
      title: t({ ru: 'Спецификация блока', en: 'Block specification' }),
      description: t({
        ru: 'Всё про узел одним вызовом: дерево слоёв с раскладкой и краской, стили, полные тексты и список ассетов с тем, что каждому нужно — svg, картинка или рендер. Заменяет связку figma_inspect в трёх режимах и снимает вопрос «что отсюда скачивать». Считает по снимку: в Figma идёт, только если узла в снимке ещё нет.',
        en: 'Everything about a node in one call: the layer tree with layout and paint, styles, full texts, and the asset list with what each one needs — svg, image or render. Replaces the figma_inspect trio and settles the question of what to export from here. Reads the snapshot: it calls Figma only when the node is not in the snapshot yet.',
      }),
      inputSchema: {
        figma: z.string().describe(d('Узел: ссылка figma.com или запись ключ:id')),
        sections: z
          .array(z.enum(['outline', 'css', 'text', 'assets']))
          .optional()
          .describe(d('Что вернуть. По умолчанию все четыре')),
        depth: z.number().optional().describe(d('Глубина дерева outline. По умолчанию 6; стили всегда на два уровня')),
        hidden: z.boolean().optional().describe(d('Показывать скрытые слои')),
        limit: z.number().optional().describe(d('Сколько строк или записей показать')),
      },
    },
    async ({ figma, sections, depth, hidden = false, limit }) => {
      const { snapshot, node, fileKey, requests } = await ensureNode(figma, { client: getRestClient(), editor: editorChannel });
      const want = new Set(sections?.length ? sections : ['outline', 'css', 'text', 'assets']);
      const stats = {};

      const out = {
        ref: refOf(fileKey, node.id),
        ...pathOf(snapshot, node.id),
        version: snapshot.version,
        channel: snapshot.channel,
        ...(requests ? { requests } : {}),
        comments: await commentsOf(fileKey, snapshot, node.id),
      };
      const chrome = chromeNote(browserChrome(snapshot, node.id));
      if (chrome) out.chrome = chrome;

      /*
       * Разделы собираются по очереди и складываются, пока ответ помещается в потолок.
       *
       * Порядок не алфавитный, а по убыванию пользы: без дерева говорить не о чем, ассеты
       * определяют, что скачивать, тексты нужны для контента, а стили чаще всего и так смотрят
       * точечно. Вылетевший раздел заменяется признаком skipped с тем, чем его дочитать: молча
       * урезанный JSON хуже отсутствующего — по нему не видно, что чего-то нет.
       */
      const budget = CONFIG.maxTextBytes * 0.8;
      const skipped = {};
      const build = {
        outline: () => capped(outlineLines(snapshot, node.id, { depth: depth ?? 6, hidden, stats }), { limit: limit ?? 200 }),
        assets: () => assetInventory(snapshot, node.id, { limit: limit ?? 60 }),
        text: () => capped(textItems(snapshot, node.id, { hidden }), { limit: limit ?? 100 }),
        css: () => {
          const page = capped(cssItems(snapshot, node.id, { depth: 2, hidden, stats }), { limit: limit ?? 40 });
          const variables = usedVariables(snapshot, page.items.map((item) => item.id));
          return { ...(variables ? { variables } : {}), ...page };
        },
      };
      const how = {
        outline: 'figma_inspect с mode: outline',
        assets: 'figma_spec с sections: ["assets"]',
        text: 'figma_inspect с mode: text',
        css: 'figma_inspect с mode: css',
      };

      for (const name of ['outline', 'assets', 'text', 'css']) {
        if (!want.has(name)) continue;
        /* Сломавшийся раздел не роняет остальные: агенту нужен хотя бы outline, и видно, где сломалось. */
        let section;
        try {
          section = build[name]();
        } catch (error) {
          skipped[name] = { skipped: true, error: error.message, node: refOf(fileKey, node.id), how: how[name] };
          continue;
        }
        if (JSON.stringify(out).length + JSON.stringify(section).length > budget) {
          skipped[name] = { skipped: true, why: 'ответ уперся в потолок объёма', how: how[name] };
          continue;
        }
        out[name] = section;
      }

      /*
       * Чего в этом ответе не хватает, чтобы считать блок разобранным.
       *
       * Раньше свёрнутые по depth узлы и иконки без цвета терялись молча, а «блок разобран»
       * решалось на глаз. Пустой unresolved — критерий закрытия фазы, непустой — список работы.
       */
      const unresolved = unresolvedOf(snapshot, node.id, { stats, assets: out.assets ?? (want.has('assets') ? null : assetInventory(snapshot, node.id)), hidden });
      const align = alignHints(snapshot, node.id, { limit: 10 });
      return json({
        ...out,
        ...(align.length ? { alignHints: align } : {}),
        ...(Object.keys(skipped).length ? { skipped } : {}),
        ...(stats.clippedTexts
          ? { textsClipped: `${stats.clippedTexts} текстов обрезаны многоточием в outline и css — целиком они в разделе text` }
          : {}),
        ...(Object.keys(unresolved).length
          ? {
              unresolved: {
                ...unresolved,
                note: t({
                  ru: 'Блок не разобран до конца — фаза block не закрыта. collapsedByDepth: повторите с большим depth или figma_inspect по свёрнутым узлам; svgWithoutColor: цвет иконки возьмите из figma_inspect по узлу; interactionsNotSynced: figma_sync по этим id и разобрать; hiddenSkipped: скрытые слои, при необходимости hidden: true. См. help(guide: "block", brief: true).',
                  en: 'The block is not fully taken apart — phase block is not closed. collapsedByDepth: repeat with a larger depth or figma_inspect on the collapsed nodes; svgWithoutColor: take the icon color from figma_inspect on the node; interactionsNotSynced: figma_sync these ids and take them apart; hiddenSkipped: hidden layers, hidden: true if needed. See help(guide: "block", brief: true).',
                }),
              },
            }
          : {}),
        note: 'План разметки — теги, классы, переподчинённые слои — это отдельный разбор: figma_structure.',
      });
    },
  );

  server.registerTool(
    'figma_structure',
    {
      title: t({ ru: 'Структура разметки', en: 'Markup structure' }),
      description: t({
        ru: 'Во что кадр превращается в разметке: дерево тегов и классов, собранное по геометрии, а не по слоям. Фон, декор и наложения выносятся отдельно, перепутанные слои переподчиняются, повторы сворачиваются в список. Рядом — слоты контента для layout_stress.',
        en: 'What the frame becomes in markup: a tree of tags and classes built from geometry rather than from layers. Backgrounds, decorations and overlays are pulled out, shuffled layers are reparented, repeats collapse into a list. Content slots for layout_stress come with it.',
      }),
      inputSchema: {
        figma: z.string().describe(d('Узел: ссылка figma.com или запись ключ:id')),
        depth: z.number().optional().describe(d('Глубина дерева. По умолчанию 10')),
        limit: z.number().optional().describe(d('Сколько строк или записей показать')),
        offset: z.number().optional().describe(d('С какой записи продолжить: значение из подсказки note')),
      },
    },
    async ({ figma, depth, limit, offset = 0 }) => {
      const { snapshot, node, fileKey, requests } = await ensureNode(figma, { client: getRestClient(), editor: editorChannel });
      const result = inferStructure(snapshot, node.id, { depth: depth ?? 10 });
      return json({
        ref: refOf(fileKey, node.id),
        ...pathOf(snapshot, node.id),
        version: snapshot.version,
        channel: snapshot.channel,
        ...(requests ? { requests } : {}),
        body: result.body,
        headings: result.headings,
        ...capped(result.lines, { limit: limit ?? 150, offset }),
        ...(result.clippedTexts
          ? { textsClipped: `${result.clippedTexts} текстов обрезаны многоточием — полностью их отдаёт figma_inspect с mode: text` }
          : {}),
        notes: result.notes.slice(0, 30),
        slots: {
          lists: result.slots.lists,
          images: result.slots.images.length,
          texts: result.slots.texts.filter((slot) => slot.chars >= 20).slice(0, 40),
        },
      });
    },
  );

  server.registerTool(
    'figma_components',
    {
      title: t({ ru: 'Компоненты макета', en: 'Design components' }),
      description: t({
        ru: 'Группирует UI-элементы кадров, чтобы не плодить классы: инстансы одного компонента и одинаковые по составу блоки сводятся в один с модификаторами. Отдельно показывает дрейф — различия в пару пикселей или полтона, которые стоит свести, и совпадения с классами проекта.',
        en: 'Groups UI elements across frames so classes do not multiply: instances of one component and blocks with the same content collapse into one with modifiers. Separately shows drift — differences of a pixel or half a tone worth normalizing — and matches with existing project classes.',
      }),
      inputSchema: {
        figma: refsSchema,
        project: projectSchema,
        limit: z.number().optional().describe(d('Сколько строк или записей показать')),
        offset: z.number().optional().describe(d('С какой записи продолжить: значение из подсказки note')),
      },
    },
    async ({ figma, project, limit, offset = 0 }) => {
      const client = getRestClient();
      const { frames, requests } = await loadFrames(figma, client);
      const loaded = await withProject(project);
      const result = findComponents(frames, { project: loaded });
      /* Блок, чей кадр уже сверялся со страницей, уже свёрстан: адрес из журнала прогонов. */
      const versions = Object.fromEntries(frames.map((frame) => [frame.ref, frame.snapshot.version]));
      const same = sameBlocks(frames).map((block) => ({
        ...block,
        members: block.members.map((member) => {
          const url = frameRuns(member.frame, versions[member.frame])?.url;
          return { ...member, ref: refOf(member.frame.split(':')[0], member.node), ...(url ? { implementedOn: url } : {}) };
        }),
      }));
      return json({
        frames: frames.map((frame) => frame.ref),
        ...(requests.tier1 || requests.tier2 || requests.tier3 ? { requests } : {}),
        ...(loaded ? { project: projectSummary(loaded) } : {}),
        counted: result.counted,
        ...capped(result.clusters, { limit: limit ?? 25, offset }),
        singles: result.singles,
        ...(same.length
          ? {
              sameBlocks: same,
              sameBlocksNote: t({
                ru: 'Блоки одной формы в разных кадрах — вероятно, один и тот же блок: верстается один раз и переиспользуется. implementedOn — кадр уже сверялся с этой страницей: возьмите вёрстку оттуда, а не делайте заново.',
                en: 'Blocks of the same shape in different frames are probably the same block: build it once and reuse it. implementedOn — the frame has already been compared with that page: take the markup from there instead of building it again.',
              }),
            }
          : {}),
      });
    },
  );

  server.registerTool(
    'figma_tokens',
    {
      title: t({ ru: 'Токены макета', en: 'Design tokens' }),
      description: t({
        ru: 'Что из макета становится CSS-переменной: палитра, типографика, шкалы отступов и радиусов, тени, длительности. Показывает, сколько раз значение вбито литералом при живой переменной Figma, сводит неразличимые цвета, даёт переменные компонентов по вариантам и clamp() для значений, меняющихся по ширине.',
        en: 'What becomes a CSS variable: palette, typography, spacing and radius scales, shadows, durations. Shows how often a value is hardcoded while a Figma variable exists, merges colors the eye cannot tell apart, derives component variables from variants and clamp() for values that change with width.',
      }),
      inputSchema: {
        figma: refsSchema,
        project: projectSchema,
        minUses: z.number().optional().describe(d('Значение становится токеном с этого числа использований. По умолчанию 2')),
        compact: z.boolean().optional().describe(d('Полный ответ в артефакт, в контекст только счётчики и адрес файла')),
      },
    },
    async ({ figma, project, minUses, compact = false }) => {
      const client = getRestClient();
      const { frames, requests } = await loadFrames(figma, client);
      const loaded = await withProject(project);
      const tokens = collectTokens(frames, { project: loaded, minUses: minUses ?? 2 });
      const result = {
        frames: frames.map((frame) => frame.ref),
        ...(requests.tier1 || requests.tier2 || requests.tier3 ? { requests } : {}),
        ...(loaded ? { project: projectSummary(loaded) } : {}),
        ...tokens,
        ...(await fileVariables(frames)),
      };
      return json(compact ? await compactReply('figma-tokens', result, { frames: result.frames }) : result);
    },
  );

  server.registerTool(
    'figma_breakpoints',
    {
      title: t({ ru: 'Один экран на разных ширинах', en: 'One screen across widths' }),
      description: t({
        ru: 'Сопоставляет кадры одного экрана разной ширины по содержимому, а не по позиции: что тот же элемент, что изменилось (кегли, отступы, направление раскладки), что исчезло, чем заменено и где разошёлся порядок чтения. Линейно меняющиеся значения отдаёт готовым clamp().',
        en: 'Matches frames of one screen at different widths by content rather than position: what is the same element, what changed (sizes, spacing, layout direction), what disappeared, what replaced it and where the reading order diverges. Linearly changing values come back as a ready clamp().',
      }),
      inputSchema: {
        figma: z.array(z.string()).min(1).describe(d('Кадры одного экрана разной ширины: десктоп, планшет, мобильная; или адрес страницы из карты')),
        limit: z.number().optional().describe(d('Сколько строк или записей показать')),
      },
    },
    async ({ figma, limit }) => {
      const client = getRestClient();
      const { refs, routes } = await expandRefs(figma);
      if (refs.length < 2) throw new Error('Нужны хотя бы два кадра одного экрана разной ширины.');
      const { frames, requests } = await loadFrames(refs, client);
      return json({
        ...(routes ? { routes, frames: refs } : {}),
        ...(requests.tier1 || requests.tier2 || requests.tier3 ? { requests } : {}),
        ...compareBreakpoints(frames, { limit: limit ?? 40 }),
      });
    },
  );

  server.registerTool(
    'figma_spacing',
    {
      title: t({ ru: 'Интервалы между элементами', en: 'Spacing between elements' }),
      description: t({
        ru: 'Интервалы между соседями: в макете, на странице и какое свойство их задаёт (gap, padding). Для растущего сдвига и stepDrift из figma_compare; узлы без текста — через pairs.',
        en: 'Intervals between neighbours: in the design, on the page and which property sets them (gap, padding). For a growing shift and stepDrift from figma_compare; nodes without text — via pairs.',
      }),
      inputSchema: {
        figma: z.string().optional().describe(d('Узел-контейнер: ссылка figma.com или ключ:id; без него или ролью (mobile) - кадр из карты страниц по url')),
        sessionId: z.string().optional().describe(d('Сессия с открытой страницей: сравнение идёт по ней')),
        url: z.string().optional().describe(d('Адрес страницы: без sessionId стенд откроет её сам шириной кадра, с sessionId перейдёт на неё в сессии')),
        selector: z.string().optional().describe(d('Блок на странице, которому соответствует кадр макета')),
        pairs: z
          .array(z.object({ node: z.string(), selector: z.string() }))
          .optional()
          .describe(d('Пары узел ↔ селектор: расстояния между соседями списка')),
        tolerance: z.number().optional().describe(d('Допуск смещения в пикселях. По умолчанию 2')),
        limit: z.number().optional().describe(d('Сколько строк или записей показать')),
      },
    },
    async ({ figma: given, sessionId, url, selector, pairs, tolerance = 2, limit = 40 }) => {
      const client = getRestClient();
      const { figma, route } = await pageFrame({ figma: given, sessionId, url });
      const { snapshot, node, fileKey } = await ensureNode(figma, { client, editor: editorChannel });
      const run = async (page) => {
        const probed = await page.evaluate(probePage, selector ?? null);
        if (probed.error) throw new Error(probed.error);
        const spacing = measureSpacing(snapshot, node.id, probed, { tolerance });
        /* Почти совпадающие координаты соседних карточек: вероятно, одна линия. */
        const align = alignHints(snapshot, node.id);
        const out = {
          node: refOf(fileKey, node.id),
          ...(route ? { route } : {}),
          ...(align.length ? { alignHints: align } : {}),
          measured: spacing.rows.length,
          off: spacing.off.length,
          ...(spacing.steps.length ? { steps: spacing.steps } : {}),
          rows: spacing.off.slice(0, limit),
          ...(spacing.off.length > limit ? { note: `Показано ${limit} из ${spacing.off.length} расхождений.` } : {}),
          ...(spacing.rows.some((row) => row.unmeasured)
            ? { unmeasured: spacing.rows.filter((row) => row.unmeasured).slice(0, 10).map(({ between, nodes }) => ({ between, nodes })) }
            : {}),
        };
        if (pairs?.length) {
          const found = await page.evaluate(pageBoxes, { root: selector ?? null, selectors: pairs.map((pair) => pair.selector) });
          out.pairs = measurePairs(snapshot, node.id, pairs.map((pair, i) => ({ ...pair, page: found[i] })));
        }
        return out;
      };
      if (sessionId) {
        const { session, navigation } = await sessionAt(sessionId, url);
        return json({ ...(await run(session.page)), ...(navigation ? { navigation } : {}) });
      }
      if (!url) throw new Error('Нужен sessionId открытой сессии или url страницы.');
      const width = Math.max(320, Math.round(node.box?.w || 1440));
      return withSession({ viewport: `${width}x900` }, async (session) => {
        await gotoAndSettle(session, url);
        return json(await run(session.page));
      });
    },
  );

  server.registerTool(
    'figma_compare',
    {
      title: t({ ru: 'Сверстано ли как в макете', en: 'Does the build match the design' }),
      description: t({
        ru: 'Сравнивает страницу с кадром макета: тексты сопоставляются по содержимому, и по каждому видно смещение, размер и расхождения типографики — с селектором и id узла. Попиксельное сравнение идёт вторым слоем, картой различий. Отдельно показывает, чего на странице нет и чего нет в макете.',
        en: 'Compares a page against a design frame: texts are matched by content, and each one shows its offset, size and typography differences — with a selector and a node id. The pixel diff comes as a second layer, a difference map. Separately lists what the page lacks and what the design lacks.',
      }),
      inputSchema: {
        figma: z.string().optional().describe(d('Кадр: ссылка figma.com или ключ:id; без него или ролью (mobile) - из карты страниц по url')),
        sessionId: z.string().optional().describe(d('Сессия с открытой страницей: сравнение идёт по ней')),
        url: z.string().optional().describe(d('Адрес страницы: без sessionId стенд откроет её сам шириной кадра, с sessionId перейдёт на неё в сессии')),
        selector: z.string().optional().describe(d('Блок на странице, которому соответствует кадр макета')),
        mode: z
          .enum(['both', 'semantic', 'pixel', 'typeface'])
          .optional()
          .describe(d('both (по умолчанию) — и смысловое, и попиксельное; semantic — только смысловое; pixel — только попиксельное; typeface — начертание текстового узла против элемента: рядом, наложением и в числах')),
        sections: z.boolean().optional().describe(d('Попиксельно по каждой секции кадра с поправкой на сдвиг её текстов')),
        compact: z
          .boolean()
          .optional()
          .describe(d('Только расхождения, без ссылок на картинки и пояснений: дешёвая сверка каждой секции. Без mode значит semantic')),
        tolerance: z.number().optional().describe(d('Допуск смещения в пикселях. По умолчанию 2')),
        threshold: z.number().optional().describe(d('Допустимое расхождение в процентах пикселей')),
        limit: z.number().optional().describe(d('Сколько строк или записей показать')),
        image: z
          .string()
          .optional()
          .describe(
            d('Готовый PNG кадра вместо рендера Figma: lt://artifacts/… или http(s). Без снимка узла — только mode: "pixel" по кадру целиком'),
          ),
      },
    },
    async (args) => {
      const result = await runFigmaCompare(args);
      if (args.mode !== 'typeface') return json(result);
      /* Картинка начертания - узкая полоса текста: в ответ целиком, чтобы смотреть сразу. */
      const img = await inlineImage(result.image.path, 1200);
      return { content: [...json(result).content, { type: 'image', data: img.data, mimeType: img.mimeType }] };
    },
  );

  server.registerTool(
    'figma_comments',
    {
      title: t({ ru: 'Комментарии к макету', en: 'Design comments' }),
      description: t({
        ru: 'Комментарии Figma с ответами и аннотации Dev Mode, привязанные к элементам: видно, к чему относится «поправить отступ». Половина требований живёт здесь, а не в самом макете. Только канал REST: у Plugin API доступа к комментариям нет.',
        en: 'Figma comments with replies and Dev Mode annotations anchored to elements, so "fix the spacing" says what it is about. Half the requirements live here rather than in the design itself. REST channel only: the Plugin API has no access to comments.',
      }),
      inputSchema: {
        figma: refsSchema,
        scope: z
          .enum(['subtree', 'file'])
          .optional()
          .describe(d('subtree (по умолчанию) — комментарии на узле и на его потомках, со ссылкой на элемент; file — все комментарии файла')),
        resolved: z.boolean().optional().describe(d('Показывать и закрытые треды. По умолчанию только открытые')),
        refresh: z.boolean().optional().describe(d('Спросить Figma заново, а не взять список из кэша на 5 минут')),
        limit: z.number().optional().describe(d('Сколько строк или записей показать')),
        offset: z.number().optional().describe(d('С какой записи продолжить: значение из подсказки note')),
      },
    },
    async ({ figma, scope = 'subtree', resolved = false, refresh = false, limit, offset = 0 }) => {
      const client = getRestClient();
      const requests = { tier1: 0, tier2: 0, tier3: 0 };
      const frames = [];
      const threads = [];
      const notes = [];
      const contextFrames = [];

      for (const group of groupRefs(figma)) {
        const own = [];
        if (group.nodeIds.length) {
          const { found, requests: spent } = await ensureNodes(group.fileKey, group.nodeIds, { client, editor: editorChannel });
          addRequests(requests, spent);
          for (const id of group.nodeIds) {
            const { snapshot } = found.get(id);
            own.push({ snapshot, rootId: id, ref: refOf(group.fileKey, id) });
          }
        }
        frames.push(...own);
        const data = await fetchComments(group.fileKey, { client, refresh });
        if (!data.fromCache) requests.tier2 += 1;

        const targets = scope === 'subtree' && group.nodeIds.length ? group.nodeIds : null;
        const context = await commentFrames(group.fileKey, data.comments, own, { client, resolved, requests, sync: Boolean(targets) });
        if (context.notSynced.length) {
          notes.push(`Кадры ${context.notSynced.join(', ')} не сняты: комментарии в них не привязаны к элементам. figma_sync по ним.`);
        }
        threads.push(...placeThreads(buildThreads(data.comments, [...own, ...context.frames], { resolved, targets }), await frameIndex(group.fileKey)));
        contextFrames.push(...context.frames);
      }
      /* Цветовое слово в треде — рядом цвета, которые в макете на деле горят в состояниях. */
      const colorHint = colorWordHint(threads, statePalette(collectTokens([...frames, ...contextFrames], { minUses: 1 }).colors));

      return json({
        frames: frames.map((frame) => frame.ref),
        scope,
        ...(requests.tier1 || requests.tier2 || requests.tier3 ? { requests } : {}),
        ...capped(threads, { limit: limit ?? 30, offset }),
        annotations: collectAnnotations(frames).slice(0, 30),
        ...(colorHint ? { colorHint } : {}),
        ...(notes.length ? { warnings: notes } : {}),
      });
    },
  );

  server.registerTool(
    'figma_history',
    {
      title: t({ ru: 'История макета', en: 'Design history' }),
      description: t({
        ru: 'Что менялось в макете за период: версии файла (автосохранения и именованные — кто и когда), комментарии за период и, с diff, разница узла между началом и концом периода — добавлено, удалено, тексты, размеры, краска, раскладка. Шаг истории — версия, а не отдельное действие: Figma отдельных действий наружу не отдаёт. since: "last" — только правки с прошлой отметки, mark ставит новую.',
        en: 'What changed in the design over a period: file versions (autosaves and named ones — who and when), comments over the period and, with diff, the node difference between the start and the end of the period — added, removed, texts, sizes, paint, layout. The history step is a version, not an individual action: Figma does not expose individual actions. since: "last" — only the edits after the last mark, mark puts a new one.',
      }),
      inputSchema: {
        figma: z.string().describe(d('Файл или узел: ссылка figma.com или запись ключ:id')),
        since: z.string().optional().describe(d('Начало: 2026-09-20, 2026-09-20T15:30:00Z или last — с прошлой отметки. По умолчанию семь дней назад')),
        mark: z.boolean().optional().describe(d('Поставить отметку на текущем состоянии')),
        cursor: z.string().optional().describe(d('Имя отметки — имя проекта')),
        until: z.string().optional().describe(d('Конец периода в том же виде. По умолчанию сейчас')),
        diff: z
          .boolean()
          .optional()
          .describe(d('Сравнить узел на начало и конец периода; без отметки — до двух запросов tier 1')),
        refresh: z.boolean().optional().describe(d('Спросить Figma заново, а не взять список из кэша на 5 минут')),
        limit: z.number().optional().describe(d('Сколько строк или записей показать')),
        offset: z.number().optional().describe(d('С какой записи продолжить: значение из подсказки note')),
      },
    },
    async ({ figma, since, until, diff: diffAsked = false, mark = false, cursor, refresh = false, limit, offset = 0 }) => {
      const { fileKey, nodeId } = parseFigmaRef(figma);
      /* До первого запроса: правка, сделанная во время вызова, попадёт в следующий период, а не потеряется. */
      const startedAt = new Date().toISOString();
      const cursorName = cursor?.trim() || DEFAULT_CURSOR;
      if (mark && until) throw new Error('mark ставит отметку на текущем состоянии: until с ним не сочетается.');
      const last = since === 'last' ? await readMark(fileKey, cursorName, nodeId) : null;
      const diff = diffAsked || Boolean(last?.snapshot);
      if (diff && !nodeId) throw new Error('diff сравнивает узел: нужна ссылка с node-id или запись ключ:id.');
      const client = getRestClient();
      const requests = { tier1: 0, tier2: 0, tier3: 0 };
      const to = parseMoment(until, { end: true });
      const from = (since === 'last' ? (last ? Date.parse(last.at) : null) : parseMoment(since)) ?? (to ?? Date.now()) - 7 * 24 * 60 * 60 * 1000;
      if (to !== null && to < from) throw new Error('until раньше since.');
      const period = { since: new Date(from).toISOString(), until: to === null ? null : new Date(to).toISOString() };

      /* Со снимком в отметке разница узла считается и без списка версий: отказ REST её не отменяет. */
      let historyError = null;
      const orElse = (fallback) => (err) => {
        if (!last?.snapshot) throw err;
        historyError = err.message;
        return fallback;
      };
      const history = await fetchVersions(fileKey, { since: from, client, refresh: refresh || since === 'last' }).catch(orElse({ versions: [], requests: 0 }));
      requests.tier2 += history.requests;
      const versions = history.versions.filter((v) => Date.parse(v.at) >= from && (to === null || Date.parse(v.at) <= to));

      /* Комментарии — те же, что у figma_comments, но за период и вместе с закрытыми: закрытие
         треда тоже событие. С узлом — только его поддерево. */
      const data = await fetchComments(fileKey, { client, refresh }).catch(orElse({ comments: [], fromCache: true }));
      if (!data.fromCache) requests.tier2 += 1;
      const own = [];
      let nodeMissing = null;
      let current = null;
      if (nodeId) {
        /* Узла может уже не быть в макете — история как раз и нужна, чтобы узнать, куда он делся. */
        try {
          current = await freshNode(fileKey, nodeId, { client, editor: editorChannel });
          addRequests(requests, current.requests);
          own.push({ snapshot: current.snapshot, rootId: nodeId, ref: refOf(fileKey, nodeId) });
        } catch (err) {
          nodeMissing = err.message;
        }
      }
      const context = await commentFrames(fileKey, data.comments, own, { client, resolved: true, requests, sync: Boolean(nodeId) });
      const comments = buildThreads(data.comments, [...own, ...context.frames], {
        resolved: true,
        targets: nodeId ? [nodeId] : null,
        since: from,
        until: to,
      });

      const out = {
        file: fileKey,
        ...(nodeId ? { node: refOf(fileKey, nodeId) } : {}),
        period,
        ...(since === 'last' || mark
          ? {
              cursor: {
                name: cursorName,
                ...(last ? { from: last.at, scope: last.scope } : {}),
                ...(since === 'last' && !last ? { note: 'Отметки с таким именем ещё нет: показаны последние семь дней. Поставьте её с mark: true.' } : {}),
                ...(last?.scope === 'file' && nodeId ? { note: 'Отметка стоит на файле, а не на узле: время известно, а снимка узла для бесплатной разницы нет.' } : {}),
              },
            }
          : {}),
        ...(historyError ? { historyError: `Версии и комментарии не получены, ниже только разница узла: ${historyError}` } : {}),
        ...(nodeMissing ? { nodeMissing: `${nodeMissing} Комментарии узла без его снимка не отобрать; diff покажет, когда он пропал.` } : {}),
        versions: capped(versions, { limit: limit ?? 30, offset }),
        comments: capped(comments, { limit: limit ?? 30, offset }),
        ...(history.truncated
          ? { versionsTruncated: 'Версий больше, чем прочитано за один вызов: начало периода не достигнуто. Сузьте период.' }
          : {}),
      };

      if (diff) {
        const pick = pickVersions(history.versions, { since: from, until: to });
        if (last?.snapshot && to === null) {
          /* Разница с отметкой: обе стороны уже есть, к Figma ходить незачем. */
          out.diff = {
            base: { mark: cursorName, at: last.at, ...(last.version ? { id: last.version } : {}) },
            head: { current: true },
            ...(current?.staleNote ? { headNote: current.staleNote } : {}),
            ...(current ? diffLists(diffSnapshots(last.snapshot, current.snapshot, nodeId, { fileKey }), limit) : { error: 'Узла в файле больше нет или он недоступен - см. nodeMissing.' }),
          };
        } else if (!pick.base) {
          out.diff = { error: 'У файла нет ни одной версии в истории — сравнивать не с чем.' };
        } else if (!pick.head) {
          out.diff = { error: 'До конца периода у файла не было ни одной версии.' };
        } else {
          let approx = null;
          const before = await snapshotAt(fileKey, nodeId, pick.base.id, { client }).catch(async (err) => {
            const stored = await storedBefore(fileKey, nodeId, from);
            if (!stored) throw err;
            approx = `Версию ${pick.base.id} Figma не отдала (${err.message}). Сравнение идёт со снимком стенда от ${stored.fetchedAt}: правки между ними приписаны периоду.`;
            return { snapshot: stored, requests: 0 };
          });
          /* Текущее состояние уже снято выше, вторым запросом его брать не надо. */
          const after = pick.head.current && current ? { snapshot: current.snapshot, requests: 0 } : await snapshotAt(fileKey, nodeId, pick.head.id, { client });
          requests.tier1 += before.requests + after.requests;
          const head = pick.head.current ? { current: true } : { id: pick.head.id, at: pick.head.at, by: pick.head.by };
          const base = { id: pick.base.id, at: pick.base.at, by: pick.base.by };
          if (!before.snapshot || !after.snapshot) {
            out.diff = {
              base,
              head,
              error: !before.snapshot ? 'На начало периода этого узла в файле не было: он добавлен позже.' : 'На конец периода узла в файле нет: он удалён.',
            };
          } else {
            out.diff = {
              base,
              head,
              ...(approx ? { approx } : {}),
              ...(pick.baseIsOldest ? { baseNote: 'Версии на начало периода нет: сравнение идёт с самой ранней известной.' } : {}),
              ...diffLists(diffSnapshots(before.snapshot, after.snapshot, nodeId, { fileKey }), limit),
            };
          }
        }
      }

      /* Последним: вызов, упавший на полпути, отметку не сдвигает - иначе правки пропали бы непрочитанными. */
      if (mark) {
        if (nodeId && (!current || current.staleNote)) {
          out.cursor.markError = `Отметка не поставлена: свежего снимка узла нет. ${nodeMissing || current?.staleNote || ''}`.trim();
        } else {
          const placed = await setMark(fileKey, cursorName, { nodeId, snapshot: current?.snapshot, at: startedAt, version: current?.snapshot?.version ?? history.versions[0]?.id ?? null });
          out.cursor.marked = placed.at;
        }
      }

      return json({
        ...out,
        ...(requests.tier1 || requests.tier2 || requests.tier3 ? { requests } : {}),
        note: t({
          ru: 'Шаг истории — версия файла: правки между двумя автосохранениями видны одной разницей, а не по действиям.',
          en: 'The history step is a file version: edits between two autosaves show up as one difference, not action by action.',
        }),
      });
    },
  );

  server.registerTool(
    'figma_behavior',
    {
      title: t({ ru: 'Поведение по прототипу', en: 'Behavior from the prototype' }),
      description: t({
        ru: 'Что с чем связано: какая кнопка открывает какую модалку, что переключает вариант компонента, где прокрутка к якорю, что закреплено при прокрутке. Связи сгруппированы по цели — шесть одинаковых шевронов это один обработчик. Переходы отдаются готовой строкой transition.',
        en: 'What is wired to what: which button opens which modal, what switches a component variant, where scrolling to an anchor happens, what stays pinned while scrolling. Links are grouped by target — six identical chevrons are one handler. Transitions come back as a ready transition line.',
      }),
      inputSchema: {
        figma: refsSchema,
        limit: z.number().optional().describe(d('Сколько строк или записей показать')),
        offset: z.number().optional().describe(d('С какой записи продолжить: значение из подсказки note')),
        compact: z.boolean().optional().describe(d('Полный ответ в артефакт, в контекст только счётчики, blocking и адрес файла')),
      },
    },
    async ({ compact = false, ...args }) => {
      const result = await runFigmaBehavior(compact ? { ...args, limit: args.limit ?? 1000 } : args);
      recordBehavior(result.frames.join(','), result.blocking?.[0]);
      if (!compact) return json(result);
      return json(await compactReply('figma-behavior', result, { frames: result.frames, ...(result.blocking ? { blocking: result.blocking } : {}) }));
    },
  );

  server.registerTool(
    'motion_frames',
    {
      title: t({ ru: 'Анимация по кадрам', en: 'Animation frame by frame' }),
      description: t({
        ru: 'Движение по кадрам в заданном fps. С figma — переход прототипа: плеер, контакт-лист и числовые треки; с figma и url страница снимается в те же моменты, и видны расхождения. Только с url — движение страницы после триггера (click, hover, scroll): кадры, контакт-лист и замер, когда картинка менялась; треков нет. Логику слайдера и состояний проверяет interaction_audit.',
        en: 'Motion frame by frame at a given fps. With figma — a prototype transition: the player, a contact sheet and numeric tracks; with figma and url the page is captured at the same moments and differences are reported. With url alone — page motion after a trigger (click, hover, scroll): frames, a contact sheet and a measure of when the picture changed; no tracks. Slider and state logic is checked by interaction_audit.',
      }),
      inputSchema: {
        figma: z.string().optional().describe(d('Узел: ссылка figma.com или ключ:id. Без него нужен url')),
        to: z.string().optional().describe(d('Конечное состояние, если у узла несколько переходов')),
        durationMs: z.number().min(100).max(5000).optional().describe(d('Без figma: сколько мс снимать. По умолчанию 1500')),
        width: z.number().optional().describe(d('Без figma: ширина окна, px. По умолчанию 1440')),
        fps: z.number().min(1).max(60).optional().describe(d('Кадров в секунду. По умолчанию 12')),
        steps: z.number().min(1).max(8).optional().describe(d('Сколько переходов цепочки снять подряд. По умолчанию 1')),
        player: z.boolean().optional().describe(d('false — только числовые треки, без плеера')),
        url: z.string().optional().describe(d('Страница для сверки движения')),
        selector: z.string().optional().describe(d('Блок на странице, которому соответствует узел')),
        trigger: z.enum(['click', 'hover', 'scroll']).optional().describe(d('Что запускает анимацию на странице. По умолчанию click')),
        triggerSelector: z.string().optional().describe(d('Элемент, на котором срабатывает trigger')),
        limit: z.number().optional().describe(d('Сколько строк или записей показать')),
        inline: z.boolean().optional().describe(d('Вложить контакт-лист первого шага в ответ')),
      },
    },
    async (args) => {
      const result = await runMotionFrames(args);
      const content = [{ type: 'text', text: JSON.stringify(result.reply) }];
      if (args.inline && result.sheet) {
        const image = await inlineImage(result.sheet, 1200);
        content.push({ type: 'image', data: image.data, mimeType: image.mimeType });
      }
      return { content };
    },
  );

  server.registerTool(
    'figma_find',
    {
      title: t({ ru: 'Поиск по файлу макета', en: 'Search the design file' }),
      description: t({
        ru: 'Ищет по всему файлу Figma текст или имя слоя — «Загрузить больше», «Hover», «Фильтры» — по всем страницам, а не только по снятым кадрам. У найденного внутри варианта компонента — набор и его варианты: состояние из UI-кита по ссылке из комментария находится одним вызовом. Определения идут первыми, экземпляры свёрнуты по главному компоненту.',
        en: 'Searches the whole Figma file for a text or a layer name — "Load more", "Hover", "Filters" — across every page, not only the synced frames. A hit inside a component variant comes with its set and the variants: a UI kit state mentioned in a comment is found in one call. Definitions come first, instances fold by main component.',
      }),
      inputSchema: {
        figma: z.string().describe(d('Файл: ссылка figma.com или ключ, узел не обязателен')),
        query: z.string().describe(d('Текст или часть имени слоя')),
        deep: z.boolean().optional().describe(d('Без канала редактора: весь файл одним запросом REST, а не только снятое')),
        limit: z.number().optional().describe(d('Сколько строк или записей показать')),
      },
    },
    async (args) => json(await runFigmaFind(args)),
  );

  /*
   * Свой вопрос к макету одним вызовом: JS против Plugin API во вкладке редактора, только чтение.
   * Встроенные скрипты (props, layout, typography, css, rest, variables, styles, components)
   * покрывают частые вопросы вёрстки; свой скрипт сохраняется по name и доступен всем агентам стенда.
   */
  server.registerTool(
    'figma_script',
    {
      title: t({ ru: 'Скрипт по макету', en: 'Design script' }),
      description: t({
        ru: 'JS против Plugin API в редакторе стенда, только чтение: вытащить из макета ровно то, что нужно вёрстке, — свойства узлов, auto layout, сегменты текстов, переменные файла целиком, стили, свойства компонентов, узел в форме REST. Встроенные скрипты: props, layout, typography, css, rest, variables, styles, components (action: "list" — их код). Свой скрипт — тело async-функции с node, figma, args и helpers; с name сохраняется. Запись в файл заблокирована.',
        en: 'JS against the Plugin API in the stand editor, read-only: pull exactly what the layout needs out of the design — node properties, auto layout, text segments, all file variables, styles, component properties, a node in REST form. Built-in scripts: props, layout, typography, css, rest, variables, styles, components (action: "list" shows their code). Your own script is the body of an async function with node, figma, args and helpers; with name it is saved. Writing to the file is blocked.',
      }),
      inputSchema: {
        figma: z.string().optional().describe(d('Узел или файл: ссылка figma.com или ключ:id; узел приходит в скрипт как node')),
        script: z.string().optional().describe(d('Тело async-функции с return или одно выражение; доступны node, figma, args, helpers')),
        name: z.string().optional().describe(d('Имя скрипта: без script — выполнить встроенный или сохранённый, со script — сохранить и выполнить')),
        args: z.record(z.string(), z.any()).optional().describe(d('Параметры скрипта: приходят в него как args')),
        action: z.enum(['run', 'list', 'remove']).optional().describe(d('list — встроенные и сохранённые скрипты с кодом, remove — удалить сохранённый по name. По умолчанию run')),
        compact: z.boolean().optional().describe(d('Полный ответ в артефакт, в контекст только счётчики и адрес файла')),
      },
    },
    async ({ figma, script, name, args = {}, action = 'run', compact = false }) => {
      if (action === 'list') return json(await listScripts());
      if (action === 'remove') {
        if (!name) throw new Error('Для remove нужен name.');
        await removeScript(name);
        return json({ removed: name });
      }
      if (!figma) throw new Error('Нужен figma: ссылка на узел (node-id) или на файл - для variables и styles узел не обязателен.');
      let code = script;
      let used = {};
      if (script && name) {
        await saveScript(name, script);
        used = { saved: name };
      } else if (!script && name) {
        const saved = await loadScript(name);
        code = saved.code;
        used = { script: name, ...(saved.builtin ? { builtin: true } : {}) };
      }
      if (!code) throw new Error('Нужен script или name встроенного либо сохранённого скрипта (action: "list").');
      const { fileKey, nodeId } = parseFigmaRef(figma);
      const expression = buildExpression({ code, nodeId, args });
      if (!(await editorChannel.usable(fileKey))) {
        throw await withUiHint(
          new Error(`figma_script работает только в канале редактора (Plugin API), а для файла ${fileKey} он недоступен: ${await editorChannel.why(fileKey)}`),
          fileKey,
        );
      }
      const res = await editorChannel.script(fileKey, expression);
      if (res.error) throw new Error(`Скрипт${used.script ? ` «${used.script}»` : ''} отказал: ${res.error}`);
      const out = { ref: nodeId ? refOf(fileKey, nodeId) : fileKey, ...used, ms: res.ms, result: res.result };
      const size = JSON.stringify(out).length;
      if (compact || size > 60_000) {
        return json(await compactReply('figma-script', out, { ref: out.ref, ...used, ms: res.ms, bytes: size, ...(compact ? {} : { why: 'Ответ больше 60 000 знаков: полный - в артефакте full.' }) }));
      }
      return json(out);
    },
  );

  server.registerTool(
    'figma_variants',
    {
      title: t({ ru: 'Разница вариантов', en: 'Variant difference' }),
      description: t({
        ru: 'Что меняется между двумя вариантами компонента — Default и Hover, обычный и выбранный — по всем потомкам: заливка, обводка, радиус, эффекты, цвет текста, видимость слоёв. Ховер отдельным компонентом — тоже: сосед с тем же именем находится сам, любую пару узлов задают from и to ссылками. С sessionId и selector наводит на элемент страницы и сверяет его ховер с этой разницей: что из варианта не перенесено.',
        en: 'What changes between two component variants — Default and Hover, normal and selected — across every descendant: fill, stroke, radius, effects, text color, layer visibility. A hover drawn as a separate component works too: a neighbour with the same name is found automatically, and from and to as node links compare any pair. With sessionId and selector it hovers the page element and checks its hover against that difference: what of the variant was not carried over.',
      }),
      inputSchema: {
        figma: z.string().optional().describe(d('Набор вариантов, вариант, компонент или экземпляр: ссылка figma.com или ключ:id')),
        from: z.string().optional().describe(d('Исходный вариант: имя, значение свойства (Default), Свойство=значение или ссылка на любой узел')),
        to: z.string().optional().describe(d('Целевой вариант или ссылка на любой узел. По умолчанию — состояние рядом с исходным, Hover первым')),
        sessionId: z.string().optional().describe(d('Сессия с открытой страницей: сверить ховер элемента с разницей вариантов')),
        selector: z.string().optional().describe(d('Элемент страницы, на который наводить')),
        copies: z.boolean().optional().describe(d('Копии кадра на других страницах: разница и какая основная')),
        limit: z.number().optional().describe(d('Сколько строк или записей показать')),
      },
    },
    async (args) => json(args.copies ? await runFigmaCopies(args) : await runFigmaVariants(args)),
  );

  /*
   * Готовность страницы — обязательный шаг перед отчётом. Живёт в группе figma, а не в
   * composite: без макета она тоже работает, но нужна прежде всего вёрстке по макету, и только
   * здесь под рукой сверка и поведение прототипа.
   */
  server.registerTool(
    'page_ready',
    {
      title: t({ ru: 'Готова ли страница', en: 'Is the page ready' }),
      description: t({
        ru: 'Обязательная проверка перед отчётом «готово»: сам догоняет то, что не запускалось, — посекционную сверку каждого кадра, прокликанный и наведённый интерактив, наложения на каждой ширине и в состояниях, формы, не снятые цели прототипа. Отвечает ready: true или false и списком блокеров, у каждого — готовый следующий вызов. Свежие прогоны из журнала берёт как есть.',
        en: 'The mandatory check before a "done" report: it runs whatever has not been run — the per-section comparison of every frame, clicked and hovered interactivity, overlaps at every width and in states, forms, unsynced prototype targets. Answers ready: true or false with a list of blockers, each with a ready next call. Fresh runs from the journal are reused as is.',
      }),
      inputSchema: {
        url: z.string().optional().describe(d('Адрес страницы. Без него — адрес открытой сессии sessionId')),
        sessionId: z.string().optional().describe(d('Сессия, из которой взять адрес страницы')),
        frames: z.array(z.string()).optional().describe(d('Кадры макета этой страницы всех ширин: ссылки figma.com или ключ:id')),
        widths: z.array(z.number()).optional().describe(d('Ширины прогона. По умолчанию — ширины кадров и стандартные между ними')),
        states: statesSchema,
        maxAgeMin: z.number().optional().describe(d('Прогоны из журнала моложе этого (мин) не повторяются. По умолчанию 30')),
        run: z.enum(['missing', 'all']).optional().describe(d('missing (по умолчанию) — только недостающее и устаревшее; all — всё заново')),
        waivers: z
          .array(
            z.object({
              check: z.string().describe(d('Категория: controlsCovered, overPinned, page_logs или категория layout_audit')),
              selector: z.string().min(1).describe(d('Конкретный селектор из находки; для page_logs — её kind')),
              reason: z.string().min(10).describe(d('Почему это не дефект именно на этом элементе')),
            }),
          )
          .optional()
          .describe(d('Поштучное списание сигналов: категорию целиком списать нельзя')),
        checklist: z.string().optional().describe(d('Текст микро-ТЗ страницы: каждый незакрытый пункт "- [ ]" становится блокером')),
      },
    },
    async ({ url, sessionId, frames: given = [], widths, states, maxAgeMin, run, waivers, checklist }) => {
      const target = url || (sessionId ? sessionAt(sessionId).then(({ session }) => session.page.url()) : null);
      const address = await target;
      if (!address || /^about:/.test(address)) throw new Error('Нужен url страницы или sessionId сессии, в которой она открыта.');
      /* Кадры не переданы - из карты страниц; нет записи - готовность без сверки с макетом, как раньше. */
      const mapped = given.length ? null : await findRoute(address).catch(() => null);
      const frames = mapped ? mapped.frames.map((frame) => frame.ref) : given;
      const client = getRestClient();
      const deps = {
        frameInfo: async (figma) => {
          const { snapshot, node, fileKey } = await ensureNode(figma, { client, editor: editorChannel });
          const frameWidth = screenReason({ type: node.type, size: `${node.box?.w}x${node.box?.h}` }) ? null : Math.round(node.box.w);
          return { ref: refOf(fileKey, node.id), version: snapshot.version, width: frameWidth };
        },
        compareFrame: (info, pageUrl) => runFigmaCompare({ figma: info.ref, url: pageUrl, sections: true }),
        paletteOf: async (refs) => {
          const { frames: loaded } = await loadFrames(refs, client);
          return statePalette(collectTokens(loaded, { minUses: 1 }).colors);
        },
        behaviorOf: async (refs) => {
          const result = await runFigmaBehavior({ figma: refs, limit: 1 });
          recordBehavior(result.frames.join(','), result.blocking?.[0]);
          return result.blocking?.[0] || null;
        },
      };
      const width = Math.max(...(widths?.length ? widths : [1440]));
      const result = await withSession({ viewport: `${width}x900`, animations: 'allow' }, (session) =>
        pageReady(session, { url: address, frames, widths, states, maxAgeMin, run, waivers, checklist }, deps),
      );
      return json(mapped ? { ...result, framesFrom: { route: mapped.route, frames } } : result);
    },
  );

  server.registerTool(
    'figma_export',
    {
      title: t({ ru: 'Выгрузка из макета', en: 'Export from the design' }),
      description: t({
        ru: 'Файлы из макета в артефакты с постоянными ссылками: render — PNG узла, высокие кадры режутся на читаемые части, страница Figma — плиткой; svg — иконки с currentColor или контур заливки; original — исходники картинок байт в байт, с CSS кадрирования; placed — картинки как стоят в макете: обрезанные, в размере рамки. Файл открыт только на просмотр — выгрузка кнопкой Export интерфейса Figma.',
        en: 'Files from the design into artifacts with permanent links: render — a PNG of a node, tall frames cut into readable parts, a Figma page as tiles; svg — icons with currentColor or a fill outline; original — image sources byte for byte, with the cropping CSS; placed — images as they sit in the design: cropped, at the frame size. A view-only file is exported with the Export button of the Figma interface.',
      }),
      inputSchema: {
        figma: refsSchema,
        kind: z
          .enum(['render', 'svg', 'original', 'placed', 'image'])
          .optional()
          .describe(d('render (по умолчанию); image — то же, что placed')),
        scale: z
          .number()
          .min(0.5)
          .max(4)
          .optional()
          .describe(d('Масштаб 0.5–4. Для render по умолчанию подбирается под читаемую ширину около 1000px, для placed — 1 и 2')),
        clip: z
          .object({ x: z.number(), y: z.number(), width: z.number(), height: z.number() })
          .optional()
          .describe(d('Для render: вырезать прямоугольник в координатах узла')),
        inline: z.boolean().optional().describe(d('Вложить картинку в ответ. По умолчанию только ссылки')),
        parts: z
          .enum(['auto', 'children', 'tiles'])
          .optional()
          .describe(d('Для render: children — по секциям, tiles — каждый потомок отдельно и контакт-лист')),
        geometry: z
          .enum(['render', 'fill'])
          .optional()
          .describe(d('Для svg: fill — контур заливки без обводки')),
        dropBackground: z.boolean().optional().describe(d('Для svg трейса растра: убрать светлую подложку кадра')),
        applyTransform: z.boolean().optional().describe(d('Для placed: применить transform узла к файлу')),
        channel: z
          .enum(['auto', 'ui'])
          .optional()
          .describe(d('ui — кнопкой Export интерфейса Figma (render, svg), медленно; auto сам в него не уходит')),
        compact: z.boolean().optional().describe(d('Полный ответ в артефакт, в контекст только счётчики и адреса файлов')),
      },
    },
    async ({ figma, kind = 'render', scale, clip, inline = false, parts = 'auto', geometry = 'render', dropBackground = false, applyTransform = false, channel = 'auto', compact = false }) => {
      const raster = ['original', 'placed', 'image'].includes(kind);
      const reply = async (res) =>
        json(
          compact
            ? await compactReply('figma-export', res, {
                ...(res.renders ? { renders: res.renders.map(compactRender) } : {}),
                ...(res.channel ? { channel: res.channel } : {}),
                ...(res.restBudget ? { restBudget: res.restBudget } : {}),
              })
            : res,
        );
      if (channel === 'ui') {
        if (raster) throw new Error('Канал ui выгружает только render и svg: исходники заливок кнопка Export не отдаёт.');
        return json(await runUiExport(figma, { kind, scale: scale ?? 1 }));
      }
      const options = { client: getRestClient(), editor: editorChannel };
      const withBudget = async (res) => ({ ...res, ...(await restBudgetNote(options.client, res.requests)) });
      /* Рендер не снять ничем, а файл открыт на просмотр: в отказе - как выгрузить кнопкой Export (канал ui). */
      const viaUi = async (run) => {
        try {
          return await run();
        } catch (err) {
          if (raster || clip) throw err;
          throw await withUiHint(err, parseFigmaRef(figma[0]).fileKey, { exporting: true });
        }
      };
      if (kind === 'svg') return reply(await viaUi(async () => withBudget(await exportSvg(figma, { ...options, geometry, dropBackground }))));
      if (kind === 'original') return reply(await withBudget(await exportOriginals(figma, options)));
      if (raster) return reply(await withBudget(await exportImages(figma, { ...options, scales: scale ? [scale] : [1, 2], upscale: Boolean(scale), applyTransform })));

      if (clip && figma.length !== 1) throw new Error('clip относится к одному узлу: передайте ровно одну ссылку.');
      const result = await viaUi(async () => withBudget(await exportRender(figma, { ...options, scale, clip, parts })));
      if (result.channel === 'ui') return json(result);
      if (compact) return reply(result);
      const content = [{ type: 'text', text: JSON.stringify(result) }, ...linkBlocks(result)];
      if (inline) {
        /* Не больше трёх картинок: части высокого кадра по отдельности читаются, а десяток разом
           занимает контекст целиком. Остальное — по ссылкам. */
        const files = result.renders
          .flatMap((render) =>
            render.sheet ? [render.sheet.path] : render.parts ? render.parts.map((part) => part.image.path) : render.image ? [render.image.path] : [],
          )
          .slice(0, 3);
        for (const file of files) {
          const img = await inlineImage(file, 900);
          content.push({ type: 'image', data: img.data, mimeType: img.mimeType });
        }
      }
      return { content };
    },
  );
}
