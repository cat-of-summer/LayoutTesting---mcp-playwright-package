/**
 * Отзыв пользователя стенда: потолок сессий, saveTo не в проект, motion_frames без Figma,
 * ложные срабатывания контраста и подсказка про localhost.
 *
 * Здесь — то, что проверяется без браузера; прогон в браузере — feedback-10-e2e.test.js.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { sessionLifetime } from '../src/browser/pool.js';
import { withConnectionHint } from '../src/protocol.js';
import { exportFile } from '../src/exports.js';

const MIN = 60 * 1000;
const LIMITS = { sessionIdleMs: 30 * MIN, sessionMaxAgeMs: 60 * MIN, sessionKeepAliveMaxMs: 8 * 60 * MIN, sessionKeepAliveIdleMs: 2 * 60 * MIN, sessionActiveMs: 10 * MIN };
const NOW = 1_000_000_000_000;
const session = (ageMin, idleMin, extra = {}) => ({ id: 's', createdMs: NOW - ageMin * MIN, lastUsedMs: NOW - idleMin * MIN, ...extra });

test('забытая keepAlive-сессия закрывается по простою, рабочая живёт', () => {
  assert.equal(sessionLifetime(session(200, 130, { keepAlive: true }), NOW, LIMITS).close, 'idle');
  assert.equal(sessionLifetime(session(200, 90, { keepAlive: true }), NOW, LIMITS).close, null);
  assert.equal(sessionLifetime(session(8 * 60, 0, { keepAlive: true }), NOW, LIMITS).close, 'maxAge');
});

test('отказ соединения у инструмента с url получает рецепт про host.docker.internal', () => {
  const request = { params: { arguments: { url: 'http://localhost:5173/' } } };
  const failed = { isError: true, content: [{ type: 'text', text: 'fetch failed' }] };
  const out = withConnectionHint(request, failed);
  assert.equal(out.content.length, 2);
  assert.match(out.content[1].text, /host\.docker\.internal:5173/);
  /* Чужая ошибка и боевой адрес остаются как есть. */
  const other = { isError: true, content: [{ type: 'text', text: 'timeout' }] };
  assert.equal(withConnectionHint(request, other), other);
  const remote = { params: { arguments: { url: 'https://example.com/' } } };
  assert.equal(withConnectionHint(remote, failed), failed);
  const ok = { content: [{ type: 'text', text: 'fetch failed' }] };
  assert.equal(withConnectionHint(request, ok), ok);
});

test('saveTo в ответе говорит, что файл лежит не в проекте', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lt-exp-'));
  const source = path.join(dir, 'src.png');
  await fs.writeFile(source, 'x');
  const out = await exportFile(source, 'a/b.png', { dir: path.join(dir, 'out') }).catch((err) => err);
  /* Каталога выгрузки нет — отказ; с каталогом ответ несёт projectNote. */
  assert.ok(out instanceof Error);
  await fs.mkdir(path.join(dir, 'out'));
  const done = await exportFile(source, 'a/b.png', { dir: path.join(dir, 'out') });
  assert.match(done.projectNote, /не в проекте/);
  await fs.rm(dir, { recursive: true, force: true });
});
