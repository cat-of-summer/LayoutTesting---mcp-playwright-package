/**
 * Отзыв с редизайна 3abey на настоящем браузере: шапка на полном кадре, клик в чужой виджет,
 * зажатая ЛКМ между кадрами, сценарий как тест, отключение медиа по типу, недописанный документ,
 * серверный кэш статики, поиск по странице и исходникам, возврат после прогона по urls,
 * виновники горизонтального скролла, фильтр кук, метка WAF и sessionId: "last".
 *
 *   LT_BROWSER_TESTS=1 npm test
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

process.env.LT_UPDATE_CHECK = '0';

const enabled = process.env.LT_BROWSER_TESTS === '1';
const options = { skip: enabled ? false : 'нужен LT_BROWSER_TESTS=1 и установленный playwright' };

const head = '<!doctype html><meta charset="utf-8"><style>body{margin:0;font:16px/1.4 sans-serif}</style>';
const hits = { img: 0 };
const PAGES = {
  '/sticky.html': `${head}
    <header id="hdr" style="position:sticky;top:0;height:60px;background:#c00">Шапка</header>
    <div style="height:2400px;background:linear-gradient(#fff,#00f)"></div>
    <button id="up" style="position:fixed;right:10px;bottom:10px">Наверх</button>`,
  '/widget.html': `${head}
    <button id="buy" style="margin:100px;width:200px;height:60px">Оформить</button>
    <div id="chat" style="position:fixed;left:90px;top:90px;width:240px;height:90px;background:rgba(0,0,0,.1)"></div>
    <script>window.bought=0;buy.onclick=()=>{bought+=1}</script>`,
  '/hold.html': `${head}
    <div id="pad" style="width:300px;height:200px;background:#eee"></div>
    <script>window.down=false;window.moves=0;
      pad.addEventListener('mousedown',()=>{down=true;pad.style.background='#0a0'});
      addEventListener('mousemove',()=>{if(down)moves+=1});
      addEventListener('mouseup',()=>{down=false;pad.style.background='#eee'});</script>`,
  '/media.html': `${head}<img id="pic" src="/img?id=1" width="20" height="20"><p>Текст</p>`,
  '/assets.html': `${head}<link rel="stylesheet" href="/s.css?mtime=1"><p id="p">Текст</p>`,
  '/find.html': `${head}<style>.promo-card{border:1px solid #ccc}</style>
    <nav><a href="#a">Каталог</a><a href="#b">Акции</a></nav>
    <div class="promo-card"><button class="buy">Купить <b>сейчас</b></button></div>
    <p style="display:none">Купить скрыто</p>`,
  '/overflow.html': `${head}
    <div class="culprit" style="width:2000px;height:20px;background:#f00"></div>
    <div class="carousel" style="overflow-x:auto;width:100%"><div class="track" style="width:2400px;height:20px"></div></div>`,
  '/waf.html': `${head}<div class="tabs">Вкладки</div><script><!-- deleted by bitrix WAF --></script>`,
  '/cart.html': `${head}<button id="buy">В корзину</button><script>window.bought=0;buy.onclick=()=>{bought+=1}</script>`,
  '/a.html': `${head}<h1>A</h1>`,
  '/b.html': `${head}<h1>B</h1>`,
};
const SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"><rect width="20" height="20"/></svg>';

let client;
let closeAll;
let pool;
let server;
let base;
let sessionId;

async function call(name, args, { allowError = false } = {}) {
  const res = await client.callTool({ name, arguments: args });
  const text = res.content.find((c) => c.type === 'text')?.text ?? '';
  if (res.isError && !allowError) throw new Error(`${name}: ${text}`);
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = { text };
  }
  return { body, res };
}

test.before(async () => {
  if (!enabled) return;
  const { createServer } = await import('../src/server.js');
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
  pool = await import('../src/browser/pool.js');
  ({ closeAll } = pool);

  server = http.createServer((req, res) => {
    const [url, query = ''] = req.url.split('?');
    if (url === '/img') {
      hits.img += 1;
      res.writeHead(200, { 'Content-Type': 'image/svg+xml' });
      return res.end(SVG);
    }
    if (url === '/s.css') {
      /* Кэш по адресу, как у nginx с open_file_cache: без лишнего параметра — старая версия. */
      const fresh = query.includes('_lt=');
      res.writeHead(200, { 'Content-Type': 'text/css' });
      return res.end(fresh ? '#p{color:rgb(0, 128, 0)}' : '#p{color:rgb(255, 0, 0)}');
    }
    if (url === '/bust.html') {
      /* localhost и 127.0.0.1 — разные origin: чужой «CDN» на том же сервере. */
      const cdn = `http://localhost:${server.address().port}`;
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(`${head}<link rel="stylesheet" href="/s.css?mtime=1"><p id="p">Текст</p>
        <script src="/classic.js"></script>
        <script src="${cdn}/signed.js?sig=abc"></script>
        <script type="module" src="/main.js"></script>`);
    }
    if (['/classic.js', '/signed.js', '/main.js', '/dep.js', '/lazy.js'].includes(url)) {
      const params = new URLSearchParams(query);
      /* Подписанная ссылка: лишний параметр — 403, как у S3 и CDN с токеном. */
      if (url === '/signed.js' && [...params.keys()].join() !== 'sig') {
        res.writeHead(403);
        return res.end();
      }
      /* Сборка с версией: без параметра кэш сервера отдаёт старую. */
      const build = params.has('_lt') ? 'new' : 'old';
      const js = {
        '/classic.js': 'window.classicOk = "server";',
        '/signed.js': 'window.signedOk = true;',
        '/main.js': "import { v } from './dep.js'; window.mainBuild = v; window.dyn = () => import('./lazy.js').then((m) => m.v);",
        '/dep.js': `export const v = '${build}';`,
        '/lazy.js': `export const v = '${build}';`,
      }[url];
      res.writeHead(200, { 'Content-Type': 'text/javascript' });
      return res.end(js);
    }
    if (url === '/endless.html') {
      /* Заголовки и половина тела, а конца нет: Content-Length обещает больше. */
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': '100000' });
      res.write(`${head}<h1>Начало</h1>`);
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
  client = new Client({ name: 'feedback-9-e2e', version: '1' });
  await client.connect(clientSide);
  ({ sessionId } = (await call('browser_open', { viewport: '1280x800' })).body);
});

test.after(async () => {
  if (!enabled) return;
  await call('browser_act', { scenario: 'remove:f9-cart' }).catch(() => {});
  await call('browser_act', { scenario: 'remove:f9-fail' }).catch(() => {});
  if (closeAll) await closeAll();
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
});

test('unstick открепляет sticky и fixed на кадр и возвращает стили', options, async () => {
  await call('browser_goto', { sessionId, url: `${base}/sticky.html` });
  const { body } = await call('screenshot', { sessionId, fullPage: true, unstick: true });
  assert.deepEqual(body.unstuck, { sticky: 1, fixed: 1 });
  const { body: after } = await call('browser_eval', {
    sessionId,
    expression: "[getComputedStyle(hdr).position, getComputedStyle(up).position, document.querySelectorAll('[data-lt-unstick]').length]",
  });
  assert.deepEqual(after.value, ['sticky', 'fixed', 0], 'после кадра страница такая же, как до');
});

test('клик в точку, где лежит чужой слой, называет его', options, async () => {
  await call('browser_goto', { sessionId, url: `${base}/widget.html` });
  const { body } = await call('browser_act', { sessionId, action: 'click', selector: '#buy', force: true });
  assert.equal(body.hitElsewhere, 'div#chat');
  assert.match(body.warning, /div#chat/);
  const { body: byPoint } = await call('browser_act', { sessionId, action: 'click', x: 200, y: 130 });
  assert.equal(byPoint.hit, 'div#chat', 'клик по координатам говорит, во что попал');
});

test('ЛКМ держится между шагами: кадр с нажатой кнопкой, ведение, отпускание', options, async () => {
  await call('browser_goto', { sessionId, url: `${base}/hold.html` });
  const { body, res } = await call('browser_act', {
    sessionId,
    steps: [
      { action: 'down', button: 'left', selector: '#pad' },
      { action: 'wait', duration: 50 },
      { action: 'expect', expression: 'window.down === true' },
      { action: 'screenshot', selector: '#pad', inline: true, maxWidth: 200 },
      { action: 'move', selector: '#pad', x: 280, y: 180, duration: 120 },
      { action: 'up', button: 'left' },
      { action: 'expect', expression: '!window.down && window.moves > 2' },
    ],
  });
  assert.equal(body.passed, true, JSON.stringify(body.failed));
  assert.equal(body.steps[0].pointer, 'mouse');
  assert.ok(body.steps[4].holding?.includes('left'), 'move знает, что кнопка зажата');
  assert.equal(res.content.filter((c) => c.type === 'image').length, 1, 'кадр шага с inline вложен в ответ');
});

test('пакет, оборванный с зажатой кнопкой, её отпускает', options, async () => {
  await call('browser_goto', { sessionId, url: `${base}/hold.html` });
  const { body, res } = await call(
    'browser_act',
    { sessionId, steps: [{ action: 'down', button: 'left', selector: '#pad' }, { action: 'click', selector: '#нет', timeout: 300 }] },
    { allowError: true },
  );
  assert.equal(res.isError, true);
  assert.deepEqual(body.released, ['mouse:left']);
  const { body: state } = await call('browser_eval', { sessionId, expression: 'window.down' });
  assert.equal(state.value, false);
});

test('сценарий: save, повтор по имени с vars, провал expect с фактическим значением', options, async () => {
  const steps = [
    { action: 'goto', url: '{{base}}/cart.html' },
    { action: 'click', selector: '#buy' },
    { action: 'expect', expression: 'window.bought', label: 'покупка засчитана' },
  ];
  const { body: saved } = await call('browser_act', { sessionId, steps, save: 'f9-cart', vars: { base } });
  assert.equal(saved.passed, true, JSON.stringify(saved.failed));
  assert.equal(saved.saved.name, 'f9-cart');

  const { body: listed } = await call('browser_act', { scenario: 'list' });
  const entry = listed.scenarios.find((s) => s.name === 'f9-cart');
  assert.deepEqual(entry.vars, ['base'], 'в файле — {{base}}, а не подставленный адрес');

  const { body: again } = await call('browser_act', { sessionId, scenario: 'f9-cart', vars: { base } });
  assert.equal(again.passed, true);
  assert.equal(again.scenario, 'f9-cart');

  await call('browser_act', {
    sessionId,
    save: 'f9-fail',
    steps: [{ action: 'expect', expression: 'window.bought > 5', timeout: 300, label: 'пять покупок' }],
  }, { allowError: true });
  const { body: failed, res } = await call('browser_act', { sessionId, scenario: 'f9-fail' }, { allowError: true });
  assert.equal(res.isError, true);
  assert.equal(failed.passed, false);
  assert.equal(failed.failed.label, 'пять покупок');
  assert.equal(failed.failed.actual, false);

  const { body: noVars, res: noVarsRes } = await call('browser_act', { sessionId, scenario: 'f9-cart' }, { allowError: true });
  assert.equal(noVarsRes.isError, true);
  assert.match(noVars.text, /base/);
});

test('resourceTypes: картинка без расширения в адресе не грузится', options, async () => {
  const before = hits.img;
  await call('browser_route', { sessionId, resourceTypes: ['image', 'media'] });
  await call('browser_goto', { sessionId, url: `${base}/media.html` });
  assert.equal(hits.img, before, 'запрос картинки до сервера не дошёл');
  const { body } = await call('browser_route', { sessionId, action: 'list' });
  assert.deepEqual(body.routes[0].resourceTypes, ['image', 'media']);
  assert.ok(body.routes[0].hits >= 1);
  await call('browser_route', { sessionId, action: 'clear' });
  await assert.rejects(() => call('browser_route', { sessionId, resourceTypes: ['images'] }), /Неизвестные resourceTypes/);
});

test('недописанный сервером документ — не «аналитика», а тело без конца', options, async () => {
  const session = await pool.createSession({ viewport: '800x600' });
  try {
    const nav = await pool.gotoAndSettle(session, `${base}/endless.html`, { timeout: 2500 });
    assert.equal(nav.navigationTimedOut, true);
    assert.match(nav.note, /тело сервер не дописал/);
    assert.doesNotMatch(nav.note, /аналитика/);
  } finally {
    await pool.closeSession(session.id);
  }
});

test('кэш сервера по адресу: повторный заход предупреждает, bustAssets пробивает', options, async () => {
  await call('browser_goto', { sessionId, url: `${base}/assets.html` });
  const { body: again } = await call('browser_goto', { sessionId, url: `${base}/assets.html` });
  assert.equal(again.reloaded, true);
  assert.equal(again.staleAssets?.[0]?.url, `${base}/s.css?mtime=1`);
  assert.match(again.staleAssetsNote, /bustAssets/);

  const { body: busted } = await call('browser_goto', { sessionId, url: `${base}/assets.html`, bustAssets: true });
  assert.ok(busted.bustedAssets >= 1);
  const { body: color } = await call('browser_eval', { sessionId, expression: 'getComputedStyle(p).color' });
  assert.equal(color.value, 'rgb(0, 128, 0)', 'с параметром пришла свежая версия');
});

test('bustAssets не ломает скрипты: чужой сайт без параметра, подмена browser_route в силе, ленивый чанк той же сборки', options, async () => {
  const state = '(async () => [window.classicOk, window.signedOk ?? false, window.mainBuild, await window.dyn()])()';
  await call('browser_route', { sessionId, pattern: '**/classic.js', handler: 'fulfill', contentType: 'text/javascript', body: 'window.classicOk = "mock";' });
  try {
    const { body } = await call('browser_goto', { sessionId, url: `${base}/bust.html`, bustAssets: true });
    assert.equal(body.bustedAssets, 3, 's.css, main.js и dep.js; подменённый classic.js и чужой signed.js не тронуты');
    const { body: after } = await call('browser_eval', { sessionId, expression: state });
    assert.deepEqual(after.value, ['mock', true, 'new', 'new'], 'чанк после load — той же сборки, что main.js');
  } finally {
    await call('browser_route', { sessionId, action: 'clear' });
  }

  const { body: plain } = await call('browser_goto', { sessionId, url: `${base}/bust.html` });
  assert.equal(plain.bustedAssets, undefined);
  const { body: again } = await call('browser_eval', { sessionId, expression: state });
  assert.deepEqual(again.value, ['server', true, 'old', 'old'], 'следующий переход без bustAssets снимает перехват');
});

test('page_find: по тексту — самый глубокий носитель, по исходникам — файл и строка', options, async () => {
  await call('browser_goto', { sessionId, url: `${base}/find.html` });
  const { body } = await call('page_find', { sessionId, text: 'купить' });
  const visible = body.matches.filter((m) => m.visible);
  assert.equal(visible[0].tag, 'button', 'текст, разбитый на <b>, находится у кнопки, а не у обёрток');
  assert.ok(body.matches.some((m) => !m.visible), 'скрытое совпадение тоже в списке, с visible: false');

  const { body: links } = await call('page_find', { sessionId, role: 'link' });
  assert.equal(links.total, 2);

  const { body: src } = await call('page_find', { sessionId, text: 'promo-card', in: 'sources' });
  assert.ok(src.matches.some((m) => m.kind === 'inline-style'));
  assert.ok(src.matches.some((m) => m.kind === 'document'), 'исходный HTML ответа тоже просмотрен');
});

test('browser_eval по urls с restore возвращается на исходную страницу', options, async () => {
  await call('browser_goto', { sessionId, url: `${base}/find.html` });
  const { body } = await call('browser_eval', { sessionId, expression: 'document.title || location.pathname', urls: [`${base}/a.html`, `${base}/b.html`], restore: true });
  assert.equal(body.pages.length, 2);
  assert.match(body.note, /возвращена/);
  const { body: where } = await call('browser_eval', { sessionId, expression: 'location.pathname' });
  assert.equal(where.value, '/find.html');
});

test('documentOverflow называет виновника, а карусель в прокрутке — нет', options, async () => {
  await call('browser_goto', { sessionId, url: `${base}/overflow.html` });
  const { body } = await call('layout_audit', { sessionId, categories: ['documentOverflow'] });
  const culprits = body.issues.documentOverflow.culprits;
  assert.ok(culprits.length >= 1);
  assert.match(culprits[0].selector, /culprit/);
  assert.equal(culprits[0].sizing.width, '2000px');
  assert.equal(culprits.some((c) => /track|carousel/.test(c.selector)), false);
});

test('browser_storage get фильтрует куки по домену и имени', options, async () => {
  await call('browser_goto', { sessionId, url: `${base}/a.html` });
  await call('browser_storage', { sessionId, action: 'set', scope: 'cookies', value: JSON.stringify([{ name: 'mine', value: '1' }, { name: 'ym', value: '2', domain: '.yandex.ru', path: '/' }]) });
  const { body } = await call('browser_storage', { sessionId, scope: 'cookies', domain: '127.0.0.1' });
  assert.deepEqual(body.cookies.map((c) => c.name), ['mine']);
  assert.equal(body.cookiesTotal, 2);
  const { body: one } = await call('browser_storage', { sessionId, scope: 'cookies', name: 'ym' });
  assert.deepEqual(one.cookies.map((c) => c.domain), ['.yandex.ru']);
  await call('browser_storage', { sessionId, action: 'clear', scope: 'cookies' });
});

test('метка WAF в исходном HTML видна в переходе и в page_logs', options, async () => {
  const { body } = await call('browser_goto', { sessionId, url: `${base}/waf.html` });
  assert.equal(body.scriptWarnings?.markers?.[0]?.kind, 'bitrix-waf');
  const { body: logs } = await call('page_logs', { sessionId, kind: 'errors' });
  assert.equal(logs.scriptTampering?.markers?.[0]?.kind, 'bitrix-waf');
});

test('sessionId "last": одна сессия — она, две — отказ со списком', options, async () => {
  const { body } = await call('browser_eval', { sessionId: 'last', expression: '1 + 1' });
  assert.equal(body.value, 2);
  const { body: second } = await call('browser_open', { viewport: '800x600' });
  const { body: err } = await call('browser_eval', { sessionId: 'last', expression: '1' }, { allowError: true });
  assert.match(err.text, /неоднозначен/);
  assert.match(err.text, new RegExp(second.sessionId));
  await call('browser_close', { sessionId: second.sessionId });
  const { body: sessions } = await call('browser_sessions', {});
  const mine = sessions.sessions.find((s) => s.id === sessionId);
  assert.equal(mine.mine, true);
  assert.ok(mine.expiresAt, 'список говорит, когда сессия закроется');
});
