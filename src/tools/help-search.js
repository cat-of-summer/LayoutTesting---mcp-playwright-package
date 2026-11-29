/**
 * Поиск по справке стенда: темы help, оговорки инструментов, их описания и регламент.
 *
 * Раньше help открывался только по имени — темы, инструмента или раздела, — и вопрос «где про
 * open_file_cache» или «как держать мышь» требовал знать, в каком разделе ответ. Слова запроса
 * ищутся независимо: урок из поиска по журналу сессий, где запрос из двух слов ничего не
 * находил, потому что они стояли в разных абзацах.
 *
 * Русский склоняется, поэтому слово сопоставляется по основе: первые символы без окончания
 * («сессия», «сессии», «сессию» — одно и то же).
 */

const WORD = /[\p{L}\p{N}_]+/gu;

/** Основа слова: короткие как есть, средние — без последней буквы, длинные — без трёх (окончание и суффикс глагола). */
export function stem(word) {
  const w = word.toLowerCase();
  if (w.length <= 4) return w;
  if (w.length <= 6) return w.slice(0, -1);
  return w.slice(0, Math.max(5, w.length - 3));
}

export function queryStems(query) {
  return [...new Set((String(query).match(WORD) || []).filter((w) => w.length >= 2).map(stem))];
}

const contains = (haystack, stems) => stems.filter((s) => haystack.includes(s));

/**
 * docs — [{ kind, name, text }]. Оценка — сколько разных слов запроса нашлось в документе, при
 * равенстве — сколько их в лучшем абзаце (рядом стоящие слова точнее). Фрагмент — лучший абзац.
 */
export function searchDocs(docs, query, { limit = 8 } = {}) {
  const stems = queryStems(query);
  if (!stems.length) throw new Error('query — слова для поиска.');
  const scored = [];
  for (const doc of docs) {
    const body = String(doc.text || '');
    const lower = `${doc.name} ${body}`.toLowerCase();
    const found = contains(lower, stems);
    if (!found.length) continue;
    let best = { hits: 0, text: '' };
    for (const para of body.split(/\n\s*\n|(?<=[.;])\s+(?=[A-ZА-ЯЁ«"])/u)) {
      const hits = contains(para.toLowerCase(), stems).length;
      if (hits > best.hits) best = { hits, text: para };
    }
    scored.push({ doc, score: found.length, near: best.hits, snippet: best.text });
  }
  scored.sort((a, b) => b.score - a.score || b.near - a.near);
  return {
    query: String(query),
    words: stems.length,
    results: scored.slice(0, limit).map(({ doc, score, snippet }) => ({
      [doc.kind]: doc.name,
      matched: `${score} из ${stems.length}`,
      snippet: snippet.replace(/\s+/g, ' ').trim().slice(0, 280),
    })),
    ...(scored.length > limit ? { more: scored.length - limit } : {}),
  };
}
