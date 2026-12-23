/** Общая вкладка: подключение, очередь вызовов, пометка о чужих изменениях, выход участников. */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

const options = { skip: process.env.LT_BROWSER_TESTS === '1' || process.env.LT_FULL_TESTS === '1' ? false : 'нужен браузер: LT_BROWSER_TESTS=1' };
let web;
let base;
let closeAll;

async function agent(name) {
  const { createServer } = await import('../src/server.js');
  const [a, b] = InMemoryTransport.createLinkedPair();
  /* Только серверной стороне: клиент с готовым sessionId считает это переподключением и не представляется. */
  b.sessionId = name;
  await (await createServer()).connect(b);
  const client = new Client({ name, version: '1' });
  await client.connect(a);
  return async (tool, args) => {
    const res = await client.callTool({ name: tool, arguments: args });
    const texts = res.content.map((part) => part.text ?? '');
    const note = texts.slice(1).find((text) => text.includes('sharedPage'));
    return { error: res.isError ? texts.join(' ') : null, text: texts[0], shared: note ? JSON.parse(note).sharedPage : null };
  };
}

test.before(async () => {
  if (options.skip) return;
  web = http.createServer((req, res) => {
    if (req.url === '/data') return res.end('содержимое');
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end('<title>т</title><button onclick="this.textContent+=1">к</button><input type="file">');
  });
  await new Promise((resolve) => web.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${web.address().port}`;
  ({ closeAll } = await import('../src/browser/pool.js'));
});
test.after(async () => {
  web?.close();
  await closeAll?.();
});

test('два агента на одной вкладке', options, async () => {
  const [one, two] = [await agent('one'), await agent('two')];
  const first = JSON.parse((await one('browser_open', { url: `${base}/`, share: true })).text);
  assert.ok(first.shareNote);

  const own = JSON.parse((await two('browser_open', { url: `${base}/other` })).text);
  assert.equal(own.sameSite.sessions[0].sessionId, first.sessionId, 'без share - своя вкладка и подсказка');
  assert.deepEqual(JSON.parse((await two('browser_close', { sessionId: own.sessionId })).text), { closed: true });

  const dark = JSON.parse((await two('browser_open', { url: `${base}/`, share: true, colorScheme: 'dark' })).text);
  assert.notEqual(dark.sessionId.split('.')[0], first.sessionId, 'другие условия - другая вкладка');
  await two('browser_close', { sessionId: dark.sessionId });

  const joined = JSON.parse((await two('browser_open', { url: `${base}/other`, share: true })).text);
  assert.equal(joined.sessionId, `${first.sessionId}.2`);
  assert.equal(joined.shared.url, `${base}/`, 'чужую страницу подключение не уводит');

  assert.equal((await one('browser_act', { sessionId: first.sessionId, action: 'click', selector: 'button' })).shared, null);
  const seen = await two('browser_eval', { sessionId: joined.sessionId, expression: 'document.querySelector("button").textContent' });
  assert.match(seen.text, /к1/);
  assert.equal(seen.shared.changedBy.client, 'one');
  assert.equal((await two('page_find', { sessionId: joined.sessionId, text: 'к' })).shared, null, 'об одном изменении - один раз');

  /* Очередь: второй вызов видит итог первого, хотя отправлен, пока тот ещё шёл. */
  const slow = one('browser_eval', { sessionId: first.sessionId, expression: 'new Promise((r) => setTimeout(() => { document.title = "готово"; r(1); }, 1500))' });
  await new Promise((resolve) => setTimeout(resolve, 200));
  const after = await two('browser_eval', { sessionId: joined.sessionId, expression: 'document.title' });
  await slow;
  assert.match(after.text, /готово/);
  assert.ok(after.shared.waitedMs >= 1000);

  const up = await two('browser_act', { sessionId: joined.sessionId, action: 'upload', selector: 'input', files: [`${base}/data`] });
  assert.equal(up.error, null);
  const got = await two('browser_eval', { sessionId: joined.sessionId, expression: 'document.querySelector("input").files[0].text()' });
  assert.match(got.text, /содержимое/);

  const left = JSON.parse((await one('browser_close', { sessionId: first.sessionId })).text);
  assert.equal(left.closed, false);
  assert.match((await one('page_find', { sessionId: first.sessionId, text: 'к' })).error, /отключились/);
  assert.equal((await two('page_find', { sessionId: joined.sessionId, text: 'к' })).error, null);
  assert.deepEqual(JSON.parse((await two('browser_close', { sessionId: joined.sessionId })).text), { closed: true });
});
