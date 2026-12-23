/**
 * Инструменты: сессии браузера, навигация, действия и перехват запросов.
 *
 * Вынесено из server.js механическим переносом — тела регистраций не менялись. Причина
 * простая: сорок с лишним инструментов в одном файле перестают читаться, а группы совпадают
 * с тем, как их ищет человек.
 */
import { z } from 'zod';
import { d } from '../i18n-params.js';
import { CONFIG, DIRS } from '../config.js';
import { siteRef } from '../artifacts.js';
import {
  createSession,
  getSession,
  joinSession,
  leaveSession,
  listEvicted,
  listSessions,
  sameSiteSessions,
  sameUrl,
  sanitizeUrl,
  gotoAndSettle,
  motionFacts,
  takeNavigationSince,
} from '../browser/pool.js';
import { captureFrames } from '../browser/frames.js';
import { ACTIONS, BUTTONS, perform } from '../browser/act.js';
import { MAX_STEPS, parseSteps, runSteps } from '../browser/batch.js';
import { applyVars, getScenario, listScenarios, removeScenario, saveScenario } from '../browser/scenarios.js';
import { inlineImage } from '../checks/visual.js';
import { takeDownloads } from '../browser/downloads.js';
import { diffBoxes, settleBoxes } from '../browser/boxes.js';
import { profileKey } from '../browser/profile.js';
import { evaluateOnPage } from '../browser/evaluate.js';
import { getScript, listScripts, removeScript, saveScript } from '../browser/scripts.js';
import { runOverUrls, waitForReady } from '../browser/eval-urls.js';
import { withProgress } from '../figma/progress.js';
import { addInjection, clearInjections, listInjections, removeInjection } from '../browser/inject.js';
import { addRoute, clearRoutes, listRecorded, listRoutes } from '../browser/routes.js';
import { cappedText, json, profileSchema } from './shared.js';
import { listProfiles, removeProfile, saveProfile } from '../browser/profiles.js';
import { savePage } from '../mirror/save.js';
import { t } from '../i18n.js';
import { clearStorage, exportState, getStorage, importState, listStates, setStorage } from '../browser/storage.js';

export function register(server) {
  server.registerTool(
    'browser_open',
    {
      title: t({ ru: 'Открыть браузер', en: "Open browser" }),
      description: t({
        ru: 'Создаёт сессию браузера с заданными условиями просмотра и, если передан url, сразу переходит на страницу. Возвращает sessionId для остальных инструментов. share: true подключает к уже открытой вкладке того же сайта и бережёт память.',
        en: "Creates a browser session with the given viewing conditions and, if a url is passed, navigates to it right away. Returns a sessionId used by every other session-based tool. Viewing conditions cover engine, viewport, dark mode, RTL, zoom, forced colors, DPR, locale and access (basic auth, headers, host mapping). share: true attaches to an already open tab of the same site and saves memory.",
      }),
      inputSchema: {
        url: z.string().optional(),
        ...profileSchema,
        keepAlive: z
          .boolean()
          .optional()
          .describe(d('Не закрывать по простою; забытая на 2 ч закроется сама')),
        share: z
          .boolean()
          .optional()
          .describe(d('К открытой вкладке этого сайта вместо своей')),
      },
    },
    async ({ url, keepAlive, share, ...profile }) => {
      const twins = url ? sameSiteSessions(url, profile) : [];
      if (share && !url) throw new Error('share ищет открытую вкладку по сайту: передайте url.');
      if (share && twins.length) {
        const { session, participantId } = joinSession(twins[0], { keepAlive });
        const current = session.page.url();
        return json({
          sessionId: participantId,
          shared: { participants: session.members.size, url: sanitizeUrl(current) },
          profile: session.profile,
          sharedNote:
            'Вкладка общая: вызовы участников идут по очереди, а чужие изменения видны в ответах полем sharedPage. ' +
            'sessionId - ваш, browser_close отключает только вас.' +
            /* Уводить чужую страницу молча нельзя: другой участник мог остановиться посреди сценария. */
            (sameUrl(current, url) ? '' : ` Открыта другая страница этого сайта; ${url} не загружен, чтобы не сбить работу. Переход - browser_goto.`),
          ...motionFacts(session),
        });
      }
      const session = await createSession(profile, { keepAlive });
      const result = {
        sessionId: session.id,
        profileKey: session.key,
        profile: session.profile,
        unsupported: session.unsupported,
        ...(session.keepAlive ? { keepAlive: true } : {}),
        /* Вытеснили ради этой сессии — сказать открывшему: если жертва чужая, её хозяин увидит
           причину в ошибке, а этот — что потолок уже рядом. */
        ...(session.displaced
          ? {
              displaced: session.displaced,
              displacedNote: `Стенд на потолке LT_MAX_SESSIONS (${CONFIG.maxSessions}): ради этой сессии закрыта ${session.displaced.id}${session.displaced.foreign ? ' другого клиента' : ' — ваша, давняя'}. Закрывайте ненужные через browser_close.`,
            }
          : {}),
      };
      /* Сказать сразу, а не ошибкой посреди работы: сессия, у которой агент ушёл писать код или
         гонять свой скрипт, закрывалась по простою, а про keepAlive он узнавал уже из ошибки. */
      if (!session.keepAlive) result.idle = idleNote();
      if (twins.length) {
        result.sameSite = {
          sessions: twins.map((s) => ({ sessionId: s.id, url: sanitizeUrl(s.page.url()), idleMs: Date.now() - s.lastUsedMs })),
          note: 'Этот сайт с теми же условиями уже открыт. Если отдельная вкладка не нужна, закройте эту и откройте с share: true - память стенда общая на всех.',
        };
      } else if (share) result.shareNote = 'Подключаться не к чему: такой вкладки нет, открыта своя. Другие подключатся к ней с share: true.';
      if (url) result.navigation = await gotoAndSettle(session, url);
      /* Без адреса заморозка всё равно задана сессией — сказать о ней сразу, а не на первом переходе. */
      if (!url && (profile.animations ?? session.profile.animations) !== 'allow') {
        Object.assign(result, motionFacts({ motionFrozen: true }));
      }
      return json(result);
    },
  );

  server.registerTool(
    'browser_goto',
    {
      title: t({ ru: 'Перейти по адресу', en: "Navigate" }),
      description: t({
        ru: 'Переход в уже открытой сессии. Страница стабилизируется перед проверками: анимации останавливаются, шрифты догружаются — иначе снимки и замеры пляшут между прогонами. Живое движение возвращает animations: "allow" — здесь на один переход, в browser_open на всю сессию. Если часть ресурсов не доехала, об этом сказано в warnings, а не оставлено выясняться по пустым рамкам на готовом кадре.',
        en: "Navigates in an already open session. The page is stabilized before checks run: animations are stopped and fonts are awaited, otherwise screenshots and measurements drift between runs. animations: \"allow\" brings the motion back — here for one navigation, in browser_open for the whole session. If some resources failed to load, that is reported in warnings rather than left to be discovered as empty boxes on a finished screenshot.",
      }),
      inputSchema: {
        sessionId: z.string(),
        url: z.string(),
        waitUntil: z.enum(['load', 'domcontentloaded', 'networkidle', 'commit']).optional(),
        animations: z
          .enum(['freeze', 'allow'])
          .optional()
          .describe(d('Разово, на этот переход: allow не глушит движение на странице')),
        save: z
          .boolean()
          .optional()
          .describe(d('Сохранить страницу в локальное зеркало сразу после перехода — дальше её можно разбирать, не трогая чужой сервер')),
        frames: z.number().optional().describe(d('Снять столько кадров viewport (до 12) сразу после commit, шаг 200 мс: стартовая анимация')),
        bustAssets: z.boolean().optional().describe(d('Свои CSS и JS страницы — со случайным параметром, мимо кэша сервера, до следующего перехода')),
      },
    },
    async ({ sessionId, url, waitUntil, animations, save, frames, bustAssets }) => {
      const session = getSession(sessionId);
      /* Серия кадров — до стабилизации: она бы остановила то, ради чего кадры снимают. Дальше
         обычный переход с разрешённым движением, чтобы страница осталась в честном состоянии. */
      const series = frames ? await captureFrames(session, url, { count: frames }) : null;
      const navigation = await gotoAndSettle(session, url, { waitUntil, animations: series ? 'allow' : animations, bustAssets });
      if (series) navigation.frames = series;
      if (!save) return json(navigation);

      const saved = await savePage(session);
      return json({ navigation, saved: { ...saved, ...siteRef(saved.files.page) } });
    },
  );

  server.registerTool(
    'browser_act',
    {
      title: t({ ru: 'Действие на странице', en: "Act on the page" }),
      description: t({
        ru: 'Клик, ввод, клавиши и кнопки мыши (в том числе зажатые между шагами), касание, перетаскивание, ведение указателя, наведение, прокрутка, выбор в списке, ожидание, выбор файлов и ответ на alert с confirm. Нужен, когда проверяемое состояние возникает только после действия: меню, вкладка, форма, логин, ход в игре. steps — пакет шагов одним вызовом, без задержки между ними, с переходами (goto, reload), кадрами и проверками expect; save сохраняет пакет сценарием, scenario прогоняет его снова как тест; anchors — что сдвинулось. Подробности — help с tool: browser_act.',
        en: "Click, type, keys and mouse buttons (held across steps too), tap, drag, pointer moves, hover, scroll, select an option, wait, pick files for upload or decide what to do with alert and confirm. Needed when the state you want to check only appears after an action: a menu, a tab, a form, a login, a move in a game. steps — a batch of steps in one call, with no delay between them, including navigation (goto, reload), frames and expect checks; save stores the batch as a scenario, scenario replays it as a test; anchors — what shifted. Details — help with tool: browser_act.",
      }),
      inputSchema: {
        sessionId: z.string().optional(),
        action: z.enum(ACTIONS).optional().describe(d('Не нужен при steps')),
        selector: z.string().optional().describe(d('Не нужен для scroll, dialog, клавиш и действий по координатам')),
        value: z
          .string()
          .optional()
          .describe(d('Текст для fill и type, клавиша для press, down и up, значение для select, accept | dismiss | текст ответа для dialog, download для wait — дождаться скачивания')),
        expression: z
          .string()
          .optional()
          .describe(d('Для wait: ждать, пока выражение на странице не станет истинным — вместо паузы наугад')),
        files: z
          .array(z.string())
          .optional()
          .describe(d('Для upload: http(s), lt://artifacts/… или путь в каталоге стенда')),
        button: z.enum(BUTTONS).optional().describe(d('Для down и up: кнопка мыши вместо клавиши')),
        x: z.number().optional().describe(d('Точка для click, tap, drag: от угла элемента при selector, иначе страницы. Для scroll — смещение')),
        y: z.number().optional().describe(d('То же по вертикали')),
        to: z
          .object({ x: z.number(), y: z.number() })
          .optional()
          .describe(d('Для drag: куда отпустить, в той же системе, что x и y')),
        duration: z
          .number()
          .optional()
          .describe(d('мс: press — держать клавишу, wait без selector — пауза, drag — длительность жеста (300)')),
        timeout: z.number().optional().describe(d('Сколько ждать элемент, мс. По умолчанию 30000')),
        force: z
          .boolean()
          .optional()
          .describe(d('Кликнуть, не дожидаясь кликабельности: элемент под pointer-events: none иначе ждёт весь таймаут')),
        anchors: z
          .array(z.string())
          .optional()
          .describe(d('Что должно остаться на месте: сдвиг — в anchors.moved')),
        settle: z
          .number()
          .optional()
          .describe(d('Ждать затихания якорей, мс (1500)')),
        steps: z
          .array(z.record(z.string(), z.unknown()))
          .optional()
          .describe(
            t({
              ru: `До ${MAX_STEPS} шагов подряд: {action, …} с полями вызова и label; action ещё screenshot (name, clip, fullPage, hide, mask, unstick, inline, maxWidth, saveTo), eval и expect (expression), goto (url), reload. Кратко: {screenshot: true}, {eval: "…"}, {goto: url}, {wait: мс}; {action, screenshot: true} — действие и кадр`,
              en: `Up to ${MAX_STEPS} steps in a row: {action, …} with the call fields and label; action may also be screenshot (name, clip, fullPage, hide, mask, unstick, inline, maxWidth, saveTo), eval and expect (expression), goto (url), reload. Short: {screenshot: true}, {eval: "…"}, {goto: url}, {wait: ms}; {action, screenshot: true} is the action and a frame`,
            }),
          ),
        save: z.string().optional().describe(d('Сохранить steps сценарием под этим именем')),
        scenario: z.string().optional().describe(d('Прогнать сохранённый сценарий; list — перечень, remove: имя — удалить')),
        vars: z.record(z.string(), z.string()).optional().describe(d('Подстановки {{имя}} в шаги сценария')),
      },
    },
    async ({ sessionId, anchors, settle, steps, save, scenario, vars, ...step }) => {
      /* Перечень и удаление сценариев сессии не требуют: это файлы стенда. */
      if (scenario === 'list') return json({ scenarios: await listScenarios() });
      if (scenario?.startsWith('remove:')) return json(await removeScenario(scenario.slice(7).trim()));
      if (!sessionId) throw new Error('Нужен sessionId: без него — только scenario: "list" и "remove:имя".');
      const session = getSession(sessionId);
      const given = steps;
      let script = null;
      if (scenario) {
        if (steps) throw new Error('scenario и steps вместе не передаются: либо сохранённый сценарий, либо свой пакет.');
        const stored = await getScenario(scenario);
        steps = stored.steps;
        script = { scenario: stored.name, ...(stored.description ? { description: stored.description } : {}) };
      }
      if (steps && (vars || scenario)) steps = applyVars(steps, vars);
      /* Сохраняется то, что передали, а не с подставленными vars: пароль в файл не попадает. */
      if (save) {
        if (!steps) throw new Error('save сохраняет steps: передайте пакет шагов.');
        parseSteps(steps);
        script = { ...(script || {}), saved: await saveScenario(save, given) };
      }
      if (!steps && !step.action) throw new Error('Нужен action — или steps, пакет шагов, или scenario.');
      const act = async () => {
        const payload = steps ? await runSteps(session, steps) : await perform(session, step);
        return script ? { ...script, ...payload } : payload;
      };
      if (!anchors?.length) return done(session, await act());

      /* Якоря снимаются после того, как страница затихла и до, и после: иначе в «до» попадёт
         хвост прошлого перехода, а в «после» — середина анимации открытия. */
      const { boxes: before } = await settleBoxes(session.page, anchors, { timeout: settle ?? 1500 });
      const payload = await act();
      const { boxes: after, settled } = await settleBoxes(session.page, anchors, { timeout: settle ?? 1500 });
      const diff = diffBoxes(before, after);
      return done(session, {
        ...payload,
        anchors: {
          ...diff,
          ...(settled ? {} : { note: 'Якоря не затихли за отведённое время: замер «после» может попасть на середину анимации. Увеличьте settle.' }),
        },
      });
    },
  );

  server.registerTool(
    'browser_eval',
    {
      title: t({ ru: 'Выполнить JS на странице', en: "Run JS on the page" }),
      description: t({
        ru: 'Выполняет выражение или тело функции в контексте страницы и возвращает результат. Годится и IIFE, и цепочка через .map(function(){return …}), и несколько инструкций с return в конце. Если результат undefined, об этом сказано явно, а не возвращается пустой ответ. name сохраняет скрипт на стенде для любой сессии, urls — прогон по списку страниц; подробности — help.',
        en: "Evaluates an expression or a function body in the page context and returns the result. Accepts an IIFE, a chained .map(function(){return …}), or several statements ending with return. If the result is undefined that is stated explicitly instead of returning an empty answer. name saves the script on the stand for any session, urls runs it over a list of pages; details — help.",
      }),
      inputSchema: {
        sessionId: z.string(),
        expression: z.string().optional().describe(d('Выражение или тело функции. Не нужно, если скрипт вызывается по name')),
        name: z.string().optional().describe(d('Имя скрипта на стенде: с expression — сохранить и выполнить, без него — выполнить сохранённый')),
        urls: z.array(z.string()).optional().describe(d('Выполнить на каждой из этих страниц по очереди в текущей сессии')),
        restore: z.boolean().optional().describe(d('С urls: вернуться на исходную страницу')),
        waitFor: z.string().optional().describe(d('Ждать перед скриптом: селектор или js: выражение')),
        waitTimeout: z.number().optional().describe(d('Ждать waitFor, мс (10000)')),
        timeLimit: z.number().optional().describe(d('С urls: предел, мс (240000), потом частичный ответ')),
        resume: z.boolean().optional().describe(d('С urls: продолжить прерванный прогон')),
        action: z.enum(['run', 'list', 'remove']).optional().describe(d('list — сохранённые скрипты, remove — удалить по name. По умолчанию run')),
      },
    },
    async (args, extra) => withProgress(extra, () => browserEval(args, extra)),
  );

  /* Обработчик browser_eval - отдельной функцией: его оборачивает withProgress, чтобы прогон по
     urls слал notifications/progress после каждой страницы. */
  async function browserEval(
    { sessionId, expression, name, urls, restore = false, action = 'run', waitFor, waitTimeout = 10000, timeLimit, resume = false },
    extra,
  ) {
    if (action === 'list') return json({ scripts: await listScripts() });
    if (action === 'remove') {
      if (!name) throw new Error('Для remove нужен name.');
      return json(await removeScript(name));
    }
    const session = getSession(sessionId);
    const saved = name && expression ? await saveScript(name, expression) : null;
    const source = expression ?? (name ? await getScript(name) : null);
    if (!source) throw new Error('Нужен expression — или name сохранённого скрипта.');
    const script = name ? { script: name, ...(saved ? { saved: true, ...(saved.replaced ? { replaced: true } : {}) } : {}) } : {};

    if (urls?.length) {
      const origin = session.page.url();
      const run = await runOverUrls(session, source, urls, {
        waitFor,
        waitTimeout,
        timeLimit,
        resume,
        signal: extra?.signal,
        capped: (text, max) => cappedText(text, { max }).text,
      });
      const { pages } = run;
      /* Недоделанная по пределу страница ещё грузится: возврат подождёт её, но недолго. */
      if (restore && session.evalActive) await Promise.race([session.evalActive, new Promise((r) => setTimeout(r, 10000))]);
      /* Возврат — новым переходом: открытый попап и заполненные поля так не вернуть, и об
         этом сказано прямо, а не оставлено на удивление при следующем клике. */
      let back = null;
      if (restore && origin && origin !== 'about:blank') {
        back = await gotoAndSettle(session, origin)
          .then(() => `Сессия возвращена на ${origin} новым переходом: состояние страницы (попапы, поля, прокрутка) не восстановлено.`)
          .catch((err) => `Вернуться на ${origin} не вышло: ${err.message.split('\n')[0]}`);
      }
      takeNavigationSince(session);
      const cut = pages.some((p) => p.truncated) ? ' Часть значений обрезана — верните нужные поля, а не узел целиком.' : '';
      const last = pages.filter((p) => !p.resumed).at(-1)?.url ?? session.page.url();
      const waited = pages.some((p) => p.waitFor) ? ` На части страниц waitFor не дождался (поле waitFor) - скрипт выполнен по тому, что было.` : '';
      const notes = [`${back ?? `Сессия осталась на ${last}; вернуться — restore: true.`}${cut}${waited}`];
      if (run.resumed) notes.unshift(`${run.resumed} страниц взяты из прерванного прогона (resumed: true), пройдены остальные.`);
      else if (resume) notes.unshift('Прерванного прогона с тем же скриптом и waitFor в сессии нет - пройдено с начала.');
      if (!run.remaining.length) return json({ ...script, pages, ...(run.resumed ? { resumed: run.resumed } : {}), note: notes.join(' ') });
      const why =
        run.stopReason === 'aborted'
          ? 'Клиент оборвал вызов'
          : `Предел времени ${Math.round(run.limitMs / 1000)} с (timeLimit, LT_EVAL_URLS_BUDGET_MS) исчерпан`;
      return json({
        ...script,
        partial: true,
        done: urls.length - run.remaining.length,
        total: urls.length,
        ...(run.resumed ? { resumed: run.resumed } : {}),
        remaining: run.remaining.slice(0, 100),
        pages,
        note: `${why}: пройдено ${urls.length - run.remaining.length} из ${urls.length} за ${Math.round(run.elapsedMs / 1000)} с. Продолжить - тот же вызов с resume: true: снятые страницы вернутся из памяти сессии, пройдутся только remaining. ${notes.join(' ')}`,
      });
    }

    /* Ожидание и без urls: SPA, открытая browser_goto, тоже дорисовывается после load. */
    const missed = waitFor ? await waitForReady(session.page, waitFor, waitTimeout) : null;
    const result = await evaluateOnPage(session.page, source);
    if (missed) {
      result.waitFor = missed;
      result.note = [result.note, `waitFor не дождался (${missed}) - скрипт выполнен по тому, что было.`].filter(Boolean).join(' ');
    }
    /* Между вызовами страница могла перезагрузиться сама — тогда замер относится уже к
       другой странице, и знать об этом надо до того, как по нему сделан вывод. */
    const navigated = takeNavigationSince(session);
    if (navigated) result.navigatedSince = navigated;
    /*
     * Страница возвращает что угодно: document.body.innerHTML боевого сайта — это мегабайты
     * в одном ответе. Режем по сериализации, а не по самому значению: длина строки —
     * единственная мера, общая для массива, объекта и текста.
     */
    const serialized = JSON.stringify(result.value ?? null) ?? 'null';
    if (serialized.length <= CONFIG.maxTextBytes) return json({ ...script, ...result });
    const part = cappedText(serialized, { max: CONFIG.maxTextBytes });
    return json({
      ...script,
      ...result,
      value: part.text,
      valueSerialized: true,
      chars: part.chars,
      truncated: true,
      note: 'Значение не поместилось и сериализовано с обрезкой. Сузьте выражение: верните нужные поля, а не узел целиком.',
    });
  }

  server.registerTool(
    'browser_style',
    {
      title: t({ ru: 'Патч CSS/JS на страницу', en: "Patch CSS/JS onto the page" }),
      description: t({
        ru: 'Вкатывает свой CSS или JS поверх открытой страницы и переприменяет его после каждого перехода. Так проверяют правку на чужом или боевом стенде, ничего там не меняя: добавили правило — сняли скриншот — сравнили.',
        en: "Injects your own CSS or JS on top of the open page and reapplies it after every navigation. This is how you try a fix against someone else's or a production site without touching it: add a rule, take a screenshot, compare.",
      }),
      inputSchema: {
        sessionId: z.string(),
        action: z.enum(['add', 'remove', 'clear', 'list']).optional().describe(d('По умолчанию add')),
        css: z.string().optional().describe(d('Текст CSS')),
        js: z.string().optional().describe(d('Скрипт, выполняется при добавлении и после каждой навигации')),
        href: z.string().optional().describe(d('Подключить таблицу стилей по URL')),
        id: z.string().optional().describe(d('Метка патча: повторное добавление с тем же id заменяет прежний')),
      },
    },
    async ({ sessionId, action = 'add', css, js, href, id }) => {
      const session = getSession(sessionId);
      switch (action) {
        case 'add':
          return json({ added: await addInjection(session, { css, js, href, id }), injections: listInjections(session) });
        case 'remove':
          if (!id) throw new Error('Для remove нужен id.');
          return json({ ...(await removeInjection(session, id)), injections: listInjections(session) });
        case 'clear':
          return json({ cleared: await clearInjections(session) });
        default:
          return json({ injections: listInjections(session) });
      }
    },
  );

  server.registerTool(
    'browser_route',
    {
      title: t({ ru: 'Перехват запросов', en: "Intercept requests" }),
      description: t({
        ru: "Правила на сетевые запросы страницы: отрезать аналитику и чаты, подменить таблицу стилей или скрипт своей версией, подставить заглушки вместо отсутствующих картинок, переписать адреса, когда сайт отдаёт абсолютные ссылки на боевой домен. С record правило ещё и записывает, что именно ушло на сервер, — читается через action: requests.",
        en: "Rules over the page network requests: cut analytics and chat widgets, replace a stylesheet or a script with your own version, stub missing images, rewrite addresses when the site returns absolute links to a production domain. With record a rule also captures what actually went to the server — read it back with action: requests.",
      }),
      inputSchema: {
        sessionId: z.string(),
        action: z
          .enum(['add', 'list', 'clear', 'requests'])
          .optional()
          .describe(d('По умолчанию add. requests — что записали правила с record')),
        pattern: z.string().optional().describe(d('Glob (**/analytics/**) или регулярное выражение в виде /…/flags')),
        handler: z
          .enum(['block', 'fulfill', 'file', 'redirect', 'rewrite', 'passthrough'])
          .optional()
          .describe(
            d('block — оборвать, fulfill — отдать body, file — отдать файл стенда, redirect — увести все совпадения на один url, rewrite — заменить кусок адреса, сохранив путь'),
          ),
        body: z.string().optional(),
        contentType: z.string().optional(),
        status: z.number().optional(),
        url: z.string().optional().describe(d('Куда увести запрос при redirect')),
        file: z.string().optional().describe(d('Путь относительно рабочего каталога стенда')),
        from: z
          .string()
          .optional()
          .describe(
            d('Для rewrite: что заменить в адресе. Подстрока или регулярное выражение в виде /…/flags. Например /^https?:\\/\\/site\\.ru/'),
          ),
        to: z.string().optional().describe(d('Для rewrite: чем заменить. В регулярном выражении работают $1, $2')),
        record: z
          .boolean()
          .optional()
          .describe(d('Записывать совпавшие запросы: метод, адрес, заголовки и тело. У multipart — состав полей и имена файлов')),
        resourceTypes: z
          .array(z.string())
          .optional()
          .describe(d('Только эти типы ресурсов; без pattern — на всех адресах. Отключить медиа: ["image","media"]')),
        id: z.string().optional().describe(d('Для requests: показать записи только этого правила')),
        limit: z.number().optional().describe(d('Для requests: сколько последних записей показать. По умолчанию 20')),
      },
    },
    async ({ sessionId, action = 'add', id, limit, ...rest }) => {
      const session = getSession(sessionId);
      if (action === 'clear') return json({ cleared: await clearRoutes(session) });
      if (action === 'list') return json({ routes: listRoutes(session) });
      if (action === 'requests') return json({ recorded: listRecorded(session, { id, limit }) });
      return json({ added: await addRoute(session, rest), routes: listRoutes(session) });
    },
  );

  server.registerTool(
    'browser_sessions',
    {
      title: t({ ru: 'Список сессий', en: "List sessions" }),
      description: t({
        ru: 'Какие сессии браузера сейчас открыты, с их условиями просмотра и текущим адресом. Пригодится, когда идентификатор открытой ранее сессии потерялся. Рядом — recentlyClosed: недавно закрытые сессии с причиной и условиями, по которым открывают такую же взамен.',
        en: "Which browser sessions are open right now, with their viewing conditions and current URL. Useful when a session was opened earlier and its id got lost. Alongside them, recentlyClosed lists sessions that were closed, why, and the conditions to reopen an equivalent one.",
      }),
      inputSchema: {},
    },
    async () => json({ sessions: listSessions(), recentlyClosed: listEvicted() }),
  );

  server.registerTool(
    'browser_close',
    {
      title: t({ ru: 'Закрыть сессию', en: "Close session" }),
      description: t({
        ru: 'Закрывает сессию и освобождает память. Стоит вызывать, закончив работу со страницей: каждая сессия держит свой контекст браузера. Сами по себе они закрываются только по простою или по достижении потолка — на это лучше не рассчитывать.',
        en: "Closes a session and frees its memory. Worth calling once you are done with a page: each session holds its own browser context. They do close on their own once idle or when the cap is reached, but do not rely on that.",
      }),
      inputSchema: { sessionId: z.string() },
    },
    async ({ sessionId }) => json(await leaveSession(sessionId)),
  );

  server.registerTool(
    'browser_storage',
    {
      title: t({ ru: 'Куки и хранилища', en: "Cookies and storage" }),
      description: t({
        ru: "Читает и подкладывает куки, localStorage и sessionStorage; export и import переносят состояние сессии через диск. Так логин переживает browser_close и перезапуск стенда.",
        en: "Reads and injects cookies, localStorage and sessionStorage; export and import carry a session state through disk. That is how a login survives browser_close and a stand restart.",
      }),
      inputSchema: {
        sessionId: z.string().optional().describe(d('Не нужен только для action: list')),
        action: z.enum(['get', 'set', 'clear', 'export', 'import', 'list']).optional().describe(d('По умолчанию get')),
        scope: z.enum(['cookies', 'local', 'session', 'all']).optional().describe(d('По умолчанию all')),
        name: z.string().optional().describe(d('Ключ для set в local и session; имя файла для export и import; для get со scope: cookies — имя куки')),
        value: z.string().optional().describe(d('Значение для set. Для cookies — JSON: объект или массив куки')),
        domain: z.string().optional().describe(d('Для get: куки только этого домена и поддоменов')),
      },
    },
    async ({ sessionId, action = 'get', scope = 'all', name, value, domain }) => {
      if (action === 'list') return json({ dir: DIRS.state, states: await listStates() });
      if (!sessionId) throw new Error('Нужен sessionId.');
      const session = getSession(sessionId);

      switch (action) {
        case 'export':
          if (!name) throw new Error('Для export нужно name — под каким именем сохранить.');
          return json(await exportState(session, name));
        case 'import':
          if (!name) throw new Error('Для import нужно name — какое состояние влить.');
          return json(await importState(session, name));
        case 'set':
          if (scope === 'all') throw new Error('Для set нужен конкретный scope: cookies, local или session.');
          return json(await setStorage(session, scope, name, value));
        case 'clear':
          return json(await clearStorage(session, scope));
        default:
          return json(await getStorage(session, scope, { domain, name }));
      }
    },
  );

  server.registerTool(
    'browser_profile',
    {
      title: t({ ru: 'Профили условий просмотра', en: "Viewing condition profiles" }),
      description: t({
        ru: "Закрепляет условия открытой сессии под именем, чтобы задавать их одним словом: profile: \"mobile-dark\" в audit, screenshot, seo_page, web_vitals, page_save. Так редкие условия — zoom, RTL, троттлинг, hostMap, псевдолокализация — остаются доступны этим инструментам, не занимая места в их схеме.",
        en: "Pins the conditions of an open session under a name, so they can be given as one word: profile: \"mobile-dark\" in audit, screenshot, seo_page, web_vitals, page_save. That keeps rare conditions — zoom, RTL, throttling, hostMap, pseudo-localization — reachable from those tools without taking up room in their schema.",
      }),
      inputSchema: {
        action: z.enum(['save', 'list', 'remove']).optional().describe(d('По умолчанию list')),
        sessionId: z.string().optional().describe(d('Сессия, с которой снимаются условия — нужен для save')),
        name: z.string().optional().describe(d('Имя профиля — нужно для save и remove')),
        persist: z
          .boolean()
          .optional()
          .describe(d('Записать профиль на диск, чтобы он пережил перезапуск стенда. По умолчанию профиль живёт в памяти процесса')),
      },
    },
    async ({ action = 'list', sessionId, name, persist }) => {
      if (action === 'list') return json({ profiles: listProfiles() });
      if (!name) throw new Error(`Для action: ${action} нужно name.`);
      if (action === 'remove') return json({ removed: await removeProfile(name) });

      if (!sessionId) {
        throw new Error(
          'Для save нужен sessionId: профиль снимается с живой сессии, а не описывается заново. ' +
            'Откройте её через browser_open с нужными условиями.',
        );
      }
      /* session.reopen — те же условия, что передали в browser_open, уже без секретов:
         журнал закрытых сессий считает их для той же цели, и второй раз считать незачем. */
      const session = getSession(sessionId);
      return json(await saveProfile(name, session.reopen, { persist }));
    },
  );
}

/**
 * Ответ действия.
 *
 * Признак навигации приклеивается здесь, а не в каждой ветке: страница перезагружается сама —
 * live reload дев-сервера, редирект, meta refresh, — и без этого поля «модалка закрыта» после
 * клика неотличимо от «клик не сработал». Поле появляется, только если переход был.
 */
async function done(session, payload) {
  const navigated = takeNavigationSince(session);
  /* Файлы, которые страница отдала кнопкой «Скачать», — в ответе того действия, после
     которого они появились, ссылками на артефакты. */
  const downloads = await takeDownloads(session);
  /* Пакет, оборванный на шаге, — ошибка вызова, но с выполненными шагами в ответе: иначе
     агент повторил бы их вслепую по уже изменённой странице. */
  const failed = Boolean(payload.failed);
  const { inline, ...rest } = payload;
  const result = json({
    ok: !failed,
    ...rest,
    url: session.page.url(),
    ...(navigated ? { navigatedSince: navigated } : {}),
    ...(downloads ?? {}),
  });
  /* Кадры шагов с inline — в ответ сразу, без read_artifact на каждый. */
  for (const frame of inline || []) {
    const img = await inlineImage(frame.path, frame.maxWidth || 900).catch(() => null);
    if (!img) continue;
    result.content.push({ type: 'text', text: `Шаг ${frame.i}: кадр${img.cropped ? ' (обрезан по высоте, целиком — по url)' : ''}` });
    result.content.push({ type: 'image', data: img.data, mimeType: img.mimeType });
  }
  return failed ? { ...result, isError: true } : result;
}

function idleNote() {
  const min = Math.round(CONFIG.sessionIdleMs / 60000);
  return t({
    ru: `Закроется после ${min} мин без вызовов; для долгой работы — browser_open с keepAlive: true`,
    en: `Closes after ${min} min without calls; for long work — browser_open with keepAlive: true`,
  });
}


