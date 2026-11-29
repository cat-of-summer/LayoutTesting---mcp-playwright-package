/**
 * Поиск на странице: элементы по тексту, селектору и роли — и строка в исходниках CSS и JS.
 *
 * Без него поиск шёл через browser_eval с querySelectorAll и самописным обходом текста, а
 * вопрос «где это правило» — через curl в контейнере и grep. page_snapshot тут не помощник:
 * он отдаёт дерево целиком, и нужная кнопка тонет в двухстах строках.
 */

/* Работает внутри страницы: всё, что нужно, — здесь же, внешних ссылок у функции нет. */
function findInPage({ text, selector, role, limit }) {
  const roleOf = (el) => {
    const explicit = el.getAttribute('role');
    if (explicit) return explicit;
    const tag = el.tagName.toLowerCase();
    if (tag === 'input') {
      const type = (el.getAttribute('type') || 'text').toLowerCase();
      return { checkbox: 'checkbox', radio: 'radio', submit: 'button', button: 'button', search: 'searchbox' }[type] || 'textbox';
    }
    return (
      {
        a: el.hasAttribute('href') ? 'link' : null,
        button: 'button',
        h1: 'heading', h2: 'heading', h3: 'heading', h4: 'heading', h5: 'heading', h6: 'heading',
        img: 'img', nav: 'navigation', main: 'main', header: 'banner', footer: 'contentinfo',
        aside: 'complementary', form: 'form', table: 'table', ul: 'list', ol: 'list', li: 'listitem',
        select: 'combobox', textarea: 'textbox', label: 'label', dialog: 'dialog', section: 'region',
      }[tag] || null
    );
  };
  const cssPath = (el) => {
    if (el.id) return `#${CSS.escape(el.id)}`;
    const parts = [];
    let node = el;
    while (node && node.nodeType === 1 && parts.length < 5) {
      let part = node.tagName.toLowerCase();
      if (node.id) {
        parts.unshift(`#${CSS.escape(node.id)}`);
        break;
      }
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
  const short = (node) => {
    if (!node || !node.tagName) return null;
    const cls = typeof node.className === 'string' ? node.className.trim().split(/\s+/).filter(Boolean).slice(0, 2) : [];
    return node.tagName.toLowerCase() + (node.id ? `#${node.id}` : '') + cls.map((c) => `.${c}`).join('');
  };

  const needle = text ? text.toLowerCase() : null;
  const ATTRS = ['aria-label', 'alt', 'title', 'placeholder', 'value'];
  /* Текст элемента без потомков-элементов, плюс подписи в атрибутах: так находится самый
     глубокий носитель, а не body, html и все обёртки, которые его содержат. */
  const ownText = (el) =>
    Array.from(el.childNodes)
      .filter((n) => n.nodeType === 3)
      .map((n) => n.nodeValue)
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim();
  const textHit = (el) => {
    if (!needle) return '';
    const own = ownText(el);
    if (own.toLowerCase().includes(needle)) return own;
    for (const attr of ATTRS) {
      const value = el.getAttribute(attr);
      if (value && value.toLowerCase().includes(needle)) return `${attr}="${value}"`;
    }
    /* Текст, разбитый на <b>, <span>: у элемента целиком совпадает, у детей по отдельности нет. */
    const inner = (el.innerText || '').replace(/\s+/g, ' ').trim();
    if (inner.length < 300 && inner.toLowerCase().includes(needle)) {
      const deeper = Array.from(el.children).some((c) => (c.innerText || '').toLowerCase().includes(needle));
      if (!deeper) return inner;
    }
    return null;
  };

  let pool;
  try {
    pool = selector ? Array.from(document.querySelectorAll(selector)) : Array.from(document.body ? document.body.querySelectorAll('*') : []);
  } catch (err) {
    return { error: `Невалидный селектор: ${selector}` };
  }
  const found = [];
  let total = 0;
  for (const el of pool) {
    if (el.tagName === 'SCRIPT' || el.tagName === 'STYLE' || el.tagName === 'NOSCRIPT') continue;
    if (role && roleOf(el) !== role) continue;
    const hit = textHit(el);
    if (needle && hit === null) continue;
    total += 1;
    if (found.length >= limit) continue;
    const rect = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    const visible = rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none' && Number(style.opacity) > 0;
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    const inViewport = visible && cx >= 0 && cy >= 0 && cx < innerWidth && cy < innerHeight;
    let coveredBy = null;
    if (inViewport) {
      const top = document.elementFromPoint(cx, cy);
      if (top && top !== el && !el.contains(top) && !top.contains(el)) coveredBy = short(top);
    }
    let snippet = hit || (el.innerText || '').replace(/\s+/g, ' ').trim();
    if (needle && snippet.length > 120) {
      const at = snippet.toLowerCase().indexOf(needle);
      snippet = `${at > 40 ? '…' : ''}${snippet.slice(Math.max(0, at - 40), at + needle.length + 60)}…`;
    }
    found.push({
      selector: cssPath(el),
      tag: el.tagName.toLowerCase(),
      ...(roleOf(el) ? { role: roleOf(el) } : {}),
      ...(snippet ? { text: snippet.slice(0, 160) } : {}),
      box: { x: Math.round(rect.x + scrollX), y: Math.round(rect.y + scrollY), w: Math.round(rect.width), h: Math.round(rect.height) },
      visible,
      ...(visible ? { inViewport } : {}),
      ...(coveredBy ? { coveredBy } : {}),
    });
  }
  return { total, matches: found };
}

export async function findInDom(page, { text = null, selector = null, role = null, limit = 20 } = {}) {
  if (!text && !selector && !role) throw new Error('Нужен text, selector или role — что искать.');
  const result = await page.evaluate(findInPage, { text, selector, role, limit });
  if (result.error) throw new Error(result.error);
  return {
    total: result.total,
    matches: result.matches,
    ...(result.total > result.matches.length ? { note: `Показаны ${result.matches.length} из ${result.total}: сузьте selector или role, или поднимите limit.` } : {}),
  };
}

/** Строка поиска: /…/flags — регулярное выражение, иначе подстрока без учёта регистра. */
export function needleOf(query) {
  const m = /^\/(.+)\/([gimsuy]*)$/.exec(String(query));
  if (m) return new RegExp(m[1], m[2].includes('i') ? 'i' : '');
  const escaped = String(query).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(escaped, 'i');
}

/**
 * Совпадения в тексте файла: строка, колонка, фрагмент. Минифицированный CSS — одна строка на
 * сотню килобайт, поэтому фрагмент берётся вокруг совпадения, а не строкой целиком.
 */
export function grepText(source, re, { limit = 10 } = {}) {
  const out = [];
  const lines = String(source).split('\n');
  for (let n = 0; n < lines.length && out.length < limit; n += 1) {
    const line = lines[n];
    const m = re.exec(line);
    if (!m) continue;
    const col = m.index;
    const from = Math.max(0, col - 60);
    out.push({
      line: n + 1,
      column: col + 1,
      snippet: `${from > 0 ? '…' : ''}${line.slice(from, col + m[0].length + 80).trim()}${col + m[0].length + 80 < line.length ? '…' : ''}`,
    });
  }
  return out;
}

const MAX_FILES = 40;
const MAX_FILE_BYTES = 3 * 1024 * 1024;

/**
 * Поиск строки в исходниках, которые загрузила страница: внешние CSS и JS (по журналу сети),
 * inline style и script, исходный HTML ответа. Тела внешних файлов берутся через
 * context.request — с куками и доступом сессии.
 */
export async function findInSources(session, query, { limit = 30 } = {}) {
  if (!query) throw new Error('Для in: "sources" нужен text — что искать в исходниках.');
  const re = needleOf(query);
  const marks = session.logMarks?.network || 0;
  const urls = [];
  const seen = new Set();
  for (const entry of session.logs.network.slice(marks)) {
    if (!['stylesheet', 'script'].includes(entry.resourceType) || !entry.status || entry.status >= 400) continue;
    if (seen.has(entry.url) || !/^https?:/.test(entry.url)) continue;
    seen.add(entry.url);
    urls.push({ url: entry.url, type: entry.resourceType });
  }
  const scanned = { files: 0, inline: 0 };
  const matches = [];
  let skipped = 0;
  const add = (source, text) => {
    const hits = grepText(text, re, { limit: Math.max(1, limit - matches.length) });
    scanned[source.kind === 'stylesheet' || source.kind === 'script' ? 'files' : 'inline'] += 1;
    for (const hit of hits) if (matches.length < limit) matches.push({ ...source, ...hit });
  };

  for (const file of urls.slice(0, MAX_FILES)) {
    if (matches.length >= limit) break;
    try {
      const res = await session.context.request.get(file.url, { timeout: 10000 });
      if (!res.ok()) continue;
      const body = await res.body();
      if (body.length > MAX_FILE_BYTES) {
        skipped += 1;
        continue;
      }
      add({ kind: file.type, url: file.url }, body.toString('utf8'));
    } catch {
      skipped += 1;
    }
  }
  skipped += Math.max(0, urls.length - MAX_FILES);

  if (matches.length < limit) {
    const inline = await session.page
      .evaluate(() =>
        Array.from(document.querySelectorAll('style, script:not([src])')).map((el, i) => ({
          kind: el.tagName === 'STYLE' ? 'inline-style' : 'inline-script',
          index: i,
          text: el.textContent || '',
        })),
      )
      .catch(() => []);
    for (const block of inline) {
      if (matches.length >= limit) break;
      add({ kind: block.kind, index: block.index }, block.text);
    }
  }
  const raw = session.lastResponse?.body;
  if (raw && matches.length < limit) add({ kind: 'document', url: session.lastResponse.url }, raw);

  return {
    query: String(query),
    scanned,
    total: matches.length,
    matches,
    ...(skipped ? { skipped, skippedNote: `Не просмотрено файлов: ${skipped} (больше ${MAX_FILES} или крупнее 3 МБ, или не скачались).` } : {}),
    ...(matches.length >= limit ? { note: `Показаны первые ${limit} совпадений — уточните запрос или поднимите limit.` } : {}),
    ...(raw ? {} : { rawNote: 'Исходный HTML ответа не сохранён (страница открыта не через browser_goto или тело не дописано) — искали только в DOM и файлах.' }),
  };
}
