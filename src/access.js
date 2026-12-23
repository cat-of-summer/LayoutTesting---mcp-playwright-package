/**
 * Доступ к /mcp и /upload.
 *
 * По умолчанию /mcp не проверяется: стенд слушает 127.0.0.1, а токен пришлось бы вписывать каждому
 * клиенту. Они нужны, когда порт открыт в сеть или рядом стоят чужие контейнеры. Origin
 * защищает от другого: страница в браузере человека может слать запросы на локальный стенд, и
 * отличает её только этот заголовок - обычные MCP-клиенты его не присылают.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import { CONFIG } from './config.js';

const digest = (value) => createHash('sha256').update(String(value)).digest();

/**
 * strict - запрос с любой страницы отклоняется и без настройки. Для /upload: форму с файлом
 * браузер отправляет с чужого сайта без предварительного запроса, а у /mcp он есть - тело там JSON.
 * Своих страниц с загрузкой у стенда нет, а сохранённые сайты лежат на его же адресе, поэтому и
 * собственный Origin исключением не служит.
 *
 * null - пускать; иначе { status, message, headers } для ответа. */
export function accessDenied(headers, { token = CONFIG.mcpToken, origins = CONFIG.allowedOrigins, strict = false } = {}) {
  if ((strict || origins.length) && headers.origin && !origins.includes(String(headers.origin).replace(/\/+$/, ''))) {
    return { status: 403, message: 'Origin не разрешён: список задаёт LT_ALLOWED_ORIGINS в .env стенда.', headers: {} };
  }
  if (!token) return null;
  const given = /^Bearer\s+(.+)$/i.exec(headers.authorization || '')?.[1]?.trim() ?? '';
  /* Сравниваются отпечатки: у них одна длина, и время ответа о токене ничего не говорит. */
  if (timingSafeEqual(digest(given), digest(token))) return null;
  return {
    status: 401,
    message: 'Нужен заголовок Authorization: Bearer <LT_MCP_TOKEN из .env стенда>.',
    headers: { 'WWW-Authenticate': 'Bearer' },
  };
}
