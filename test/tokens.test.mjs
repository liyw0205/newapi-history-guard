import test from 'node:test';
import assert from 'node:assert/strict';
import { Tiktoken } from 'js-tiktoken/lite';
import ranks from 'js-tiktoken/ranks/o200k_base';
import { estimateTokens } from '../src/tokens.mjs';
import { boundedCache } from '../src/cache.mjs';

test('piece counting agrees with the tokenizer for mixed code and language records', () => {
  const tokenizer = new Tiktoken(ranks);
  const samples = [
    'const item = await readFile("src/main.ts", "utf8");\n// run focused tests\n',
    "We're testing contractions, IDs_123, emoji \ud83d\ude00 and \u4e2d\u6587\u8bf7\u6c42.\n",
    'cafe\u0301 \u041f\u0440\u0438\u0432\u0435\u0442 \u0645\u0631\u062d\u0628\u0627 <|endoftext|> literal',
    '  \n\t\t123456789\r\n' + JSON.stringify({ code: 'test', paths: ['a/b', 'c/d'] }),
  ];
  for (const content of samples) {
    const body = { model: 'synthetic', input: [{ role: 'user', content }] };
    const exact = tokenizer.encode(JSON.stringify({ ...body, input: [] }), [], []).length
      + tokenizer.encode(JSON.stringify(body.input[0]), [], []).length + 2 + 1024 + 16;
    assert.equal(estimateTokens(body).count(), exact);
    assert.equal(estimateTokens(body).count(), exact, 'Warm cache preserves the estimate');
  }
});

test('changed native history and image allowance never reuse a stale body count', () => {
  const body = { input: [{ role: 'user', content: 'Short' }] };
  const first = estimateTokens(body).count();
  body.input[0].content = 'Additional development requirements. '.repeat(100);
  assert.ok(estimateTokens(body).count() > first);
  body.input.push({ role: 'user', content: [{ type: 'input_image', image_url: '[media:0]' }] });
  assert.equal(estimateTokens(body, 2048).count() - estimateTokens(body, 1024).count(), 1024);
});

test('bounded caches evict by size and recency and do not retain oversized entries', () => {
  const cache = boundedCache(2, 8);
  cache.set('aa', 1); cache.set('bb', 2);
  assert.equal(cache.get('aa'), 1);
  cache.set('cc', 3);
  assert.equal(cache.get('bb'), undefined);
  cache.set('dd', 4, 4);
  assert.equal(cache.get('aa'), undefined);
  assert.equal(cache.get('cc'), 3);
  cache.set('too-large', 5);
  assert.equal(cache.get('too-large'), undefined);
  assert.equal(cache.get('dd'), 4);
});
