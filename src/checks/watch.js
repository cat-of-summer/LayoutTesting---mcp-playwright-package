/**
 * Наблюдение за геометрией: какие элементы меняли размер и положение за N мс, когда и насколько.
 *
 * Отзыв с вёрстки Astro-сайта: «прыгает при загрузке» разбирали через web_vitals, а CLS говорит
 * число, но не называет, какой блок сдвинулся и на сколько. layout_diff сравнивает два снимка и
 * промежуточного не видит: блок, который вырос и вернулся, в нём неподвижен. Здесь каждый кадр
 * (requestAnimationFrame) замеряются элементы по селектору, ResizeObserver отмечает изменения
 * размера между кадрами, а PerformanceObserver layout-shift — сдвиги с их источниками
 * (LayoutShift.sources: узел, рамка до и после).
 *
 * Координаты — от начала документа, а не окна: прокрутка страницы движением блока не считается.
 */

export const WATCH_MAX_MS = 30000;
const WATCH_DEFAULT_MS = 3000;
const MAX_ELEMENTS = 300;
const MAX_CHANGES = 12;

export async function watchLayout(page, { selector = 'body *', duration = WATCH_DEFAULT_MS, threshold = 1, maxItems = 30 } = {}) {
  const ms = Math.max(100, Math.min(WATCH_MAX_MS, Math.round(duration)));
  return page.evaluate(
    async ({ selector, ms, threshold, maxItems, maxElements, maxChanges }) => {
      const cssPath = (el) => {
        if (!el || el.nodeType !== 1) return '(нет узла)';
        if (el.id) return `#${CSS.escape(el.id)}`;
        const parts = [];
        let node = el;
        while (node && node.nodeType === 1 && parts.length < 5) {
          if (node.id) {
            parts.unshift(`#${CSS.escape(node.id)}`);
            break;
          }
          let part = node.tagName.toLowerCase();
          const cls = (node.getAttribute('class') || '').trim().split(/\s+/).filter(Boolean)[0];
          if (cls) part += `.${CSS.escape(cls)}`;
          const parent = node.parentElement;
          if (parent) {
            const same = Array.from(parent.children).filter((c) => c.tagName === node.tagName);
            if (same.length > 1) part += `:nth-of-type(${same.indexOf(node) + 1})`;
          }
          parts.unshift(part);
          node = node.parentElement;
        }
        return parts.join(' > ');
      };
      let els;
      try {
        els = Array.from(document.querySelectorAll(selector));
      } catch (err) {
        return { error: `Селектор не разобран: ${err.message}` };
      }
      const total = els.length;
      els = els.slice(0, maxElements);
      const r = (n) => Math.round(n * 10) / 10;
      const measure = (el) => {
        const b = el.getBoundingClientRect();
        return { x: r(b.left + window.scrollX), y: r(b.top + window.scrollY), w: r(b.width), h: r(b.height) };
      };
      const t0 = performance.now();
      const state = new Map(els.map((el) => [el, { first: measure(el), last: measure(el), changes: [], resized: 0 }]));

      const ro = typeof ResizeObserver === 'function'
        ? new ResizeObserver((entries) => {
            for (const entry of entries) {
              const item = state.get(entry.target);
              if (item) item.resized += 1;
            }
          })
        : null;
      if (ro) for (const el of els) ro.observe(el);

      const shifts = [];
      let shiftObserver = null;
      try {
        shiftObserver = new PerformanceObserver((list) => {
          for (const entry of list.getEntries()) {
            if (entry.startTime < t0 || shifts.length >= 30) continue;
            shifts.push({
              at: Math.round(entry.startTime - t0),
              value: Math.round(entry.value * 10000) / 10000,
              hadRecentInput: entry.hadRecentInput || undefined,
              sources: (entry.sources || []).slice(0, 5).map((s) => ({
                node: cssPath(s.node),
                from: { x: Math.round(s.previousRect.x), y: Math.round(s.previousRect.y), w: Math.round(s.previousRect.width), h: Math.round(s.previousRect.height) },
                to: { x: Math.round(s.currentRect.x), y: Math.round(s.currentRect.y), w: Math.round(s.currentRect.width), h: Math.round(s.currentRect.height) },
              })),
            });
          }
        });
        shiftObserver.observe({ type: 'layout-shift', buffered: false });
      } catch {
        /* движок без layout-shift (firefox, webkit): остаются замеры по кадрам */
        shiftObserver = null;
      }

      const sample = () => {
        const at = Math.round(performance.now() - t0);
        for (const [el, item] of state) {
          if (!el.isConnected) {
            if (!item.removedAt) item.removedAt = at;
            continue;
          }
          const now = measure(el);
          const d = { dx: r(now.x - item.last.x), dy: r(now.y - item.last.y), dw: r(now.w - item.last.w), dh: r(now.h - item.last.h) };
          if (Math.max(Math.abs(d.dx), Math.abs(d.dy), Math.abs(d.dw), Math.abs(d.dh)) < threshold) continue;
          if (item.changes.length < maxChanges) item.changes.push({ at, ...Object.fromEntries(Object.entries(d).filter(([, v]) => v)) });
          else item.more = (item.more || 0) + 1;
          item.lastAt = at;
          item.firstAt ??= at;
          item.last = now;
        }
      };
      await new Promise((resolve) => {
        const tick = () => {
          sample();
          if (performance.now() - t0 >= ms) resolve();
          else requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
        /* Фоновая вкладка rAF не крутит: тогда замер по таймеру, чтобы наблюдение не повисло. */
        setTimeout(() => {
          sample();
          resolve();
        }, ms + 200);
      });
      if (ro) ro.disconnect();
      if (shiftObserver) shiftObserver.disconnect();

      /* Вложенные элементы двигаются вместе с предком — оставляем тех, чьё изменение своё. */
      const changed = [...state.entries()].filter(([, item]) => item.changes.length || item.removedAt !== undefined);
      const changedSet = new Set(changed.map(([el]) => el));
      const sameAs = (a, b) => a.changes.length === b.changes.length && a.changes.every((c, i) => c.at === b.changes[i].at && c.dx === b.changes[i].dx && c.dy === b.changes[i].dy && !c.dw && !c.dh);
      let withParent = 0;
      const own = changed.filter(([el, item]) => {
        for (let up = el.parentElement; up; up = up.parentElement) {
          if (!changedSet.has(up)) continue;
          if (sameAs(item, state.get(up))) {
            withParent += 1;
            return false;
          }
          break;
        }
        return true;
      });
      const elements = own
        .map(([el, item]) => {
          const final = item.last;
          return {
            selector: cssPath(el),
            first: item.first,
            final,
            delta: { dx: r(final.x - item.first.x), dy: r(final.y - item.first.y), dw: r(final.w - item.first.w), dh: r(final.h - item.first.h) },
            firstAt: item.firstAt,
            lastAt: item.lastAt,
            ...(item.removedAt !== undefined ? { removedAt: item.removedAt } : {}),
            ...(item.resized > 1 ? { resizeEvents: item.resized - 1 } : {}),
            changes: item.changes,
            ...(item.more ? { moreChanges: item.more } : {}),
          };
        })
        .sort((a, b) => (a.firstAt ?? 1e9) - (b.firstAt ?? 1e9));
      return {
        selector,
        durationMs: ms,
        watched: els.length,
        ...(total > els.length ? { notWatched: total - els.length } : {}),
        changed: elements.length,
        ...(withParent ? { movedWithParent: withParent } : {}),
        elements: elements.slice(0, maxItems),
        ...(elements.length > maxItems ? { more: elements.length - maxItems } : {}),
        ...(shiftObserver ? { layoutShifts: shifts } : { layoutShiftsNote: 'Движок не отдаёт layout-shift: источники сдвигов есть только в chromium.' }),
      };
    },
    { selector, ms, threshold, maxItems, maxElements: MAX_ELEMENTS, maxChanges: MAX_CHANGES },
  );
}
