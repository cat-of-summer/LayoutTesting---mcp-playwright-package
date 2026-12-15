/**
 * browser_eval по списку адресов: прогресс, бюджет времени, ожидание отрисовки и повтор перехода.
 *
 * Отзыв, ради которого это вынесено из обработчика: прогон по 13 страницам дважды упёрся в
 * пятиминутный таймаут клиента и не вернул ничего - ни одной снятой страницы, ни слова о том,
 * где застрял. На SPA скрипт срабатывал до рендера, и getComputedStyle получал null. А
 * ERR_ABORTED и "interrupted by another navigation" на одном адресе стенд отдавал ошибкой, хотя
 * второй заход проходит.
 *
 * Поэтому здесь:
 * - после каждой страницы - progress() (notifications/progress, если клиент прислал токен);
 * - потолок времени на вызов меньше типичного таймаута клиента: по нему - частичный ответ со
 *   списком не пройденных адресов;
 * - снятые страницы записываются в сессию по ходу, так что и оборванный клиентом вызов не
 *   пропадает: тот же вызов с resume: true заберёт их и пройдёт только остаток;
 * - waitFor перед скриптом: селектор или js: выражение;
 * - повтор перехода на временных ошибках, с пометкой retried.
 */
import { CONFIG } from '../config.js';
import { gotoAndSettle } from './pool.js';
import { evaluateOnPage } from './evaluate.js';
import { progress } from '../figma/progress.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const firstLine = (err) => String(err?.message ?? err).split('\n')[0];

/** Ошибки перехода, которые второй заход обычно снимает: гонка навигаций, сброс соединения, таймаут. */
const TRANSIENT =
  /net::ERR_(ABORTED|NETWORK_CHANGED|CONNECTION_RESET|CONNECTION_CLOSED|EMPTY_RESPONSE|TIMED_OUT|HTTP2_PROTOCOL_ERROR|SOCKET_NOT_CONNECTED)|interrupted by another navigation|Timeout \d+ms exceeded|frame was detached|NS_BINDING_ABORTED|Load request cancelled/i;

export const isTransientNavError = (message) => TRANSIENT.test(String(message || ''));

/** Пауза перед повтором: первая - секунда, вторая - две. */
const RETRY_PAUSES = [1000, 2000];

/**
 * Переход с повтором. Сервер, не приславший ни байта на документ, gotoAndSettle не роняет, а
 * возвращает navigationTimedOut без status - это тоже повод зайти ещё раз, но один: таймаут
 * перехода и так стоит десятки секунд.
 */
export async function gotoWithRetry(session, url, { retries = 2, deadline = Infinity, goto = gotoAndSettle } = {}) {
  let retried = 0;
  let reason = null;
  for (;;) {
    let navigation;
    try {
      navigation = await goto(session, url);
    } catch (err) {
      const pause = RETRY_PAUSES[retried] ?? 2000;
      if (retried >= retries || !isTransientNavError(err.message) || Date.now() + pause >= deadline) {
        if (retried) err.retried = retried;
        throw err;
      }
      reason = firstLine(err);
      retried += 1;
      await sleep(pause);
      continue;
    }
    const silent = navigation?.navigationTimedOut && !navigation.status;
    if (silent && retried < Math.min(1, retries) && Date.now() + CONFIG.defaultTimeout < deadline) {
      reason = 'сервер не ответил на документ';
      retried += 1;
      await sleep(RETRY_PAUSES[0]);
      continue;
    }
    return { navigation, retried, reason };
  }
}

/**
 * Дождаться отрисовки перед скриптом. Селектор - появления в DOM (attached: getComputedStyle
 * нужен узел, а не его видимость). "js: выражение" - пока не станет истинным; опрос своим
 * page.evaluate, а не waitForFunction: Runtime.evaluate не подпадает под CSP страницы.
 * Возвращает null, если дождались, иначе причину.
 */
export async function waitForReady(page, waitFor, timeout) {
  const spec = String(waitFor).trim();
  const until = Date.now() + Math.max(0, timeout);
  if (/^js:/i.test(spec)) {
    const expr = spec.slice(3).trim();
    for (;;) {
      try {
        if (await page.evaluate(`(async () => !!(${expr}))()`)) return null;
      } catch (err) {
        /* Синтаксис не исправится ожиданием; ReferenceError и пересоздание контекста - исправятся. */
        if (/SyntaxError|Unexpected token/i.test(err.message)) return `waitFor: ${firstLine(err)}`;
      }
      if (Date.now() >= until) return 'timeout';
      await sleep(100);
    }
  }
  try {
    await page.waitForSelector(spec, { state: 'attached', timeout: Math.max(1, until - Date.now()) });
    return null;
  } catch (err) {
    return /Timeout/i.test(err.message) ? 'timeout' : `waitFor: ${firstLine(err)}`;
  }
}

/** Сериализовать значение страницы в её долю общего предела ответа. */
function pageValue(result, budget, capped) {
  const serialized = JSON.stringify(result.value ?? null) ?? 'null';
  if (serialized.length <= budget) return { value: result.value ?? null };
  return { value: capped(serialized, budget), valueSerialized: true, truncated: true };
}

/** Ключ прогона: resume подхватывает только страницы того же скрипта с тем же ожиданием. */
const runKey = (source, waitFor) => JSON.stringify([source, waitFor ?? null]);

/**
 * Прогнать скрипт по адресам.
 *
 * Возвращает { pages, remaining, partial, resumed, stopReason }. pages - в порядке urls, только
 * пройденные; remaining - не пройденные адреса. Запись прогона живёт в session.evalRun и
 * пополняется после каждой страницы - до ответа, а не после него.
 */
export async function runOverUrls(
  session,
  source,
  urls,
  { waitFor, waitTimeout = 10000, timeLimit, resume = false, signal, capped, retries = 2, goto = gotoAndSettle } = {},
) {
  const started = Date.now();
  const limit = timeLimit > 0 ? timeLimit : CONFIG.evalUrlsBudgetMs;
  const deadline = started + limit;
  const budget = Math.max(500, Math.floor(CONFIG.maxTextBytes / urls.length));
  const key = runKey(source, waitFor);

  /* Оборванный клиентом вызов ещё может доделывать свою страницу: два перехода в одной вкладке
     дали бы ту самую "interrupted by another navigation". Ждём его, но недолго. */
  if (session.evalActive) await Promise.race([session.evalActive, sleep(CONFIG.defaultTimeout)]);

  const prev = resume && session.evalRun?.key === key ? session.evalRun : null;
  const run = { key, at: new Date().toISOString(), pages: new Map(prev ? prev.pages : []) };
  session.evalRun = run;

  const pages = [];
  const remaining = [];
  let resumed = 0;
  let stopReason = null;
  let spent = 0;
  let measured = 0;
  let straggler = null;

  let release;
  session.evalActive = new Promise((resolve) => {
    release = resolve;
  });
  try {
    for (let i = 0; i < urls.length; i += 1) {
      const url = urls[i];
      const cached = run.pages.get(url);
      if (cached && !cached.error) {
        pages.push({ ...cached, resumed: true });
        resumed += 1;
        continue;
      }
      if (stopReason) {
        remaining.push(url);
        continue;
      }
      if (signal?.aborted) {
        stopReason = 'aborted';
        remaining.push(url);
        continue;
      }
      /* Следующая страница, скорее всего, займёт столько же, сколько в среднем прошлые: не
         начинать ту, что заведомо не уложится. */
      const left = deadline - Date.now();
      const expected = measured ? spent / measured : 0;
      if (left <= 0 || (measured && expected > left)) {
        stopReason = 'timeLimit';
        remaining.push(url);
        continue;
      }

      const t0 = Date.now();
      const work = runPage(session, source, url, { waitFor, waitTimeout, deadline, budget, capped, retries, goto });
      let timer;
      let onAbort;
      const outcome = await Promise.race([
        work,
        new Promise((resolve) => {
          timer = setTimeout(() => resolve(null), Math.max(0, left));
          onAbort = () => resolve(null);
          signal?.addEventListener('abort', onAbort, { once: true });
        }),
      ]);
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (!outcome) {
        /* Страница не уложилась в остаток или клиент ушёл: она в remaining, а её переход
           доживает в фоне. */
        straggler = work.catch(() => {});
        stopReason = signal?.aborted ? 'aborted' : 'timeLimit';
        remaining.push(url);
        continue;
      }
      spent += Date.now() - t0;
      measured += 1;
      pages.push(outcome);
      run.pages.set(url, outcome);
      const mark = outcome.error ? `ошибка: ${outcome.error}` : outcome.waitFor === 'timeout' ? 'не дождались waitFor' : 'готово';
      progress(`${i + 1}/${urls.length} ${url} - ${mark}${outcome.retried ? ` (повтор ${outcome.retried})` : ''}`);
    }
  } finally {
    release();
    /* Недоделанная страница держит вкладку: следующий вызов дождётся её, а не столкнётся с ней. */
    session.evalActive = straggler;
    straggler?.then(() => {
      if (session.evalActive === straggler) session.evalActive = null;
    });
  }

  return { pages, remaining, resumed, stopReason, elapsedMs: Date.now() - started, limitMs: limit };
}

async function runPage(session, source, url, { waitFor, waitTimeout, deadline, budget, capped, retries, goto }) {
  let nav;
  try {
    nav = await gotoWithRetry(session, url, { retries, deadline, goto });
  } catch (err) {
    return { url, error: firstLine(err), ...(err.retried ? { retried: err.retried } : {}) };
  }
  const { navigation, retried, reason } = nav;
  const entry = {
    url,
    ...(navigation.status && navigation.status >= 400 ? { status: navigation.status } : {}),
    ...(navigation.navigationTimedOut && !navigation.status ? { error: 'сервер не прислал ответ на документ' } : {}),
  };
  const totalRetried = retried + (navigation.retried || 0);
  if (totalRetried) Object.assign(entry, { retried: totalRetried, ...(reason ? { retryReason: reason } : {}) });
  if (entry.error) return entry;
  try {
    if (waitFor) {
      const missed = await waitForReady(session.page, waitFor, Math.min(waitTimeout, Math.max(0, deadline - Date.now())));
      if (missed) entry.waitFor = missed;
    }
    const result = await evaluateOnPage(session.page, source);
    return {
      ...entry,
      type: result.type,
      ...pageValue(result, budget, capped),
      ...(result.note ? { note: result.note } : {}),
    };
  } catch (err) {
    return { ...entry, error: firstLine(err) };
  }
}
