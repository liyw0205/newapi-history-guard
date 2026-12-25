import { MEDIA_REF, isObject } from './history.mjs';

function pointer(path, key) {
  return path + '/' + String(key).replace(/~/g, '~0').replace(/\//g, '~1');
}

function walk(value, path, visit, origins) {
  if (value !== null && typeof value === 'object') origins.set(value, path);
  if (typeof value === 'string') visit(value, path);
  else if (Array.isArray(value)) value.forEach((v, i) => walk(v, pointer(path, i), visit, origins));
  else if (isObject(value)) Object.keys(value).forEach(k => walk(value[k], pointer(path, k), visit, origins));
}

export function historyPatch(body, input) {
  if (input === body.input) return [];
  const sources = new Map(), origins = new WeakMap();
  walk(body.input, '/input', (value, path) => {
    if (MEDIA_REF.test(value)) {
      if (!sources.has(value)) sources.set(value, []);
      sources.get(value).push(path);
    }
  }, origins);
  if (!sources.size) return [{ op: 'replace', path: '/input', value: input }];
  let scratch = '__history_guard_v1';
  while (Object.prototype.hasOwnProperty.call(body, scratch)) scratch += '_';
  const copies = [];
  function sanitized(value, path, sourceHint) {
    if (typeof value === 'string' && MEDIA_REF.test(value)) {
      const candidates = sources.get(value);
      const from = sourceHint || (candidates?.length === 1 ? candidates[0] : undefined);
      if (!from) throw new Error('Cannot reconstruct an opaque media reference');
      copies.push({ op: 'copy', from, path });
      return '';
    }
    const origin = value !== null && typeof value === 'object' ? origins.get(value) || sourceHint : sourceHint;
    if (Array.isArray(value)) return value.map((v, i) => sanitized(v, pointer(path, i), origin && pointer(origin, i)));
    if (isObject(value)) return Object.fromEntries(Object.keys(value).map(k =>
      [k, sanitized(value[k], pointer(path, k), origin && pointer(origin, k))]));
    return value;
  }
  // Patch values cannot carry New API's media placeholders. Copy original
  // bytes into a temporary array, then move it into input atomically.
  const value = sanitized(input, '/' + scratch);
  if (copies.length + 2 > 512) throw new Error('Too many media references for one atomic history patch');
  return [{ op: 'add', path: '/' + scratch, value }, ...copies,
    { op: 'move', from: '/' + scratch, path: '/input' }];
}

// Minimal positional patch: remove whole closed segments and insert only the
// small continuation messages. Surviving original items are never serialized,
// so large tool outputs and media stay untouched in place.
export function editPatch(body, input, removes, inserts) {
  const totalRemoved = removes.reduce((n, [a, b]) => n + (b - a), 0);
  // Large compaction: replace once (1 op). Media bytes are copied back from
  // their original paths into a staging array first, then moved atomically.
  if (totalRemoved > 64) {
    return historyPatch(body, input);
  }
  const raw = JSON.stringify(body.input);
  if (!MEDIA_REF.test(raw)) return [{ op: 'replace', path: '/input', value: input }];
  const ops = [];
  // Apply insertions and removals from the end of the array backwards so
  // indices refer to the current array at each step.
  const steps = [];
  for (const [start, end] of removes) steps.push({ pos: start, kind: 'remove', count: end - start });
  for (const ins of inserts) {
    steps.push({ pos: ins.afterOriginal < 0 ? 0 : ins.afterOriginal + 1, kind: 'add', values: ins.messages });
  }
  steps.sort((a, b) => b.pos - a.pos || (a.kind === 'remove' ? -1 : 1));
  for (const step of steps) {
    if (step.kind === 'remove') {
      for (let i = step.pos + step.count - 1; i >= step.pos; i--) {
        ops.push({ op: 'remove', path: `/input/${i}` });
      }
    } else {
      for (let i = step.values.length - 1; i >= 0; i--) {
        ops.push({ op: 'add', path: `/input/${step.pos}`, value: step.values[i] });
      }
    }
  }
  return ops;
}
