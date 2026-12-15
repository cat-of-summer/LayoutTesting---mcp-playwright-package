/**
 * Отзыв 2026-12-15: тяжёлый файл не открывался в редакторе стенда (window.figma позже 60 с,
 * повтор грузил заново), auto молча уходил в канал ui на 300 с, отказы из памяти выглядели как
 * новые попытки, при закрытом REST некуда было деться от кэша.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ensureNodes, staleNodes, syncFigma } from '../src/figma/snapshot.js';
import { annotate, noteStale, progress, progressServer, withProgress } from '../src/figma/progress.js';
import { createRestClient } from '../src/figma/rest.js';
import { diagText, fileOutcome, onFile } from '../src/figma/editor.js';
import { heavySession, sessionLifetime } from '../src/browser/pool.js';

const KEY = 'Hp643KdLLp21ZZe4xAS2fz';

const doc = (id, name = 'Кадр') => ({
  id,
  type: 'FRAME',
  name,
  absoluteBoundingBox: { x: 0, y: 0, width: 375, height: 800 },
  children: [{ id: `${id}0`, type: 'TEXT', name: 'Заголовок', characters: 'Привет', absoluteBoundingBox: { x: 0, y: 0, width: 100, height: 20 } }],
});

const restClient = ({ blocked = false } = {}) => {
  const calls = { fileNodes: 0, file: 0 };
  return {
    calls,
    usable: async () => true,
    tier1Note: async () => (blocked ? { remaining: 10, blockedUntil: '2026-12-16T02:13:50.576Z', note: 'Запросы к файлам и рендерам закрыты до 2026-12-16T02:13:50.576Z.' } : null),
    fileMeta: async () => ({ file: { name: 'Топган', version: '100' } }),
    fileNodes: async (key, ids) => {
      calls.fileNodes += 1;
      if (blocked) throw new Error('429 — сюда при закрытом tier 1 ходить нельзя');
      return { name: 'Топган', version: '100', nodes: Object.fromEntries(ids.map((id) => [id, { document: doc(id) }])) };
    },
    file: async () => {
      calls.file += 1;
      return { name: 'Топган', version: '100', document: { children: [{ id: '0:1', name: 'Page', children: [doc('1:1')] }] } };
    },
  };
};

const failingEditor = (message = 'Редактор не отдал window.figma для файла (timeout).') => ({
  usable: async () => true,
  why: async () => message,
  dump: async () => {
    throw new Error(message);
  },
  pages: async () => {
    throw new Error(message);
  },
});

test('закрытый tier 1 и отказ редактора: одна сводная ошибка, без похода в REST за заведомым 429', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'figma-11-'));
  const client = restClient({ blocked: true });
  await assert.rejects(syncFigma([`${KEY}:1:1`], { client, editor: failingEditor(), cacheDir: dir }), (err) => {
    assert.match(err.message, /window\.figma/);
    assert.match(err.message, /закрыты до 2026-12-16/);
    return true;
  });
  assert.equal(client.calls.fileNodes, 0);
});

test('список кадров файла: редактор первым, REST - только когда редактор отказал', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'figma-11-'));
  const client = restClient();
  const editor = { usable: async () => true, pages: async () => [{ id: '0:1', name: 'Page', frames: [{ id: '1:1', name: 'Кадр', type: 'FRAME', w: 375, h: 800 }] }] };
  const viaEditor = await syncFigma([KEY], { client, editor, cacheDir: dir });
  assert.equal(viaEditor.files[0].channel, 'editor');
  assert.equal(client.calls.file, 0);
  const viaRest = await syncFigma([KEY], { client, editor: failingEditor(), cacheDir: dir });
  assert.equal(client.calls.file, 1);
  assert.match(viaRest.files[0].editorFallback, /window\.figma/);
});

test('оба канала отказали: узел из старого снимка с возрастом, пометка уходит в ответ инструмента', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'figma-11-'));
  const ok = restClient();
  await syncFigma([`${KEY}:1:1`], { client: ok, editor: null, cacheDir: dir });
  /* Версия файла ушла вперёд: снимок больше не текущий, а Figma недоступна. */
  const meta = JSON.parse(await fs.readFile(path.join(dir, KEY, 'meta.json'), 'utf8'));
  meta.version = '200';
  await fs.writeFile(path.join(dir, KEY, 'meta.json'), JSON.stringify(meta));

  const ctx = { stale: [] };
  const { found, stale } = await withProgress(null, () => ensureNodes(KEY, ['1:1'], { client: restClient({ blocked: true }), editor: failingEditor(), cacheDir: dir }), ctx);
  assert.equal(found.get('1:1').node.name, 'Кадр');
  assert.equal(stale.length, 1);
  assert.match(stale[0].note, /из снимка от/);
  assert.match(stale[0].reason, /закрыты до/);
  assert.equal(ctx.stale.length, 1);

  const reply = annotate({ content: [{ type: 'text', text: JSON.stringify({ ref: 'x' }) }] }, ctx);
  const parsed = JSON.parse(reply.content[0].text);
  assert.equal(parsed.staleSnapshot[0].node, `${KEY}:1:1`);
  assert.equal(parsed.ref, 'x');

  /* Узла нет ни в одном снимке - честный отказ, а не половина ответа. */
  assert.equal(await staleNodes(KEY, ['1:1', '9:9'], { cacheDir: dir }), null);
  await assert.rejects(ensureNodes(KEY, ['9:9'], { client: restClient({ blocked: true }), editor: failingEditor(), cacheDir: dir }), /закрыты до/);
});

test('прогресс: уходит клиенту с progressToken, без него молчит; обёртка дописывает пометки', async () => {
  const sent = [];
  const extra = { _meta: { progressToken: 'p1' }, sendNotification: async (n) => sent.push(n) };
  await withProgress(extra, async () => {
    progress('шаг 1');
    await Promise.resolve();
    progress('шаг 2');
  });
  assert.deepEqual(
    sent.map((n) => [n.method, n.params.progressToken, n.params.progress, n.params.message]),
    [
      ['notifications/progress', 'p1', 1, 'шаг 1'],
      ['notifications/progress', 'p1', 2, 'шаг 2'],
    ],
  );
  await withProgress({ sendNotification: async (n) => sent.push(n) }, async () => progress('никому'));
  assert.equal(sent.length, 2);

  const handlers = {};
  const server = progressServer({ registerTool: (name, _config, handler) => (handlers[name] = handler) });
  server.registerTool('t', {}, async () => {
    noteStale({ node: 'K:1:1', note: 'старый' });
    return { content: [{ type: 'text', text: 'не JSON' }] };
  });
  const out = await handlers.t({}, {});
  assert.equal(out.content.length, 2);
  assert.equal(JSON.parse(out.content[0].text).staleSnapshot[0].node, 'K:1:1');
});

test('fileOutcome ждёт кусками с сообщением о ходе и не теряет итог', async () => {
  let calls = 0;
  const page = {
    isClosed: () => false,
    waitForFunction: async (_fn, _arg, { timeout }) => {
      calls += 1;
      if (calls < 3) {
        await new Promise((resolve) => setTimeout(resolve, Math.min(timeout, 5)));
        throw new Error('timeout');
      }
      return { jsonValue: async () => 'ready' };
    },
  };
  const waits = [];
  assert.equal(await fileOutcome(page, 1000, { tick: 5, onWait: (ms) => waits.push(ms) }), 'ready');
  assert.equal(waits.length, 2);
  const never = { isClosed: () => false, waitForFunction: async () => Promise.reject(new Error('timeout')) };
  assert.equal(await fileOutcome(never, 20, { tick: 5 }), 'timeout');
});

test('вкладка уже на файле: адрес design и file, другой ключ - нет', () => {
  assert.equal(onFile(`https://www.figma.com/design/${KEY}/Топган?node-id=0-1`, KEY), true);
  assert.equal(onFile(`https://www.figma.com/file/${KEY}/x`, KEY), true);
  assert.equal(onFile('https://www.figma.com/design/OTHER/x', KEY), false);
  assert.equal(onFile('about:blank', KEY), false);
});

test('диагноз вкладки одной строкой: программный WebGL назван прямо', () => {
  const text = diagText({ title: 'Топган – Figma', figma: 'undefined', canvases: 1, webgl: 'ANGLE (SwiftShader Device)', heapMb: 286, screenshot: 'lt://artifacts/x.png' });
  assert.match(text, /программный рендер/);
  assert.match(text, /lt:\/\/artifacts\/x\.png/);
  assert.match(text, /window\.figma: undefined/);
  assert.equal(diagText(null), '');
});

test('бюджет: при blockedUntil - usableNow: false и объяснение рядом с remaining', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'figma-11-budget-'));
  const budgetFile = path.join(dir, 'limits.json');
  const at = Date.parse('2026-12-15T14:00:00Z');
  await fs.writeFile(budgetFile, JSON.stringify({ rateLimitType: 'low', month: { '2026-12': { 1: 10 } }, blockedUntil: { 1: '2026-12-16T02:13:50.576Z' } }));
  const client = createRestClient({ budgetFile, now: () => at, token: async () => ({ token: 'x' }) });
  const { tiers } = await client.budget();
  assert.equal(tiers[1].remaining, 10);
  assert.equal(tiers[1].usableNow, false);
  assert.match(tiers[1].note, /месячный остаток/);
  assert.equal(tiers[3].usableNow, undefined);
});

test('сессия на figma.com закрывается по короткому простою, обычная - по своему', () => {
  const NOW = Date.parse('2026-12-15T14:00:00Z');
  const limits = { sessionIdleMs: 30 * 60_000, heavyIdleMs: 10 * 60_000, sessionMaxAgeMs: 0, sessionKeepAliveMaxMs: 0 };
  const at = (url, idleMin) => ({ url, createdMs: NOW - 60 * 60_000, lastUsedMs: NOW - idleMin * 60_000 });
  assert.equal(heavySession(at('https://www.figma.com/design/K/x', 0)), true);
  assert.equal(heavySession(at('https://figma.com.evil.example/', 0)), false);
  assert.equal(sessionLifetime(at('https://www.figma.com/design/K/x', 11), NOW, limits).close, 'idle');
  assert.equal(sessionLifetime(at('https://example.com/', 11), NOW, limits).close, null);
  assert.equal(sessionLifetime(at('https://example.com/', 31), NOW, limits).close, 'idle');
});
