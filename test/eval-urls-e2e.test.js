/**
 * browser_eval по списку адресов: прогресс после каждой страницы, предел времени с частичным
 * ответом и resume, waitFor перед скриптом, повтор перехода на временной ошибке.
 *
 * Отзыв: прогон по 13 страницам дважды упёрся в таймаут клиента без ответа, на SPA скрипт
 * срабатывал до рендера, ERR_ABORTED на одном адресе не повторялся.
 *
 *   LT_BROWSER_TESTS=1 npm test
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

process.env.LT_UPDATE_CHECK = '0';

const browser = process.env.LT_BROWSER_TESTS === '1';
const full = browser || process.env.LT_FULL_TESTS === '1';
const unit = { skip: full ? false : 'нужен LT_FULL_TESTS=1: модуль тянет playwright' };
const options = { skip: browser ? false : 'нужен LT_BROWSER_TESTS=1 и установленный playwright' };

const head = '<!doctype html><meta charset="utf-8">';
const hits = { flaky: 0 };
const PAGES = {
  '/spa.html': `${head}<div id="app"></div>
    <script>setTimeout(() => { app.innerHTML = '<p class="card" style="color: rgb(1, 2, 3)">x</p>'; window.ready = true; }, 1500);</script>`,
  '/a.html': `${head}<h1>A</h1>`,
  '/b.html': `${head}<h1>B</h1>`,
};

let client;
let closeAll;
let server;
let base;
let sessionId;

async function call(name, args, { onprogress } = {}) {
  const res = await client.callTool({ name, arguments: args }, undefined, onprogress ? { onprogress } : undefined);
  const text = res.content.find((c) => c.type === 'text')?.text ?? '';
  if (res.isError) throw new Error(`${name}: ${text}`);
  return JSON.parse(text);
}

/* ---------- без браузера: повтор и предел на подставном переходе ---------- */

function fakeSession() {
  return { page: { url: () => 'about:blank', evaluate: async () => ({ type: 'number', value: 1 }) } };
}

test('временные ошибки перехода повторяются, постоянные - нет', unit, async () => {
  const { gotoWithRetry, isTransientNavError } = await import('../src/browser/eval-urls.js');
  assert.ok(isTransientNavError('page.goto: net::ERR_ABORTED at http://x/'));
  assert.ok(isTransientNavError('Navigation to "http://x/" is interrupted by another navigation to "http://y/"'));
  assert.ok(!isTransientNavError('net::ERR_NAME_NOT_RESOLVED'));

  let n = 0;
  const flaky = async () => {
    n += 1;
    if (n === 1) throw new Error('page.goto: net::ERR_ABORTED at http://x/');
    return { status: 200 };
  };
  const ok = await gotoWithRetry({}, 'http://x/', { goto: flaky });
  assert.equal(ok.retried, 1);
  assert.match(ok.reason, /ERR_ABORTED/);

  let m = 0;
  const dead = async () => {
    m += 1;
    throw new Error('net::ERR_NAME_NOT_RESOLVED');
  };
  await assert.rejects(gotoWithRetry({}, 'http://x/', { goto: dead }), /NAME_NOT_RESOLVED/);
  assert.equal(m, 1, 'постоянная ошибка не повторяется');
});

test('предел времени отдаёт частичный ответ, resume доснимает остаток', unit, async () => {
  const { runOverUrls } = await import('../src/browser/eval-urls.js');
  const session = fakeSession();
  const slow = async () => {
    await new Promise((resolve) => setTimeout(resolve, 300));
    return { status: 200 };
  };
  const urls = ['u1', 'u2', 'u3', 'u4', 'u5', 'u6'];
  const first = await runOverUrls(session, '1', urls, { timeLimit: 800, goto: slow, capped: (t) => t });
  assert.equal(first.stopReason, 'timeLimit');
  assert.ok(first.pages.length >= 1 && first.pages.length < urls.length, JSON.stringify(first));
  assert.deepEqual([...first.pages.map((p) => p.url), ...first.remaining], urls);

  const second = await runOverUrls(session, '1', urls, { resume: true, goto: slow, capped: (t) => t });
  assert.equal(second.remaining.length, 0);
  assert.equal(second.resumed, first.pages.length);
  assert.deepEqual(second.pages.map((p) => p.url), urls);

  const other = await runOverUrls(session, '2', ['u1'], { resume: true, goto: slow, capped: (t) => t });
  assert.equal(other.resumed, 0, 'другой скрипт не подхватывает чужие страницы');
});

test('оборванный клиентом вызов останавливается и сохраняет снятое', unit, async () => {
  const { runOverUrls } = await import('../src/browser/eval-urls.js');
  const session = fakeSession();
  const controller = new AbortController();
  let n = 0;
  const goto = async () => {
    n += 1;
    if (n === 2) controller.abort();
    return { status: 200 };
  };
  const run = await runOverUrls(session, '1', ['a', 'b', 'c', 'd'], { signal: controller.signal, goto, capped: (t) => t });
  assert.equal(run.stopReason, 'aborted');
  assert.equal(run.pages.length, 2);
  const again = await runOverUrls(session, '1', ['a', 'b', 'c', 'd'], { resume: true, goto, capped: (t) => t });
  assert.equal(again.resumed, 2);
  assert.equal(again.pages.length, 4);
});

/* ---------- настоящий браузер ---------- */

test.before(async () => {
  if (!browser) return;
  const { createServer } = await import('../src/server.js');
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
  ({ closeAll } = await import('../src/browser/pool.js'));

  server = http.createServer((req, res) => {
    const url = req.url.split('?')[0];
    if (url === '/flaky.html') {
      /* 204 без тела Chromium отдаёт как net::ERR_ABORTED: первый заход падает, второй проходит. */
      hits.flaky += 1;
      if (hits.flaky === 1) {
        res.writeHead(204);
        return res.end();
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(`${head}<h1>Flaky</h1>`);
    }
    if (url.startsWith('/slow/')) {
      setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`${head}<h1>${url}</h1>`);
      }, 600);
      return;
    }
    const body = PAGES[url];
    res.writeHead(body ? 200 : 404, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(body ?? '');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;

  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const mcp = await createServer();
  await mcp.connect(serverSide);
  client = new Client({ name: 'eval-urls-e2e', version: '1' });
  await client.connect(clientSide);
  ({ sessionId } = await call('browser_open', { viewport: '1024x700' }));
});

test.after(async () => {
  if (!browser) return;
  if (closeAll) await closeAll();
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
});

test('waitFor дожидается отрисовки SPA: селектор и js: выражение', options, async () => {
  const expression = 'getComputedStyle(document.querySelector(".card")).color';
  const bySelector = await call('browser_eval', { sessionId, expression, urls: [`${base}/spa.html`], waitFor: '.card' });
  assert.equal(bySelector.pages[0].value, 'rgb(1, 2, 3)', JSON.stringify(bySelector));

  const byExpr = await call('browser_eval', { sessionId, expression: 'window.ready === true', urls: [`${base}/spa.html`], waitFor: 'js: window.ready' });
  assert.equal(byExpr.pages[0].value, true);

  const missed = await call('browser_eval', { sessionId, expression: '1', urls: [`${base}/a.html`], waitFor: '.never', waitTimeout: 300 });
  assert.equal(missed.pages[0].waitFor, 'timeout');
  assert.equal(missed.pages[0].value, 1, 'скрипт выполнен и без дождавшегося waitFor');
  assert.match(missed.note, /waitFor не дождался/);

  await call('browser_goto', { sessionId, url: `${base}/spa.html` });
  const single = await call('browser_eval', { sessionId, expression, waitFor: '.card' });
  assert.equal(single.value, 'rgb(1, 2, 3)', 'waitFor работает и без urls');
});

test('ERR_ABORTED на переходе повторяется, страница помечена retried', options, async () => {
  hits.flaky = 0;
  const body = await call('browser_eval', { sessionId, expression: 'document.querySelector("h1").textContent', urls: [`${base}/flaky.html`, `${base}/a.html`] });
  assert.equal(body.pages[0].value, 'Flaky', JSON.stringify(body.pages[0]));
  assert.equal(body.pages[0].retried, 1);
  assert.match(body.pages[0].retryReason, /ERR_ABORTED/);
  assert.equal(body.pages[1].retried, undefined);
});

test('прогресс после каждой страницы, предел времени и resume', options, async () => {
  const urls = [1, 2, 3, 4, 5, 6].map((i) => `${base}/slow/${i}.html`);
  const messages = [];
  const partial = await call(
    'browser_eval',
    { sessionId, expression: 'location.pathname', urls, timeLimit: 2500 },
    { onprogress: (p) => messages.push(p.message) },
  );
  assert.equal(partial.partial, true, JSON.stringify(partial));
  assert.ok(partial.done >= 1 && partial.done < urls.length);
  assert.equal(partial.total, urls.length);
  assert.deepEqual(partial.remaining, urls.slice(partial.done));
  assert.match(partial.note, /resume: true/);
  assert.equal(messages.length, partial.done, 'одно уведомление на страницу');
  assert.match(messages[0], new RegExp(`^1/6 ${urls[0]}`));

  const rest = await call('browser_eval', { sessionId, expression: 'location.pathname', urls, resume: true });
  assert.equal(rest.partial, undefined);
  assert.equal(rest.resumed, partial.done);
  assert.deepEqual(rest.pages.map((p) => p.value), urls.map((u) => new URL(u).pathname));
  assert.ok(rest.pages.slice(0, partial.done).every((p) => p.resumed));
});
