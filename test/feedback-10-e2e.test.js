/**
 * Прогон в браузере: цвет в oklch и градиентный фон в layout_audit, списание ignore.
 * LT_BROWSER_TESTS=1 npm test
 */
import test from 'node:test';
import assert from 'node:assert/strict';

const enabled = process.env.LT_BROWSER_TESTS === '1';
const options = { skip: enabled ? false : 'нужен LT_BROWSER_TESTS=1 и установленный playwright' };

const HTML = `<!doctype html><meta charset="utf-8"><body style="margin:0">
<p id="ok" style="background:oklch(0.25 0.02 260);color:#fff;padding:8px;margin:0">Светлый текст на тёмном oklch-фоне</p>
<p id="bad" style="background:oklch(0.95 0.02 260);color:#fff;padding:8px;margin:0">Белый текст на светлом oklch-фоне</p>
<button id="grad" class="promo" style="background:linear-gradient(90deg,oklch(0.9 0.05 90),#fff);color:#fff;padding:8px;border:0">Белое на светлом градиенте</button>
</body>`;

test('oklch читается верно, градиент мерится по худшей точке, ignore списывает с причиной', options, async () => {
  const pool = await import('../src/browser/pool.js');
  const { layoutAudit } = await import('../src/checks/layout.js');
  const { runAxe } = await import('../src/checks/a11y.js');
  const session = await pool.createSession({});
  try {
    await session.page.setContent(HTML);
    const report = await layoutAudit(session.page, { alignment: false });
    const found = report.issues.lowContrast.map((i) => i.selector);
    assert.ok(found.some((s) => s.includes('bad')), 'белый на светлом oklch — находка');
    assert.ok(!found.some((s) => s.includes('ok')), 'светлый на тёмном oklch — не находка');
    assert.ok(report.issues.lowContrast.some((i) => i.gradient), 'градиент помечен');

    const ignored = await layoutAudit(session.page, { alignment: false, ignore: [{ selector: '.promo', reason: 'градиентная кнопка, проверено глазами' }] });
    assert.equal(ignored.counts.lowContrast, report.counts.lowContrast - 1);
    assert.equal(ignored.ignored[0].removed.lowContrast, 1);
    assert.match(ignored.ignored[0].reason, /глазами/);

    const axe = await runAxe(session.page, { ignore: [{ selector: '.promo', reason: 'градиентная кнопка, проверено глазами', rules: ['color-contrast'] }] });
    const nodes = axe.violations.flatMap((v) => v.nodes.map((n) => n.target));
    assert.ok(!nodes.some((t) => t.includes('grad') || t.includes('promo')), 'кнопка списана');
  } finally {
    await pool.closeAll();
  }
});
