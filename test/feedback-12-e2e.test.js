/**
 * Прогон в браузере по отзыву 2026-12-16: dev-сервер без ложных staleAssets, кадры screencast,
 * невидимый текст и слайды в layout_audit, наблюдение за размерами, краткая запись шагов.
 * LT_BROWSER_TESTS=1 npm test
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

const enabled = process.env.LT_BROWSER_TESTS === '1';
const options = { skip: enabled ? false : 'нужен LT_BROWSER_TESTS=1 и установленный playwright' };

/*
 * Сервер, который ведёт себя как Vite: модуль с параметром — другое тело. Обычный сайт рядом
 * отдаёт одинаковое тело по любому адресу файла.
 */
function devServer() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/') {
      res.setHeader('content-type', 'text/html; charset=utf-8');
      res.end(`<!doctype html><meta charset="utf-8"><script type="module" src="/@vite/client"></script>
<link rel="stylesheet" href="/src/styles/global.scss?direct"><script type="module" src="/src/main.js"></script><body><h1>Astro</h1></body>`);
      return;
    }
    res.setHeader('content-type', url.pathname.endsWith('.scss') ? 'text/css' : 'text/javascript');
    /* Тело зависит от полного адреса: так dev-сервер отличает модули друг от друга. */
    if (url.pathname.endsWith('.scss')) res.end(`/* ${url.search} */ h1{color:red}`);
    else if (url.pathname === '/src/main.js') res.end(`/* ${url.search} */ window.__loaded = (window.__loaded || 0) + 1;`);
    else res.end(`/* ${url.search} */`);
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

test('dev-сервер Vite: повторный переход без staleAssets, bustAssets не трогает модули', options, async () => {
  const pool = await import('../src/browser/pool.js');
  const server = await devServer();
  const url = `http://127.0.0.1:${server.address().port}/`;
  const session = await pool.createSession({});
  try {
    await pool.gotoAndSettle(session, url);
    const again = await pool.gotoAndSettle(session, url);
    assert.equal(again.staleAssets, undefined, 'ложного staleAssets нет');
    assert.equal(again.devServer?.kind, 'vite');
    assert.ok(again.devServer.signs.length >= 1);
    const busted = await pool.gotoAndSettle(session, url, { bustAssets: true });
    assert.equal(busted.bustedAssets, 0, 'модули dev-сервера идут без параметра');
    assert.match(busted.devServerNote, /bustAssets не применён/);
    assert.equal(await session.page.evaluate(() => window.__loaded), 1, 'модуль загружен один раз, второй копии нет');
  } finally {
    await pool.closeAll();
    server.close();
  }
});

test('frames в chromium — screencast с плановыми отметками', options, async () => {
  const pool = await import('../src/browser/pool.js');
  const { captureFrames } = await import('../src/browser/frames.js');
  const session = await pool.createSession({});
  try {
    const html = `<!doctype html><body style="margin:0"><div id="b" style="width:50px;height:50px;background:red"></div>
<script>let n=0;setInterval(()=>{n+=1;document.getElementById('b').style.width=(50+n*10)+'px'},100)</script></body>`;
    const series = await captureFrames(session, `data:text/html,${encodeURIComponent(html)}`, { count: 5, stepMs: 200 });
    assert.equal(series.method, 'screencast', `screencast не сработал: ${series.screencastFallback}`);
    assert.equal(series.frames.length, 5);
    assert.deepEqual(
      series.frames.map((frame) => frame.t - series.commitMs),
      [0, 200, 400, 600, 800],
      'отметки по плану от commit',
    );
    /* Сколько кадров пришлёт компоновщик, зависит от нагрузки машины; хотя бы один — всегда. */
    assert.ok(series.paints >= 1, `кадры пришли: ${JSON.stringify(series.frames)}`);
    /* На медленной машине первая отрисовка бывает позже серии: тогда срыв назван, а кадр — в firstPaint. */
    if (series.frames.some((frame) => frame.image && !frame.previousPage)) assert.ok(true);
    else {
      assert.equal(series.cadenceBroken, true);
      assert.match(series.warning, /Каденс сорван/);
      assert.ok(series.firstPaint?.image, 'первый настоящий кадр отдан отдельно');
    }
  } finally {
    await pool.closeAll();
  }
});

/*
 * Путь firefox и webkit — цикл снимков — проверяется в chromium с screencast: false: в CI
 * установлен только chromium, а сессия firefox там падала бы на запуске браузера.
 */
test('frames без screencast: сорванный каденс назван с фактическими отметками', options, async () => {
  const pool = await import('../src/browser/pool.js');
  const { captureFrames } = await import('../src/browser/frames.js');
  const session = await pool.createSession({});
  try {
    /* Главный поток занят по 700 мс подряд: снимок ждёт отрисовки и опаздывает. */
    const html = `<!doctype html><body><p>busy</p><script>setInterval(()=>{const t=Date.now();while(Date.now()-t<700){}},10)</script></body>`;
    const series = await captureFrames(session, `data:text/html,${encodeURIComponent(html)}`, { count: 4, stepMs: 100, screencast: false });
    assert.equal(series.method, 'screenshot');
    assert.equal(series.cadenceBroken, true, `шаг 100 мс при занятом потоке не держится: ${JSON.stringify(series.frames.map((frame) => frame.t))}`);
    assert.match(series.warning, /Каденс сорван/);
    assert.equal(series.timestamps.length, series.frames.filter((frame) => !frame.skipped).length);
    assert.ok(series.timestamps.length + (series.missedFrames || 0) >= series.frames.length - 1, "каждый плановый кадр либо снят с отметкой, либо посчитан как пропущенный");
  } finally {
    await pool.closeAll();
  }
});

const AUDIT_HTML = `<!doctype html><meta charset="utf-8"><body style="margin:0;background:#fff">
<section class="reveal" style="opacity:0"><p id="faded" style="color:#ccc">Бледный текст в блоке, который ещё не проявился</p></section>
<p id="own" style="opacity:0;color:#ddd">Бледный текст с opacity 0</p>
<div class="swiper" style="position:relative;width:300px;height:120px">
  <div class="swiper-wrapper" style="position:relative;width:300px;height:120px">
    <div class="swiper-slide" style="position:absolute;inset:0;background:#fff;z-index:1"><p id="back">Задний слайд под стопкой</p></div>
    <div class="swiper-slide swiper-slide-active" style="position:absolute;inset:0;background:#123;z-index:2"><div style="height:120px;background:#123"></div></div>
  </div>
</div>
<p id="covered" style="margin-top:20px">Текст под шапкой</p>
<div style="position:absolute;top:140px;left:0;width:400px;height:60px;background:#000"></div>
</body>`;

test('layout_audit: невидимое пропускается со счётом, revealHidden проверяет, задние слайды — в exempt', options, async () => {
  const pool = await import('../src/browser/pool.js');
  const { layoutAudit } = await import('../src/checks/layout.js');
  const session = await pool.createSession({});
  try {
    await session.page.setContent(AUDIT_HTML);
    const report = await layoutAudit(session.page, { alignment: false });
    assert.equal(report.skippedInvisible.count, 2);
    assert.match(report.skippedInvisible.note, /Пропущено 2 невидимых/);
    assert.ok(!report.issues.lowContrast.some((item) => /faded|own/.test(item.selector)), 'невидимое не проверялось');

    const covered = report.issues.coveredText.map((item) => item.text);
    assert.ok(!covered.some((text) => /Задний слайд/.test(text)), 'задний слайд не в coveredText');
    assert.equal(report.counts.coveredTextSlides, 1);
    assert.match(report.exempt.coveredText.slides[0].slide, /swiper-slide/);

    const revealed = await layoutAudit(session.page, { alignment: false, revealHidden: true });
    assert.ok(revealed.revealedHidden.count >= 2);
    const low = revealed.issues.lowContrast.map((item) => item.selector).join(' ');
    assert.match(low, /faded/);
    assert.match(low, /own/);
    assert.equal(await session.page.evaluate(() => getComputedStyle(document.getElementById('own')).opacity), '0', 'инлайн-стиль возвращён');
    assert.equal(await session.page.evaluate(() => document.querySelectorAll('[data-lt-audit-reveal]').length), 0);
  } finally {
    await pool.closeAll();
  }
});

test('layout_diff watch: кто вырос и сдвинулся, когда и на сколько', options, async () => {
  const pool = await import('../src/browser/pool.js');
  const { watchLayout } = await import('../src/checks/watch.js');
  const session = await pool.createSession({ animations: 'allow' });
  try {
    await session.page.setContent(`<!doctype html><body style="margin:0">
<div id="banner" style="height:0;background:#eee"></div><p id="text">Текст под баннером</p><p id="still" style="position:absolute;top:500px">Стоит</p>
<script>setTimeout(()=>{document.getElementById('banner').style.height='80px'},300)</script></body>`);
    const watched = await watchLayout(session.page, { selector: 'body *', duration: 800 });
    const banner = watched.elements.find((item) => item.selector === '#banner');
    const text = watched.elements.find((item) => item.selector === '#text');
    assert.equal(banner.delta.dh, 80);
    assert.ok(banner.firstAt >= 250 && banner.firstAt < 700, `рост замечен вовремя: ${banner.firstAt}`);
    assert.equal(text.delta.dy, 80);
    assert.ok(!watched.elements.some((item) => item.selector === '#still'));
    assert.ok(Array.isArray(watched.layoutShifts));
  } finally {
    await pool.closeAll();
  }
});

test('шаги пакета краткой записью выполняются: пауза с кадром и eval', options, async () => {
  const pool = await import('../src/browser/pool.js');
  const { runSteps } = await import('../src/browser/batch.js');
  const session = await pool.createSession({});
  try {
    await session.page.setContent('<!doctype html><body><p>x</p></body>');
    const out = await runSteps(session, [{ action: 'wait', duration: 50, screenshot: true }, { eval: '1 + 1' }]);
    assert.deepEqual(
      out.steps.map((step) => step.action),
      ['wait', 'screenshot', 'eval'],
    );
    assert.equal(out.steps[1].of, 0);
    assert.equal(out.steps[2].value, 2);
  } finally {
    await pool.closeAll();
  }
});
