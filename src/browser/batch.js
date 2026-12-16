/**
 * Пакет шагов browser_act: несколько действий одним вызовом.
 *
 * Каждое действие отдельным вызовом — это сотни миллисекунд между ними на круг до агента и
 * обратно. В игре в реальном времени эта задержка меняет результат: восемь пробелов в
 * танчиках, разнесённые по восьми вызовам, — другая игра, чем восемь пробелов подряд. Агенты
 * обходили это через browser_eval с dispatchEvent и setTimeout внутри (в журнале таких 85), а
 * синтетические события страница отличает по isTrusted.
 *
 * Здесь шаги идут подряд в одном процессе, паузы — wait с duration, промежуточные кадры —
 * screenshot, чтение состояния игры — eval, проверка — expect, переход — goto и reload. Время
 * каждого шага отдаётся от начала пакета. С expect пакет становится тестом: сохраняется под
 * именем (scenarios.js) и прогоняется снова, а ответ говорит passed или первое, что не сошлось.
 */
import { z } from 'zod';
import { ACTIONS, BUTTONS, perform, releaseHeld, suggestAction } from './act.js';
import { evaluateOnPage } from './evaluate.js';
import { takeScreenshot } from '../checks/visual.js';
import { isLiveSession } from './stabilize.js';
import { newRunId, slug } from '../artifacts.js';
import { downloadCommand, exportFile } from '../exports.js';
import { gotoAndSettle } from './pool.js';

/** Больше — это уже сценарий, а не пакет: его пишут кодом и гоняют иначе. */
export const MAX_STEPS = 200;

/** Значение eval в пакете: шагов много, и один innerHTML не должен вытеснить остальные. */
const MAX_EVAL_CHARS = 4000;

/** Кадров в ответе пакета: каждый — сотни килобайт контекста. Остальные — по url. */
export const MAX_INLINE = 6;

/** Сколько expect ждёт условия по умолчанию. */
const EXPECT_MS = 5000;

/**
 * Строгая схема шага. В манифесте steps объявлен массивом объектов без полей — поля те же, что
 * у самого вызова, и платить за них в манифесте второй раз незачем. Проверяется здесь, а
 * лишнее поле — ошибка, а не молчание: опечатка в duration иначе дала бы паузу в ноль.
 */
export const STEP_ACTIONS = [...ACTIONS, 'screenshot', 'eval', 'expect', 'goto', 'reload'];

const stepParser = z
  .object({
    action: z.enum(STEP_ACTIONS),
    selector: z.string().optional(),
    value: z.string().optional(),
    files: z.array(z.string()).optional(),
    x: z.number().optional(),
    y: z.number().optional(),
    to: z.object({ x: z.number(), y: z.number() }).optional(),
    duration: z.number().nonnegative().optional(),
    timeout: z.number().optional(),
    force: z.boolean().optional(),
    button: z.enum(BUTTONS).optional(),
    /* screenshot */
    name: z.string().optional(),
    fullPage: z.boolean().optional(),
    clip: z.object({ x: z.number(), y: z.number(), width: z.number(), height: z.number() }).optional(),
    hide: z.array(z.string()).optional(),
    mask: z.array(z.string()).optional(),
    saveTo: z.string().optional(),
    inline: z.boolean().optional(),
    maxWidth: z.number().optional(),
    unstick: z.boolean().optional(),
    /* eval и expect */
    expression: z.string().optional(),
    /* goto */
    url: z.string().optional(),
    waitUntil: z.enum(['load', 'domcontentloaded', 'networkidle', 'commit']).optional(),
    /* Подпись шага в ответе: в сценарии на сорок шагов по номеру не понять, какой expect упал. */
    label: z.string().optional(),
  })
  .strict();

/*
 * Краткая запись шага.
 *
 * Описание steps перечисляло «screenshot (name, clip…), eval и expect (expression), goto (url),
 * reload», и агенты читали это как ключи шага: {action: "wait", duration: 200, screenshot: true},
 * {eval: "game.score"}. Строгая схема отвечала «Unrecognized key(s) in object: 'screenshot'» —
 * описание обещало то, чего схема не принимала. Теперь обе записи равноправны:
 *
 *   {screenshot: true | "имя" | {name, clip, …}}  — шаг screenshot;
 *   {eval: "выражение"}, {expect: "выражение" | {expression, timeout}} — eval и expect;
 *   {goto: "url"}, {reload: true}, {wait: мс | "селектор"} — переход, перезагрузка, пауза;
 *   {action: …, screenshot: …} и {action: …, eval: …} — действие, а следом кадр или чтение.
 *
 * Разворачивается до строгой проверки, поэтому опечатка в остальных полях по-прежнему ошибка.
 */
const SHORT_KEYS = ['screenshot', 'eval', 'expect', 'goto', 'reload', 'wait'];
/* Что может идти следом за действием в том же объекте: кадр после паузы, чтение после клика. */
const AFTER_KEYS = ['screenshot', 'eval', 'expect'];

function shortStep(key, value, i) {
  const fail = (what) => {
    throw new Error(`Шаг ${i}: ${key} — ${what}`);
  };
  const object = value && typeof value === 'object' && !Array.isArray(value);
  switch (key) {
    case 'screenshot':
      if (value === true) return { action: 'screenshot' };
      if (typeof value === 'string') return { action: 'screenshot', name: value };
      if (object) return { ...value, action: 'screenshot' };
      return fail('true, имя кадра или объект с полями кадра (name, clip, selector, fullPage, inline…)');
    case 'eval':
      if (typeof value === 'string') return { action: 'eval', expression: value };
      if (object) return { ...value, action: 'eval' };
      return fail('строка с выражением');
    case 'expect':
      if (typeof value === 'string') return { action: 'expect', expression: value };
      if (object) return { ...value, action: 'expect' };
      return fail('строка с выражением или {expression, timeout}');
    case 'goto':
      if (typeof value === 'string') return { action: 'goto', url: value };
      if (object) return { ...value, action: 'goto' };
      return fail('адрес строкой');
    case 'reload':
      if (value === true || value === undefined) return { action: 'reload' };
      if (object) return { ...value, action: 'reload' };
      return fail('true');
    case 'wait':
      if (typeof value === 'number') return { action: 'wait', duration: value };
      if (typeof value === 'string') return { action: 'wait', selector: value };
      if (object) return { ...value, action: 'wait' };
      return fail('пауза в мс числом или селектор строкой');
    default:
      return fail('неизвестная краткая запись');
  }
}

/** Развернуть краткую запись в один или два полных шага. Полная запись проходит как есть. */
export function expandStep(raw, i) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return [raw];
  if (raw.action === undefined) {
    const keys = SHORT_KEYS.filter((key) => key in raw);
    if (keys.length !== 1) return [raw];
    const [key] = keys;
    const { [key]: value, ...rest } = raw;
    const step = shortStep(key, value, i);
    /* Подпись и прочие поля рядом с краткой записью относятся к тому же шагу. */
    return [{ ...rest, ...step }];
  }
  const after = AFTER_KEYS.filter((key) => key in raw && key !== raw.action);
  if (!after.length) return [raw];
  const first = { ...raw };
  for (const key of after) delete first[key];
  return [first, ...after.map((key) => shortStep(key, raw[key], i))];
}

export function parseStep(raw, i) {
  const parsed = stepParser.safeParse(raw);
  if (parsed.success) return parsed.data;
  const issues = parsed.error.issues
    .map((issue) => {
      const where = issue.path.join('.') || 'шаг';
      const hint = where === 'action' && raw && typeof raw === 'object' ? suggestAction(raw.action, STEP_ACTIONS) : null;
      return `${where}: ${issue.message}${hint ? ` — ${hint}` : ''}`;
    })
    .join('; ');
  throw new Error(`Шаг ${i}: ${issues}`);
}

/** Проверить пакет целиком, не выполняя: ошибка в десятом шаге не должна оставить страницу посреди сценария. */
export function parseSteps(steps) {
  if (!Array.isArray(steps) || !steps.length) throw new Error('steps — непустой массив шагов.');
  if (steps.length > MAX_STEPS) throw new Error(`В пакете ${steps.length} шагов, предел ${MAX_STEPS}. Разбейте на несколько вызовов.`);
  const parsed = steps.flatMap((raw, i) => {
    const expanded = expandStep(raw, i);
    return expanded.map((one) => {
      const step = parseStep(one, i);
      /* Номер шага в переданном пакете: краткая запись {action, screenshot} даёт два шага. */
      if (expanded.length > 1) Object.defineProperty(step, 'of', { value: i, enumerable: false });
      return step;
    });
  });
  if (parsed.length > MAX_STEPS) throw new Error(`После разворота краткой записи в пакете ${parsed.length} шагов, предел ${MAX_STEPS}. Разбейте на несколько вызовов.`);
  for (const [i, step] of parsed.entries()) {
    if (step.action === 'goto' && !step.url) throw new Error(`Шаг ${i}: для goto нужен url.`);
    if ((step.action === 'expect' || step.action === 'eval') && !step.expression) throw new Error(`Шаг ${i}: для ${step.action} нужен expression.`);
  }
  return parsed;
}

/**
 * Выполнить шаги по порядку. На первой ошибке — стоп: дальше шаги шли бы по состоянию, которого
 * агент не ждёт. Выполненное возвращается вместе с ошибкой, чтобы не повторять его вслепую, а
 * зажатые кнопки и клавиши отпускаются: иначе они висели бы до конца сессии.
 *
 * inline — пути кадров, которые надо вложить в ответ; вкладывает вызывающий (tools/session.js),
 * потому что ответ с картинками собирается не через json().
 */
export async function runSteps(session, steps) {
  const parsed = parseSteps(steps);
  const hasExpect = parsed.some((step) => step.action === 'expect');

  const started = Date.now();
  const done = [];
  const inline = [];
  let skippedInline = 0;
  let runId = null;
  for (const [i, step] of parsed.entries()) {
    const at = Date.now() - started;
    try {
      let out;
      if (step.action === 'screenshot') {
        runId ??= newRunId('steps');
        out = await shoot(session, step, i, runId);
        if (step.inline) {
          if (inline.length < MAX_INLINE) inline.push({ i, path: out.path, maxWidth: step.maxWidth });
          else skippedInline += 1;
        }
      } else if (step.action === 'eval') {
        out = await evaluate(session, step);
      } else if (step.action === 'expect') {
        out = await expect(session, step);
      } else if (step.action === 'goto' || step.action === 'reload') {
        out = await navigate(session, step);
      } else {
        out = await perform(session, step);
      }
      done.push({ i, ...(step.of !== undefined ? { of: step.of } : {}), ...(step.label ? { label: step.label } : {}), atMs: at, ms: Date.now() - started - at, ...out });
    } catch (err) {
      const released = await releaseHeld(session);
      return {
        steps: done,
        ...(hasExpect ? { passed: false } : {}),
        failed: { i, ...(step.of !== undefined ? { of: step.of } : {}), action: step.action, ...(step.label ? { label: step.label } : {}), atMs: at, error: err.message, ...(err.actual !== undefined ? { actual: err.actual } : {}) },
        ...(released.length ? { released, releasedNote: 'Пакет оборвался с зажатым: отпущено, чтобы кнопка не висела до конца сессии.' } : {}),
        ...(inline.length ? { inline } : {}),
      };
    }
  }
  return {
    steps: done,
    ...(hasExpect ? { passed: true } : {}),
    totalMs: Date.now() - started,
    ...(inline.length ? { inline } : {}),
    ...(skippedInline ? { inlineNote: `Вложено ${MAX_INLINE} кадров, ещё ${skippedInline} — только по url: каждый кадр в ответе стоит сотни килобайт контекста.` } : {}),
  };
}

async function shoot(session, step, i, runId) {
  const name = step.name || `step-${i}`;
  const shot = await takeScreenshot(session.page, {
    runId,
    name: `${slug(name)}__${slug(session.key)}`,
    fullPage: step.fullPage ?? false,
    reveal: !isLiveSession(session) || step.fullPage === true,
    selector: step.selector,
    clip: step.clip,
    hide: step.hide,
    mask: step.mask,
    unstick: step.unstick,
    maxWidth: step.maxWidth,
    timeout: step.timeout,
  });
  const out = { action: 'screenshot', ...(step.selector ? { selector: step.selector } : {}), ...shot, ...(shot.url ? { download: downloadCommand(shot.url) } : {}) };
  if (step.saveTo) out.savedTo = await exportFile(shot.path, step.saveTo, { url: shot.url });
  return out;
}

function clipValue(result) {
  const serialized = JSON.stringify(result.value ?? null) ?? 'null';
  if (serialized.length <= MAX_EVAL_CHARS) return { type: result.type, value: result.value ?? null, ...(result.note ? { note: result.note } : {}) };
  return {
    type: result.type,
    value: serialized.slice(0, MAX_EVAL_CHARS),
    truncated: true,
    note: `Значение — ${serialized.length} символов, показаны первые ${MAX_EVAL_CHARS}. Верните нужные поля, а не узел целиком.`,
  };
}

async function evaluate(session, step) {
  return { action: 'eval', ...clipValue(await evaluateOnPage(session.page, step.expression)) };
}

/**
 * Проверка: выражение должно стать истинным за timeout. Опрос, а не один замер: попап
 * открывается анимацией, корзина пересчитывается запросом, и замер сразу после клика ловил бы
 * середину. Не дождались — ошибка с последним значением: «ждали true, было 0» объясняет больше,
 * чем «условие не выполнилось».
 */
async function expect(session, step) {
  const timeout = step.timeout ?? EXPECT_MS;
  const started = Date.now();
  let last;
  for (;;) {
    last = await evaluateOnPage(session.page, step.expression).catch((err) => ({ type: 'error', value: err.message.split('\n')[0] }));
    if (last.type !== 'error' && last.value) return { action: 'expect', expression: step.expression, ms: Date.now() - started };
    if (Date.now() - started >= timeout) break;
    await session.page.waitForTimeout(100);
  }
  const shown = clipValue(last);
  const err = new Error(
    last.type === 'error'
      ? `expect: выражение ${step.expression} падает: ${last.value}`
      : `expect: ${step.expression} не стало истинным за ${timeout} мс, последнее значение — ${JSON.stringify(shown.value)}`,
  );
  err.actual = shown.value;
  throw err;
}

/** Переход внутри пакета: сжатый итог вместо полного ответа browser_goto. */
async function navigate(session, step) {
  const url = step.action === 'reload' ? session.page.url() : step.url;
  const nav = await gotoAndSettle(session, url, { waitUntil: step.waitUntil, ...(step.timeout ? { timeout: step.timeout } : {}) });
  return {
    action: step.action,
    url: nav.url,
    status: nav.status,
    ...(nav.title ? { title: nav.title } : {}),
    ...(nav.navigationTimedOut ? { navigationTimedOut: true, note: nav.note } : {}),
    ...(nav.warnings?.failedRequests ? { failedRequests: nav.warnings.failedRequests } : {}),
    ...(nav.staleAssets ? { staleAssets: nav.staleAssets } : {}),
    ...(nav.scriptWarnings ? { scriptWarnings: nav.scriptWarnings } : {}),
  };
}
