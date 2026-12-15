/**
 * Постоянный профиль браузера редактора Figma и политика удержания вкладки.
 *
 * Без браузера: сколько держать вкладку (editorIdleFor), снятие замка профиля, вливание входа в
 * профиль. С браузером (LT_BROWSER_TESTS=1): кэш и IndexedDB переживают закрытие сессии, второй
 * владелец профиля получает отказ.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

const enabled = process.env.LT_BROWSER_TESTS === '1';
const browserOnly = { skip: enabled ? false : 'нужен LT_BROWSER_TESTS=1 и установленный playwright' };

const tmpDir = (prefix) => fs.mkdtemp(path.join(os.tmpdir(), prefix));

test('editorIdleFor: обычный простой, горячий файл держится дольше, нехватка памяти - обычный', async () => {
  const { editorIdleFor } = await import('../src/figma/editor.js');
  const cfg = { editorIdleMs: 10 * 60_000, editorKeepMs: 30 * 60_000 };
  assert.equal(editorIdleFor({ openMs: 5000, uses: 1 }, cfg), cfg.editorIdleMs, 'лёгкий файл, одно обращение');
  assert.equal(editorIdleFor({ openMs: 195_000, uses: 1 }, cfg), cfg.editorKeepMs, 'дорогое открытие');
  assert.equal(editorIdleFor({ openMs: 5000, uses: 2 }, cfg), cfg.editorKeepMs, 'второе обращение');
  assert.equal(editorIdleFor({ openMs: 195_000, uses: 3, freeMb: 900 }, cfg), cfg.editorIdleMs, 'мало памяти');
  assert.equal(editorIdleFor({ openMs: 195_000 }, { ...cfg, editorKeepMs: 0 }), cfg.editorIdleMs, 'KEEP выключен');
  assert.equal(editorIdleFor({ openMs: 195_000 }, { ...cfg, editorIdleMs: 0 }), 0, 'IDLE=0 - не закрывать');
});

test('диагноз: отказавшие запросы с адресом без query, повторы схлопнуты, адрес у ошибки консоли', async () => {
  const { failedRequests, diagText, shortUrl } = await import('../src/figma/editor.js');
  assert.equal(shortUrl('http://127.0.0.1:44950/figma/version?token=secret#x'), 'http://127.0.0.1:44950/figma/version');
  const net = [
    { url: 'http://127.0.0.1:44950/figma/version?a=1', failure: 'net::ERR_CONNECTION_REFUSED' },
    { url: 'https://www.figma.com/app.js', failure: null, status: 200 },
    { url: 'http://127.0.0.1:44950/figma/version?a=2', failure: 'net::ERR_CONNECTION_REFUSED' },
    { url: 'https://events.launchdarkly.com/events/bulk/1', failure: 'net::ERR_ABORTED' },
  ];
  assert.deepEqual(failedRequests(net), [
    'net::ERR_CONNECTION_REFUSED http://127.0.0.1:44950/figma/version x2',
    'net::ERR_ABORTED https://events.launchdarkly.com/events/bulk/1',
  ]);
  assert.match(diagText({ failedRequests: failedRequests(net) }), /отказавшие запросы: net::ERR_CONNECTION_REFUSED http:\/\/127\.0\.0\.1:44950/);
});

test('freeProfileLock: замок мёртвого или чужого хоста снимается, живой chromium - отказ', async () => {
  const { freeProfileLock } = await import('../src/browser/pool.js');
  const dir = await tmpDir('lt-profile-');
  try {
    assert.deepEqual(await freeProfileLock(dir), { stale: false });

    const lock = path.join(dir, 'SingletonLock');
    await fs.symlink('old-container-1a2b-4242', lock);
    await fs.writeFile(path.join(dir, 'SingletonCookie'), '');
    const res = await freeProfileLock(dir, { host: 'new-host', alive: async () => true });
    assert.equal(res.stale, true);
    assert.equal(res.owner, 'old-container-1a2b-4242');
    await assert.rejects(fs.lstat(lock), { code: 'ENOENT' });
    await assert.rejects(fs.lstat(path.join(dir, 'SingletonCookie')), { code: 'ENOENT' });

    await fs.symlink('same-host-77', lock);
    await assert.rejects(freeProfileLock(dir, { host: 'same-host', alive: async () => true }), /занят живым процессом chromium 77/);
    assert.equal((await freeProfileLock(dir, { host: 'same-host', alive: async () => false })).stale, true);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('seedProfileLogin: вход вливается один раз и снова - только когда файл входа обновили', async () => {
  const { seedProfileLogin } = await import('../src/figma/editor.js');
  const dir = await tmpDir('lt-profile-');
  try {
    const file = path.join(dir, 'figma-editor.json');
    const context = { added: [], async addCookies(list) { this.added.push(...list); } };
    assert.equal(await seedProfileLogin(context, dir, file), false, 'файла входа нет');

    await fs.writeFile(file, JSON.stringify({ cookies: [{ name: 'figma.st', value: 'a', domain: '.figma.com', path: '/' }], origins: [] }));
    assert.equal(await seedProfileLogin(context, dir, file), true);
    assert.equal(context.added.length, 1);
    assert.equal(await seedProfileLogin(context, dir, file), false, 'тот же файл второй раз не вливается');

    const later = new Date(Date.now() + 5000);
    await fs.utimes(file, later, later);
    assert.equal(await seedProfileLogin(context, dir, file), true, 'новый вход вливается');
    assert.equal(context.added.length, 2);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('launchWithGpu: свой запуск (постоянный контекст) - и для пробы, и для отката', async () => {
  const { launchWithGpu, resetGpuState } = await import('../src/browser/gpu.js');
  resetGpuState();
  const started = [];
  const start = async (opts) => {
    const handle = { opts, closed: false, close: async () => { handle.closed = true; } };
    started.push(handle);
    return handle;
  };
  const engine = { launch: () => assert.fail('engine.launch не должен вызываться при своём start') };
  const plan = { use: true, mode: 'auto', args: ['--use-gl=angle'], env: {} };
  const ctx = await launchWithGpu(engine, ['--base'], { plan, probe: async () => 'SwiftShader', start });
  assert.equal(started.length, 2);
  assert.equal(started[0].closed, true);
  assert.deepEqual(ctx.opts, { args: ['--base'] });
  resetGpuState();
});

/* Сервер с кэшируемым скриптом: по счётчику видно, взял ли браузер его из кэша. */
async function cacheServer() {
  const hits = { page: 0, asset: 0 };
  const server = http.createServer((req, res) => {
    if (req.url.startsWith('/asset.js')) {
      hits.asset += 1;
      res.writeHead(200, { 'content-type': 'text/javascript', 'cache-control': 'public, max-age=86400' });
      return res.end('window.assetLoaded = true;');
    }
    hits.page += 1;
    res.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store' });
    return res.end('<!doctype html><title>cache</title><script src="/asset.js"></script>');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { hits, url: `http://127.0.0.1:${server.address().port}/`, close: () => new Promise((resolve) => server.close(resolve)) };
}

test('постоянный профиль: HTTP-кэш и IndexedDB переживают закрытие сессии, второй владелец - отказ', browserOnly, async () => {
  const pool = await import('../src/browser/pool.js');
  const server = await cacheServer();
  const dir = await tmpDir('lt-profile-');
  try {
    const open = () => pool.createSession({ viewport: '800x600' }, { owned: 'internal', persistent: { dir, args: ['--disk-cache-size=52428800'] } });
    let session = await open();
    assert.equal(session.persistent, dir);
    assert.equal(session.context.pages().length, 1, 'вторая вкладка не открывается');
    await session.page.goto(server.url, { timeout: 90_000 });
    assert.equal(await session.page.evaluate(() => window.assetLoaded), true);
    await session.page.evaluate(
      () =>
        new Promise((resolve, reject) => {
          const req = indexedDB.open('lt', 1);
          req.onupgradeneeded = () => req.result.createObjectStore('kv');
          req.onsuccess = () => {
            const tx = req.result.transaction('kv', 'readwrite');
            tx.objectStore('kv').put('kept', 'k');
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
          };
          req.onerror = () => reject(req.error);
        }),
    );
    await assert.rejects(open(), /уже открыт/);
    await pool.closeSession(session.id);
    assert.equal(server.hits.asset, 1);

    session = await open();
    await session.page.goto(server.url, { timeout: 90_000 });
    assert.equal(await session.page.evaluate(() => window.assetLoaded), true);
    assert.equal(server.hits.page, 2);
    assert.equal(server.hits.asset, 1, 'скрипт взят из кэша на диске, а не скачан заново');
    const kept = await session.page.evaluate(
      () =>
        new Promise((resolve) => {
          const req = indexedDB.open('lt', 1);
          req.onsuccess = () => {
            const get = req.result.transaction('kv').objectStore('kv').get('k');
            get.onsuccess = () => resolve(get.result);
            get.onerror = () => resolve(null);
          };
          req.onerror = () => resolve(null);
        }),
    );
    assert.equal(kept, 'kept');
    await pool.closeSession(session.id);

    /* Контроль: обычная сессия (инкогнито) кэша между сессиями не держит. */
    const plain = await pool.createSession({ viewport: '800x600' }, { owned: 'internal' });
    await plain.page.goto(server.url, { timeout: 90_000 });
    await pool.closeSession(plain.id);
    assert.equal(server.hits.asset, 2);
  } finally {
    await pool.closeAll();
    await server.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});
