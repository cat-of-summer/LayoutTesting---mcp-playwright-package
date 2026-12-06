/**
 * Описание сервера для клиента MCP.
 *
 * Клиент показывает этот текст модели при подключении — это единственное место, где можно
 * объяснить, для каких задач сюда вообще идти. Без него агент видит четыре десятка описаний
 * без всякой рамки и выбирает инструмент по совпадению слов, то есть чаще всего не выбирает
 * вовсе.
 *
 * Текст построен от симптома, а не от устройства стенда: агент решает, чем воспользоваться,
 * по формулировке человека («поехала вёрстка», «find broken links»), а не по названию проверки.
 * Держать его коротким важнее, чем полным: полный список инструментов агент и так видит.
 *
 * Пункты помечены группами и собираются по активной выборке, а не выводятся целиком. Иначе на
 * /mcp/seo рамка советовала бы начать с layout_audit, которого на этом адресе нет, — а совет,
 * указывающий в пустоту, хуже отсутствующего: модель решит, что стенд неисправен, и не станет
 * искать обходной путь.
 *
 * Английская версия — не подстрочник. Симптомы в ней те, которые действительно произносят
 * по-английски, иначе триггеры не сработают.
 */
import { t } from '../i18n.js';
import { FLOOR } from './groups.js';

const LEAD = {
  ru: `Стенд тестирования вёрстки: живой браузер (chromium, firefox, webkit),
проверки страницы, SEO и обход сайта. Работает и с локальными стендами, и с боевыми сайтами.`,
  en: `Layout testing stand: a real browser (chromium, firefox, webkit), page checks, SEO
and site crawling. Works against local dev servers and production sites alike.`,
};

/** Заголовок над списком симптомов. Отдельно от преамбулы: без списка он повис бы над пустотой. */
const HEADING = {
  ru: 'С чего начинать по типу задачи:',
  en: 'Where to start, by what the user asks:',
};

/**
 * Оговорка про неполную выборку.
 *
 * Преамбула описывает стенд целиком, и на /mcp/layout она обещала бы SEO и обход сайта, которых
 * на этом адресе нет. Сказать об этом надо прямо и сразу: агент, не нашедший инструмента, иначе
 * заключит, что стенд сломан, вместо того чтобы попросить человека о втором подключении.
 */
const scope = (active) => {
  /* artifacts и help перечислять незачем: они есть на любом адресе, и в списке только шумят. */
  const named = [...active].filter((group) => !FLOOR.includes(group)).sort().join(', ');
  return {
    ru: `На этом подключении поднята часть инструментов стенда: ${named}. Остальные есть у того же
стенда по адресу /mcp — полный словарь, адрес этого подключения и то, что добрано по
зависимостям, показывает stand_info.`,
    en: `This connection exposes a subset of the stand: ${named}. The rest live on the same stand at
/mcp — stand_info shows the full vocabulary, the address of this connection and what was pulled
in as a dependency.`,
  };
};

/**
 * Пункты «симптом — инструмент». groups — при каких активных группах пункт имеет смысл:
 * достаточно одной из перечисленных, потому что пункт называет несколько инструментов и
 * остаётся полезным, даже если поднята часть.
 */
const HINTS = [
  {
    groups: ['layout'],
    ru: `- «поехала вёрстка», «съехал блок», «горизонтальный скролл», «текст обрезан», «элементы
  наложились», «не видно кнопку», «стиль не применяется», «ряд рваный» — layout_audit, затем
  element_layers, matched_rules, computed_styles для разбора конкретного элемента; его alignment
  — блоки, выпавшие из линии соседей: смотреть на скриншоте;`,
    en: `- "layout is broken", "element is misplaced", "horizontal scroll", "text is cut off", "elements
  overlap", "button is invisible", "my CSS is not applied", "the row is ragged" — layout_audit first,
  then element_layers, matched_rules, computed_styles to dig into one element; its alignment lists
  blocks off their neighbours' line: check them on a screenshot;`,
  },
  {
    groups: ['composite'],
    ru: `- «проверь страницу», «что тут не так» — audit: один вызов гоняет набор проверок сразу и
  возвращает сводку. Это самый дешёвый первый шаг;`,
    en: `- "check this page", "what is wrong here" — audit: one call runs a set of checks at once and
  returns a summary. Cheapest first step;`,
  },
  {
    groups: ['visual'],
    ru: `- «покажи, как выглядит», «сделай скриншот», «сравни с макетом» — screenshot, compare_pages
  (попиксельно), compare_layout (по DOM, когда тексты и картинки различаются); «отдай кадр файлом» —
  screenshot с saveTo: копия ложится в папку выгрузки стенда (EXPORTS_DIR), не в проект: оттуда в проект её переносят отдельной командой;`,
    en: `- "show me how it looks", "take a screenshot", "compare against the mockup" — screenshot,
  compare_pages (pixel diff), compare_layout (DOM diff, when texts and images differ); "give me the
  frame as a file" — screenshot with saveTo: the copy lands in the stand export folder (EXPORTS_DIR), not in the project: a separate command moves it there;`,
  },
  {
    groups: ['a11y'],
    ru: `- «доступность», «WCAG», «скринридер» — a11y_axe и a11y_pa11y: наборы правил разные, ловят разное;`,
    en: `- "accessibility", "WCAG", "screen reader" — a11y_axe and a11y_pa11y: different rule sets,
  they catch different things;`,
  },
  {
    groups: ['perf'],
    ru: `- «медленно грузится», «прыгает при загрузке», «CLS», «Lighthouse» — web_vitals, lighthouse;`,
    en: `- "slow page", "content jumps while loading", "CLS", "Lighthouse" — web_vitals, lighthouse;`,
  },
  {
    groups: ['static'],
    ru: `- «валидна ли разметка» — validate_html;`,
    en: `- "is the markup valid" — validate_html;`,
  },
  /* Прежде это был один пункт, но seo_page и site_files живут в разных группах: на /mcp/seo
     совет про robots.txt вёл бы к отсутствующему инструменту. */
  {
    groups: ['seo'],
    ru: `- «SEO», «мета-теги», «микроразметка», «canonical», «hreflang» — seo_page;`,
    en: `- "SEO", "meta tags", "structured data", "canonical", "hreflang" — seo_page;`,
  },
  {
    groups: ['crawl'],
    ru: `- «robots», «sitemap», «карта сайта» — site_files;`,
    en: `- "robots", "sitemap" — site_files;`,
  },
  {
    groups: ['crawl'],
    ru: `- «обойди сайт», «собери все страницы», «найди дубли заголовков», «где битые ссылки» — crawl,
  затем crawl_pages (выборка страниц), crawl_query (селектор по всем страницам) и seo_report
  (сводный отчёт по сайту);`,
    en: `- "crawl the site", "collect all pages", "find duplicate titles", "find broken links" — crawl,
  then crawl_pages (select pages), crawl_query (run a selector across every page) and seo_report
  (site-wide report);`,
  },
  {
    groups: ['session'],
    ru: `- «заполни форму», «загрузи файл», «страница показала alert», «что именно ушло на сервер» —
  browser_act (click, fill, upload, dialog) и browser_route с record: он записывает состав
  запроса, а не только факт попадания;
- «проверь игру», «мобильный оверлей», «свайп», «зажать клавишу», «перетащить» — browser_open с
  device ("iPhone 13") или touch: true, дальше browser_act: tap, drag (координаты от угла
  элемента — canvas), press с duration, down/up и steps — пакет шагов с паузами и кадрами одним
  вызовом, без задержки между вызовами. Скрипты Playwright в обход стенда для этого не нужны;`,
    en: `- "fill the form", "upload a file", "the page shows an alert", "what did the form actually
  send" — browser_act (click, fill, upload, dialog) and browser_route with record, which
  captures the request body rather than just the fact that a rule matched;
- "test the game", "mobile overlay", "swipe", "hold a key", "drag" — browser_open with device
  ("iPhone 13") or touch: true, then browser_act: tap, drag (coordinates from the element corner —
  a canvas), press with duration, down/up and steps — a batch of steps with pauses and frames in one
  call, with no delay between calls. No Playwright scripts around the stand are needed for this;`,
  },
  {
    groups: ['figma'],
    ru: `- «сверстай по макету», «вот ссылка на Figma», «сделай как в макете» — эта задача идёт по
  регламенту, а не по наитию: help(guide: "index"), дальше по одной фазе. Каждая фаза называет
  условие, при котором она закрыта, и имя следующей — так что держать список в голове не надо;
  перед переходом дальше — та же фаза с brief: true. Если help с guide отвечает available: false,
  образ собран без регламента — скажите об этом человеку, а не верстайте по наитию.
  Не начинайте верстать, не пройдя фазу 0: стенд в контейнере не видит localhost хоста, и
  выясняется это обычно уже посреди работы. Нет токена REST — figma_status с action: token сразу,
  не спрашивая: логин в .env стенда задан ровно для этого; капчу или код при входе человек проходит
  по ссылке editor.handoff.url. Файл открыт аккаунту стенда только на просмотр — копию в черновики
  стенд предложит человеку сам; откажется — ответ figma_* скажет, что дальше. Скилла layout-by-figma нет среди ваших — предложите человеку
  положить его в .claude/skills (GET /skill/layout-by-figma/SKILL.md со стенда), чтобы регламент
  подтягивался сам;`,
    en: `- "build this from the design", "here is a Figma link", "make it like the mockup" — this task
  follows the handbook rather than instinct: help(guide: "index"), then one phase at a time. Each
  phase states the condition under which it is closed and names the next one, so there is no list
  to keep in your head; before moving on, re-read the phase with brief: true. If help with guide
  answers available: false, the image was built without the handbook — tell the human instead of
  building by instinct. Do not start building before phase 0 is done: the stand runs in a container
  and cannot see the host localhost, and that is usually discovered mid-work. No REST token —
  figma_status with action: token right away, without asking: the login in the stand .env is there
  for exactly this; a captcha or a code at login is passed by the human via editor.handoff.url. A
  file shared with the stand account for viewing only — the stand offers the human a copy in drafts
  by itself; on a refusal the figma_* answer says what next. No
  layout-by-figma skill among yours — offer the human to put it into .claude/skills
  (GET /skill/layout-by-figma/SKILL.md from the stand) so the handbook loads by itself;`,
  },
  {
    groups: ['figma'],
    ru: `- «совпадает ли с макетом», «сравни вёрстку с Figma» — figma_compare: тексты сопоставляются по
  содержимому, и видно, что именно съехало, а не только процент различий; «готово ли», «можно сдавать»
  — page_ready: сам догоняет пропущенные проверки и отвечает ready с блокерами; «ховер как в макете»
  — figma_variants с sessionId; «найди в макете», «где это в UI-ките» — figma_find по тексту или имени;
  «как движется анимация в макете», «покажи по кадрам» — motion_frames: кадры плеера и числовые треки,
  с url — сверка движения страницы;`,
    en: `- "does it match the design", "compare the build with Figma" — figma_compare: texts are matched by
  content, so it shows what actually moved rather than a percentage; "is it done", "can we hand it
  over" — page_ready: it runs the skipped checks itself and answers ready with blockers; "hover as in
  the design" — figma_variants with sessionId; "find it in the design", "where is it in the UI kit" —
  figma_find by text or name;
  "how does this animation move", "show it frame by frame" — motion_frames: player frames and numeric
  tracks, with url it also compares the motion of the page;`,
  },
  {
    groups: ['layout'],
    ru: `- «выдержит ли длинный текст», «что будет, если контента больше» — layout_stress; «работает ли
  слайдер, аккордеон, кнопка», «честная ли анимация» — interaction_audit в сессии с animations: "allow";
  «проверь формы», «ошибки валидации» — form_audit; «не съезжает ли шапка при открытом меню» — browser_act
  с anchors; «проверь вёрстку после правки», «что сдвинулось от этой правки» — layout_diff: save до правки,
  compare после;`,
    en: `- "will it survive a long title", "what if there is more content" — layout_stress; "does the slider,
  the accordion, the button actually work", "is the animation honest" — interaction_audit in a session
  with animations: "allow"; "check the forms", "validation errors" — form_audit; "does the header shift
  when the menu opens" — browser_act with anchors; "check the layout after the edit", "what did this edit
  move" — layout_diff: save before the edit, compare after;`,
  },
  {
    groups: ['media'],
    ru: `- «оптимизируй картинки», «сделай webp и srcset», «ужми фото» — image_convert; «поставь заглушку»,
  «нужна картинка 600×400» — image_placeholder. Стенд не видит файлов проекта: свой файл отдают
  загрузкой curl -F file=@путь на /upload, результат забирают по url через curl -o;`,
    en: `- "optimize the images", "make webp and srcset", "compress the photo" — image_convert; "put in a
  placeholder", "need a 600×400 image" — image_placeholder. The stand cannot see project files: hand
  a local file over with curl -F file=@path to /upload, fetch results by url with curl -o;`,
  },
  {
    groups: ['observe'],
    ru: `- «сохрани страницу», «работай по копии, не дёргай сайт» — page_save; «найди на странице», «где
  кнопка с этим текстом» — page_find; «где это правило в CSS», «в каком файле класс» — page_find с
  in: "sources";`,
    en: `- "save the page", "work off a local copy, stop hitting the site" — page_save; "find it on the
  page", "where is the button with this text" — page_find; "where is this CSS rule", "which file has
  the class" — page_find with in: "sources";`,
  },
  {
    groups: ['session'],
    ru: `- нужен доступ за логином — browser_storage: сохранить состояние и подставлять его по имени;
  «повтори сценарий», «прогони как тест» — browser_act со steps и шагами expect: save: имя сохраняет
  сценарий, scenario: имя прогоняет снова и отвечает passed.`,
    en: `- something is behind a login — browser_storage: save the state, then pass it by name; "replay the
  scenario", "run it as a test" — browser_act with steps and expect steps: save: name stores the
  scenario, scenario: name replays it and answers passed.`,
  },
];

/** Совет про дешёвый первый шаг имеет смысл только там, где page_snapshot поднят. */
const SNAPSHOT = {
  groups: ['observe'],
  ru: `Разбор дешевле начинать с page_snapshot: текстовый слепок страницы с готовыми селекторами
обходится на порядок дешевле скриншота. Скриншот нужен, когда вопрос именно про внешний вид.`,
  en: `Prefer page_snapshot to start with: a text outline of the page with ready-to-use selectors costs
an order of magnitude less than a screenshot. Take a screenshot when the question is about looks.`,
};

/** Про устройство стенда, а не про инструменты: верно при любой выборке. */
const TAIL = {
  ru: `Описания инструментов намеренно короткие: в них симптом и отличие от соседа. Оговорки про
поддержку движками, нюансы параметров, действующие потолки на объём ответов и порядок разбора
типовой задачи лежат в help — help без аргументов перечисляет темы и разделы, help с tool: имя
даёт оговорки конкретного инструмента, help с guide: имя — раздел регламента вёрстки по макету.

Куда обращаться. Стенд живёт в контейнере, и localhost внутри него указывает на сам стенд, а не
на машину пользователя. Локальный проект — по имени его контейнера в общей docker-сети
(http://nginx_myapp/), приложение на хосте — http://host.docker.internal:5173, боевой сайт — по
обычному адресу.

Артефакты возвращаются двумя ссылками. url открывают в своём браузере, internalUrl — адрес того
же файла изнутри контейнера: снаружи и изнутри они разные.`,
  en: `Tool descriptions are deliberately short: they carry the symptom and the difference from a
neighbouring tool. Engine support caveats, parameter details, the response size caps in force and
the order of working through a typical task live in help — help with no arguments lists the topics
and the sections, help with tool: name gives the caveats of one tool, help with guide: name returns
a section of the design-to-markup handbook.

Addressing targets. The stand runs inside a container, so localhost there points at the stand
itself, not at the user's machine. A local project is reachable by its container name on the
shared docker network (http://nginx_myapp/), an app on the host as http://host.docker.internal:5173,
a production site by its normal address.

Artifacts come back with two links. Open url in your own browser; internalUrl is the same file as
seen from inside the container — the address differs inside and outside.`,
};

/**
 * Зачем нужен internalUrl на практике — это про browser_goto, поэтому говорится только там, где
 * группа session поднята. На /mcp/seo совет подставить адрес в browser_goto вёл бы в пустоту.
 */
const INTERNAL_URL = {
  groups: ['session'],
  ru: `internalUrl подставляют в browser_goto, когда стенду надо открыть собственный отчёт или
сохранённую копию.`,
  en: `Pass internalUrl to browser_goto when the stand needs to open its own report or a saved copy.`,
};

/**
 * Рамка подключения под активную выборку.
 *
 * @param {Set<string>|null} active — поднятые группы; null означает «все».
 */
export function buildInstructions(active) {
  const on = (entry) => !active || entry.groups.some((group) => active.has(group));

  const parts = [t(LEAD)];
  if (active) parts.push(t(scope(active)));

  const hints = HINTS.filter(on).map((hint) => t(hint));
  /* Выборка, в которой не нашлось ни одного симптома, рамку всё равно получает: преамбула и
     хвост объясняют, куда попал агент и как адресовать цели. Заголовок при этом опускается
     вместе со списком — над пустотой он только сбивает. */
  if (hints.length) parts.push(`${t(HEADING)}\n\n${hints.join('\n')}`);

  if (on(SNAPSHOT)) parts.push(t(SNAPSHOT));
  parts.push(t(TAIL));
  if (on(INTERNAL_URL)) parts.push(t(INTERNAL_URL));

  return parts.join('\n\n');
}

/** Полная рамка. Остаётся ради тех, кому нужен текст целиком: генератор документации, тесты. */
export const INSTRUCTIONS = buildInstructions(null);
