/**
 * Чистка кэша Figma: старые версии и давно не нужные рендеры.
 *
 * Кэш только рос: версия макета - новый каталог, и за три месяца их набралось на 800 МБ. Удаляется
 * лишь то, что получают заново: каталог версии, на который не ссылается ни один снятый кадр, и
 * рендеры, к которым не обращались LT_FIGMA_CACHE_DAYS. Исходники картинок (images), отметки
 * истории, комментарии и карта страниц остаются.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { DIRS, FIGMA } from '../constants.js';

const DAY = 24 * 60 * 60 * 1000;
const VERSION_DIR = /^(v?\d{6,}|local-\d{4}-\d{2}-\d{2}-\d{2}-\d{2})$/;

const entriesOf = (dir) => fs.readdir(dir, { withFileTypes: true }).catch(() => []);

/** Самая свежая отметка времени среди файлов каталога и их общий размер. */
async function usage(dir) {
  let newest = 0;
  let bytes = 0;
  for (const entry of await entriesOf(dir)) {
    const file = path.join(dir, entry.name);
    const part = entry.isDirectory() ? await usage(file) : await fs.stat(file).then((s) => ({ newest: s.mtimeMs, bytes: s.size }), () => null);
    if (!part) continue;
    newest = Math.max(newest, part.newest);
    bytes += part.bytes;
  }
  return { newest, bytes };
}

export async function pruneFigmaCache({ cacheDir = DIRS.figma, days = FIGMA.cacheDays, now = Date.now() } = {}) {
  const freed = { dirs: 0, files: 0, bytes: 0 };
  if (!days) return freed;
  const limit = now - days * DAY;
  const drop = async (dir) => {
    const { newest, bytes } = await usage(dir);
    if (newest >= limit) return;
    await fs.rm(dir, { recursive: true, force: true });
    freed.dirs += 1;
    freed.bytes += bytes;
  };

  for (const file of await entriesOf(cacheDir)) {
    if (!file.isDirectory()) continue;
    const root = path.join(cacheDir, file.name);
    let meta;
    try {
      meta = JSON.parse(await fs.readFile(path.join(root, 'meta.json'), 'utf8'));
    } catch {
      /* Без описи не понять, что ещё нужно: такой каталог не трогаем. */
      continue;
    }
    const used = new Set(Object.values(meta.roots || {}).map((entry) => String(entry.file).split('/')[0]));
    for (const entry of await entriesOf(root)) {
      if (!entry.isDirectory() || !VERSION_DIR.test(entry.name) || entry.name === String(meta.version)) continue;
      /* Снимок прошлой версии - запасной ответ, когда Figma недоступна; его рендеры уже нет. */
      await drop(path.join(root, entry.name, ...(used.has(entry.name) ? ['renders'] : [])));
    }
    const renders = path.join(root, 'renders');
    for (const entry of await entriesOf(renders)) {
      const target = path.join(renders, entry.name);
      const stat = await fs.stat(target).catch(() => null);
      if (!stat?.isFile() || stat.mtimeMs >= limit) continue;
      await fs.rm(target, { force: true });
      freed.files += 1;
      freed.bytes += stat.size;
    }
  }
  return freed;
}
