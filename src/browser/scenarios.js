/**
 * Сценарии browser_act: пакет steps, сохранённый под именем и прогоняемый как тест.
 *
 * Пакет шагов агент собирал заново на каждый прогон: «нажать +, добавить в корзину, дождаться
 * попапа, проверить кнопки» — один и тот же JSON в каждой ширине и после каждой правки. Здесь
 * пакет пишется один раз, отлаживается прогонами и дальше вызывается по имени; шаги expect
 * делают из него проверку: passed — все условия выполнились, failed — первое, что не выполнилось.
 *
 * Хранится в state/scenarios/<имя>.json — по файлу на сценарий: их читают глазами и правят
 * руками, а общий файл на все сразу превращал бы любую правку в конфликт.
 *
 * Секретов в сценарии быть не должно: пароль передаётся через vars при вызове и в файл не
 * попадает — подстановка {{имя}} делается в момент прогона.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { DIRS } from '../constants.js';

const dir = () => path.join(DIRS.state, 'scenarios');

const keyOf = (name) => {
  const key = String(name || '').trim();
  if (!/^[\w.-]{1,64}$/.test(key)) {
    throw new Error(`Имя сценария — латиница, цифры, точка, дефис и подчёркивание, до 64 символов: "${name}".`);
  }
  return key;
};

const fileOf = (name) => path.join(dir(), `${keyOf(name)}.json`);

export async function saveScenario(name, steps, { description = null } = {}) {
  const file = fileOf(name);
  const replaced = await fs
    .stat(file)
    .then(() => true)
    .catch(() => false);
  await fs.mkdir(dir(), { recursive: true });
  const body = { name: keyOf(name), ...(description ? { description } : {}), savedAt: new Date().toISOString(), steps };
  await fs.writeFile(file, JSON.stringify(body, null, 2), 'utf8');
  return { name: body.name, steps: steps.length, replaced, file: path.relative(DIRS.state, file) };
}

export async function listScenarios() {
  const names = await fs.readdir(dir()).catch(() => []);
  const out = [];
  for (const file of names.filter((n) => n.endsWith('.json')).sort()) {
    try {
      const body = JSON.parse(await fs.readFile(path.join(dir(), file), 'utf8'));
      out.push({
        name: body.name || file.replace(/\.json$/, ''),
        steps: Array.isArray(body.steps) ? body.steps.length : 0,
        ...(body.description ? { description: body.description } : {}),
        vars: varsOf(body.steps),
        savedAt: body.savedAt ?? null,
      });
    } catch {
      /* Испорченный руками файл не должен прятать остальные. */
      out.push({ name: file.replace(/\.json$/, ''), broken: true });
    }
  }
  return out;
}

export async function getScenario(name) {
  const file = fileOf(name);
  let body;
  try {
    body = JSON.parse(await fs.readFile(file, 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') throw new Error(`Сценарий ${name} не читается: ${err.message}`);
    const known = (await listScenarios()).map((s) => s.name);
    throw new Error(`Сценария ${name} нет. ${known.length ? `Сохранённые: ${known.join(', ')}.` : 'Сохранённых нет: browser_act со steps и save: "имя".'}`);
  }
  if (!Array.isArray(body.steps) || !body.steps.length) throw new Error(`В сценарии ${name} нет шагов.`);
  return body;
}

export async function removeScenario(name) {
  await fs.rm(fileOf(name), { force: true });
  return { removed: keyOf(name) };
}

const VAR = /\{\{\s*([\w.-]+)\s*\}\}/g;

/** Имена переменных, которые ждёт сценарий: по ним видно, что передать в vars. */
export function varsOf(steps) {
  const names = new Set();
  JSON.stringify(steps ?? []).replace(VAR, (_, name) => names.add(name));
  return [...names];
}

/**
 * Подставить {{имя}} во все строковые поля шагов. Неизвестное имя — ошибка до первого шага:
 * поле с литералом {{password}} ушло бы в форму, и провал выглядел бы как неверный пароль.
 */
export function applyVars(steps, vars = {}) {
  const missing = varsOf(steps).filter((name) => !(name in (vars || {})));
  if (missing.length) throw new Error(`Сценарию нужны vars: ${missing.join(', ')}.`);
  const walk = (value) => {
    if (typeof value === 'string') return value.replace(VAR, (_, name) => String(vars[name]));
    if (Array.isArray(value)) return value.map(walk);
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, walk(v)]));
    return value;
  };
  return walk(steps);
}
