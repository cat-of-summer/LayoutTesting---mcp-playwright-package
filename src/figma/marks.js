/**
 * Отметки в истории макета: "до сих пор я уже видел".
 *
 * Без них агент каждый раз спрашивает правки за неделю и заново разбирает те, что внёс вчера.
 * Отметка именованная - у каждого проекта и у каждого агента своя: сдвинув общую, один агент
 * спрятал бы правки от другого. Двигается только явной просьбой, чтение её не трогает.
 *
 * Отметка узла хранит и его снимок: разница с ним считается без единого запроса к Figma, а
 * сравнение старой версии по REST стоит запроса из месячного лимита.
 */
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { DIRS } from '../constants.js';
import { childNodes, safeId } from './snapshot.js';

export const DEFAULT_CURSOR = 'default';

const listPath = (cacheDir, fileKey) => path.join(cacheDir, fileKey, 'marks.json');
const dirName = (name) => crypto.createHash('sha1').update(name).digest('hex').slice(0, 10);

async function readJson(file) {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch (err) {
    /* Нет файла - нет отметок. Битый файл молча за их отсутствие не выдаём. */
    if (err.code === 'ENOENT') return null;
    throw new Error(`Отметка истории не читается (${file}): ${err.message}`);
  }
}

/** Запись через временный файл: оборванная не портит прежние отметки. */
async function writeJson(file, data) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${crypto.randomUUID().slice(0, 8)}.tmp`;
  await fs.writeFile(temp, JSON.stringify(data), 'utf8');
  await fs.rename(temp, file);
}

/** Поддерево узла отдельным снимком: экран целиком ради одной карточки хранить незачем. */
function subtree(snapshot, nodeId) {
  const nodes = {};
  const visit = (node) => {
    nodes[node.id] = node;
    for (const kid of childNodes(snapshot, node)) visit(kid);
  };
  visit(snapshot.nodes[nodeId]);
  return { fileKey: snapshot.fileKey, root: nodeId, version: snapshot.version, channel: snapshot.channel, model: snapshot.model, nodes };
}

/**
 * Отметка узла, а если её нет - файла: по ней известно время, но снимка для разницы нет.
 */
export async function readMark(fileKey, name, nodeId = null, { cacheDir = DIRS.figma } = {}) {
  const mark = (await readJson(listPath(cacheDir, fileKey)))?.[name];
  const own = nodeId ? mark?.nodes?.[nodeId] : null;
  if (own) {
    return { ...own, scope: 'node', snapshot: await readJson(path.join(cacheDir, fileKey, 'marks', dirName(name), `${safeId(nodeId)}.json`)) };
  }
  return mark?.file ? { ...mark.file, scope: 'file', snapshot: null } : null;
}

let queue = Promise.resolve();

/** Записи идут по одной: две отметки одного файла разом затёрли бы друг друга. */
export function setMark(fileKey, name, { nodeId = null, snapshot = null, at, version = null }, { cacheDir = DIRS.figma } = {}) {
  const run = async () => {
    const all = (await readJson(listPath(cacheDir, fileKey))) || {};
    const mark = (all[name] ||= {});
    const entry = { at, ...(version ? { version } : {}) };
    if (nodeId) {
      if (snapshot?.nodes?.[nodeId]) await writeJson(path.join(cacheDir, fileKey, 'marks', dirName(name), `${safeId(nodeId)}.json`), subtree(snapshot, nodeId));
      (mark.nodes ||= {})[nodeId] = entry;
    } else {
      mark.file = entry;
    }
    await writeJson(listPath(cacheDir, fileKey), all);
    return entry;
  };
  const job = queue.then(run);
  queue = job.catch(() => {});
  return job;
}
