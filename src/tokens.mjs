import { Tiktoken } from 'js-tiktoken/lite';
import ranks from 'js-tiktoken/ranks/o200k_base';
import { byteLength } from './utf8.mjs';
import { isObject } from './history.mjs';

let tokenizer;
function textTokens(text) {
  if (!tokenizer) tokenizer = new Tiktoken(ranks);
  // The library's pair-merging algorithm is expensive on huge unbroken
  // strings (base64, generated identifiers). Bound those with UTF-8 bytes.
  let extra = 0;
  const safe = text.replace(/[\p{L}\p{N}+/=_-]{257,}/gu, run => { extra += byteLength(run); return ' '; });
  return tokenizer.encode(safe, [], []).length + extra;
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
  const text = JSON.stringify(view(body));
  const overhead = 1024 + (Array.isArray(body.input) ? body.input.length * 16 : 0);
  const upper = byteLength(text) + opaque + images * imageTokens + overhead;
  return { upper, images, count: () => textTokens(text) + opaque + images * imageTokens + overhead };
}
