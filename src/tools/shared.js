/**
 * Общее для всех групп инструментов.
 *
 * Раньше это лежало прямо в server.js, и пока файл был один, так было удобно. С разносом
 * регистраций по группам каждая из них потянула бы `json`, `profileSchema` и остальное у
 * соседней — а такие импорты между равноправными модулями расползаются быстрее всего.
 */
import { z } from 'zod';
import { d } from '../i18n-params.js';
import { t } from '../i18n.js';
import { BROWSERS, VIEWPORTS } from '../config.js';
import { STATE_ACTIONS } from '../browser/act.js';

/**
 * Шаг действия для аудита в состояниях и form_audit: действие, селектор, значение — как у
 * browser_act. Координаты, таймаут и force сюда не вынесены: каждое поле схемы оплачивается в
 * манифесте, а открыть модалку или меню можно и без них. По той же причине и действия — без
 * tap, down, up и drag.
 */
export const stepSchema = z.object({
  action: z.enum(STATE_ACTIONS),
  selector: z.string().optional(),
  value: z.string().optional(),
});

/**
 * Состояние страницы: имя и шаги, которые его создают. each — группа однотипных элементов (пины
 * карты, табы, точки слайдера): каждый кликается по очереди и даёт своё состояние.
 */
export const statesSchema = z
  .array(
    z.object({
      name: z.string().optional(),
      steps: z.array(stepSchema).optional(),
      each: z.string().optional(),
      action: z.enum(['click', 'hover']).optional(),
      max: z.number().optional(),
    }),
  )
  .optional()
  .describe(
    d('Шаги browser_act, открывающие модалку или меню: проверить и там. each: селектор группы (пины, табы) — каждый элемент кликается (action) по очереди, до max (12). Пауза — wait с числом мс в value'),
  );

/**
 * Списание известного ложного срабатывания: селектор и причина обязательны. Причина попадает в
 * ответ вместе с числом списанного, так что молча пропавшую проверку из отчёта видно. kind —
 * имя поля, которое сужает списание: категории layout_audit или правила axe.
 */
export const ignoreSchema = (kind) =>
  z
    .array(
      z.object({
        selector: z.string().min(1).describe(d('Блок с его потомками, чьи находки списать')),
        reason: z.string().min(10).describe(d('Почему это ложное срабатывание именно здесь')),
        [kind]: z.array(z.string()).optional().describe(kind === 'rules' ? d('Только эти правила axe, например color-contrast. Без поля — все') : d('Только эти категории. Без поля — все')),
      }),
    )
    .optional()
    .describe(d('Списать известные ложные срабатывания: находки внутри селектора уходят из отчёта и счётчиков, а в ответе остаётся ignored с причиной и числом'));

/** Расширения, которые нет смысла отдавать как utf8. */
export const IMAGE_MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.avif': 'image/avif',
};

/*
 * Без отступов сознательно. Ответ читает модель, а не человек: переводы строк и пробелы
 * добавляют 20-40% токенов на каждый вызов и ничего не проясняют. Клиент, показывающий
 * результат человеку, форматирует его сам. Файлы, которые открывают глазами, — writeJson
 * в artifacts.js и кэш update.js — по-прежнему с отступами.
 */
/**
 * Ссылки на артефакты, найденные в ответе.
 *
 * Каждый ref артефакта несёт uri вида lt://artifacts/… — протокол умеет показывать такие
 * отдельным блоком resource_link, и клиент дальше сам решает, раскрывать содержимое или
 * оставить ссылкой. Обходим ответ и вытаскиваем их, вместо того чтобы дописывать по блоку
 * в каждый из восьми инструментов: место, где ref появляется, одно — artifactRef и siteRef, —
 * и правило должно жить рядом с ним, а не размножаться по обработчикам.
 *
 * Потолок нужен: ответ вроде списка прогонов содержит их десятками, и полсотни ссылок
 * вытеснили бы сам ответ.
 */
const MAX_LINKS = 5;

function collectRefs(value, found, seen, depth = 0) {
  if (!value || typeof value !== 'object' || depth > 6 || found.length >= MAX_LINKS) return found;
  if (Array.isArray(value)) {
    for (const item of value) collectRefs(item, found, seen, depth + 1);
    return found;
  }
  const uri = value.uri;
  if (typeof uri === 'string' && uri.startsWith('lt://') && !seen.has(uri)) {
    seen.add(uri);
    found.push({ uri, path: typeof value.path === 'string' ? value.path : null });
  }
  for (const item of Object.values(value)) collectRefs(item, found, seen, depth + 1);
  return found;
}

export function linkBlocks(data) {
  const refs = collectRefs(data, [], new Set());
  return refs.slice(0, MAX_LINKS).map((ref) => ({
    type: 'resource_link',
    uri: ref.uri,
    name: ref.path ? ref.path.split('/').pop() : ref.uri.split('/').pop(),
    ...(ref.path && IMAGE_MIME[ref.path.slice(ref.path.lastIndexOf('.')).toLowerCase()]
      ? { mimeType: IMAGE_MIME[ref.path.slice(ref.path.lastIndexOf('.')).toLowerCase()] }
      : {}),
  }));
}

export const json = (data) => ({
  content: [{ type: 'text', text: JSON.stringify(data) }, ...linkBlocks(data)],
});
export const text = (value) => ({ content: [{ type: 'text', text: String(value) }] });

/**
 * Усечение списка с честным признаком.
 *
 * Молчаливый .slice() — худший вариант из возможных: модель видит пятьдесят строк и считает,
 * что это всё. Вместе с флагом возвращается фраза со следующим offset — голый truncated: true
 * модель может не отработать, прямое указание, что делать дальше, отрабатывает.
 */
export function capped(items, { limit = 50, offset = 0 } = {}) {
  const total = items.length;
  const page = items.slice(offset, offset + limit);
  const shown = offset + page.length;
  if (offset === 0 && shown === total) return { items: page, total };
  /* Пустая страница за концом списка иначе неотличима от пустого результата. */
  if (offset >= total && total > 0) {
    return { items: page, total, offset, limit, truncated: false, note: `offset ${offset} за концом списка: записей всего ${total}. Начните с offset: 0.` };
  }
  return {
    items: page,
    total,
    offset,
    limit,
    truncated: shown < total,
    ...(shown < total
      ? { note: `Показано ${page.length} из ${total}, начиная с ${offset}. Дальше — offset: ${shown}.` }
      : {}),
  };
}

/** То же, но берутся последние записи: для логов важен хвост, а не начало. */
export function cappedTail(items, limit) {
  const total = items.length;
  if (total <= limit) return { items, total };
  return {
    items: items.slice(-limit),
    total,
    truncated: true,
    note: `Показаны последние ${limit} записей из ${total}. Раньше — увеличьте limit.`,
  };
}

export function cappedText(value, { max, offset = 0 } = {}) {
  const str = String(value ?? '');
  const part = str.slice(offset, offset + max);
  const end = offset + part.length;
  const out = { text: part, chars: str.length };
  if (offset) out.offset = offset;
  if (end < str.length) {
    out.truncated = true;
    out.note = `Показано ${part.length} символов из ${str.length}, начиная с ${offset}. Дальше — offset: ${end}.`;
  }
  return out;
}


/** Условия просмотра. Подмешивается в каждый инструмент, который открывает свою сессию. */
export const profileSchema = {
  browser: z.enum(['chromium', 'firefox', 'webkit']).optional().describe(d('Движок браузера')),
  viewport: z
    .string()
    .optional()
    .describe(
      t({
        ru: `Размер: WxH или имя (${Object.keys(VIEWPORTS).join(', ')})`,
        en: `Size: WxH or a preset name (${Object.keys(VIEWPORTS).join(', ')})`,
      }),
    ),
  colorScheme: z.enum(['light', 'dark', 'no-preference']).optional(),
  forcedColors: z.enum(['none', 'active']).optional().describe(d('Режим высокой контрастности Windows')),
  reducedMotion: z.enum(['reduce', 'no-preference']).optional(),
  animations: z
    .enum(['freeze', 'allow'])
    .optional()
    .describe(d('allow не глушит движение: переходы и анимации остаются живыми')),
  rtl: z.boolean().optional().describe(d('Развернуть страницу справа налево')),
  zoom: z.number().optional().describe(d('Масштаб страницы в процентах: 200 сжимает viewport вдвое')),
  textZoom: z.number().optional().describe(d('Масштаб только шрифта в процентах (WCAG 1.4.4)')),
  pseudoLoc: z.boolean().optional().describe(d('Псевдолокализация: диакритика и +40% длины строк')),
  scrollbars: z
    .enum(['auto', 'overlay', 'classic'])
    .optional()
    .describe(d('overlay — полосы прокрутки как на телефоне; auto — так в окне уже 768px')),
  deviceScaleFactor: z.number().optional().describe(d('DPR: 1, 2, 3')),
  locale: z.string().optional(),
  timezoneId: z.string().optional(),
  userAgent: z.string().optional().describe(d('Свой User-Agent: часть сайтов отдаёт headless 403')),
  touch: z.boolean().optional().describe(d('Касания: pointer: coarse, touch-события, tap')),
  device: z.string().optional().describe(d('Устройство Playwright целиком: "iPhone 13" — размер, DPR, UA, касания')),
  freezeTime: z.boolean().optional().describe(d('Заморозить Date и Math.random')),
  throttle: z
    .object({ network: z.string().optional(), cpu: z.number().optional() })
    .optional()
    .describe(d('Троттлинг (только chromium): network 3g|slow-3g|4g, cpu — множитель замедления')),
  auth: z
    .string()
    .optional()
    .describe(d('HTTP basic auth: "пользователь:пароль" — не в URL, иначе он лезет во все ответы')),
  extraHTTPHeaders: z
    .record(z.string())
    .optional()
    .describe(d('Заголовки ко всем запросам')),
  hostMap: z
    .record(z.string())
    .optional()
    .describe(d('Имя → IP: {"www.site.local": "172.20.0.5"}, стенды за vhost. Только chromium')),
  storageState: z
    .string()
    .optional()
    .describe(d('Состояние из browser_storage: сессия откроется залогиненной')),
  serviceWorkers: z
    .enum(['allow', 'block'])
    .optional()
    .describe(d('block — не давать Service Worker подменять ответы своим кэшем')),
};

/**
 * Условия просмотра для инструментов, которые открывают сессию сами.
 *
 * Три параметра прямо и один по имени. Прямо — те, которыми пользуются постоянно: движок,
 * размер, тема. «Проверь на мобиле» и «проверь в тёмной» должны оставаться одним вызовом,
 * иначе экономия на схеме оплачивается лишним ходом в самом частом случае.
 *
 * Остальные пятнадцать параметров — zoom, RTL, троттлинг, hostMap, псевдолокализация и прочее —
 * задаются в browser_open и закрепляются профилем через profile_save. Полный их список
 * объявлен ровно в одном месте (profileSchema выше), а не в каждом инструменте: шесть копий
 * стоили около четверти манифеста.
 *
 * Имена профилей здесь не перечисляются намеренно: список протухает, а место ему — в
 * stand_info, который его и отдаёт.
 */
export const profileCoreSchema = {
  browser: z.enum(BROWSERS).optional().describe(d('Движок браузера')),
  viewport: z
    .string()
    .optional()
    .describe(
      t({
        ru: `Размер: WxH или имя (${Object.keys(VIEWPORTS).join(', ')})`,
        en: `Size: WxH or a preset name (${Object.keys(VIEWPORTS).join(', ')})`,
      }),
    ),
  colorScheme: z.enum(['light', 'dark', 'no-preference']).optional(),
  profile: z
    .string()
    .optional()
    .describe(d('Имя сохранённого профиля условий: остальные условия берутся из него. Список — в stand_info')),
};
