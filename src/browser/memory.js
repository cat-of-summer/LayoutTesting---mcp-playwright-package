/**
 * Память стенда: сколько занято, чем и где порог.
 *
 * Считается не весь cgroup, а то, что ядро не вернёт само: anon и shmem. Кэш файлов в сумму не
 * входит - он отдаётся под давлением, и с ним порог срабатывал бы на прочитанных артефактах.
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import { CONFIG } from '../config.js';

const MB = 1024 * 1024;
const CGROUP = '/sys/fs/cgroup';

export function parseMemoryStat(text) {
  const values = Object.fromEntries(String(text).split('\n').map((line) => line.split(' ')).filter((pair) => pair.length === 2));
  if (values.anon === undefined) return null;
  return Number(values.anon) + Number(values.shmem || 0);
}

/** Занято байт; null - узнать неоткуда (не cgroup v2), и тогда порог не действует. */
export async function usedMemory() {
  const text = await fs.readFile(`${CGROUP}/memory.stat`, 'utf8').catch(() => null);
  return text === null ? null : parseMemoryStat(text);
}

/** Сколько вообще есть: предел контейнера либо вся память машины. */
async function totalMemory() {
  const limit = Number((await fs.readFile(`${CGROUP}/memory.max`, 'utf8').catch(() => 'max')).trim());
  return Number.isFinite(limit) && limit > 0 ? Math.min(limit, os.totalmem()) : os.totalmem();
}

/**
 * Пороги, байт. soft - убирать простаивающее; hard - не открывать новое. Не задан - 60% памяти:
 * на той же машине живут и контейнеры самого проекта. 0 выключает оба.
 */
export async function memoryLimits(softMb = CONFIG.memorySoftMb) {
  if (softMb === 0) return null;
  const total = await totalMemory();
  const soft = softMb ? softMb * MB : total * 0.6;
  return { soft, hard: Math.min(soft * 1.3, Math.max(soft, total * 0.9)) };
}

const KINDS = [
  [/firefox/i, 'firefox'],
  [/webkit|MiniBrowser|WPE/i, 'webkit'],
  [/chrom/i, 'chromium'],
  [/nu\.validator|vnu/i, 'vnu'],
  [/^node\b|\/node\b/, 'node'],
];

/** Память по видам процессов, МБ: RSS плюс swap - вытесненное тоже занято. */
export async function memoryByProcess() {
  const pids = (await fs.readdir('/proc').catch(() => [])).filter((name) => /^\d+$/.test(name));
  const out = {};
  await Promise.all(
    pids.map(async (pid) => {
      const [status, cmd] = await Promise.all(
        ['status', 'cmdline'].map((name) => fs.readFile(`/proc/${pid}/${name}`, 'utf8').catch(() => '')),
      );
      if (!cmd) return;
      const kb = ['RssAnon', 'VmSwap'].reduce((sum, key) => sum + Number(new RegExp(`${key}:\\s+(\\d+)`).exec(status)?.[1] || 0), 0);
      const kind = KINDS.find(([re]) => re.test(cmd.replace(/\0/g, ' ')))?.[1] ?? 'other';
      out[kind] = (out[kind] || 0) + kb / 1024;
    }),
  );
  return Object.fromEntries(Object.entries(out).map(([kind, mb]) => [kind, Math.round(mb)]).sort((a, b) => b[1] - a[1]));
}

export async function memoryInfo() {
  const [used, limits, byProcessMb] = await Promise.all([usedMemory(), memoryLimits(), memoryByProcess()]);
  return {
    usedMb: used === null ? null : Math.round(used / MB),
    ...(limits ? { softMb: Math.round(limits.soft / MB), hardMb: Math.round(limits.hard / MB) } : { limits: 'off' }),
    byProcessMb,
  };
}
