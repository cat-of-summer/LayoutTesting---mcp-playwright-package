/**
 * Отзыв с редизайна 3abey (шесть агентов в параллели на Битрикс-магазине) и просьбы вдогонку:
 * сессия закрывалась по возрасту посреди работы и вытеснялась чужой, отказ соединения с hostMap
 * приходил без подсказки, WAF вырезал скрипт без единой ошибки в консоли, ЛКМ нельзя было держать
 * между шагами, сценарий шагов не сохранялся и не проверял себя, по справке нельзя было искать.
 *
 * Здесь — то, что проверяется без браузера.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { EXPIRY_WARN_MS, expiryWarning, pickVictim, sessionLifetime } from '../src/browser/pool.js';
import { connectionHint } from '../src/browser/response.js';
import { scriptTampering } from '../src/checks/settled.js';
import { parseSteps } from '../src/browser/batch.js';
import { applyVars, varsOf } from '../src/browser/scenarios.js';
import { searchDocs, stem } from '../src/tools/help-search.js';
import { filterCookies } from '../src/browser/storage.js';
import { grepText, needleOf } from '../src/checks/find.js';
import { ownAssets, withBuster } from '../src/browser/assets-check.js';
import { withExpiry } from '../src/protocol.js';

const MIN = 60 * 1000;
const LIMITS = { sessionIdleMs: 30 * MIN, sessionMaxAgeMs: 60 * MIN, sessionKeepAliveMaxMs: 8 * 60 * MIN, sessionActiveMs: 10 * MIN };
const NOW = 1_000_000_000_000;
const session = (ageMin, idleMin, extra = {}) => ({ id: 's', createdMs: NOW - ageMin * MIN, lastUsedMs: NOW - idleMin * MIN, ...extra });

test('активную сессию возраст не закрывает: продлевается до потолка', () => {
  const life = sessionLifetime(session(70, 1), NOW, LIMITS);
  assert.equal(life.close, null, 'к сессии обращались минуту назад — она живёт');
  assert.equal(life.extended, true);
  assert.equal(life.deadlineAt, NOW - MIN + 10 * MIN, 'закроется через окно активности после последнего обращения');
});

test('сессия старше LT_SESSION_MAX_AGE_MS без обращений закрывается по возрасту', () => {
  assert.equal(sessionLifetime(session(70, 12), NOW, LIMITS).close, 'maxAge');
  assert.equal(sessionLifetime(session(40, 31), NOW, LIMITS).close, 'idle');
});

test('жёсткий потолок не продлевается ничем, и keepAlive тоже', () => {
  assert.equal(sessionLifetime(session(8 * 60, 0), NOW, LIMITS).close, 'maxAge');
  assert.equal(sessionLifetime(session(8 * 60, 0, { keepAlive: true }), NOW, LIMITS).close, 'maxAge');
  assert.equal(sessionLifetime(session(5 * 60, 200, { keepAlive: true }), NOW, LIMITS).close, null, 'keepAlive простой не закрывает');
});

test('нулевое окно активности — прежнее поведение: возраст от создания', () => {
  assert.equal(sessionLifetime(session(70, 0), NOW, { ...LIMITS, sessionActiveMs: 0 }).close, 'maxAge');
});

test('за десять минут до потолка ответ предупреждает, и только тогда', () => {
  const soon = { id: 'x', createdMs: Date.now() - 8 * 60 * MIN + 5 * MIN, lastUsedMs: Date.now(), keepAlive: true };
  const warning = expiryWarning(soon);
  assert.ok(warning, 'до потолка пять минут — должно быть предупреждение');
  assert.ok(warning.sessionExpiresInMs <= EXPIRY_WARN_MS);
  assert.match(warning.sessionExpiresNote, /storageState/);
  assert.equal(expiryWarning({ ...soon, createdMs: Date.now() }), null);
});

test('пометка о закрытии дописывается в ответ инструмента с sessionId', () => {
  const result = { content: [{ type: 'text', text: '{}' }] };
  assert.equal(withExpiry({ params: { arguments: { sessionId: 'нет-такой' } } }, result), result, 'неизвестная сессия — ответ как есть');
  assert.equal(withExpiry({ params: { arguments: {} } }, result), result);
});

test('вытесняется сначала своя давняя, потом чужая; рабочую не трогают', () => {
  const list = [
    { id: 'mine-old', client: 'a', lastUsedMs: NOW - 20 * MIN },
    { id: 'other-older', client: 'b', lastUsedMs: NOW - 25 * MIN },
    { id: 'mine-active', client: 'a', lastUsedMs: NOW - MIN },
    { id: 'crawl', client: null, owned: 'internal', lastUsedMs: NOW - 50 * MIN },
  ];
  assert.equal(pickVictim(list, 'a', NOW, 10 * MIN).id, 'mine-old', 'своя давняя важнее чужой ещё более давней');
  assert.equal(pickVictim(list, 'c', NOW, 10 * MIN).id, 'other-older', 'своих нет — самая давняя чужая');
  const busy = [{ id: 'x', client: 'b', lastUsedMs: NOW - MIN }];
  assert.equal(pickVictim(busy, 'a', NOW, 10 * MIN), null, 'активную чужую сессию не вытесняем — отказ с перечнем');
  assert.equal(pickVictim(busy, 'a', NOW, 0).id, 'x', 'без окна — LRU, как раньше');
});

test('отказ на https с hostMap: подсказка про http, если на 80 отвечают', async () => {
  const probeFn = async (host, port) => (port === 80 ? 'open' : 'refused');
  const hint = await connectionHint('https://www.3abey.ru/', { hostMap: { 'www.3abey.ru': '172.20.0.5' }, probeFn });
  assert.match(hint, /172\.20\.0\.5 по hostMap/);
  assert.match(hint, /на 443 никто не слушает, на 80 отвечает/);
  assert.match(hint, /http:\/\/www\.3abey\.ru\//);
});

test('отказ без hostMap называет IP, в который разрешился домен внутри стенда', async () => {
  const hint = await connectionHint('https://example.test/', {
    lookupFn: async () => ({ address: '10.1.2.3' }),
    probeFn: async () => 'refused',
  });
  assert.match(hint, /разрешился в 10\.1\.2\.3/);
  assert.match(hint, /hostMap/);
  const missing = await connectionHint('https://nope.test/', { lookupFn: async () => { throw new Error('ENOTFOUND'); } });
  assert.match(missing, /не разрешается/);
  assert.equal(await connectionHint('http://localhost:5173/'), null, 'localhost — свой рецепт, не этот');
});

test('вырезанный Битрикс-WAF скрипт виден в исходном HTML', () => {
  const html = '<div class="tabs"></div><script><!-- deleted by bitrix WAF --></script><script src="/a.js"></script>';
  const found = scriptTampering(html);
  assert.equal(found.markers[0].kind, 'bitrix-waf');
  assert.equal(found.emptyInlineScripts, 1, 'скрипт с одной меткой вместо кода тоже подозрителен');
  assert.match(found.note, /WAF/);
});

test('старый приём <!-- код //--> и шаблоны не считаются вырезанными', () => {
  const html = '<script><!-- document.write("x"); //--></script><script type="text/template"></script><script src="/x.js"></script>';
  assert.equal(scriptTampering(html), null);
  assert.equal(scriptTampering(''), null);
});

test('шаги пакета: кнопка мыши, move, goto, reload, expect — и отказ без нужных полей', () => {
  const steps = parseSteps([
    { action: 'down', button: 'left', x: 10, y: 10 },
    { action: 'screenshot', inline: true, maxWidth: 400, unstick: true },
    { action: 'move', x: 100, y: 10, duration: 200 },
    { action: 'up', button: 'left' },
    { action: 'goto', url: 'http://site/', label: 'каталог' },
    { action: 'reload' },
    { action: 'expect', expression: 'document.title', timeout: 1000 },
  ]);
  assert.equal(steps.length, 7);
  assert.throws(() => parseSteps([{ action: 'goto' }]), /для goto нужен url/);
  assert.throws(() => parseSteps([{ action: 'expect' }]), /для expect нужен expression/);
  assert.throws(() => parseSteps([{ action: 'down', button: 'side' }]), /button/);
});

test('vars подставляются во все строки, а нехватка — ошибка до первого шага', () => {
  const steps = [{ action: 'fill', selector: '#login', value: '{{user}}' }, { action: 'fill', selector: '#pass', value: '{{ password }}' }];
  assert.deepEqual(varsOf(steps), ['user', 'password']);
  assert.equal(applyVars(steps, { user: 'u', password: 'p' })[1].value, 'p');
  assert.throws(() => applyVars(steps, { user: 'u' }), /password/);
});

test('поиск по справке: слова независимо и по основе', () => {
  const docs = [
    { kind: 'topic', name: 'sessions', text: 'Сессия закрывается по простою.\n\nДля долгой работы — keepAlive.' },
    { kind: 'tool', name: 'browser_goto', text: 'Повторный переход снимает кэш браузера, серверный кэш так не снять.' },
    { kind: 'guide', name: 'index', text: 'Регламент вёрстки по макету.' },
  ];
  const res = searchDocs(docs, 'кэш сервера');
  assert.equal(res.results[0].tool, 'browser_goto', 'слова в разных местах одного документа — находка');
  assert.equal(searchDocs(docs, 'сессии keepAlive').results[0].topic, 'sessions', 'сессии и сессия — одна основа');
  assert.equal(stem('сессию'), stem('сессия'));
});

test('куки фильтруются по домену с поддоменами и по имени', () => {
  const cookies = [
    { name: 'PHPSESSID', domain: 'www.3abey.ru' },
    { name: 'BITRIX_SM_LOGIN', domain: '.3abey.ru' },
    { name: '_ym_uid', domain: '.yandex.ru' },
  ];
  assert.deepEqual(filterCookies(cookies, { domain: '3abey.ru' }).map((c) => c.name), ['PHPSESSID', 'BITRIX_SM_LOGIN']);
  assert.deepEqual(filterCookies(cookies, { name: '_ym_uid' }).map((c) => c.domain), ['.yandex.ru']);
  assert.equal(filterCookies(cookies, { domain: 'abey.ru' }).length, 0, 'суффикс по границе домена, не по символам');
});

test('поиск в исходниках: строка, колонка и фрагмент; /regex/ тоже', () => {
  const css = '.a{color:red}\n.header{position:sticky;top:0}\n';
  const hits = grepText(css, needleOf('position:sticky'));
  assert.deepEqual([hits[0].line, hits[0].column], [2, 9]);
  assert.match(hits[0].snippet, /\.header/);
  assert.equal(grepText(css, needleOf('/col(or|our)/')).length, 1);
  assert.equal(grepText('a.b', needleOf('.')).length, 1, 'точка в подстроке — точка, а не любой символ');
});

test('сверка свежести берёт только свои CSS и JS', () => {
  const entries = [
    { url: 'http://site/a.css?mtime=1', resourceType: 'stylesheet', status: 200 },
    { url: 'http://cdn.other/x.js', resourceType: 'script', status: 200 },
    { url: 'http://site/b.js', resourceType: 'script', status: 404 },
    { url: 'http://site/pic.png', resourceType: 'image', status: 200 },
  ];
  assert.deepEqual(ownAssets(entries, 'http://site/page/'), ['http://site/a.css?mtime=1']);
  assert.match(withBuster('http://site/a.css?mtime=1', 'q'), /mtime=1&_lt=q$/);
});
