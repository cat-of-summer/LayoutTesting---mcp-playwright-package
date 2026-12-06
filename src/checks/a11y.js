import { AxeBuilder } from '@axe-core/playwright';
import pa11y from 'pa11y';
import { CONFIG } from '../config.js';

const CHROME_ARGS = ['--no-sandbox', '--disable-setuid-sandbox'];

/**
 * axe-core работает внутри уже открытой страницы, поэтому видит её в том же
 * состоянии, что и скриншот: после логина, раскрытых меню и прочего.
 */
export async function runAxe(page, { tags = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'], include, exclude, ignore, maxNodes = 10 } = {}) {
  let builder = new AxeBuilder({ page });
  if (tags?.length) builder = builder.withTags(tags);
  if (include) for (const sel of [].concat(include)) builder = builder.include(sel);
  if (exclude) for (const sel of [].concat(exclude)) builder = builder.exclude(sel);

  const results = await builder.analyze();

  const ignored = ignore?.length ? await applyIgnore(page, results.violations, ignore) : [];

  const violations = results.violations.filter((v) => v.nodes.length).map((v) => ({
    id: v.id,
    impact: v.impact,
    help: v.help,
    helpUrl: v.helpUrl,
    tags: v.tags.filter((t) => t.startsWith('wcag')),
    nodeCount: v.nodes.length,
    nodes: v.nodes.slice(0, maxNodes).map((n) => ({
      target: n.target.join(' '),
      html: n.html.slice(0, 200),
      summary: (n.failureSummary || '').split('\n').filter(Boolean).slice(0, 3).join(' / '),
    })),
  }));

  const bySeverity = { critical: 0, serious: 0, moderate: 0, minor: 0 };
  for (const v of violations) if (bySeverity[v.impact] !== undefined) bySeverity[v.impact] += v.nodeCount;

  return {
    url: results.url,
    total: violations.reduce((sum, v) => sum + v.nodeCount, 0),
    bySeverity,
    passes: results.passes.length,
    incomplete: results.incomplete.length,
    ...(ignored.length ? { ignored } : {}),
    violations,
  };
}

/**
 * Списание известных ложных срабатываний: белый текст на градиентной кнопке и бейдже акции axe
 * мерит по соседнему цвету и ругается на то, что глазу читается. Узел уходит из нарушения, если
 * он сам или его предок подходит под селектор (и правило названо, когда названы rules).
 * Нарушение без узлов пропадает целиком; число списанного и причина остаются в ответе.
 */
async function applyIgnore(page, violations, ignore) {
  const report = ignore.map((rule) => ({ selector: rule.selector, reason: rule.reason, removed: {} }));
  for (const violation of violations) {
    const kept = [];
    for (const node of violation.nodes) {
      /* Узел в iframe или теневом корне адресуется цепочкой и не сверяется: он остаётся в отчёте. */
      const target = node.target.length === 1 && typeof node.target[0] === 'string' ? node.target[0] : null;
      const hits = target
        ? await page.evaluate(
            ({ target, selectors }) => {
              const el = document.querySelector(target);
              return selectors.map((sel) => {
                try {
                  return Boolean(el?.closest(sel));
                } catch {
                  return false;
                }
              });
            },
            { target, selectors: ignore.map((rule) => rule.selector) },
          )
        : [];
      const index = ignore.findIndex((rule, i) => hits[i] && (!rule.rules?.length || rule.rules.includes(violation.id)));
      if (index === -1) {
        kept.push(node);
        continue;
      }
      report[index].removed[violation.id] = (report[index].removed[violation.id] || 0) + 1;
    }
    violation.nodes = kept;
  }
  return report;
}

/**
 * pa11y поднимает собственный браузер, поэтому проверяет URL, а не сессию.
 * Ценен вторым набором правил (HTML CodeSniffer) — он ловит не то же, что axe.
 */
export async function runPa11y(url, { standard = 'WCAG2AA', viewport, timeout = 45000, maxIssues = 50 } = {}) {
  const results = await pa11y(url, {
    standard,
    timeout,
    chromeLaunchConfig: {
      executablePath: CONFIG.chromePath,
      args: CHROME_ARGS,
    },
    viewport: viewport || { width: 1440, height: 900 },
    includeWarnings: true,
    includeNotices: false,
  });

  const issues = results.issues.slice(0, maxIssues).map((i) => ({
    type: i.type,
    code: i.code,
    message: i.message,
    selector: i.selector,
    context: (i.context || '').slice(0, 160),
  }));

  return {
    url: results.pageUrl,
    total: results.issues.length,
    byType: {
      error: results.issues.filter((i) => i.type === 'error').length,
      warning: results.issues.filter((i) => i.type === 'warning').length,
      notice: results.issues.filter((i) => i.type === 'notice').length,
    },
    issues,
  };
}
