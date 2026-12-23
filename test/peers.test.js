/** Соседний стенд: адреса, подсказки, доступ. Без браузера. */
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';

import { CONFIG, DIRS } from '../src/config.js';
import { accessDenied } from '../src/access.js';
import { artifactRef } from '../src/artifacts.js';
import { navigationErrorHint } from '../src/browser/response.js';

const set = (t, values) => {
  const saved = Object.fromEntries(Object.keys(values).map((key) => [key, CONFIG[key]]));
  Object.assign(CONFIG, values);
  t.after(() => Object.assign(CONFIG, saved));
};
const file = path.join(DIRS.artifacts, 'run', 'a.png');

test('без соседей ответы прежние', (t) => {
  set(t, { peerBaseUrl: '', toolchainUrl: '' });
  assert.ok(!('peerUrl' in artifactRef(file)));
  assert.doesNotMatch(navigationErrorHint('ECONNREFUSED', 'http://localhost:5173/'), /toolchain/);
});

test('с соседом: peerUrl у артефакта и адрес его контейнера в подсказке', (t) => {
  set(t, { peerBaseUrl: 'http://layout', toolchainUrl: 'http://toolkit:8934' });
  assert.equal(artifactRef(file).peerUrl, 'http://layout/run/a.png');
  for (const url of ['http://localhost:5173/x', 'http://host.docker.internal:5173/x']) {
    assert.match(navigationErrorHint('ECONNREFUSED', url), /http:\/\/toolkit:5173\/x/);
  }
});

test('доступ: пусто - без проверки, иначе токен и Origin', () => {
  assert.equal(accessDenied({}, { token: '', origins: [] }), null);
  const open = { token: '', origins: [], strict: true };
  assert.equal(accessDenied({}, open), null, 'curl и агент ходят без Origin');
  assert.equal(accessDenied({ origin: 'https://evil.example' }, open).status, 403);
  assert.equal(accessDenied({ origin: 'null' }, open).status, 403, 'фрейм в песочнице');
  assert.equal(accessDenied({ origin: 'https://ok.example' }, { ...open, origins: ['https://ok.example'] }), null);
  const guard = { token: 's3cret', origins: ['https://ok.example'] };
  assert.equal(accessDenied({}, guard).status, 401);
  assert.equal(accessDenied({ authorization: 'Bearer другой' }, guard).status, 401);
  assert.equal(accessDenied({ authorization: 'Bearer s3cret' }, guard), null);
  assert.equal(accessDenied({ authorization: 'Bearer s3cret', origin: 'https://ok.example' }, guard), null);
  assert.equal(accessDenied({ authorization: 'Bearer s3cret', origin: 'https://evil.example' }, guard).status, 403);
});
