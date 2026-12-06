/**
 * Манифест инструментов: собирается ли он вообще и сколько стоит.
 *
 * Нужен полный набор зависимостей — сервер тянет sharp, playwright и linkedom, — поэтому
 * по умолчанию пропускается, как и браузерные тесты:
 *
 *   LT_FULL_TESTS=1 npm test
 *
 * Браузер при этом не запускается: tools/list до обработчиков не доходит.
 *
 * Зачем он есть. Слой инструментов не был покрыт ничем: единственная проверка разбирала
 * исходники регулярками и по построению не могла заметить, что модуль не загружается. Так и
 * случилось — вызов t() без импорта уронил бы весь сервер, а тесты остались зелёными.
 * Здесь сервер поднимается по-настоящему и отвечает по JSON-RPC, так что любая ошибка на
 * загрузке модуля или незаворачиваемая в JSON Schema zod-схема видна сразу.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

const enabled = process.env.LT_FULL_TESTS === '1';
const options = { skip: enabled ? false : 'нужен LT_FULL_TESTS=1 и полный npm ci' };

/*
 * Бюджет манифеста в символах.
 *
 * Манифест платится при каждом подключении агента, целиком, до первого полезного действия.
 * Число здесь не идеал, а замер: 44 568 на 2026-09-08, после переезда условий просмотра в
 * именованные профили, выноса оговорок в help и появления ресурсов (было 53 456 при 42
 * инструментах). Смысл не в
 * том, чтобы держать эту величину, а в том, чтобы её рост был виден в diff, а не через полгода
 * в счёте за контекст.
 *
 * 47 752 на 2026-09-11: закрыты семь пунктов обратной связи, и все они живут в схемах —
 * выбор файлов и ответ на диалоги в browser_act, запись запросов в browser_route, живые
 * анимации в browser_open и browser_goto, clip у screenshot, сужение области у layout_audit,
 * userAgent. Рост оплачен тем, что раньше делалось обходами через browser_eval и потому
 * стоило нескольких вызовов вместо одного.
 *
 * perToolSchema поднят вместе с ним: browser_open — единственное место, где объявлен полный
 * набор условий просмотра, и каждое новое условие ложится туда.
 *
 * 60 158 на 2026-09-12: группа figma целиком — доступ и снятие макета (figma_status, figma_sync,
 * figma_inspect, figma_export), разбор (figma_structure, figma_components, figma_tokens,
 * figma_breakpoints, figma_comments, figma_behavior), сверка (figma_compare) и прогон вёрстки
 * контентом (layout_stress). Это четверть манифеста, и платит её только тот, кому Figma нужна:
 * группа поднимается, лишь когда её назвали в адресе подключения (/mcp/figma, /mcp/design), а
 * /mcp/core возвращает прежний размер.
 *
 * 62 960 на 2026-09-12: группа media — image_convert (1 526) и image_placeholder (1 107). Входит в
 * core, потому что картинки оптимизируют при любой вёрстке; одна она стоит около 6 000 вместе с
 * полом.
 *
 * 65 210 на 2026-09-13: два инструмента по обратной связи с прогона вёрстки. figma_spec (около
 * 1 200) собирает спецификацию блока одним вызовом вместо связки из трёх-четырёх — рост оплачен
 * тем, что связку регулярно недобирали, и вёрстка шла по обрезанным текстам и без краски узла.
 * interaction_audit (около 1 000) проверяет интерактив как проверку: до него это делалось
 * browser_act вручную, и норму агент придумывал сам. Плюс strict у validate_html.
 *
 * 66 400 на 2026-09-15: семь параметров по разбору сдачи лендинга, каждый закрывает ошибку,
 * которую инструмент мог поймать сам: figma_sync page/offset (кадры за сотым искали перебором id),
 * figma_export parts (длинный кадр читали по шести частям из 25), figma_compare sections (pixel
 * не запускали ни разу — «высота совпала»), browser_goto frames (стартовая анимация невидима),
 * layout_audit widths (промежуточные ширины не открывали), validate_html ignore (шум библиотек
 * заслонял ошибки), help brief (чек-лист фазы перед переходом). Описания ужаты до одной строки,
 * подробности — в help с tool: имя.
 *
 * 68 000 на 2026-09-26: figma_history (около 1 300) — версии файла, комментарии за период и
 * разница узла между двумя версиями: «что поменялось с прошлой сдачи» раньше выясняли глазами по
 * двум скриншотам. Плюс scope у figma_comments (комментарии потомков узла) и прямая инструкция
 * про выпуск токена в figma_status — агенты останавливались и спрашивали разрешения, которое
 * человек уже дал, положив логин в .env.
 *
 * 72 000 на 2026-09-26: разбор контрольной точки лендинга, где три бага из четырёх жили между
 * конечными точками. form_audit (около 1 270) гоняет формы по сценариям с вводом по клавише,
 * figma_spacing (около 1 160) меряет интервалы между соседями и называет свойство, которое их
 * задаёт. Плюс states у layout_audit (крестик модалки не виден, пока модалка закрыта), anchors и
 * type у browser_act, keepAlive у browser_open, parts: tiles и geometry у figma_export. Описания
 * ужаты до строки, подробности — в help.
 *
 * 72 705 на 2026-10-13: отзыв с проверки браузерных игр, где касания, зажатые клавиши и
 * перетаскивание агент проверял скриптами Playwright в обход стенда. touch и device у browser_open
 * (около 200), действия tap, down, up, drag, параметры to, duration и пакет steps у browser_act
 * (около 570; поля шага в схеме не повторяются — их разбирает обработчик), saveTo у screenshot
 * (около 120). Рост оплачен тем, что раньше делалось вне стенда или через browser_eval с
 * dispatchEvent — в журнале таких вызовов 85. perToolSchema поднят вслед за browser_open.
 *
 * 78 000 на 2026-10-18: отзыв с вёрстки по Figma, где ошибки, дошедшие до дизайнера, были про
 * состояния и цвет, а обязательные проверки перед сдачей жили только в тексте регламента.
 * page_ready (около 1 900 с повтором схемы states) прогоняет их сам и отвечает ready с блокерами;
 * each, action и max у states перебирают группу элементов. figma_variants (около 1 100)
 * показывает разницу вариантов компонента по всем потомкам и сверяет с ней ховер страницы: ховер
 * карточки перенесли по краске корня и потеряли кнопку внутри. figma_find (около 700) ищет по
 * всему файлу — состояние из UI-кита по ссылке из комментария не находилось. sessionId и figma у
 * lint_css, dropBackground у figma_export.
 *
 * 82 000 на 2026-10-30: рваный ряд — четыре Box в ряд, у трёх общий низ, четвёртый короче при
 * align-items: flex-start — ни вылетом, ни наложением не был, и агент на скриншоте его не заметил.
 * layout_audit теперь называет блоки, выпавшие из линии соседей, полем alignment вне total;
 * фраза об этом в описании (около 150) и категория alignment в categories. Манифест стоял на
 * 80 987 при лимите 81 000, и без повышения фраза не помещалась.
 *
 * 84 500 на 2026-11-22: приёмка ТОПГАН. motion_frames (около 1 500) снимает переход прототипа по
 * кадрам: посмотреть движение макета раньше было нечем, и траектории придумывали. compact у
 * figma_compare, figma_export, figma_behavior и figma_tokens окупается в тех же ответах: они
 * доходили до 50 тыс. знаков. settled у layout_audit, waivers и checklist у page_ready закрывают
 * списание сигналов категорией, из-за которого перекрытые кнопки дошли до заказчика.
 *
 * 88 000 на 2026-12-06: отзыв с приёмки магазина. ignore у layout_audit и a11y_axe (около 450 и 350):
 * известные ложные срабатывания контраста на градиентной кнопке и бейдже акции держали вручную
 * списком вне стенда, теперь они списываются с причиной и видны в ответе. motion_frames без figma
 * (около 330): движение страницы по scroll и hover проверяли скриншотами в разных состояниях.
 * perToolSchema поднят до 2 800 вслед за layout_audit.
 *
 * Число здесь — цена полного набора, то есть адреса /mcp. Сколько стоит сокращённая выборка,
 * бюджетом не закреплено намеренно: это производная от состава групп, и её сторожит
 * selection.test.js, который следит за составом, а не за размером.
 */
const BUDGET = { total: 88000, perToolSchema: 2800, tools: 69 };

/*
 * Инструменты, где схема кратно тяжелее описания, и это не дефект.
 *
 * browser_open — единственное место, где полный набор условий просмотра и должен быть
 * объявлен: он сессию и открывает. Раньше тот же блок лежал ещё в пяти инструментах, и в
 * списке было семь имён вместо двух.
 *
 * matrix_run описывает девять осей перебора, crawl — семнадцать параметров обхода: схема у них
 * заведомо длиннее любого разумного описания. Здесь это принято, а не забыто.
 */
const KNOWN_SKEW = new Set(['browser_open', 'matrix_run', 'crawl']);

let tools = null;
let closeAll = null;

test.before(async () => {
  if (!enabled) return;
  const { createServer } = await import('../src/server.js');
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
  ({ closeAll } = await import('../src/browser/pool.js'));

  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const server = await createServer();
  await server.connect(serverSide);
  const client = new Client({ name: 'manifest-test', version: '1' });
  await client.connect(clientSide);
  ({ tools } = await client.listTools());
});

test.after(async () => {
  if (closeAll) await closeAll();
});

test('сервер поднимается и отдаёт список инструментов', options, () => {
  assert.ok(Array.isArray(tools), 'tools/list должен вернуть массив');
  assert.equal(tools.length, BUDGET.tools, 'число инструментов изменилось — поправьте BUDGET.tools осознанно');
});

test('у каждого инструмента есть имя, заголовок и описание', options, () => {
  const broken = tools
    .filter((t) => !t.name || !t.title || !t.description)
    .map((t) => t.name || '(без имени)');
  assert.deepEqual(broken, [], 'без описания инструмент не выбирают: модель читает его до вызова');
});

test('схема каждого инструмента разворачивается в JSON Schema', options, () => {
  for (const tool of tools) {
    assert.equal(typeof tool.inputSchema, 'object', `${tool.name}: схема не собралась`);
    assert.equal(tool.inputSchema.type, 'object', `${tool.name}: схема не объект`);
  }
});

test('манифест укладывается в бюджет', options, () => {
  const size = JSON.stringify(tools).length;
  const worst = [...tools]
    .sort((a, b) => JSON.stringify(b).length - JSON.stringify(a).length)
    .slice(0, 5)
    .map((t) => `${t.name} ${JSON.stringify(t).length}`)
    .join(', ');
  assert.ok(
    size <= BUDGET.total,
    `манифест вырос до ${size} при бюджете ${BUDGET.total}. Самые тяжёлые: ${worst}`,
  );
});

test('ни одна схема не занимает больше своей доли', options, () => {
  const fat = tools
    .map((t) => [t.name, JSON.stringify(t.inputSchema).length])
    .filter(([, size]) => size > BUDGET.perToolSchema);
  assert.deepEqual(fat, [], `схема инструмента превысила ${BUDGET.perToolSchema} символов`);
});

test('описание не тонет в схеме', options, () => {
  const skewed = tools
    .filter((t) => {
      const schema = JSON.stringify(t.inputSchema).length;
      const desc = (t.description || '').length;
      return schema > 800 && schema / Math.max(desc, 1) > 6;
    })
    .map((t) => t.name)
    .filter((name) => !KNOWN_SKEW.has(name));
  assert.deepEqual(
    skewed,
    [],
    'у этих инструментов схема кратно тяжелее описания: модель платит за параметры, ' +
      'ещё не поняв, зачем инструмент нужен',
  );
});
