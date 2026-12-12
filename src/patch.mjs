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
