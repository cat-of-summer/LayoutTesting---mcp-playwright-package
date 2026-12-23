import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { accessDenied } from './access.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CONFIG } from './config.js';
import { createServer } from './server.js';
import { resolveSelection, vocabulary } from './tools/groups.js';
import { closeAll, forgetClient } from './browser/pool.js';
import { ensureDirs } from './artifacts.js';
import { handleUpload } from './media/upload.js';
import { handleGuideRoute } from './guide-http.js';
import { handleHandoffRoute } from './browser/handoff.js';
import { currentImageTag } from './update.js';
import { usageLog } from './usage/log.js';
import { pruneFigmaCache } from './figma/prune.js';
import { createMcpSessions, setMcpSessions } from './mcp-sessions.js';

const arg = (name, fallback) => {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.split('=').slice(1).join('=') : fallback;
};

/** Что можно назвать в адресе или в --tools. Одной строкой: это сообщение об ошибке. */
function vocabularyLine() {
  const vocab = vocabulary();
  const aliases = Object.entries(vocab.aliases).map(([name, spec]) => `${name} = ${spec}`);
  return [
    `Группы: ${vocab.groups.join(', ')}.`,
    `Складываются через +, например seo+crawl. Всё сразу — all или адрес без хвоста.`,
    `Псевдонимы: ${aliases.join('; ')}.`,
    `Всегда подняты: ${vocab.always.join(', ')}.`,
  ].join('\n');
}

async function startStdio() {
  const selection = resolveSelection(arg('tools', 'all'));
  /* В stdio адреса нет, и набор называют флагом. Опечатка здесь стоит дороже, чем в HTTP:
     ответить по протоколу некому, клиент увидит только молчащий процесс. Поэтому выходим сразу
     и с объяснением в stderr. */
  if (selection.unknown.length) {
    process.stderr.write(`[mcp] --tools: не знаю групп ${selection.unknown.join(', ')}\n${vocabularyLine()}\n`);
    process.exit(1);
  }

  const server = await createServer({ selection });
  await server.connect(new StdioServerTransport());
  // В stdio-режиме stdout занят протоколом: любой лишний вывод ломает сессию.
  process.stderr.write(`[mcp] stdio-транспорт готов, набор ${selection.key}\n`);
}

async function startHttp() {
  // Каталоги нужны сразу: nginx отдаёт artifacts/ и без первого прогона отвечал бы 404.
  await ensureDirs();
  const port = Number(arg('port', CONFIG.mcpPort));
  /* Стенд в контейнере: журнал вызовов нужен, чтобы после падения было видно, что шло. */
  process.env.LT_CALL_LOG ??= '1';
  /* И журнал использования: стенд стоит у пользователя, и разбирать, как агенты работают с
     инструментами, можно только по нему. LT_USAGE_LOG=0 в .env выключает. */
  process.env.LT_USAGE_LOG ??= '1';
  /**
   * Сессия MCP -> транспорт и подпись набора, под которым она открыта. Браузеры переживают
   * переподключение агента.
   */
  const sessions = createMcpSessions({
    idleMs: CONFIG.mcpIdleMs,
    max: CONFIG.mcpMaxSessions,
    onClose: (id, entry, reason) => {
      forgetClient(id);
      usageLog.record({
        event: 'session_close',
        mcpSession: id,
        standVersion: currentImageTag() ?? 'unknown',
        toolset: entry.key,
        reason,
      });
    },
  });
  setMcpSessions(sessions);
  setInterval(() => sessions.sweep().catch(() => {}), CONFIG.sessionSweepMs || 60000).unref();

  /* Не сразу: старт стенда и без того упирается в диск. Дальше - раз в сутки. */
  const prune = () => pruneFigmaCache().then(
    (freed) => freed.bytes && process.stderr.write(`[figma] кэш: освобождено ${Math.round(freed.bytes / 1024 / 1024)} МБ\n`),
    (err) => process.stderr.write(`[figma] кэш не вычищен: ${err.message}\n`),
  );
  setTimeout(prune, 5 * 60 * 1000).unref();
  setInterval(prune, 24 * 60 * 60 * 1000).unref();

  const httpServer = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
    const plain = (code, body) => {
      res.writeHead(code, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(body);
    };

    if (url.pathname === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, sessions: sessions.size, at: new Date().toISOString() }));
      return;
    }

    /* Доступ - до любой работы. Регламент и /health открыты: секретов там нет, а заглушка скилла и
       проверка здоровья контейнера заголовков не шлют. */
    if (url.pathname === '/upload' || url.pathname === '/mcp' || url.pathname.startsWith('/mcp/')) {
      const denied = accessDenied(req.headers, { strict: url.pathname === '/upload' });
      if (denied) {
        req.resume();
        res.writeHead(denied.status, { 'Content-Type': 'application/json; charset=utf-8', ...denied.headers });
        res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message: denied.message }, id: null }));
        return;
      }
    }

    /*
     * Набор инструментов выбирает тот, кто подключается, а не тот, кто поднял стенд: /mcp отдаёт
     * всё, /mcp/seo+crawl — названное. Процесс при этом один, поэтому браузеры, артефакты и
     * эталоны у всех адресов общие: сессия, открытая на одном, видна с другого.
     */
    /* Загрузка картинки для image_convert идёт мимо протокола: гнать мегабайты через параметр
       инструмента значит платить за них контекстом модели. */
    if (url.pathname === '/upload') {
      await handleUpload(req, res, url).catch((err) => {
        process.stderr.write(`[upload] ошибка: ${err.stack || err.message}\n`);
        if (!res.headersSent) plain(500, `${err.message}\n`);
      });
      return;
    }

    /* Регламент и скилл — обычным GET, мимо протокола: их скачивает заглушка скилла в проекте
       агента (curl), а не сам агент через инструмент. */
    if (url.pathname.startsWith('/skill/') || url.pathname.startsWith('/guide/')) {
      await handleGuideRoute(req, res, url).catch((err) => {
        process.stderr.write(`[guide] ошибка: ${err.stack || err.message}\n`);
        if (!res.headersSent) plain(500, `${err.message}\n`);
      });
      return;
    }

    /* Проверка входа, которую проходит человек: капча, код, подтверждение. Адрес с токеном
       отдаёт агенту figma_status, агент передаёт его человеку. */
    if (url.pathname.startsWith('/handoff/')) {
      await handleHandoffRoute(req, res, url).catch((err) => {
        process.stderr.write(`[handoff] ошибка: ${err.stack || err.message}\n`);
        if (!res.headersSent) plain(500, `${err.message}\n`);
      });
      return;
    }

    if (url.pathname !== '/mcp' && !url.pathname.startsWith('/mcp/')) {
      plain(404, 'Есть только /mcp, /mcp/<группы>, /upload, /health, /handoff/<токен>, /skill/layout-by-figma/SKILL.md и /guide/<ru|en>/<раздел>.md\n');
      return;
    }

    /* Хвост декодируется, потому что клиент вправе прислать %2B вместо +. Битая
       процентная последовательность — не повод уронить запрос необъяснимым 500. */
    let spec = url.pathname.slice('/mcp/'.length);
    try {
      spec = decodeURIComponent(spec);
    } catch {
      plain(400, `Адрес не разбирается как текст: ${spec}\n\n${vocabularyLine()}\n`);
      return;
    }

    const selection = resolveSelection(spec);
    if (selection.unknown.length) {
      /* Не 404: адрес существует, неверно названы группы. Ответ со словарём попадает прямо в лог
         клиента — единственное место, где человек его действительно увидит. */
      plain(400, `Не знаю групп: ${selection.unknown.join(', ')}\n\n${vocabularyLine()}\n`);
      return;
    }

    try {
      const sessionId = req.headers['mcp-session-id'];
      const known = sessionId ? sessions.get(sessionId) : null;

      /* Сессия принадлежит тому набору, на котором открыта. Без этой проверки запрос с чужим
         mcp-session-id молча получил бы сервер другого адреса — и агент, спрашивавший figma,
         увидел бы в ответ seo-инструменты, не поняв, почему. */
      if (known && known.key !== selection.key) {
        plain(400, `Сессия открыта на наборе ${known.key}, а запрос пришёл на ${selection.key}. Откройте новую сессию на этом адресе.\n`);
        return;
      }

      /* Сессию закрыл стенд (простой) или он перезапущен. 404 - требование спецификации: по нему
         клиент открывает новую сессию сам, а на 400 вызовы падали бы до ручного переподключения. */
      if (sessionId && !known) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32001, message: 'Session not found' }, id: null }));
        return;
      }

      let transport = known?.transport ?? null;
      if (!transport) {
        transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          onsessioninitialized: (id) => sessions.add(id, { transport, key: selection.key }),
        });
        transport.onclose = () => {
          if (transport.sessionId) sessions.drop(transport.sessionId, 'client');
        };
        const server = await createServer({ selection });
        await server.connect(transport);
      }

      if (known) res.on('close', sessions.begin(sessionId));
      await transport.handleRequest(req, res);
    } catch (err) {
      process.stderr.write(`[mcp] ошибка запроса: ${err.stack || err.message}\n`);
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
    }
  });

  httpServer.listen(port, '0.0.0.0', () => {
    process.stderr.write(
      `[mcp] streamable http на 0.0.0.0:${port}/mcp, здоровье на /health\n` +
        `[mcp] набор выбирается адресом: /mcp — всё, /mcp/<группы через +> — названное\n` +
        `${vocabularyLine()}\n`,
    );
  });

  const shutdown = async () => {
    process.stderr.write('[mcp] остановка, закрываю браузеры\n');
    httpServer.close();
    await closeAll();
    process.exit(0);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
  /* Необработанный отказ в одном вызове не должен ронять стенд со всеми сессиями всех агентов:
     раньше процесс умирал молча, а клиент видел 502 и «session expired». */
  process.on('unhandledRejection', (reason) => {
    process.stderr.write(`[mcp] необработанный отказ: ${reason?.stack || reason}\n`);
  });
  process.on('uncaughtException', (err) => {
    process.stderr.write(`[mcp] необработанное исключение: ${err?.stack || err}\n`);
  });
}

const transport = arg('transport', 'http');
if (transport === 'stdio') await startStdio();
else await startHttp();
