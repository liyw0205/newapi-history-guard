import { Tiktoken } from 'js-tiktoken/lite';
import ranks from 'js-tiktoken/ranks/o200k_base';
import { byteLength } from './utf8.mjs';
import { isObject } from './history.mjs';
import { boundedCache } from './cache.mjs';

let tokenizer;
const pieces = boundedCache(8192, 256000);
const records = boundedCache(512, 4 * 1024 * 1024);
function textTokens(text) {
  const cached = records.get(text);
  if (cached !== undefined) return cached;
  if (!tokenizer) tokenizer = new Tiktoken(ranks);
  let count = 0;
  // o200k pieces tokenize independently. Count each distinct piece once, and
  // never run quadratic pair merging on unbounded identifiers or whitespace.
  for (const match of text.matchAll(new RegExp(ranks.pat_str, 'gu'))) {
    const piece = match[0];
    let tokens = pieces.get(piece);
    if (tokens === undefined) {
      tokens = piece.length > 256 ? byteLength(piece) : tokenizer.encode(piece, [], []).length;
      pieces.set(piece, tokens);
    }
    count += tokens;
  }
  records.set(text, count);
  return count;
}

export function estimateTokens(body, imageTokens = 16384) {
  let images = 0, opaque = 0;
  function view(value, key = '') {
    if (typeof value === 'string') {
      if (key === 'encrypted_content') { opaque += byteLength(value); return ''; }
      if (/^data:[^;]+;base64,/i.test(value) || /^\[media:\d+\]$/.test(value)) return '';
      return value;
    }
    if (Array.isArray(value)) return value.map(v => view(v));
    if (isObject(value)) {
      if (value.type === 'input_image' || value.type === 'image_url' || value.type === 'image') images++;
      return Object.fromEntries(Object.keys(value).map(k => [k, view(value[k], k)]));
    }
    return value;
  }
  // Cache complete input records independently so an appended history reuses
  // its prefix, and later hooks can reuse the already measured native tail.
  const parts = Array.isArray(body.input)
    ? [JSON.stringify(view({ ...body, input: [] })), ...body.input.map(item => JSON.stringify(view(item)))]
    : [JSON.stringify(view(body))];
  const overhead = 1024 + (Array.isArray(body.input) ? body.input.length * 16 : 0);
  const upper = parts.reduce((sum, text) => sum + byteLength(text) + 1, 0) + opaque + images * imageTokens + overhead;
  return { upper, images, count: () => parts.reduce((sum, text) => sum + textTokens(text) + 1, 0)
    + opaque + images * imageTokens + overhead };
}
