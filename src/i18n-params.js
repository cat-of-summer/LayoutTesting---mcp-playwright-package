/**
 * Переводы описаний параметров.
 *
 * Здесь словарь, а не перевод по месту — в отличие от заголовков и описаний инструментов.
 * Причина в повторах: «Убрать с кадра: cookie-баннеры, чаты, всплывашки» встречается в пяти
 * инструментах, и при переводе по месту пять копий разъедутся на первой же правке, причём
 * молча. Уникальных строк тут сто с лишним, сверять их потом построчно никто не станет.
 *
 * Ключ — русский текст как он написан в коде. Выглядит непривычно, зато на месте вызова видно
 * ровно то, что там и было: d('Движок браузера') читается без похода в словарь.
 *
 * Недостающий перевод не молчит, а всплывает тестом i18n-coverage: пропущенная строка означает
 * английское описание с русским текстом внутри, и заметить это иначе нельзя.
 */
import { LANG } from './i18n.js';

const EN = {
  'opacity: 0 (reveal) — как в конечном состоянии': 'opacity: 0 (reveal) — as in the final state',
  'Для placed: применить transform узла к файлу': 'For placed: apply the node transform to the file',
  'Узел: ссылка figma.com или ключ:id. Без него нужен url': 'A node: a figma.com link or key:id. Without it url is required',
  'Без figma: сколько мс снимать. По умолчанию 1500': 'Without figma: how many ms to capture. Default 1500',
  'Без figma: ширина окна, px. По умолчанию 1440': 'Without figma: window width, px. Default 1440',
  'Списать ложные срабатывания: selector блока и reason; в ответе останется ignored': 'Waive false positives: a block selector and a reason; the answer keeps ignored',
  'Конечное состояние, если у узла несколько переходов': 'The end state when the node has several transitions',
  'Кадров в секунду. По умолчанию 12': 'Frames per second. Default 12',
  'Сколько переходов цепочки снять подряд. По умолчанию 1': 'How many transitions of the chain to capture in a row. Default 1',
  'false — только числовые треки, без плеера': 'false: numeric tracks only, without the player',
  'Страница для сверки движения': 'The page to compare the motion against',
  'Блок на странице, которому соответствует узел': 'The block on the page that matches the node',
  'Что запускает анимацию на странице. По умолчанию click': 'What starts the animation on the page. Default click',
  'Элемент, на котором срабатывает trigger': 'The element the trigger fires on',
  'Вложить контакт-лист первого шага в ответ': 'Embed the contact sheet of the first step in the answer',
  'Дойти до каждого контрола после анимаций и проверить, что сверху: перекрытые кнопки, блоки поверх шапки, ряд кнопок, центровка текста':
    'Go to every control after animations and check what lies on top: covered buttons, blocks over the header, a button row, text centering',
  'Полный ответ в артефакт, в контекст только счётчики и адрес файла': 'The full answer goes to an artifact, the context gets only counters and the file address',
  'Только расхождения, без ссылок на картинки и пояснений: дешёвая сверка каждой секции. Без mode значит semantic':
    'Only the differences, with no image links or explanations: a cheap check of every section. Without mode it means semantic',
  'Полный ответ в артефакт, в контекст только счётчики, blocking и адрес файла': 'The full answer goes to an artifact, the context gets only counters, blocking and the file address',
  'Категория: controlsCovered, overPinned, page_logs или категория layout_audit': 'Category: controlsCovered, overPinned, page_logs or a layout_audit category',
  'Конкретный селектор из находки; для page_logs — её kind': 'The exact selector from the finding; for page_logs, its kind',
  'Почему это не дефект именно на этом элементе': 'Why this is not a defect on this particular element',
  'Поштучное списание сигналов: категорию целиком списать нельзя': 'Waive signals one by one: a whole category cannot be waived',
  'Текст микро-ТЗ страницы: каждый незакрытый пункт "- [ ]" становится блокером': 'The text of the page micro-spec: every open "- [ ]" item becomes a blocker',
  'Полный ответ в артефакт, в контекст только счётчики и адреса файлов': 'The full answer goes to an artifact, the context gets only counters and file addresses',
  'Снять столько кадров viewport (до 12) сразу после commit, шаг 200 мс: стартовая анимация': 'Capture that many viewport frames (up to 12) right after commit, 200 ms apart: the intro animation',
  'Прогнать по этим ширинам окна сводкой; окно вернётся к исходному': 'Run across these window widths as a summary; the window is restored afterwards',
  'Регулярные выражения по тексту сообщений — соглашения проекта; отфильтрованное считается отдельно в ignored': 'Regular expressions over message texts — project conventions; what is filtered is counted separately in ignored',
  'Ссылка без node-id: кадры одной страницы по имени или id': 'A link without a node-id: the frames of one page by name or id',
  'С page: с какого кадра продолжить': 'With page: which frame to continue from',
  'Попиксельно по каждой секции кадра с поправкой на сдвиг её текстов': 'Pixel by pixel per section of the frame, corrected by the shift of its texts',
  'С guide: только чек-лист и гейт фазы': 'With guide: only the checklist and the gate of the phase',
  'auto (по умолчанию) определяет по расширению': 'auto (default) decides by file extension',
  'auto (по умолчанию) поднимает браузер только для страниц, пустых без JS':
    'auto (default) starts a browser only for pages that look empty without JS',
  'block — не давать Service Worker подменять ответы своим кэшем':
    'block — stop the Service Worker from serving its own cache instead of the server',
  'CSS-селектор': 'CSS selector',
  'DPR: 1, 2, 3': 'Device pixel ratio: 1, 2, 3',
  'Glob (**/analytics/**) или регулярное выражение в виде /…/flags':
    'A glob (**/analytics/**) or a regular expression written as /…/flags',
  'HTTP basic auth «пользователь:пароль»': 'HTTP basic auth as "user:password"',
  'HTTP basic auth в виде "пользователь:пароль"': 'HTTP basic auth as "user:password"',
  'HTTP basic auth: "пользователь:пароль" — не в URL, иначе он лезет во все ответы': 'HTTP basic auth: "user:password" — not in the URL, or it leaks into every response',
  'strip (по умолчанию) вырезает скрипты: на копии аналитика стучит в сеть, а роутер SPA подменяет страницу. JSON-LD остаётся в любом случае':
    'strip (default) removes scripts: on a local copy analytics would call home and an SPA router would replace the page. JSON-LD is kept either way',
  'true — только те, что пришлось открывать в браузере': 'true — only pages that had to be opened in a browser',
  'true (по умолчанию) — только тот же хост; false пускает на поддомены':
    'true (default) — same host only; false also allows subdomains',
  'block — оборвать, fulfill — отдать body, file — отдать файл стенда, redirect — увести все совпадения на один url, rewrite — заменить кусок адреса, сохранив путь':
    'block — abort, fulfill — return a body, file — serve a file from the stand, redirect — send every match to one url, rewrite — replace part of the address while keeping the path',
  'Для rewrite: что заменить в адресе. Подстрока или регулярное выражение в виде /…/flags. Например /^https?:\\/\\/site\\.ru/':
    'For rewrite: what to replace in the address. A substring or a regular expression written as /…/flags, e.g. /^https?:\\/\\/site\\.ru/',
  'Оставить в кадре только эти элементы, остальных соседей убрать из потока (display: none). Так снимают пару соседних блоков без остальных — например, чтобы показать наложение':
    'Keep only these elements in frame and take the remaining siblings out of flow (display: none). This is how a pair of adjacent blocks is captured without the rest — to show an overlap, for instance',
  'Абзац-введение под заголовком': 'An intro paragraph under the title',
  'Адрес, относительно которого разрешать ссылки в html или file. Без него относительные адреса и саморефренс canonical не посчитать':
    'The address to resolve links against for html or file input. Without it relative URLs and canonical self-reference cannot be computed',
  'Блок, который снимаем': 'The block being captured',
  'Варианты по порядку появления в документе': 'Variants in the order they appear in the document',
  'Вложить уменьшенную картинку в ответ': 'Attach a downscaled image to the answer',
  'Все совпадения селектора, а не только первое': 'All matches of the selector, not just the first one',
  'Глубина от стартовой страницы. По умолчанию 5': 'Depth from the starting page. Default 5',
  'Движок браузера': 'Browser engine',
  'Для rewrite: чем заменить. В регулярном выражении работают $1, $2':
    'For rewrite: the replacement. $1, $2 work with a regular expression',
  'Для какого агента показывать правила': 'Which user agent to show the rules for',
  'Допуск по размеру в пикселях, по умолчанию 2': 'Size tolerance in pixels, default 2',
  'Допустимое расхождение в процентах пикселей': 'Allowed difference as a percentage of pixels',
  'Заголовки ко всем запросам': 'Headers added to every request',
  'Заголовок карточки': 'Card title',
  'Заморозить Date и Math.random': 'Freeze Date and Math.random',
  'Значение для set. Для cookies — JSON: объект или массив куки':
    'Value for set. For cookies — JSON: a cookie object or an array of them',
  'Имя каталога в архиве. По умолчанию берётся из хоста': 'Directory name in the archive. Taken from the host by default',
  'Имя обхода. По умолчанию из хоста': 'Crawl name. Taken from the host by default',
  'Имя прогона; используется в именах файлов и эталонов': 'Run name; used in file and baseline names',
  'Имя сохранённого логина из browser_storage — для закрытых разделов':
    'Name of a login saved with browser_storage — for sections behind auth',
  'Состояние из browser_storage: сессия откроется залогиненной': 'A state from browser_storage: the session opens logged in',
  'Имя эталона': 'Baseline name',
  'Интересующие свойства, например ["z-index","position"]. Без них показываются только конфликты':
    'Properties of interest, e.g. ["z-index","position"]. Without them only conflicts are shown',
  'Искать подстроку в видимом тексте сохранённых страниц': 'Search for a substring in the visible text of stored pages',
  'Какие CSS-свойства сверять': 'Which CSS properties to compare',
  'Какие поля вернуть. Без них возвращаются все': 'Which fields to return. All of them by default',
  'Какой атрибут снять с найденных узлов': 'Which attribute to read off the matched nodes',
  'Качество jpeg и webp, 1–100 (по умолчанию 80)': 'Quality for jpeg and webp, 1–100 (default 80)',
  'Ключ для set в local и session; имя файла для export и import; для get со scope: cookies — имя куки':
    'Key for set in local and session; file name for export and import; for get with scope: cookies — the cookie name',
  'Код ответа, например 404': 'Response status code, e.g. 404',
  'Куда увести запрос при redirect': 'Where to send the request for redirect',
  'Любой адрес сайта — robots.txt и sitemap.xml берутся от его корня':
    'Any address on the site — robots.txt and sitemap.xml are taken from its root',
  'Масштаб страницы в процентах: 200 сжимает viewport вдвое':
    'Page zoom in percent: 200 halves the viewport',
  'Масштаб только шрифта в процентах (WCAG 1.4.4)': 'Text-only zoom in percent (WCAG 1.4.4)',
  'Метка патча: повторное добавление с тем же id заменяет прежний':
    'Patch label: adding again with the same id replaces the previous one',
  'Минимальный размер тач-таргета, px (по умолчанию 24)': 'Minimum tap target size in px (default 24)',
  'Например http://node_myapp:6006': 'For example http://node_myapp:6006',
  'Например wcag2aa, wcag21aa, best-practice': 'For example wcag2aa, wcag21aa, best-practice',
  'Не больше стольких слов — так ищут тонкий контент': 'No more than this many words — that is how thin content is found',
  'Не нужен только для action: list': 'Not required only for action: list',
  'Образец — обычно макет': 'The reference side — usually the mockup',
  'Обход, по которому строить отчёт. Список — crawl с action: list':
    'The crawl to build the report from. List them with crawl, action: list',
  'Оставить в кадре только эти элементы (display: none остальным соседям)':
    'Keep only these elements in frame (display: none for the remaining siblings)',
  'Оставить в кадре только это — например блок и его соседа, чтобы показать наложение':
    'Keep only this in frame — for example a block and its neighbour, to show an overlap',
  'Адрес: без sessionId — своя одноразовая сессия, с sessionId — переход в ней': 'An address: without sessionId a throwaway session of its own, with sessionId a navigation in it',
  'Адрес: без sessionId — своя одноразовая сессия, с sessionId — переход в ней, затем сохранение': 'An address: without sessionId a throwaway session of its own, with sessionId a navigation in it, then the save',
  'Откуда начинать. Нужен для start': 'Where to start. Required for start',
  'Пауза между запросами. По умолчанию 500': 'Pause between requests. Default 500',
  'Перезаписать эталон текущим снимком': 'Overwrite the baseline with the current shot',
  'По умолчанию 50': 'Default 50',
  'По умолчанию 500': 'Default 500',
  'По умолчанию add': 'Default add',
  'По умолчанию all': 'Default all',
  'По умолчанию desktop': 'Default desktop',
  'По умолчанию get': 'Default get',
  'По умолчанию png': 'Default png',
  'По умолчанию start': 'Default start',
  'По умолчанию true. Отключать только для своих стендов — факт отключения попадёт в отчёт':
    'Default true. Turn it off only for your own environments — the fact that it was off goes into the report',
  'Подключить таблицу стилей по URL': 'Attach a stylesheet by URL',
  'Имя → IP: {"www.site.local": "172.20.0.5"}, стенды за vhost. Только chromium': 'Name → IP: {"www.site.local": "172.20.0.5"}, environments behind a vhost. Chromium only',
  'Подписи вида «Расположение: Горизонтальное»': 'Captions such as "Layout: horizontal"',
  'Подробности только по этим категориям. Счётчики по всем возвращаются всегда':
    'Details for these categories only. Counters for all of them are always returned',
  'Порог тонкого содержимого в словах, по умолчанию 200': 'Thin content threshold in words, default 200',
  'Проверить эти адреса на запрет в robots.txt': 'Check these addresses against robots.txt',
  'Проверяемая страница': 'The page under test',
  'Проверять ли одиночными запросами адреса вне обхода: canonical и hreflang наружу. По умолчанию да':
    'Whether to verify addresses outside the crawl with one-off requests: canonical and hreflang pointing away. Default yes',
  'Псевдолокализация: диакритика и +40% длины строк': 'Pseudo-localization: diacritics and +40% string length',
  'overlay — полосы прокрутки как на телефоне; auto — так в окне уже 768px': 'overlay — scrollbars as on a phone; auto — so in a window under 768px',
  'Пути относительно рабочего каталога, глоб поддерживается':
    'Paths relative to the working directory; globs are supported',
  'Путь относительно каталога артефактов': 'Path relative to the artifacts directory',
  'Путь относительно рабочего каталога стенда': 'Path relative to the stand working directory',
  'Разбирать псевдоэлемент, а не сам элемент': 'Inspect the pseudo-element instead of the element itself',
  'Развернуть страницу справа налево': 'Flip the page to right-to-left',
  'Разобрать переданную разметку без браузера': 'Parse the markup passed inline, without a browser',
  'Разобрать сохранённый файл: путь относительно рабочего каталога стенда':
    'Parse a saved file: a path relative to the stand working directory',
  'Разобрать страницу открытой сессии — как она выглядит сейчас, после логина и раскрытых меню':
    'Parse the page of an open session as it looks right now, after a login and with menus expanded',
  'Регулярное выражение по id и заголовку истории': 'A regular expression over story id and title',
  'Регулярное выражение: брать только совпавшие адреса': 'Regular expression: take only matching addresses',
  'Регулярное выражение: пропускать совпавшие адреса': 'Regular expression: skip matching addresses',
  'Режим высокой контрастности Windows': 'Windows high contrast mode',
  'Сверить карту сайта с готовым обходом': 'Reconcile the sitemap against a finished crawl',
  'Сгруппировать и показать только группы больше одной страницы — то есть дубли':
    'Group and show only groups larger than one page — that is, duplicates',
  'Селекторы нестабильных зон — закрашиваются': 'Selectors of unstable areas — they get painted over',
  'Сколько комбинаций гнать параллельно (по умолчанию 2)': 'How many combinations to run in parallel (default 2)',
  'Сколько примеров показывать в каждой категории (по умолчанию 50)':
    'How many examples to show per category (default 50)',
  'Сколько страниц показать подробно. По умолчанию 50': 'How many pages to show in detail. Default 50',
  'Скрипт, выполняется при добавлении и после каждой навигации':
    'A script, executed on add and after every navigation',
  'Смотреть псевдоэлемент, а не сам элемент': 'Look at the pseudo-element instead of the element itself',
  'Снять только этот элемент': 'Capture only this element',
  'Сохранить страницу в локальное зеркало сразу после перехода — дальше её можно разбирать, не трогая чужой сервер':
    'Save the page into the local mirror right after navigating — after that it can be examined without touching the remote server',
  'Сохранить текущую страницу сессии': 'Save the current page of the session',
  'Сохранять ли сырой ответ сервера отдельным файлом. По умолчанию да':
    'Whether to keep the raw server response as a separate file. Default yes',
  'Сравнивать каждую историю с эталоном': 'Compare every story against a baseline',
  'Сравнивать только этот блок': 'Compare only this block',
  'Страница, с которой снимать': 'The page to capture from',
  'Страницы, где этих полей нет': 'Pages where these fields are missing',
  'Таймаут навигации, мс': 'Navigation timeout, ms',
  'Текст CSS': 'CSS text',
  'Только записи после последнего перехода. По умолчанию true':
    'Only entries after the last navigation. Default true',
  'Имя сохранённого профиля условий: остальные условия берутся из него. Список — в stand_info':
    'Name of a saved condition profile: the remaining conditions are taken from it. See stand_info for the list',
  'По умолчанию list': 'Default list',
  'Какой эталон удалить — для delete': 'Which baseline to delete — for delete',
  'Для prune: старше скольких дней удалять. По умолчанию 90':
    'For prune: delete baselines older than this many days. Default 90',
  'delete и prune по умолчанию только показывают, что будет удалено. apply: true выполняет':
    'delete and prune only show what would be removed; apply: true actually removes it',
  'Тема. Без аргументов — список тем': 'Topic. With no arguments, lists the topics',
  'Имя инструмента: оговорки и нюансы именно его':
    'Tool name: the caveats and details specific to it',
  'Сессия, с которой снимаются условия — нужен для save':
    'The session whose conditions are captured — required for save',
  'Имя профиля — нужно для save и remove': 'Profile name — required for save and remove',
  'Записать профиль на диск, чтобы он пережил перезапуск стенда. По умолчанию профиль живёт в памяти процесса':
    'Write the profile to disk so it survives a stand restart. By default a profile lives in process memory only',
  'Сколько записей каждого вида показать; берутся последние. По умолчанию 100':
    'How many entries of each kind to return; the most recent ones. Default 100',
  'С какого символа читать текст, если файл не поместился целиком':
    'Character offset to read the text from, when the file did not fit in one response',
  'С какого символа читать, если файл не поместился целиком':
    'Character offset to read from, when the file did not fit in one response',
  'Пропустить столько страниц с попаданиями — чтобы дойти до тех, что дальше первой выдачи':
    'Skip this many matching pages, to reach the ones beyond the first batch',
  'Только ссылки, кнопки и поля': 'Links, buttons and form fields only',
  'Требуемый контраст обычного текста (по умолчанию 4.5)': 'Required contrast for normal text (default 4.5)',
  'Троттлинг (только chromium): network 3g|slow-3g|4g, cpu — множитель замедления':
    'Throttling (chromium only): network 3g|slow-3g|4g, cpu is a slowdown multiplier',
  'Тянуть ли CSS, картинки и шрифты. По умолчанию да': 'Whether to fetch CSS, images and fonts. Default yes',
  'Тянуть ли ресурсы для зеркала. По умолчанию да': 'Whether to fetch resources for the mirror. Default yes',
  'Убрать с кадра: cookie-баннеры, чаты, всплывашки': 'Remove from frame: cookie banners, chat widgets, popups',
  'Убрать с кадра: cookie-баннеры, чаты, всплывашки. Ставит visibility: hidden, layout не едет':
    'Remove from frame: cookie banners, chat widgets, popups. Uses visibility: hidden, so layout does not shift',
  'Уменьшить до этой ширины — для вставки в документы': 'Downscale to this width — for embedding into documents',
  'Формат вшитых картинок, по умолчанию webp': 'Format of the embedded images, default webp',
  'Чего ждать при переходе. Для тяжёлых боевых сайтов — domcontentloaded':
    'What to wait for on navigation. For heavy production sites use domcontentloaded',
  'Что проверяем — обычно собранная страница': 'The side under test — usually the built page',
  'Что считаем образцом — обычно макет': 'What counts as the reference — usually the mockup',
  'Ширина вшитых картинок, по умолчанию 1000': 'Width of the embedded images, default 1000',
  'Ширины: имена пресетов или WxH. По умолчанию ["desktop","mobile"]':
    'Widths: preset names or WxH. Default ["desktop","mobile"]',
  'allow не глушит движение: переходы и анимации остаются живыми':
    'allow leaves the motion alone: transitions and animations keep running',
  'Свой User-Agent: часть сайтов отдаёт headless 403': 'Own User-Agent: some sites answer headless with 403',
  'Касания: pointer: coarse, touch-события, tap': 'Touch: pointer: coarse, touch events, tap',
  'Устройство Playwright целиком: "iPhone 13" — размер, DPR, UA, касания':
    'A whole Playwright device: "iPhone 13" — size, DPR, UA, touch',
  'Копию — в папку выгрузки стенда на хосте (EXPORTS_DIR), не в проект: путь от неё или абсолютный внутри неё; в проект файл переносят отдельной командой':
    'A copy into the stand export folder on the host (EXPORTS_DIR), not into the project: a path relative to it or an absolute one inside it; the file is moved into the project by a separate command',
  'Не нужен при steps': 'Not needed with steps',
  'Не нужен для scroll, dialog, клавиш и действий по координатам':
    'Not required for scroll, dialog, keys and actions by coordinates',
  'Текст для fill и type, клавиша для press, down и up, значение для select, accept | dismiss | текст ответа для dialog, download для wait — дождаться скачивания':
    'Text for fill and type, key for press, down and up, option value for select, accept | dismiss | reply text for dialog, download for wait — wait for a download',
  'Для wait: ждать, пока выражение на странице не станет истинным — вместо паузы наугад':
    'For wait: wait until the expression on the page becomes truthy — instead of a guessed pause',
  'Файл или узел: роль аккаунта на файле, годится ли для него редактор, копия в черновиках':
    'A file or a node: the account role on the file, whether the editor works for it, a copy in drafts',
  'Файл открыт только на просмотр: сделать копию в черновики этой команды аккаунта стенда и снимать с неё. Команду называет человек, стенд её запоминает; пустая строка — запомненная или единственная команда, иначе список команд':
    "The file is view-only: make a copy in the drafts of this team of the stand account and pull from it. The human names the team, the stand remembers it; an empty string takes the remembered or the only team, otherwise lists the teams",
  'ui — значения с панели свойств интерфейса Figma, когда файл открыт только на просмотр: медленно, около минуты на файл; auto сам в него не уходит':
    'ui — values from the properties panel of the Figma interface, when the file is view-only: slow, about a minute per file; auto never switches to it by itself',
  'С figma: открыть файл в редакторе и дождаться Plugin API — надёжный ответ, годится ли канал, ценой до минуты-трёх':
    'With figma: open the file in the editor and wait for the Plugin API — a reliable answer whether the channel works, at the cost of up to one to three minutes',
  'ui — кнопкой Export интерфейса Figma (render, svg), медленно; auto сам в него не уходит':
    'ui — via the Export button of the Figma interface (render, svg), slow; auto never switches to it by itself',
  'Готовый PNG кадра вместо рендера Figma: lt://artifacts/… или http(s). Без снимка узла — только mode: "pixel" по кадру целиком':
    'A ready PNG of the frame instead of a Figma render: lt://artifacts/… or http(s). Without a node snapshot — only mode: "pixel" over the whole frame',
  'Для upload: http(s), lt://artifacts/… или путь в каталоге стенда':
    'For upload: http(s), lt://artifacts/… or a path in the stand directory',
  'К открытой вкладке этого сайта вместо своей':
    'Attach to an open tab of this site instead of your own',
  'Точка для click, tap, drag: от угла элемента при selector, иначе страницы. Для scroll — смещение':
    'The point for click, tap, drag: from the element corner with selector, else from the page. For scroll — the offset',
  'То же по вертикали': 'The same, vertically',
  'Для drag: куда отпустить, в той же системе, что x и y': 'For drag: where to release, in the same frame as x and y',
  'мс: press — держать клавишу, wait без selector — пауза, drag — длительность жеста (300)':
    'ms: press — hold the key, wait without selector — a pause, drag — gesture length (300)',
  'Сколько ждать элемент, мс. По умолчанию 30000': 'How long to wait for the element, ms. Default 30000',
  'Кликнуть, не дожидаясь кликабельности: элемент под pointer-events: none иначе ждёт весь таймаут':
    'Click without waiting for the element to be actionable: under pointer-events: none it otherwise waits out the whole timeout',
  'По умолчанию add. requests — что записали правила с record':
    'Default add. requests returns what the rules with record captured',
  'Записывать совпавшие запросы: метод, адрес, заголовки и тело. У multipart — состав полей и имена файлов':
    'Capture matching requests: method, address, headers and body. For multipart — the field list and file names',
  'Для requests: показать записи только этого правила': 'For requests: show the entries of this rule only',
  'Для requests: сколько последних записей показать. По умолчанию 20':
    'For requests: how many of the most recent entries to show. Default 20',
  'Разово, на этот переход: allow не глушит движение на странице':
    'One-off, for this navigation only: allow leaves the page motion alone',
  'Разбирать только эти блоки: шапка и подвал иначе шумят':
    'Inspect only these blocks: the header and the footer are noise otherwise',
  'Не разбирать эти блоки': 'Skip these blocks',
  'Страница целиком, а не видимая область. По умолчанию true, в живой сессии false':
    'The whole page rather than the visible area. Default true, false in a live session',
  'Снять прямоугольник страницы в CSS-пикселях — когда подходящего элемента для selector нет':
    'Capture a rectangle of the page in CSS pixels — when there is no element a selector could target',

  // figma
  'Ссылки figma.com или записи ключ:id. Узлы одного файла уходят одним запросом':
    'figma.com links or key:id entries. Nodes of one file go out in a single request',
  'Заново спросить Figma, а не взять проверку из кэша на 10 минут':
    'Ask Figma again instead of using the check cached for 10 minutes',
  'Раздел регламента вёрстки по макету': 'A section of the design-to-markup handbook',
  'Что прокликать. Без них стенд выбирает сам: ARIA-состояния, переходы и обработчики':
    'What to click through. Without them the stand picks targets itself: ARIA states, transitions and handlers',
  'Какие действия пробовать. По умолчанию click': 'Which actions to try. Default click',
  'Сколько элементов обойти. По умолчанию 30': 'How many elements to walk. Default 30',
  'Сколько ждать, пока движение уляжется, мс. По умолчанию 1200':
    'How long to wait for the motion to settle, ms. Default 1200',
  'Показать и то, чего валидатор не знает: современный CSS и новые атрибуты платформы':
    'Show what the validator does not know about as well: modern CSS and new platform attributes',
  'Сверить версию файла с Figma, даже если снимок свежий': 'Check the file version with Figma even if the snapshot is fresh',
  'Узел: ссылка figma.com или запись ключ:id': 'A node: a figma.com link or a key:id entry',
  'outline (по умолчанию) — дерево слоёв с раскладкой, краской и текстами; css — стили узлов; text — тексты целиком':
    'outline (default) — the layer tree with layout, paint and texts; css — node styles; text — full texts',
  'Глубина обхода. По умолчанию 6 для outline и 2 для css': 'Traversal depth. Default 6 for outline and 2 for css',
  'Что вернуть. По умолчанию все четыре': 'What to return. All four by default',
  'Глубина дерева outline. По умолчанию 6; стили всегда на два уровня':
    'Depth of the outline tree. Default 6; styles always go two levels deep',
  'Показывать скрытые слои': 'Include hidden layers',
  'По умолчанию 200 строк outline, 60 узлов css или 100 текстов': 'Default 200 outline lines, 60 css nodes or 100 texts',
  'С какой записи продолжить: значение из подсказки note': 'Where to continue: the value from the note hint',
  'render (по умолчанию); image — то же, что placed':
    'render (default); image — same as placed',
  'Масштаб 0.5–4. Для render по умолчанию подбирается под читаемую ширину около 1000px, для placed — 1 и 2':
    'Scale 0.5–4. For render it defaults to a readable width of about 1000px, for placed to 1 and 2',
  'Для render: вырезать прямоугольник в координатах узла': 'For render: cut out a rectangle in node coordinates',
  'Вложить картинку в ответ. По умолчанию только ссылки': 'Embed the image in the response. Links only by default',
  'check (по умолчанию) — проверить; login — войти в редактор заново или дозавершить вход кодом; logout — забыть сохранённый вход; token — выпустить токен REST через настройки аккаунта; разрешено заранее, человека не спрашивать':
    'check (default) — inspect; login — log into the editor again or finish a login with a code; logout — forget the saved login; token — issue a REST token through the account settings; allowed in advance, do not ask the human',
  'subtree (по умолчанию) — комментарии на узле и на его потомках, со ссылкой на элемент; file — все комментарии файла':
    'subtree (default) — comments on the node and on its descendants, with a link to the element; file — all comments of the file',
  'Файл или узел: ссылка figma.com или запись ключ:id': 'A file or a node: a figma.com link or a key:id entry',
  'Начало: 2026-09-20, 2026-09-20T15:30:00Z или last — с прошлой отметки. По умолчанию семь дней назад':
    'Start: 2026-09-20, 2026-09-20T15:30:00Z or last — since the last mark. Seven days ago by default',
  'Поставить отметку на текущем состоянии':
    'Put a mark on the current state',
  'Имя отметки — имя проекта':
    'Name of the mark — the project name',
  'Конец периода в том же виде. По умолчанию сейчас': 'End of the period in the same form. Now by default',
  'Сравнить узел на начало и конец периода; без отметки — до двух запросов tier 1':
    'Compare the node at the start and the end of the period; without a mark — up to two tier 1 requests',
  'Код двухфакторной аутентификации, если Figma его запросила': 'A two-factor authentication code, if Figma asked for one',
  'auto (по умолчанию) — редактор, если в него есть вход, иначе REST; rest и editor — только этот канал':
    'auto (default) — the editor if the stand can log into it, otherwise REST; rest and editor — that channel only',
  'Добавить CSS, который считает сама Figma. Только канал редактора, около 13 мс на узел':
    'Add the CSS computed by Figma itself. Editor channel only, about 13 ms per node',
  'Проект для сверки: url страницы — стенд сам заберёт её CSS, либо текст CSS или SCSS':
    'A project to compare against: a page url — the stand collects its CSS itself — or CSS or SCSS text',
  'Глубина дерева. По умолчанию 10': 'Tree depth. Default 10',
  'Сколько строк или записей показать': 'How many lines or entries to show',
  'Значение становится токеном с этого числа использований. По умолчанию 2':
    'A value becomes a token from this many uses. Default 2',
  'Кадры одного экрана разной ширины: десктоп, планшет, мобильная; или адрес страницы из карты':
    'Frames of one screen at different widths: desktop, tablet, mobile; or a page address from the map',
  'Показывать и закрытые треды. По умолчанию только открытые':
    'Include resolved threads too. Open ones only by default',
  'Спросить Figma заново, а не взять список из кэша на 5 минут':
    'Ask Figma again instead of taking the list from the 5-minute cache',

  // layout_stress
  'Какие сценарии гонять. По умолчанию все: text, lists, images, widths':
    'Which scenarios to run. All by default: text, lists, images, widths',
  'Что подменять. Без них стенд выбирает сам: тексты, списки и картинки страницы':
    'What to replace. Without them the stand picks on its own: texts, lists and images of the page',
  'Во сколько раз удлинять текст. По умолчанию 3': 'How many times longer to make the text. Default 3',
  'До скольких элементов раздувать список. По умолчанию 12': 'How many items to grow a list to. Default 12',
  'Ширины для прогона. По умолчанию от 320 до 1440': 'Widths to run through. From 320 to 1440 by default',
  'Сколько находок показывать на сценарий. По умолчанию 20': 'How many findings to show per scenario. Default 20',
  'Не считать изменения внутри этих элементов: фоновая анимация, слайдер-автоплей. canvas и video не считаются всегда':
    'Ignore changes inside these elements: background animation, an autoplay slider. canvas and video are always ignored',

  // figma_compare
  'Сессия с открытой страницей: сравнение идёт по ней': 'A session with the page open: the comparison runs against it',
  'Адрес страницы: без sessionId стенд откроет её сам шириной кадра, с sessionId перейдёт на неё в сессии':
    'A page address: without sessionId the stand opens it itself at the frame width, with sessionId it navigates the session there',
  'Блок на странице, которому соответствует кадр макета': 'The block on the page the design frame corresponds to',
  'both (по умолчанию) — и смысловое, и попиксельное; semantic — только смысловое; pixel — только попиксельное; typeface — начертание текстового узла против элемента: рядом, наложением и в числах':
    'both (default) — semantic and pixel; semantic — semantic only; pixel — pixel only; typeface — the typeface of a text node against an element: side by side, overlaid and in numbers',
  'Допуск смещения в пикселях. По умолчанию 2': 'Offset tolerance in pixels. Default 2',
  'Не закрывать по простою; забытая на 2 ч закроется сама': 'Do not close when idle; one forgotten for 2 h closes itself',
  'Что должно остаться на месте: сдвиг — в anchors.moved': 'What must stay in place: shifts go to anchors.moved',
  'Ждать затихания якорей, мс (1500)': 'Wait for anchors to settle, ms (1500)',
  'Шаги browser_act, открывающие модалку или меню: проверить и там. each: селектор группы (пины, табы) — каждый элемент кликается (action) по очереди, до max (12). Пауза — wait с числом мс в value':
    'browser_act steps that open a modal or menu: check there too. each: a group selector (pins, tabs) — every element is clicked (action) in turn, up to max (12). A pause is wait with milliseconds in value',
  'Какие формы (form)': 'Which forms (form)',
  'Шаги browser_act, открывающие форму': 'browser_act steps that reveal the form',
  'Годные значения: селектор или name → значение': 'Valid values: selector or name → value',
  'intercept — перехватить (по умолчанию), real — на сервер, none — не отправлять': 'intercept — intercept (default), real — to the server, none — do not submit',
  'Сколько форм (5)': 'How many forms (5)',
  'Узел-контейнер: ссылка figma.com или ключ:id; без него или ролью (mobile) - кадр из карты страниц по url':
    'A container node: a figma.com link or key:id; without it or as a role (mobile) - the frame from the page map by url',
  'Пары узел ↔ селектор: расстояния между соседями списка': 'Node ↔ selector pairs: distances between list neighbours',
  'Для render: children — по секциям, tiles — каждый потомок отдельно и контакт-лист': 'For render: children — by section, tiles — each child separately plus a contact sheet',
  'Для svg: fill — контур заливки без обводки': 'For svg: fill — the fill outline without the stroke',
  'Адрес страницы. Без него — адрес открытой сессии sessionId': 'The page address. Without it, the address open in session sessionId',
  'Сессия, из которой взять адрес страницы': 'The session to take the page address from',
  'Кадры макета этой страницы всех ширин: ссылки figma.com или ключ:id': 'Design frames of this page at every width: figma.com links or key:id entries',
  'Путь страницы сайта (/branches/*): записать кадры как её макет; файл без node-id - удалить запись':
    'A site page path (/branches/*): record the frames as its design; a file without node-id removes the entry',
  'Кадр: ссылка figma.com или ключ:id; без него или ролью (mobile) - из карты страниц по url':
    'A frame: a figma.com link or key:id; without it or as a role (mobile) - from the page map by url',
  'Копии кадра на других страницах: разница и какая основная':
    'Copies of the frame on other pages: the difference and which one is main',
  'Ширины прогона. По умолчанию — ширины кадров и стандартные между ними': 'Widths to run at. By default the frame widths and the standard ones between them',
  'Прогоны из журнала моложе этого (мин) не повторяются. По умолчанию 30': 'Runs in the journal younger than this (min) are not repeated. Default 30',
  'missing (по умолчанию) — только недостающее и устаревшее; all — всё заново': 'missing (default) — only what is missing or stale; all — everything again',
  'Набор вариантов, вариант, компонент или экземпляр: ссылка figma.com или ключ:id': 'A variant set, a variant, a component or an instance: a figma.com link or a key:id entry',
  'Исходный вариант: имя, значение свойства (Default), Свойство=значение или ссылка на любой узел': 'The source variant: a name, a property value (Default), Property=value or a link to any node',
  'Целевой вариант или ссылка на любой узел. По умолчанию — состояние рядом с исходным, Hover первым': 'The target variant or a link to any node. By default the state next to the source one, Hover first',
  'Сессия с открытой страницей: сверить ховер элемента с разницей вариантов': 'A session with the page open: check the element hover against the variant difference',
  'Элемент страницы, на который наводить': 'The page element to hover',
  'Проверить CSS открытой страницы: переменные и цвета состояний': 'Check the CSS of the open page: custom properties and state colors',
  'С sessionId: кадры UI-кита и страницы — палитра состояний макета для цветов :hover': 'With sessionId: UI kit and page frames — the design state palette for :hover colors',
  'Для svg трейса растра: убрать светлую подложку кадра': 'For svg of a traced raster: remove the light frame backdrop',
  'Файл: ссылка figma.com или ключ, узел не обязателен': 'The file: a figma.com link or a key, a node is optional',
  'Текст или часть имени слоя': 'A text or part of a layer name',
  'Отступ строк от картинки для clearance, px (8)': 'Gap from text lines to the image for clearance, px (8)',
  'Без канала редактора: весь файл одним запросом REST, а не только снятое': 'Without the editor channel: the whole file in one REST request, not only what was synced',
  'Не считать controlOverlaps для этих блоков — намеренные наложения своего UI kit': 'Skip controlOverlaps for these blocks — intentional overlaps of your own UI kit',
  'save — снимок до правки, compare — после, watch — следить duration мс': 'save snapshots before the edit, compare after, watch observes for duration ms',
  'Для watch: сколько мс следить (3000, до 30000)': 'For watch: how many ms to observe (3000, up to 30000)',
  'Корень снимка; при compare берётся из сохранённого. По умолчанию body': 'The snapshot root; compare takes it from the saved one. body by default',
  'Имя снимка в сессии, по умолчанию default': 'The snapshot name in the session, default by default',
  'Порог сдвига в px, по умолчанию 1': 'The shift threshold in px, 1 by default',
  'Кадр блока с обводкой изменившегося': 'A shot of the block with the changes outlined',
  'После compare сохранить новый снимок под тем же именем — для следующей правки': 'After compare, store the new snapshot under the same name — for the next edit',
  'Выражение или тело функции. Не нужно, если скрипт вызывается по name': 'An expression or a function body. Not needed when the script is called by name',
  'Имя скрипта на стенде: с expression — сохранить и выполнить, без него — выполнить сохранённый': 'A script name on the stand: with expression — save and run it, without — run the saved one',
  'Выполнить на каждой из этих страниц по очереди в текущей сессии': 'Run on each of these pages in turn in the current session',
  'list — сохранённые скрипты, remove — удалить по name. По умолчанию run': 'list — the saved scripts, remove — delete by name. run by default',
  'Вложить кадр кусками в натуральную величину — мелкие дефекты видны без clip по частям': 'Embed the frame in full-size pieces — small defects are visible without clipping part by part',
  "Свои CSS и JS страницы — со случайным параметром, мимо кэша сервера, до следующего перехода":
    "The site own CSS and JS with a random parameter, past the server cache, until the next navigation",
  "Для down и up: кнопка мыши вместо клавиши":
    "For down and up: a mouse button instead of a key",
  "Сохранить steps сценарием под этим именем":
    "Save steps as a scenario under this name",
  "Прогнать сохранённый сценарий; list — перечень, remove: имя — удалить":
    "Replay a saved scenario; list — the list, remove: name — delete",
  "Подстановки {{имя}} в шаги сценария":
    "Substitutions for {{name}} in scenario steps",
  "С urls: вернуться на исходную страницу":
    "With urls: go back to the original page",
  'Ждать перед скриптом: селектор или js: выражение': 'Wait before the script: a selector or a js: expression',
  'Ждать waitFor, мс (10000)': 'Wait for waitFor, ms (10000)',
  'С urls: предел, мс (240000), потом частичный ответ': 'With urls: the limit, ms (240000), then a partial answer',
  'С urls: продолжить прерванный прогон': 'With urls: continue an interrupted run',
  "Только эти типы ресурсов; без pattern — на всех адресах. Отключить медиа: [\"image\",\"media\"]":
    "Only these resource types; without pattern — on every address. Turn media off: [\"image\",\"media\"]",
  "Для get: куки только этого домена и поддоменов":
    "For get: cookies of this domain and its subdomains only",
  "Текст (без учёта регистра); для sources ещё и /regex/flags":
    "Text (case-insensitive); for sources also /regex/flags",
  "Роль: button, link, heading, textbox…":
    "Role: button, link, heading, textbox…",
  "dom (по умолчанию) — элементы, sources — исходники стилей и скриптов":
    "dom (default) — elements, sources — style and script sources",
  "Сколько совпадений показать. По умолчанию 20":
    "How many matches to show. 20 by default",
  "Открепить sticky и fixed на время кадра: шапка не наезжает":
    "Unpin sticky and fixed for the shot: the header does not overlap",
  "Найти по словам в темах, инструментах и регламенте":
    "Search topics, tools and the handbook by words",
  'Узел или файл: ссылка figma.com или ключ:id; узел приходит в скрипт как node':
    'A node or a file: a figma.com link or key:id; the node reaches the script as node',
  'Тело async-функции с return или одно выражение; доступны node, figma, args, helpers':
    'The body of an async function with return, or a single expression; node, figma, args and helpers are available',
  'Имя скрипта: без script — выполнить встроенный или сохранённый, со script — сохранить и выполнить':
    'Script name: without script runs a built-in or saved one, with script saves and runs it',
  'Параметры скрипта: приходят в него как args':
    'Script parameters: they reach it as args',
  'list — встроенные и сохранённые скрипты с кодом, remove — удалить сохранённый по name. По умолчанию run':
    'list shows built-in and saved scripts with their code, remove deletes a saved one by name. run by default',
};

/**
 * Описание параметра на текущем языке.
 *
 * Русский текст остаётся аргументом и в русском режиме возвращается как есть — словарь нужен
 * только для второго языка. Отсутствие перевода не роняет вызов: лучше русская строка в
 * английском описании, чем упавший сервер.
 */
export function d(ru) {
  return LANG === 'ru' ? ru : EN[ru] ?? ru;
}

/** Для теста полноты: какие строки словарь знает. */
export const KNOWN = EN;
