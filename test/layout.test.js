/**
 * Эвристики разбора вёрстки. Нужен настоящий браузер:
 *
 *   npm run test:browser
 *
 * Здесь два разных сорта проверок, и путать их не надо.
 *
 * Первая половина закрепляет то, что стенд уже находит на fixtures/broken.html: этот
 * файл собран как эталонный набор из десяти пронумерованных дефектов, по одному на
 * категорию. Проверки написаны на «не меньше, чем», а не на точное число: правка
 * эвристики имеет право найти больше, но молча перестать находить заявленный дефект — нет.
 *
 * Вторая половина — про ложные срабатывания и пропуски, найденные на боевой странице.
 * Там числа точные: смысл именно в том, что находок быть не должно.
 *
 * Фикстуры отдаются по http: под file:// не воспроизводятся ни ленивая загрузка,
 * ни наблюдатели пересечения на честных координатах.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';

const enabled = process.env.LT_BROWSER_TESTS === '1';
const options = { skip: enabled ? false : 'нужен LT_BROWSER_TESTS=1 и установленный playwright' };

const FIXTURES = path.resolve(import.meta.dirname, '../fixtures');

let pool;
let layoutAudit;
let server;
let base;

async function startServer() {
  const srv = http.createServer(async (req, res) => {
    const url = req.url.split('?')[0];
    try {
      const body = await fs.readFile(path.join(FIXTURES, path.basename(url)));
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(body);
    } catch {
      res.writeHead(404);
      res.end();
    }
  });

  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  return srv;
}

/** Открывает фикстуру и отдаёт разбор, закрывая сессию в любом случае. */
async function audit(file, opts = {}, viewport = 'desktop') {
  const session = await pool.createSession({ viewport });
  try {
    await pool.gotoAndSettle(session, `${base}/${file}`);
    return await layoutAudit(session.page, opts);
  } finally {
    await pool.closeSession(session.id);
  }
}

test.before(async () => {
  if (!enabled) return;
  pool = await import('../src/browser/pool.js');
  ({ layoutAudit } = await import('../src/checks/layout.js'));
  server = await startServer();
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  if (pool) await pool.closeAll();
  if (server) await new Promise((resolve) => server.close(resolve));
});

// ---------------------------------------------------------------------------
// Закрепляем то, что уже находится на эталонной фикстуре дефектов.
// ---------------------------------------------------------------------------

test('на эталонной фикстуре находится каждый из заявленных дефектов', options, async () => {
  const res = await audit('broken.html');
  const c = res.counts;

  assert.ok(res.issues.documentOverflow, 'случай 1: горизонтальный скролл документа');
  assert.ok(c.overflowingElements >= 1, 'случай 1: блок шириной 3000px');
  assert.ok(c.overlaps >= 1, 'случай 2: соседи с отрицательным margin');
  assert.ok(c.clippedText >= 2, 'случай 3: обрезка по ширине и по высоте');
  assert.ok(c.brokenImages >= 1, 'случай 4: картинка, которой нет');
  assert.ok(c.imagesWithoutDimensions >= 1, 'случай 5: картинка без width/height');
  assert.ok(c.tinyTargets >= 2, 'случай 6: кнопка 20px и ссылка 18px');
  assert.ok(c.lowContrast >= 1, 'случай 7: #b6bcc6 на белом');
});

test('счётчики считаются по всем категориям, даже если запрошена одна', options, async () => {
  const res = await audit('broken.html', { categories: ['overlaps'] });

  assert.ok(res.counts.clippedText >= 2, 'счётчики не должны зависеть от фильтра');
  assert.equal(res.issues.clippedText, undefined, 'подробности — только по запрошенному');
  assert.ok(Array.isArray(res.issues.overlaps));
});

test('на чистой фикстуре разбор молчит', options, async () => {
  const res = await audit('clean.html');

  assert.equal(res.counts.documentOverflow, 0);
  assert.equal(res.counts.overflowingElements, 0);
  assert.equal(res.counts.overlaps, 0);
  assert.equal(res.counts.coveredText, 0);
  assert.equal(res.counts.clippedText, 0);
  assert.equal(res.counts.brokenImages, 0);
});

test('обрезанный текст различает многоточие и глухую обрезку', options, async () => {
  const res = await audit('broken.html', { categories: ['clippedText'] });
  const items = res.issues.clippedText;

  // Оба случая — находки, но потребитель обязан уметь их развести: на каталоге
  // из полусотни карточек многоточие иначе топит единственный настоящий дефект.
  const withEllipsis = items.filter((i) => i.ellipsis);
  const withoutEllipsis = items.filter((i) => !i.ellipsis);

  assert.ok(withEllipsis.length >= 1, 'обрезка с многоточием');
  assert.ok(withoutEllipsis.length >= 1, 'обрезка без многоточия');
  assert.ok(
    withEllipsis.every((i) => typeof i.hasTitle === 'boolean'),
    'признак title обязан быть у каждой находки',
  );
});

// ---------------------------------------------------------------------------
// Ложные срабатывания и пропуски, найденные на боевой странице.
// ---------------------------------------------------------------------------

test('элемент, уехавший за край скролл-контейнера, не считается перекрытым', options, async () => {
  const res = await audit('scroll-clip.html', { categories: ['coveredText'] });
  const covered = res.issues.coveredText;

  const tabs = covered.filter((i) => /rail__tab|rail/.test(i.selector));
  assert.equal(
    tabs.length,
    0,
    `кнопки рейла обрезаны своим контейнером, а не перекрыты подвалом; найдено: ${tabs
      .map((i) => i.text)
      .join(', ')}`,
  );

  // Настоящее перекрытие рядом — если пропало и оно, проверка выхолощена.
  assert.ok(
    covered.some((i) => i.selector.includes('really-covered')),
    'абзац под непрозрачной плашкой обязан остаться находкой',
  );
});

test('виновник горизонтального скролла находится и при body overflow-x hidden', options, async () => {
  const res = await audit('overflow-hidden-body.html', { categories: ['overflowingElements'] });
  const items = res.issues.overflowingElements;

  assert.ok(
    items.some((i) => i.selector.includes('culprit')),
    'блок 2000px обязан быть назван, иначе отчёт бесполезен именно там, где нужен',
  );
  assert.ok(
    !items.some((i) => i.selector.includes('carousel__track')),
    'лента карусели в своей рамке широка намеренно',
  );
});

test('снимок fullPage дожидается блоков, проявляющихся при прокрутке', options, async () => {
  const { evaluateOnPage } = await import('../src/browser/evaluate.js');
  const { takeScreenshot } = await import('../src/checks/visual.js');
  const session = await pool.createSession({ viewport: 'desktop' });

  try {
    await pool.gotoAndSettle(session, `${base}/reveal-on-scroll.html`);
    await takeScreenshot(session.page, {
      runId: 'test-reveal',
      name: 'reveal',
      fullPage: true,
    });

    const res = await evaluateOnPage(
      session.page,
      `(() => {
        const all = [...document.querySelectorAll('.block')];
        return {
          total: all.length,
          hidden: all.filter((el) => getComputedStyle(el).opacity === '0').map((el) => el.textContent.trim()),
        };
      })()`,
    );

    assert.equal(res.value.total, 10, 'фикстура рассчитана на десять блоков');
    assert.deepEqual(
      res.value.hidden,
      [],
      'к моменту съёмки не должно остаться непроявленных блоков',
    );
  } finally {
    await pool.closeSession(session.id);
  }
});

// ---------------------------------------------------------------------------
// Намеренные клипы и неподвижная страница.
// ---------------------------------------------------------------------------

/** Разбор разметки, заданной строкой: фикстура в файле для двух блоков избыточна. */
async function auditHtml(html, opts = {}) {
  const session = await pool.createSession({ viewport: 'desktop' });
  try {
    await session.page.setContent(html);
    return await layoutAudit(session.page, opts);
  } finally {
    await pool.closeSession(session.id);
  }
}

test('обрезанное рамкой считается отдельно и в total не входит', options, async () => {
  const res = await auditHtml(`<!doctype html><style>body{margin:0}
    .marquee{width:300px;height:40px;overflow:hidden;background:#eee}
    .marquee__track{width:2000px;height:40px;display:flex}
    .card{width:200px;height:40px;background:#ddd}
    .card__big{width:260px;height:40px}</style>
    <div class="marquee"><div class="marquee__track">бегущая строка</div></div>
    <div class="card"><div class="card__big">торчит</div></div>`, { categories: ['boxOverflow'] });

  assert.equal(res.counts.boxOverflowClipped, 1, JSON.stringify(res.counts));
  assert.equal(res.counts.boxOverflow, 1, 'настоящий вылет остаётся в счёте');
  assert.equal(res.issues.boxOverflow.at(-1).clipped, true, 'намеренный клип — в конце списка');
});

/*
 * Потолок maxItems тратился на намеренные клипы раньше, чем до списка доходил настоящий вылет.
 *
 * Отчёт при этом не выглядел урезанным: клипы вычитались из counts.boxOverflow, и он показывал
 * ноль — «вылетов нет» ровно там, где они были. Здесь настоящий вылет стоит в разметке ПОСЛЕ
 * клипов и при потолке в две записи обязан найтись.
 */
test('намеренные клипы не съедают потолок у настоящих вылетов', options, async () => {
  const marquees = Array.from(
    { length: 6 },
    (_, i) => `<div class="marquee"><div class="marquee__track">бегущая строка ${i}</div></div>`,
  ).join('');
  const res = await auditHtml(`<!doctype html><style>body{margin:0}
    .marquee{width:300px;height:40px;overflow:hidden;background:#eee}
    .marquee__track{width:2000px;height:40px;display:flex}
    .card{width:200px;height:40px;background:#ddd}
    .card__big{width:260px;height:40px}</style>
    ${marquees}
    <div class="card"><div class="card__big">торчит</div></div>`, {
    categories: ['boxOverflow'],
    maxItems: 2,
  });

  assert.equal(res.counts.boxOverflow, 1, `настоящий вылет потерян: ${JSON.stringify(res.counts)}`);
  assert.equal(res.issues.boxOverflow[0].clipped, false, 'настоящий вылет стоит первым');
  assert.equal(res.counts.boxOverflowClipped, 6, 'клипы считаются честно, все шесть');
  assert.equal(res.issues.boxOverflow.length, 2, 'а показывается не больше maxItems');
});

test('на замороженной странице с движением ответ несёт motion, на живой — нет', options, async () => {
  const html = `<!doctype html><style>
    .acc__body{transition:grid-template-rows 1000ms ease}
    @keyframes run{to{transform:translateX(-100%)}}
    .marquee{animation:run 9800ms linear infinite}</style>
    <button aria-expanded="false">Открыть</button><div class="acc__body">текст</div><div class="marquee">строка</div>`;

  const frozen = await auditHtml(html, { frozen: true });
  assert.ok(frozen.motion, 'движение на замороженной странице должно быть названо');
  assert.ok(frozen.motion.rules >= 2, JSON.stringify(frozen.motion));
  assert.equal(frozen.motion.keyframes, 1);
  assert.equal(frozen.motion.interactive, 1);

  assert.equal((await auditHtml(html, { frozen: false })).motion, undefined);
  assert.equal((await auditHtml('<!doctype html><p>статичная</p>', { frozen: true })).motion, undefined);
});

test('повторный переход на тот же адрес идёт мимо кэша', options, async () => {
  let cssHits = 0;
  const srv = http.createServer((req, res) => {
    if (req.url.startsWith('/app.css')) {
      /* Сверка свежести ассетов (assets-check.js) качает файл сама — это не запрос страницы. */
      if (!req.headers['x-lt-check']) cssHits += 1;
      res.writeHead(200, { 'Content-Type': 'text/css', 'Cache-Control': 'max-age=3600' });
      res.end('p{color:red}');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'max-age=3600' });
    res.end('<!doctype html><link rel="stylesheet" href="/app.css"><p>x</p>');
  });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${srv.address().port}/page`;
  const session = await pool.createSession({ viewport: 'desktop' });
  try {
    const first = await pool.gotoAndSettle(session, url, { stabilizePage: false });
    assert.equal(first.reloaded, undefined, 'первый переход — обычный');
    const second = await pool.gotoAndSettle(session, url, { stabilizePage: false });
    assert.equal(second.reloaded, true);
    assert.equal(cssHits, 2, 'стили при повторном переходе должны прийти с сервера, а не из кэша');
    assert.equal(session.motionFrozen, false, 'без стабилизации страница не заморожена');
  } finally {
    await pool.closeSession(session.id);
    await new Promise((resolve) => srv.close(resolve));
  }
});

/*
 * Зона нажатия с псевдоэлементом. Точку пагинации в 12px дотягивают до 24px через
 * ::after { inset: -6px } — и она кликабельна на всей площади, а getBoundingClientRect об
 * этом не знает. Раньше аудит считал такие точки мелкими, и им «чинили» то, что не сломано.
 */
test('тач-таргет, дотянутый псевдоэлементом до порога, находкой не считается', options, async () => {
  const html = `<!doctype html><style>
    button{position:relative;width:12px;height:12px;padding:0;border:0;display:block;margin:40px}
    #ok::after{content:'';position:absolute;inset:-6px}
    #half::after{content:'';position:absolute;inset:-2px}
    #inline::after{content:'';position:static;width:40px;height:40px}</style>
    <button id="ok"></button><button id="half"></button><button id="plain"></button><button id="inline"></button>`;
  const res = await auditHtml(html, { categories: ['tinyTargets'] });
  const found = res.issues.tinyTargets;
  const ids = found.map((issue) => issue.selector);
  assert.ok(!ids.includes('#ok'), `точка с ::after до 24px — не находка: ${JSON.stringify(ids)}`);
  assert.ok(ids.includes('#plain'), 'точка без псевдоэлемента остаётся мелкой');
  assert.ok(ids.includes('#inline'), 'статичный псевдоэлемент зону не расширяет');
  const half = found.find((issue) => issue.selector === '#half');
  assert.ok(half, 'inset: -2px не дотягивает до порога');
  assert.deepEqual(half.effective, { w: 16, h: 16 });
  assert.deepEqual(half.extendedBy, ['::after']);
});

/*
 * Заморозка движения и закреплённые элементы должны быть названы в ответе навигации, а у
 * закреплённых — помечены в computed_styles: иначе инлайн с !important читается как чужая правка.
 */
test('переход в замороженной сессии несёт motionNote, закреплённые элементы помечены', options, async () => {
  const { computedStyles } = await import('../src/checks/layout.js');
  const session = await pool.createSession({ viewport: 'desktop' });
  try {
    const nav = await pool.gotoAndSettle(session, `${base}/reveal-on-scroll.html`);
    assert.equal(nav.motion, 'frozen');
    assert.match(nav.motionNote, /animations: "allow"/);
    if (nav.pinned) {
      const styles = await computedStyles(session.page, '[data-lt-pinned]', ['opacity']);
      assert.equal(styles.found, true);
      assert.deepEqual(styles.overriddenByStand, ['opacity', 'visibility', 'transform']);
    }
  } finally {
    await pool.closeSession(session.id);
  }

  const live = await pool.createSession({ viewport: 'desktop', animations: 'allow' });
  try {
    const nav = await pool.gotoAndSettle(live, `${base}/clean.html`);
    assert.equal(nav.motion, 'allow');
    assert.equal(nav.motionNote, undefined);
  } finally {
    await pool.closeSession(live.id);
  }
});
