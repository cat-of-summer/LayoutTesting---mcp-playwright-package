/**
 * Настройки стенда, читаемые из окружения.
 *
 * Пути, справочники и параметры обновления живут в constants.js — тот модуль сознательно
 * обходится без playwright, чтобы описания инструментов и тесты на манифест не тянули
 * браузерный слой. Здесь остаётся только то, ради чего playwright всё-таки нужен, плюс
 * реэкспорт: для остальных файлов ничего не меняется, импорт по-прежнему из config.js.
 */
import { chromium } from 'playwright';

export { ROOT, DIRS, BROWSERS, VIEWPORTS, UPDATE, FIGMA } from './constants.js';

function safeExecutablePath() {
  try {
    return chromium.executablePath();
  } catch {
    return undefined;
  }
}

export const CONFIG = {
  mcpPort: Number(process.env.MCP_PORT || 8931),
  /**
   * База для публичных ссылок на артефакты — с точки зрения того, кто смотрит снаружи:
   * порт проброшен на хост.
   */
  publicBaseUrl: (process.env.PUBLIC_BASE_URL || 'http://127.0.0.1:8089').replace(/\/+$/, ''),
  /**
   * Тот же nginx, но изнутри контейнера, где проброшенного порта не существует.
   * Различать обязательно: браузер стенда живёт здесь же, и по публичной ссылке
   * он получает ECONNREFUSED — открыть собственный артефакт нечем.
   */
  internalBaseUrl: (process.env.INTERNAL_BASE_URL || 'http://127.0.0.1').replace(/\/+$/, ''),
  /* Адреса соседних контейнеров. Пусто - стенд работает сам по себе и о соседях не говорит. */
  peerBaseUrl: (process.env.LT_PEER_BASE_URL || '').trim().replace(/\/+$/, ''),
  toolchainUrl: (process.env.LT_TOOLCHAIN_URL || '').trim().replace(/\/+$/, ''),
  /* Доступ к /mcp и /upload: Bearer-токен и список Origin. Пусто - без проверки. */
  mcpToken: (process.env.LT_MCP_TOKEN || '').trim(),
  allowedOrigins: (process.env.LT_ALLOWED_ORIGINS || '').split(',').map((item) => item.trim().replace(/\/+$/, '')).filter(Boolean),
  vnuUrl: (process.env.VNU_URL || 'http://vnu_layout:8888').replace(/\/+$/, ''),
  /**
   * Lighthouse и pa11y запускают браузер сами. Спрашиваем путь у Playwright:
   * переменная окружения из entrypoint не видна процессам docker compose exec.
   */
  chromePath: process.env.CHROME_PATH || safeExecutablePath(),
  /** Сколько прогонов артефактов держать перед автоочисткой. */
  artifactsKeep: Number(process.env.ARTIFACTS_KEEP || 50),
  /** Предел journal-буфера сессии на каждый вид записей: консоль, ошибки, сеть. */
  logBufferSize: Number(process.env.LOG_BUFFER_SIZE || 2000),
  /*
   * Границы жизни сессий браузера.
   *
   * Раньше границ не было вовсе: сессия жила до явного browser_close или до остановки
   * процесса. В коротком прогоне это незаметно, в долгой работе агента — нет: каждая
   * забытая сессия держит свой контекст, а контекст стоит сотни мегабайт.
   *
   * Простой — 30 минут. Пятнадцати не хватало: агент уходил на правку кода или свой прогон и
   * возвращался к закрытой сессии. Память при этом сторожит не простой, а потолок сессий с
   * вытеснением самой давней. Предельный возраст нужен отдельно: сессию можно трогать раз в
   * минуту сутками, и по простою она не закроется никогда.
   */
  maxSessions: Number(process.env.LT_MAX_SESSIONS || 8),
  sessionIdleMs: Number(process.env.LT_SESSION_IDLE_MS || 30 * 60 * 1000),
  sessionMaxAgeMs: Number(process.env.LT_SESSION_MAX_AGE_MS || 60 * 60 * 1000),
  /* Сессия с keepAlive: простой её не закрывает, а предельный возраст длиннее рабочего дня
     вёрстки. Пока агент пишет код, он не трогает браузер по полчаса и больше. */
  sessionKeepAliveMaxMs: Number(process.env.LT_SESSION_KEEPALIVE_MAX_MS || 8 * 60 * 60 * 1000),
  /* Забытая keepAlive-сессия: простой дольше этого её всё же закрывает. Без предела она держала
     место восемь часов, и потолок сессий упирался в брошенные, которые приходилось закрывать руками. */
  sessionKeepAliveIdleMs: Number(process.env.LT_SESSION_KEEPALIVE_IDLE_MS || 2 * 60 * 60 * 1000),
  /* Окно активности: к сессии обращались за это время — её не закрывают по возрасту и не
     вытесняют под новую. Ноль — старое поведение: возраст от создания, вытеснение по LRU. */
  sessionActiveMs: Number(process.env.LT_SESSION_ACTIVE_MS ?? 10 * 60 * 1000),
  sessionSweepMs: Number(process.env.LT_SESSION_SWEEP_MS || 60 * 1000),
  /* Базовый браузер без сессий закрывается через столько мс: старт стоит секунд, а простаивающие
     firefox и webkit держат сотни мегабайт сутками. 0 - не закрывать. */
  browserIdleMs: Number(process.env.LT_BROWSER_IDLE_MS ?? 10 * 60 * 1000),
  /* Порог памяти стенда, МБ: выше него закрывается простаивающее. null - 60% памяти, 0 - выключен. */
  memorySoftMb: process.env.LT_MEMORY_SOFT_MB ? Number(process.env.LT_MEMORY_SOFT_MB) : null,
  /* Подключения MCP: простой, после которого стенд отпускает подключение сам, и потолок числа. */
  mcpIdleMs: Number(process.env.LT_MCP_IDLE_MS ?? 2 * 60 * 60 * 1000),
  mcpMaxSessions: Number(process.env.LT_MCP_MAX_SESSIONS ?? 100),
  defaultTimeout: Number(process.env.DEFAULT_TIMEOUT || 30000),
  /* Потолок времени browser_eval по urls: меньше типичного таймаута клиента (5 мин), чтобы
     вместо обрыва без ответа вернуть снятые страницы и список оставшихся. */
  evalUrlsBudgetMs: Number(process.env.LT_EVAL_URLS_BUDGET_MS || 4 * 60 * 1000),
  /** Порог расхождения визуальной регрессии в процентах пикселей. */
  visualThreshold: Number(process.env.VISUAL_THRESHOLD || 0.1),
  /*
   * Потолки на объём одного ответа.
   *
   * Их не было вовсе: read_artifact вклеивал в ответ base64 файла целиком, browser_eval —
   * что угодно, что вернёт страница. Один такой вызов способен занять больше контекста, чем
   * весь разговор до него, и заметить это можно только постфактум.
   *
   * Потолок не отменяет доступа к данным: у артефакта есть url, у списков — offset. Он лишь
   * не даёт молча вывалить всё в переписку.
   */
  maxTextBytes: Number(process.env.LT_MAX_TEXT_BYTES || 128 * 1024),
  maxInlineBytes: Number(process.env.LT_MAX_INLINE_BYTES || 1024 * 1024),
  maxLogEntries: Number(process.env.LT_MAX_LOG_ENTRIES || 100),
  /*
   * Потолок исходника для image_convert — и загрузки через /upload, и скачивания по URL.
   * Без него адрес видеоролика вместо картинки читался бы в память целиком.
   */
  maxUploadBytes: Number(process.env.LT_MAX_UPLOAD_BYTES || 50 * 1024 * 1024),
};
