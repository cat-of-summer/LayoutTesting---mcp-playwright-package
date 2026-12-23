/**
 * Уборка памяти: подключения MCP, браузеры без сессий, порог памяти.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createMcpSessions } from '../src/mcp-sessions.js';


process.env.LT_BROWSER_IDLE_MS = '1';
process.env.LT_SESSION_ACTIVE_MS = '1500';
process.env.LT_SESSION_SWEEP_MS = '0';

const browser = { skip: process.env.LT_BROWSER_TESTS === '1' ? false : 'нужен LT_BROWSER_TESTS=1 и установленный playwright' };

const registry = (options) => {
  const state = { at: 0, closed: [] };
  const sessions = createMcpSessions({ now: () => state.at, onClose: (id, entry, reason) => state.closed.push([id, reason]), ...options });
  const add = (id) => sessions.add(id, { transport: { close: async () => {} }, key: 'all' });
  return { state, sessions, add };
};

test('простаивающее подключение закрывается, работающее и с открытым потоком - нет', async () => {
  const { state, sessions, add } = registry({ idleMs: 100 });
  ['quiet', 'stream', 'recent'].forEach(add);
  const end = sessions.begin('stream');
  state.at = 90;
  sessions.begin('recent')();
  state.at = 150;
  await sessions.sweep();
  assert.deepEqual(state.closed, [['quiet', 'idle']]);

  /* Поток закрылся: простой считается с этого момента, а не с начала запроса. */
  end();
  end();
  state.at = 185;
  await sessions.sweep();
  assert.deepEqual(state.closed.map(([id]) => id), ['quiet']);
  state.at = 260;
  await sessions.sweep();
  assert.equal(sessions.size, 0);
});

test('сверх потолка уходят самые давние, подключения с открытым потоком остаются', async () => {
  const { state, sessions, add } = registry({ max: 2 });
  for (const id of ['a', 'b', 'c', 'd']) {
    add(id);
    state.at += 1;
  }
  sessions.begin('a');
  await sessions.sweep();
  assert.deepEqual(state.closed, [['b', 'overflow'], ['c', 'overflow']]);
  assert.ok(sessions.get('a') && sessions.get('d'));
});

test('занятая память - anon и shmem, без кэша файлов', async () => {
  /* Не статическим импортом: он прочитал бы CONFIG раньше, чем заданы переменные выше. */
  const { parseMemoryStat } = await import('../src/browser/memory.js');
  assert.equal(parseMemoryStat('anon 100\nfile 900\nshmem 5\n'), 105);
  assert.equal(parseMemoryStat('нет такого файла'), null);
});

test('HTTP: брошенные подключения закрываются, их id отвечает 404, новое открывается', { timeout: 120000 }, async (ctx) => {
  const port = 18931;
  const child = spawn(process.execPath, ['src/index.js', '--transport=http', `--port=${port}`], {
    env: { ...process.env, LT_MCP_IDLE_MS: '1500', LT_SESSION_SWEEP_MS: '300', LT_USAGE_LOG: '0', LT_UPDATE_CHECK: '0' },
    stdio: 'ignore',
  });
  ctx.after(() => child.kill('SIGKILL'));
  const base = `http://127.0.0.1:${port}`;
  const health = () => fetch(`${base}/health`).then((r) => r.json(), () => null);
  const until = async (check) => {
    for (let i = 0; i < 700; i += 1) {
      if (check(await health())) return;
      await new Promise((r) => setTimeout(r, 150));
    }
    assert.fail('не дождались');
  };
  await until(Boolean);
  const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
  const post = (body, extra = {}) => fetch(`${base}/mcp/help`, { method: 'POST', headers: { ...headers, ...extra }, body: JSON.stringify(body) });
  const init = async () => {
    const res = await post({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } });
    await res.text();
    assert.equal(res.status, 200);
    return res.headers.get('mcp-session-id');
  };
  const ids = [];
  for (let i = 0; i < 20; i += 1) ids.push(await init());
  await until((h) => h?.sessions === 0);
  const gone = await post({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, { 'mcp-session-id': ids[0] });
  assert.equal(gone.status, 404);
  assert.ok(await init());
});

test('порог памяти закрывает давнюю сессию, но не рабочую и не keepAlive', browser, async (ctx) => {
  const pool = await import('../src/browser/pool.js');
  ctx.after(() => pool.closeAll());
  const old = await pool.createSession({ viewport: 'mobile' });
  const kept = await pool.createSession({ viewport: 'mobile' }, { keepAlive: true });
  await new Promise((r) => setTimeout(r, 1600));
  const fresh = await pool.createSession({ viewport: 'mobile' });
  const ids = () => pool.listSessions().map((s) => s.id);
  const relieve = (options) => pool.relieveMemory({ used: async () => 200, limits: async () => ({ soft: 100, hard: 130 }), settleMs: 0, ...options });

  await relieve();
  assert.deepEqual(ids().sort(), [kept.id, fresh.id].sort());
  assert.throws(() => pool.getSession(old.id), /освободить память/);

  pool.getSession(fresh.id);
  await relieve({ forced: true });
  assert.deepEqual(ids(), [fresh.id], 'ради новой сессии закрывается и забытая keepAlive');
  assert.equal(pool.reclaimLog().length, 2);
});

test('закрытое подключение отпускает сервер: подписка на артефакты снята', async () => {
  const { createServer } = await import('../src/server.js');
  const { artifactListeners } = await import('../src/artifacts.js');
  const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
  const before = artifactListeners();
  const [, serverSide] = InMemoryTransport.createLinkedPair();
  await (await createServer()).connect(serverSide);
  assert.equal(artifactListeners(), before + 1);
  await serverSide.close();
  assert.equal(artifactListeners(), before);
});
