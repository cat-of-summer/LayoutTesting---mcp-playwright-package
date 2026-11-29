import { CONFIG } from './config.js';
import { newRunId, writeJson, runDir, slug } from './artifacts.js';
import { createSession, closeSession, gotoAndSettle } from './browser/pool.js';
import { profileKey } from './browser/profile.js';
import { OUTSIDE_TOTAL, layoutAudit } from './checks/layout.js';
import { pageSnapshot } from './checks/snapshot.js';
import { takeScreenshot, compareWithBaseline } from './checks/visual.js';
import { runAxe, runPa11y } from './checks/a11y.js';
import { installVitalsCollector, readVitals, runLighthouse } from './checks/perf.js';
import { validateHtmlWithVnu, validateHtmlLocal } from './checks/static.js';
import { seoFromPage } from './seo/page.js';
import path from 'node:path';

export const ALL_CHECKS = ['layout', 'screenshot', 'visual', 'axe', 'pa11y', 'vitals', 'lighthouse', 'html', 'snapshot', 'seo'];

export function expandChecks(checks) {
  if (!checks || checks.length === 0) return ['layout', 'screenshot', 'axe', 'vitals'];
  if (checks.includes('all')) return [...ALL_CHECKS];
  const unknown = checks.filter((c) => !ALL_CHECKS.includes(c));
  if (unknown.length) {
    throw new Error(`Неизвестные проверки: ${unknown.join(', ')}. Доступны: ${ALL_CHECKS.join(', ')}, all`);
  }
  // visual без снимка бессмыслен — добираем сами.
  return checks.includes('visual') && !checks.includes('screenshot') ? [...checks, 'screenshot'] : checks;
}

/**
 * Один прогон: одна страница под одним профилем, набор проверок.
 * Используется и MCP-инструментом, и CLI, и каждой ячейкой матрицы.
 */
export async function runAudit({
  url,
  profile = {},
  checks = [],
  runId = newRunId(),
  name = 'page',
  fullPage = true,
  selector = null,
  mask = [],
  hide = [],
  updateBaseline = false,
  threshold = CONFIG.visualThreshold,
  waitUntil = 'load',
  timeout = CONFIG.defaultTimeout,
  baselineName = null,
} = {}) {
  const wanted = expandChecks(checks);
  const key = profileKey(profile);
  const session = await createSession(profile);
  const results = {};
  const errors = {};

  try {
    if (wanted.includes('vitals') || wanted.includes('lighthouse')) {
      await installVitalsCollector(session.page);
    }

    const nav = await gotoAndSettle(session, url, { waitUntil, timeout });
    results.navigation = nav;

    const safe = async (label, fn) => {
      try {
        results[label] = await fn();
      } catch (err) {
        errors[label] = err.message;
      }
    };

    if (wanted.includes('layout')) await safe('layout', () => layoutAudit(session.page));
    if (wanted.includes('snapshot')) await safe('snapshot', () => pageSnapshot(session.page));
    if (wanted.includes('seo')) await safe('seo', () => seoFromPage(session.page, session.lastResponse));
    if (wanted.includes('axe')) await safe('axe', () => runAxe(session.page));
    if (wanted.includes('vitals')) await safe('vitals', () => readVitals(session.page));

    if (wanted.includes('screenshot')) {
      await safe('screenshot', () =>
        takeScreenshot(session.page, {
          runId,
          name: `${slug(name)}__${slug(key)}`,
          fullPage,
          selector,
          mask,
          hide,
        }),
      );
    }

    if (wanted.includes('visual') && results.screenshot) {
      await safe('visual', () =>
        compareWithBaseline({
          runId,
          name: baselineName || name,
          profileKey: key,
          actualPath: results.screenshot.path,
          threshold,
          updateBaseline,
        }),
      );
    }

    if (wanted.includes('html')) {
      await safe('html', async () => {
        const html = await session.page.content();
        try {
          return { source: 'vnu', ...(await validateHtmlWithVnu(html)) };
        } catch (err) {
          // Контейнер vnu может быть не поднят — тогда отвечает встроенный валидатор.
          return { source: 'html-validate', fallbackReason: err.message, ...(await validateHtmlLocal(html)) };
        }
      });
    }

    if (wanted.includes('pa11y')) {
      await safe('pa11y', () => runPa11y(url, { viewport: session.profile.viewport }));
    }

    if (wanted.includes('lighthouse')) {
      await safe('lighthouse', () =>
        runLighthouse(url, {
          runId,
          name: `lighthouse__${slug(key)}`,
          preset: session.profile.viewport.width <= 480 ? 'mobile' : 'desktop',
        }),
      );
    }

    results.logs = {
      ...(session.lastResponse?.tampering ? { scriptTampering: session.lastResponse.tampering } : {}),
      errors: session.logs.errors,
      consoleErrors: session.logs.console.filter((c) => c.type === 'error'),
      failedRequests: session.logs.network.filter((n) => n.failure || (n.status && n.status >= 400)),
    };
  } finally {
    await closeSession(session.id);
  }

  const summary = summarize(results, errors);
  const report = {
    runId,
    url,
    name,
    profileKey: key,
    profile: session.profile,
    checks: wanted,
    unsupported: session.unsupported,
    summary,
    results,
    errors,
    at: new Date().toISOString(),
  };

  const dir = await runDir(runId);
  await writeJson(path.join(dir, `${slug(name)}__${slug(key)}.json`), report);
  return report;
}

export function summarize(results, errors = {}) {
  const s = {
    layoutIssues: results.layout?.total ?? null,
    documentOverflow: results.layout?.issues?.documentOverflow ? true : false,
    /* Разбивка по категориям: «эвристики вёрстки: 7» не говорило, что из семи две — подпись под картинкой. */
    layoutByCategory: layoutBreakdown(results.layout),
    /* Выпадение из ряда — подсказка посмотреть глазами: в вердикт и clean не входит. */
    alignmentHints: results.layout?.alignment?.total ?? null,
    axeViolations: results.axe?.total ?? null,
    pa11yErrors: results.pa11y?.byType?.error ?? null,
    htmlErrors: results.html?.byType?.error ?? null,
    cls: results.vitals?.cls ?? null,
    lcp: results.vitals?.lcp ?? null,
    performanceScore: results.lighthouse?.scores?.performance ?? null,
    seoScore: results.lighthouse?.scores?.seo ?? null,
    notIndexable: results.seo ? !results.seo.indexable : null,
    indexabilityReasons: results.seo?.reasons ?? [],
    visual: results.visual?.status ?? null,
    diffPercentage: results.visual?.diffPercentage ?? null,
    jsErrors: results.logs?.errors?.length ?? 0,
    failedRequests: results.logs?.failedRequests?.length ?? 0,
    /* Только явные метки WAF и фильтров: пустой inline-скрипт сам по себе не дефект. */
    scriptTampering: results.logs?.scriptTampering?.markers?.length ? results.logs.scriptTampering.markers.map((m) => m.kind) : null,
    navigationTimedOut: results.navigation?.navigationTimedOut ?? false,
    checkErrors: Object.keys(errors),
  };
  const problems = problemsOf(s);
  /*
   * Признак «всё чисто» — отдельное поле, а не сравнение verdict со строкой. Раньше
   * сводка матрицы и раскраска отчёта сверялись с литералом «проблем не найдено» в трёх
   * местах, и правка формулировки молча ломала агрегацию, не роняя ни одного теста.
   */
  s.clean = problems.length === 0;
  s.verdict = s.clean ? 'проблем не найдено' : problems.join('; ');
  /* «Проблем не найдено» читают как «смотреть нечего»: подсказки называются рядом, вердикт не трогают. */
  if (s.alignmentHints) s.lookAt = `выпадение из ряда: ${s.alignmentHints} — посмотреть глазами (results.layout.alignment)`;
  return s;
}

/** Ненулевые счётчики layout_audit, без служебных. */
function layoutBreakdown(layout) {
  if (!layout?.counts) return null;
  const out = Object.fromEntries(Object.entries(layout.counts).filter(([k, v]) => v && !OUTSIDE_TOTAL.includes(k)));
  return Object.keys(out).length ? out : null;
}

function problemsOf(s) {
  const problems = [];
  if (s.documentOverflow) problems.push('горизонтальный скролл');
  if (s.layoutIssues) {
    const parts = Object.entries(s.layoutByCategory || {}).map(([k, v]) => `${k} ${v}`).join(', ');
    problems.push(`эвристики вёрстки: ${s.layoutIssues}${parts ? ` (${parts})` : ''}`);
  }
  if (s.axeViolations) problems.push(`axe: ${s.axeViolations}`);
  // pa11y считался в сводку, но на вердикт не влиял: прогон с одним лишь pa11y всегда
  // рапортовал «проблем не найдено», сколько бы нарушений ни нашлось.
  if (s.pa11yErrors) problems.push(`pa11y: ${s.pa11yErrors}`);
  if (s.htmlErrors) problems.push(`невалидный HTML: ${s.htmlErrors}`);
  if (s.cls !== null && s.cls > 0.1) problems.push(`CLS ${s.cls}`);
  /* Оценка SEO считалась Lighthouse на каждом прогоне и никуда не попадала: в сводке был
     только performance. Порог тот же, что у остальных категорий Lighthouse. */
  if (s.seoScore !== null && s.seoScore < 90) problems.push(`Lighthouse SEO ${s.seoScore}`);
  if (s.notIndexable) problems.push(`страница не индексируется: ${s.indexabilityReasons.join(", ")}`);
  if (s.visual === 'diff') problems.push(`визуальное расхождение ${s.diffPercentage}%`);
  if (s.jsErrors) problems.push(`ошибок JS: ${s.jsErrors}`);
  if (s.failedRequests) problems.push(`неудачных запросов: ${s.failedRequests}`);
  if (s.navigationTimedOut) problems.push('страница не догрузилась до конца');
  if (s.scriptTampering) problems.push(`сервер вырезал код из HTML: ${s.scriptTampering.join(', ')} (results.logs.scriptTampering)`);
  return problems;
}
