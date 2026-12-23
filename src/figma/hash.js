/**
 * Отпечаток вида узла: одинаковый отпечаток - одинаковый рендер.
 *
 * Рендеры раньше лежали по версии файла, и правка в любом углу макета сбрасывала все: у места View
 * это двадцать запросов в месяц на то, что не менялось. Версия у файла одна, а узлов тысячи,
 * поэтому ключом стал сам узел со всем поддеревом.
 *
 * Считается по исходному ответу Figma, а не по нормализованному снимку: снимок хранит не всё, и
 * правка в потерянном поле отдала бы старую картинку. Положение на холсте в отпечаток не входит, а
 * сдвиг ребёнка внутри родителя входит. Нет уверенности (вектор без геометрии, незнакомый тип) -
 * отпечатка нет ни у узла, ни у его предков, и рендер живёт по версии, как раньше.
 */
import crypto from 'node:crypto';

/** Типы, вид которых полностью описан полями ответа. Остальным нужна геометрия. */
const PLAIN = new Set(['FRAME', 'GROUP', 'SECTION', 'COMPONENT', 'COMPONENT_SET', 'INSTANCE', 'RECTANGLE', 'ELLIPSE', 'LINE', 'TEXT']);

/** На рендер не влияют: положение на холсте, связи прототипа, пометки. */
const SKIP = new Set([
  'children', 'name', 'absoluteBoundingBox', 'absoluteRenderBounds', 'relativeTransform', 'interactions', 'transitionNodeID',
  'transitionDuration', 'transitionEasing', 'annotations', 'devStatus', 'exportSettings', 'scrollBehavior', 'flowStartingPoints',
]);

const near = (value) => Math.round(value * 100) / 100;

export function visualHashes(document, geometry = {}) {
  const out = {};
  const visit = (raw, parent) => {
    const kids = (raw.children || []).map((child) => visit(child, raw));
    const shape = raw.fillGeometry?.length || raw.strokeGeometry?.length ? 'own' : geometry[raw.id];
    if ((!PLAIN.has(raw.type) && !shape) || kids.includes(null)) return null;
    const own = Object.fromEntries(Object.entries(raw).filter(([key]) => !SKIP.has(key)));
    const box = raw.absoluteBoundingBox;
    const origin = parent?.absoluteBoundingBox;
    const linear = raw.relativeTransform?.map((row) => row.slice(0, 2).map((v) => Math.round(v * 1e5) / 1e5));
    const look = crypto
      .createHash('sha1')
      .update(JSON.stringify([own, box ? [near(box.width), near(box.height)] : null, linear ?? null, shape === 'own' ? null : shape ?? null, kids]))
      .digest('hex')
      .slice(0, 16);
    out[raw.id] = look;
    return `${look}@${box && origin ? `${near(box.x - origin.x)},${near(box.y - origin.y)}` : ''}`;
  };
  visit(document, null);
  return out;
}
