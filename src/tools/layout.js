/**
 * Инструменты: эвристики вёрстки и разбор конкретного элемента.
 *
 * Вынесено из server.js механическим переносом — тела регистраций не менялись. Причина
 * простая: сорок с лишним инструментов в одном файле перестают читаться, а группы совпадают
 * с тем, как их ищет человек.
 */
import { z } from 'zod';
import { d } from '../i18n-params.js';
import { getSession } from '../browser/pool.js';
import { layoutAudit, layoutAuditAcrossWidths, computedStyles, AUDIT_CATEGORIES } from '../checks/layout.js';
import { runStress, STRESS_SCENARIOS } from '../checks/stress.js';
import { runInteractions, INTERACTION_ACTIONS } from '../checks/interaction.js';
import { matchedRules } from '../checks/cssom.js';
import { elementLayers } from '../checks/layers.js';
import { diffTrees, highlightDiff, snapshotTree } from '../checks/layout-diff.js';
import { WATCH_MAX_MS, watchLayout } from '../checks/watch.js';
import { ignoreSchema, json, statesSchema, stepSchema, text } from './shared.js';
import { inStates, inStatesAcrossWidths } from '../checks/states.js';
import { interactionScope, layoutSignature, recordForms, recordInteraction, recordLayout } from '../checks/ready.js';
import { auditForms } from '../checks/forms.js';
import { auditSettled } from '../checks/settled.js';
import { t } from '../i18n.js';

export function register(server) {
  server.registerTool(
    'layout_audit',
    {
      title: t({ ru: 'Эвристики вёрстки', en: "Layout heuristics" }),
      description: t({
        ru: 'Ищет горизонтальный скролл, вылеты за viewport, наложения элементов и контролов, подписи шире своей кнопки, обрезанный текст, текст под непрозрачным слоем, мёртвый z-index (задан на position: static), битые картинки, картинки без размеров, мелкие тач-таргеты, низкий контраст и текст на картинке — с масштабом и сдвигом, при которых они разойдутся (clearance). Отдельно, вне total, — alignment: однотипные блоки, выпавшие из линии соседей (короче ряда, кромка в паре пикселей от общей), их проверяют глазами. Со states — и в открытых модалках и меню, чьё содержимое в закрытом виде не видно.',
        en: "Finds horizontal scroll, elements past the viewport, overlapping content and controls, labels wider than their button, clipped text, text under an opaque layer, dead z-index (set on position: static), broken images, images without dimensions, small tap targets, low contrast and text over an image — with the scale and shift that separate them (clearance). Separately, outside total — alignment: same-kind blocks that fall off their neighbours' line (shorter than the row, an edge a few pixels off the shared one), to be checked by eye. With states — in open modals and menus too, whose content is invisible while closed. The first thing to run when the complaint sounds like \"the layout is broken\".",
      }),
      inputSchema: {
        sessionId: z.string(),
        minTarget: z.number().optional().describe(d('Минимальный размер тач-таргета, px (по умолчанию 24)')),
        contrastRatio: z.number().optional().describe(d('Требуемый контраст обычного текста (по умолчанию 4.5)')),
        maxItems: z.number().optional().describe(d('Сколько примеров показывать в каждой категории (по умолчанию 50)')),
        categories: z
          .array(z.enum(AUDIT_CATEGORIES))
          .optional()
          .describe(d('Подробности только по этим категориям. Счётчики по всем возвращаются всегда')),
        include: z
          .array(z.string())
          .optional()
          .describe(d('Разбирать только эти блоки: шапка и подвал иначе шумят')),
        exclude: z.array(z.string()).optional().describe(d('Не разбирать эти блоки')),
        ignore: ignoreSchema('categories'),
        widths: z.array(z.number()).optional().describe(d('Прогнать по этим ширинам окна сводкой; окно вернётся к исходному')),
        states: statesSchema,
        inkMargin: z.number().optional().describe(d('Отступ строк от картинки для clearance, px (8)')),
        overlapIgnore: z
          .array(z.string())
          .optional()
          .describe(d('Не считать controlOverlaps для этих блоков — намеренные наложения своего UI kit')),
        settled: z
          .boolean()
          .optional()
          .describe(d('Дойти до каждого контрола после анимаций и проверить, что сверху: перекрытые кнопки, блоки поверх шапки, ряд кнопок, центровка текста')),
        revealHidden: z
          .boolean()
          .optional()
          .describe(d('opacity: 0 (reveal) — как в конечном состоянии')),
      },
    },
    async ({ sessionId, minTarget, contrastRatio, maxItems, categories, include, exclude, ignore, widths, states, inkMargin, overlapIgnore, settled = false, revealHidden = false }) => {
      const session = getSession(sessionId);
      const options = {
        minTarget,
        contrastRatio,
        maxItems,
        categories,
        include,
        exclude,
        inkMargin,
        overlapIgnore,
        ignore,
        revealHidden,
        frozen: Boolean(session.motionFrozen),
      };
      const check = () =>
        widths?.length ? layoutAuditAcrossWidths(session.page, widths, options) : layoutAudit(session.page, options);
      const url = session.page.url();
      const result = !states?.length
        ? await check()
        : widths?.length
          ? await inStatesAcrossWidths(session, states, widths, options)
          : await inStates(session, states, check);
      /* В журнал — только прогон без сужений: по include или одной категории готовность не судят. */
      if (!include?.length && !categories?.length) {
        recordLayout(url, result, layoutSignature(widths?.length ? widths : [session.page.viewportSize()?.width], states));
      }
      if (settled) return json({ ...result, settled: await auditSettled(session.page, maxItems ? { maxItems } : {}) });
      return json(result);
    },
  );

  server.registerTool(
    'form_audit',
    {
      title: t({ ru: 'Аудит форм', en: 'Form audit' }),
      description: t({
        ru: 'Формы по сценариям — пусто, негодное значение, исправление после ошибки, годное — с вводом по клавише: видна ли ошибка, снимается ли, не дёргается ли, не наезжает ли. Отправка перехвачена.',
        en: 'Forms through scenarios — empty, an invalid value, fixing after an error, valid — typed key by key: is the error visible, does it clear, does it jitter or overlap. Submission is intercepted.',
      }),
      inputSchema: {
        sessionId: z.string(),
        selector: z.string().optional().describe(d('Какие формы (form)')),
        open: z
          .array(stepSchema)
          .optional()
          .describe(d('Шаги browser_act, открывающие форму')),
        values: z
          .record(z.string())
          .optional()
          .describe(d('Годные значения: селектор или name → значение')),
        submit: z
          .enum(['intercept', 'real', 'none'])
          .optional()
          .describe(d('intercept — перехватить (по умолчанию), real — на сервер, none — не отправлять')),
        maxForms: z.number().optional().describe(d('Сколько форм (5)')),
      },
    },
    async ({ sessionId, selector, open, values, submit, maxForms }) => {
      const session = getSession(sessionId);
      const url = session.page.url();
      const result = await auditForms(session, { selector, open, values, submit, maxForms });
      if (!selector && !open?.length) recordForms(url, result);
      return json(result);
    },
  );

  server.registerTool(
    'computed_styles',
    {
      title: t({ ru: 'Вычисленные стили', en: "Computed styles" }),
      description: t({
        ru: 'Геометрия и итоговые CSS-свойства элемента — чтобы понять, почему блок не там, где ожидается. Умеет псевдоэлементы (::before, ::after) и разом все совпадения селектора.',
        en: "Geometry and final CSS properties of an element — to understand why a block is not where it is expected. Handles pseudo-elements (::before, ::after) and all matches of a selector at once.",
      }),
      inputSchema: {
        sessionId: z.string(),
        selector: z.string(),
        props: z.array(z.string()).optional(),
        pseudo: z
          .enum(['::before', '::after', '::marker', '::placeholder', '::selection', '::first-line', '::first-letter'])
          .optional()
          .describe(d('Смотреть псевдоэлемент, а не сам элемент')),
        all: z.boolean().optional().describe(d('Все совпадения селектора, а не только первое')),
        maxItems: z.number().optional(),
      },
    },
    async ({ sessionId, selector, props, pseudo, all, maxItems }) =>
      json(await computedStyles(getSession(sessionId).page, selector, props, { pseudo, all, maxItems })),
  );

  server.registerTool(
    'matched_rules',
    {
      title: t({ ru: 'Какое правило победило', en: "Which rule won" }),
      description: t({
        ru: "Какое CSS-правило победило и где оно объявлено: селектор, специфичность, файл и строка, а по каждому свойству — кто перебил кого. Отвечает на вопрос «почему моя правка не применилась», на который getComputedStyle не отвечает.",
        en: "Which CSS rule won and where it is declared: selector, specificity, file and line, and for each property who overrode whom. Answers the question \"why did my change not apply\", which getComputedStyle cannot answer.",
      }),
      inputSchema: {
        sessionId: z.string(),
        selector: z.string(),
        pseudo: z
          .enum(['::before', '::after', '::marker', '::placeholder', '::selection', '::first-line', '::first-letter'])
          .optional(),
        properties: z
          .array(z.string())
          .optional()
          .describe(d('Интересующие свойства, например ["z-index","position"]. Без них показываются только конфликты')),
        maxRules: z.number().optional(),
      },
    },
    async ({ sessionId, selector, pseudo, properties, maxRules }) =>
      json(await matchedRules(getSession(sessionId).page, { selector, pseudo, properties, maxRules })),
  );

  server.registerTool(
    'element_layers',
    {
      title: t({ ru: 'Слои и перекрытия', en: "Layers and overlaps" }),
      description: t({
        ru: "Почему элемента не видно и кто лежит сверху. Отдельно предупреждает про мёртвый z-index: заданный на position: static или посчитанный внутри чужого стек-контекста.",
        en: "Why an element is invisible and who lies on top of it. Warns separately about a dead z-index: set on position: static, or resolved inside somebody else stacking context.",
      }),
      inputSchema: {
        sessionId: z.string(),
        selector: z.string(),
        pseudo: z
          .enum(['::before', '::after', '::marker', '::placeholder'])
          .optional()
          .describe(d('Разбирать псевдоэлемент, а не сам элемент')),
        maxItems: z.number().optional(),
      },
    },
    async ({ sessionId, selector, pseudo, maxItems }) =>
      json(await elementLayers(getSession(sessionId).page, { selector, pseudo, maxItems })),
  );

  server.registerTool(
    'layout_diff',
    {
      title: t({ ru: 'Геометрия до и после правки', en: 'Geometry before and after an edit' }),
      description: t({
        ru: 'Проверка одной правки: save — снимок блока до неё, compare — после; ответ — что сдвинулось и на сколько, что пропало и появилось, какие стили поменялись. watch — кто менял размер и положение за duration мс.',
        en: 'Checks one edit: save snapshots the block before it, compare after; the answer is what moved and by how much, what vanished or appeared and which styles changed. watch — who changed size and position over duration ms.',
      }),
      inputSchema: {
        sessionId: z.string(),
        action: z.enum(['save', 'compare', 'watch']).describe(d('save — снимок до правки, compare — после, watch — следить duration мс')),
        duration: z.number().optional().describe(d('Для watch: сколько мс следить (3000, до 30000)')),
        selector: z.string().optional().describe(d('Корень снимка; при compare берётся из сохранённого. По умолчанию body')),
        name: z.string().optional().describe(d('Имя снимка в сессии, по умолчанию default')),
        threshold: z.number().optional().describe(d('Порог сдвига в px, по умолчанию 1')),
        highlight: z.boolean().optional().describe(d('Кадр блока с обводкой изменившегося')),
        update: z.boolean().optional().describe(d('После compare сохранить новый снимок под тем же именем — для следующей правки')),
        maxItems: z.number().optional(),
      },
    },
    async ({ sessionId, action, selector, name = 'default', threshold = 1, highlight = false, update = false, maxItems = 30, duration }) => {
      const session = getSession(sessionId);
      if (action === 'watch') {
        const watched = await watchLayout(session.page, { selector: selector || 'body *', duration: duration ?? 3000, threshold, maxItems });
        if (watched.error) throw new Error(watched.error);
        return json({
          ...watched,
          ...(duration > WATCH_MAX_MS ? { durationNote: `Предел наблюдения ${WATCH_MAX_MS} мс: дольше — несколькими вызовами.` } : {}),
          ...(session.motionFrozen && !watched.changed
            ? { motionNote: 'Сессия с замороженным движением: анимации и переходы остановлены, и наблюдать в ней почти нечего. Для анимаций — сессия с animations: "allow".' }
            : {}),
        });
      }
      session.layoutSnapshots ??= new Map();
      if (action === 'save') {
        const snap = await snapshotTree(session.page, selector || 'body');
        session.layoutSnapshots.set(name, snap);
        return json({
          saved: name,
          selector: snap.selector,
          nodes: snap.count,
          ...(snap.truncated ? { truncated: true, note: 'Узлов больше предела — снимок неполный. Сузьте selector до блока, который правите.' } : {}),
        });
      }
      const before = session.layoutSnapshots.get(name);
      if (!before) {
        const known = [...session.layoutSnapshots.keys()];
        throw new Error(`Снимка "${name}" нет${known.length ? ` — есть: ${known.join(', ')}` : ''}. Сначала layout_diff с action: "save".`);
      }
      const root = selector || before.selector;
      const after = await snapshotTree(session.page, root);
      const diff = diffTrees(before, after, { threshold, maxItems });
      if (update) session.layoutSnapshots.set(name, after);
      const shot = highlight && !diff.unchanged ? await highlightDiff(session.page, root, diff, { name: `diff-${name}` }) : null;
      return json({
        name,
        selector: root,
        ...(before.url !== after.url ? { urlChanged: { before: before.url, after: after.url } } : {}),
        ...diff,
        ...(shot ? { highlight: shot } : {}),
        ...(diff.unchanged ? { note: 'Геометрия и стили блока не изменились: правка не доехала до страницы (HMR, кэш) или меняет то, чего снимок не видит.' } : {}),
      });
    },
  );

  server.registerTool(
    'layout_stress',
    {
      title: t({ ru: 'Прогон контентом', en: 'Content stress test' }),
      description: t({
        ru: 'Подменяет содержимое живой страницы и смотрит, что сломается: текст длиннее и пустой, слово без переносов, список из двенадцати элементов и из одного, вертикальная и битая картинка, набор ширин. Показывает только то, что появилось от подмены, и возвращает страницу в исходное состояние.',
        en: 'Replaces the content of a live page and watches what breaks: longer and empty text, a word with no break opportunities, a list of twelve items and of one, a vertical and a broken image, a range of widths. Reports only what the replacement caused and puts the page back as it was.',
      }),
      inputSchema: {
        sessionId: z.string(),
        scenarios: z
          .array(z.enum(STRESS_SCENARIOS))
          .optional()
          .describe(d('Какие сценарии гонять. По умолчанию все: text, lists, images, widths')),
        selectors: z
          .array(z.string())
          .optional()
          .describe(d('Что подменять. Без них стенд выбирает сам: тексты, списки и картинки страницы')),
        factor: z.number().optional().describe(d('Во сколько раз удлинять текст. По умолчанию 3')),
        items: z.number().optional().describe(d('До скольких элементов раздувать список. По умолчанию 12')),
        widths: z.array(z.number()).optional().describe(d('Ширины для прогона. По умолчанию от 320 до 1440')),
        maxItems: z.number().optional().describe(d('Сколько находок показывать на сценарий. По умолчанию 20')),
      },
    },
    async ({ sessionId, scenarios, selectors, factor, items, widths, maxItems }) =>
      json(
        await runStress(getSession(sessionId).page, {
          ...(scenarios ? { scenarios } : {}),
          ...(selectors ? { selectors } : {}),
          ...(factor ? { factor } : {}),
          ...(items ? { items } : {}),
          ...(widths ? { widths } : {}),
          ...(maxItems ? { maxItems } : {}),
        }),
      ),
  );

  /*
   * Проверка интерактива — именно проверка, а не набор ручных кликов.
   *
   * browser_act и browser_eval позволяли это и раньше, но агент должен был сам догадаться их
   * применить и сам придумать, что считать нормой. Придумывалось правдоподобно и неверно: про
   * слайдер с нулём слайдов было написано связное объяснение, почему он «работает, просто
   * заблокирован».
   */
  server.registerTool(
    'interaction_audit',
    {
      title: t({ ru: 'Прогон интерактива', en: 'Interaction check' }),
      description: t({
        ru: 'Нажимает и наводит на всё интерактивное и отвечает, что изменилось в DOM и за сколько. Находит то, чего не видно на снимке: кнопку без обработчика, слайдер, который не листает, переход, который на деле переключается одним кадром. Нужна сессия с animations: "allow" — на замороженной странице мерить нечего.',
        en: 'Clicks and hovers everything interactive and reports what changed in the DOM and how long it took. Finds what a screenshot cannot show: a button with no handler, a slider that does not slide, a transition that in fact switches in a single frame. Needs a session with animations: "allow" — on a frozen page there is nothing to measure.',
      }),
      inputSchema: {
        sessionId: z.string(),
        selectors: z
          .array(z.string())
          .optional()
          .describe(d('Что прокликать. Без них стенд выбирает сам: ARIA-состояния, переходы и обработчики')),
        actions: z.array(z.enum(INTERACTION_ACTIONS)).optional().describe(d('Какие действия пробовать. По умолчанию click')),
        maxTargets: z.number().optional().describe(d('Сколько элементов обойти. По умолчанию 30')),
        timeoutMs: z.number().optional().describe(d('Сколько ждать, пока движение уляжется, мс. По умолчанию 1200')),
        maxItems: z.number().optional().describe(d('Сколько находок показывать на сценарий. По умолчанию 20')),
        ignore: z
          .array(z.string())
          .optional()
          .describe(d('Не считать изменения внутри этих элементов: фоновая анимация, слайдер-автоплей. canvas и video не считаются всегда')),
      },
    },
    async ({ sessionId, selectors, actions, maxTargets, timeoutMs, maxItems, ignore }) => {
      const session = getSession(sessionId);
      /*
       * Отказ, а не молчаливый прогон по нулям.
       *
       * На замороженной странице переход через сто миллисекунд уже в конечном состоянии, и
       * замер даст ровную ложь: «всё мгновенно». Ответ с рецептом дешевле такого замера.
       */
      if (session.motionFrozen) {
        throw new Error(
          'Страница открыта с замороженным движением, и мерить на ней нечего: переходы уже в конечном состоянии. ' +
            'Переоткройте переход через browser_goto с animations: "allow" (или сессию через browser_open с тем же условием) и повторите.',
        );
      }
      const url = session.page.url();
      const result = await runInteractions(session.page, {
        ...(selectors ? { selectors } : {}),
        ...(actions ? { actions } : {}),
        ...(maxTargets ? { maxTargets } : {}),
        ...(timeoutMs ? { timeoutMs } : {}),
        ...(maxItems ? { maxItems } : {}),
        ...(ignore?.length ? { ignore } : {}),
      });
      recordInteraction(url, result, interactionScope(selectors, actions));
      return json({
        session: { animations: 'allow', listenersVisible: false },
        ...result,
        note:
          'Обработчики, повешенные через addEventListener, из страницы не видны — такие элементы попадают в обход только по ARIA, переходам или onclick. ' +
          'Время меряется по кадрам, а не по объявленной длительности: то, что не двигается и не гаснет (цвет, тень, фон), даст durationMs: 0 при работающем переходе. ' +
          'kind: noMotion — DOM ответил, но геометрия не менялась; мутации внутри canvas, video и ignore не считаются, фоновых fixed- и sticky-слоёв — идут в ambient. ' +
          'Ховер сверяется по computed styles цели и потомков (fill и stroke у SVG тоже) и по кадру цели: «ответил стилем» — со списком styles; hoverInvisible — правило :hover есть, а видимо ничего не меняется.',
      });
    },
  );
}
