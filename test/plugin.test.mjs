import test from 'node:test';
import assert from 'node:assert/strict';
import { context, history, apply } from './helpers.mjs';
import { outbound, ingress, egress, validateConfig, meta } from '../src/plugin.mjs';
import { configuration, normalizeSummaryUrl } from '../src/config.mjs';
import { countTurns, blockText, SUMMARY } from '../src/history.mjs';
import { tokenCount } from '../src/compact.mjs';
import { estimateTokens } from '../src/tokens.mjs';
import { byteLength, TextEncoder, TextDecoder } from '../src/utf8.mjs';

test('plugin exposes native channel-scoped request hooks and schema defaults', () => {
  assert.equal(meta.key, 'liyw0205_history_guard');
  assert.ok(meta.key.length <= 30);
  assert.equal(meta.scope, undefined);
  validateConfig({});
  assert.equal(configuration({}).tokenizer, 'o200k_base');
  assert.throws(() => validateConfig({ max_turns: 90 }), /below max_turns/);
  assert.throws(() => validateConfig({ reserve_tokens: 300000 }), /below context_limit/);
  assert.throws(() => validateConfig({ summary_mode: 'model' }), /require/);
});

test('summary URL accepts a host, a /v1 base, or the full endpoint', () => {
  const endpoint = 'https://summary.example.com/v1/chat/completions';
  for (const url of ['https://summary.example.com', 'https://summary.example.com/',
    'https://summary.example.com/v1', 'https://summary.example.com/v1/', endpoint, `${endpoint}/`]) {
    assert.equal(normalizeSummaryUrl(url), endpoint);
    validateConfig({ summary_mode: 'model', summary_url: url, summary_model: 'summary-test', summary_key: 'test-key' });
  }
  assert.equal(normalizeSummaryUrl('https://summary.example.com/base/?tenant=one'),
    'https://summary.example.com/base/v1/chat/completions?tenant=one');
  assert.throws(() => normalizeSummaryUrl('https://user@summary.example.com/v1'), /Invalid summary_url/);
  assert.throws(() => normalizeSummaryUrl('https://summary.example.com/v1#fragment'), /Invalid summary_url/);
  assert.throws(() => normalizeSummaryUrl('ftp://summary.example.com'), /Invalid summary_url/);
});

test('summary URL normalization does not depend on the host URL global', () => {
  const original = globalThis.URL;
  try {
    globalThis.URL = undefined;
    assert.equal(normalizeSummaryUrl('http://192.0.2.10/v1'), 'http://192.0.2.10/v1/chat/completions');
    const ctx = context({ summary_mode: 'model', summary_url: 'https://example.com',
      summary_model: 'summary-test', summary_key: 'test-key' }, 'ingress');
    globalThis.utils = { fetch: () => ({ status: 200,
      body: { choices: [{ message: { content: 'Summary preserves the task and next step.' } }] } }) };
    assert.notEqual(ingress(ctx, { body: { input: history(20, { text: 'old output '.repeat(3500) }) } }).code,
      'history.processing_failed');
  } finally {
    globalThis.URL = original;
    delete globalThis.utils;
  }
});

test('processing failures identify only a safe stage and error class', () => {
  const ctx = context({ summary_mode: 'model', summary_url: 'ftp://example.com',
    summary_model: 'summary-test', summary_key: 'private-test-key' }, 'ingress');
  const result = ingress(ctx, { body: { input: history(20) } });
  assert.equal(result.code, 'history.processing_failed');
  assert.match(result.message, /failed during configuration \(Error\)/);
  assert.ok(!JSON.stringify(result).includes('private-test-key'));
});

test('only bound full-history Responses requests are processed', () => {
  const body = { model: 'm', input: history(100) };
  for (const ctx of [context({ enabled: false }), { ...context(), channel: undefined },
    { ...context(), format: 'openai' }, { ...context(), path: '/v1/responses/compact' },
    { ...context(), path: '/v1/realtime' }]) {
    assert.deepEqual(outbound(ctx, { body }).effects, []);
  }
  for (const modified of [{ ...body, previous_response_id: 'r' }, { ...body, conversation: 'c' },
    { ...body, generate: false }, { ...body, input: 'string input' }]) {
    assert.deepEqual(outbound(context(), { body: modified }).effects, []);
  }
  assert.deepEqual(outbound(context(), { body, form: true }).effects, []);
  assert.deepEqual(ingress(context({}, 'ingress'), { body }).effects, []);
});

test('selected channel is transformed without touching billing fields; second pass is inert', () => {
  const body = { model: 'm', stream: true, service_tier: 'auto', input: history(100) };
  const snapshot = structuredClone(body), result = outbound(context(), { body });
  assert.equal(result.action, 'continue');
  const modified = apply(body, result);
  assert.ok(countTurns(modified.input) < 100);
  assert.equal(modified.model, body.model); assert.equal(modified.stream, true);
  assert.deepEqual(body, snapshot);
  assert.equal(outbound(context(), { body: modified }).effects.length, 0);
  assert.equal(egress(context({}, 'egress'), { body: modified }).action, 'continue');
});

test('large old tool results shrink; recent tail and instructions remain exact', () => {
  const config = configuration({ context_limit: 180000, reserve_tokens: 10000, tokenizer: 'utf8' });
  const instruction = { role: 'developer', content: 'Do not edit unrelated files' };
  const body = { model: 'm', instructions: 'Follow user intent', input: [instruction, ...history(25, { text: 'old-tool-record '.repeat(1000) })] };
  const result = outbound(context(config), { body });
  assert.equal(result.action, 'continue');
  const modified = apply(body, result);
  assert.deepEqual(modified.input.at(0), instruction);
  assert.deepEqual(modified.input.slice(-13), body.input.slice(-13));
  assert.ok(modified.input.some(i => blockText(i).startsWith(`[${SUMMARY}]`)));
  const estimate = tokenCount(modified, config);
  assert.ok(estimate.count <= estimate.target);
  assert.equal(modified.instructions, body.instructions);
});

test('token pressure can summarize more recent closed history while preserving the active tail', () => {
  const input = history(12, { text: 'Recent tool output. '.repeat(1000) });
  const body = { input };
  const result = outbound(context({ guard_turns: false, context_limit: 35000, reserve_tokens: 5000,
    image_tokens: 1024, tokenizer: 'utf8', keep_actions: 6, summary_chars: 256 }), { body });
  assert.equal(result.action, 'continue');
  assert.ok(result.findings.some(f => f.rule === 'history.recent_actions_compacted'));
  const modified = apply(body, result);
  assert.deepEqual(modified.input.slice(-3), input.slice(-3));
  assert.ok(modified.input.some(item => blockText(item).startsWith(`[${SUMMARY}]`)));
  assert.ok(tokenCount(modified, { context_limit: 35000, reserve_tokens: 5000, image_tokens: 1024,
    tokenizer: 'utf8' }).count <= 30000);
});

test('protected content that cannot fit is rejected, not silently deleted', () => {
  const body = { model: 'm', input: [{ role: 'developer', content: 'd'.repeat(300000) }, ...history(3)] };
  const result = outbound(context(), { body });
  assert.equal(result.action, 'reject'); assert.equal(result.code, 'history.context_unresolved');
  assert.ok(!JSON.stringify(result).includes('d'.repeat(100)));
});

test('default tokenizer avoids rejecting ordinary protected text by UTF-8 byte length', () => {
  const body = { input: [{ role: 'user', content: 'The application should preserve existing behavior and run focused tests. '.repeat(3000) }] };
  const config = configuration({ guard_turns: false, context_limit: 60000, reserve_tokens: 10000 });
  const result = outbound(context(config), { body });
  assert.equal(result.action, 'continue');
  assert.equal(tokenCount(body, config).count <= tokenCount(body, config).target, true);

  const conservative = outbound(context({ ...config, tokenizer: 'utf8' }), { body });
  assert.equal(conservative.code, 'history.context_unresolved');
  assert.match(conservative.message, /estimator utf8/);
  assert.match(conservative.message, /budget 50000/);
});

test('protected turns exceeding the limit are rejected', () => {
  const input = history(105).map(item => item.type === 'function_call_output'
    ? { ...item, output: [{ type: 'input_file', file_id: 'f' }] } : item);
  assert.equal(outbound(context({ guard_tokens: false }), { body: { input } }).code, 'history.turns_unresolved');
});

test('egress catches body passthrough or a conflicting channel override', () => {
  assert.equal(egress(context({}, 'egress'), { body: { input: history(100) } }).code, 'history.final_turns_exceeded');
  assert.equal(egress(context({}, 'egress'), { body: { input: [{ role: 'user', content: 'x'.repeat(300000) }] } }).code,
    'history.final_context_exceeded');
});

test('model summary runs only at late ingress with an explicit service; local fallback is bounded', () => {
  const ctx = context({ summary_mode: 'model', summary_url: 'https://example.com/v1',
    summary_model: 'summary-test', summary_key: 'test-private-key', summary_calls: 2, tokenizer: 'utf8' }, 'ingress');
  const body = { input: history(20, { text: 'log message '.repeat(3500) }) };
  let calls = 0;
  globalThis.utils = { fetch: req => {
    calls++; assert.equal(req.url, 'https://example.com/v1/chat/completions'); assert.ok(byteLength(req.body) < 1000000);
    assert.equal(req.headers.Authorization, 'Bearer test-private-key');
    assert.equal(JSON.parse(req.body).stream, false);
    return { status: 200, body: { choices: [{ message: { content: 'Preserved goal, edits, tests and next step.' } }] } };
  } };
  try {
    const result = ingress(ctx, { body });
    assert.equal(result.action, 'continue'); assert.ok(calls > 0 && calls <= 2);
    assert.ok(result.findings.some(f => f.rule === 'history.model_summaries'));
    assert.ok(!JSON.stringify(result).includes('test-private-key'));
    calls = 0;
    globalThis.utils.fetch = () => { calls++; throw new Error('private-server-error'); };
    const fallback = ingress({ ...ctx, config: { ...ctx.config, summary_model: 'summary-failure-test' } }, { body });
    assert.equal(fallback.action, 'continue');
    assert.ok(fallback.findings.some(f => f.rule === 'history.summary_fallbacks'));
    assert.ok(!JSON.stringify(fallback).includes('private-server-error'));
    calls = 0;
    assert.equal(outbound(ctx, { body }).action, 'continue');
    assert.equal(calls, 0);
  } finally { delete globalThis.utils; }
});

test('repeated old blocks reuse summaries, including appended history and changed credentials', () => {
  const ctx = context({ summary_mode: 'model', summary_url: 'https://cache-test.example.com',
    summary_model: 'synthetic-cache', summary_key: 'cache-private-key', tokenizer: 'utf8',
    context_limit: 35000, reserve_tokens: 5000, summary_chars: 256 }, 'ingress');
  const input = history(14, { text: 'Completed build output. '.repeat(400) });
  let calls = 0;
  globalThis.utils = { fetch: () => {
    calls++;
    return { status: 200, body: { choices: [{ message: { content: 'Goal, completed changes, test outcome and next action.' } }] } };
  } };
  try {
    const first = ingress(ctx, { body: { input } });
    assert.equal(first.action, 'continue');
    assert.equal(calls, 1);
    const appended = [...input, { role: 'user', content: 'Continue with the pending test' }];
    const second = ingress(ctx, { body: { input: appended } });
    assert.equal(second.action, 'continue');
    assert.deepEqual(first.effects, second.effects.map(effect => ({ ...effect, ops: effect.ops.map(op =>
      op.path === '/input' ? { ...op, value: op.value.slice(0, -1) } : op) })));
    assert.equal(calls, 1, 'An identical old prefix must not call the summary endpoint again');
    const changed = ingress({ ...ctx, config: { ...ctx.config, summary_key: 'another-cache-key' } }, { body: { input } });
    assert.equal(changed.action, 'continue');
    assert.equal(calls, 2, 'Distinct summary credentials must not share cached summaries');
  } finally { delete globalThis.utils; }
});

test('summary failure stops further calls and cools down across requests before retrying', () => {
  const ctx = context({ summary_mode: 'model', summary_url: 'https://failure-test.example.com',
    summary_model: 'synthetic-failure', summary_key: 'failure-private-key', tokenizer: 'utf8',
    summary_calls: 4 }, 'ingress');
  const body = { input: history(90, { text: 'Completed output. '.repeat(400) }) };
  const originalNow = Date.now;
  let now = originalNow(), calls = 0;
  Date.now = () => now;
  globalThis.utils = { fetch: () => { calls++; throw new Error('private upstream timeout'); } };
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = ingress(ctx, { body });
      assert.equal(result.action, 'continue');
      assert.ok(result.findings.some(f => f.rule === 'history.summary_fallbacks'));
      assert.ok(!JSON.stringify(result).includes('private upstream timeout'));
      assert.equal(calls, 1);
    }
    now += 60001;
    assert.equal(ingress(ctx, { body }).action, 'continue');
    assert.equal(calls, 2);
  } finally { Date.now = originalNow; delete globalThis.utils; }
});

test('one slow summary leaves remaining blocks on the local fallback', () => {
  const ctx = context({ summary_mode: 'model', summary_url: 'https://slow-test.example.com',
    summary_model: 'synthetic-slow', summary_key: 'slow-private-key', tokenizer: 'utf8',
    summary_calls: 4 }, 'ingress');
  const originalNow = Date.now;
  let now = originalNow(), calls = 0;
  Date.now = () => now;
  globalThis.utils = { fetch: () => {
    calls++; now += 2000;
    return { status: 200, body: { choices: [{ message: { content: 'Synthetic task summary' } }] } };
  } };
  try {
    const result = ingress(ctx, { body: { input: history(90, { text: 'Completed output. '.repeat(400) }) } });
    assert.equal(result.action, 'continue');
    assert.equal(calls, 1);
  } finally { Date.now = originalNow; delete globalThis.utils; }
});

test('an unresolvable protected tail does not spend time on remote summaries', () => {
  const ctx = context({ summary_mode: 'model', summary_url: 'https://protected-test.example.com',
    summary_model: 'synthetic-protected', summary_key: 'protected-private-key', tokenizer: 'utf8' }, 'ingress');
  let calls = 0;
  globalThis.utils = { fetch: () => { calls++; throw new Error('must not call'); } };
  try {
    const result = ingress(ctx, { body: { input: [...history(20, { text: 'Old output. '.repeat(3500) }),
      { role: 'user', content: 'Protected current request. '.repeat(20000) }] } });
    assert.equal(result.code, 'history.context_unresolved');
    assert.equal(calls, 0);
  } finally { delete globalThis.utils; }
});

test('summary response cannot inject an opaque media placeholder into a patch value', () => {
  const ctx = context({ summary_mode: 'model', summary_url: 'https://example.com/v1/chat/completions',
    summary_model: 's', summary_key: 'test-key', tokenizer: 'utf8' }, 'ingress');
  globalThis.utils = { fetch: () => ({ status: 200, body: { choices: [{ message: { content: 'See [media:999]' } }] } }) };
  try {
    const result = ingress(ctx, { body: { input: history(20, { text: 'log '.repeat(10000) }) } });
    assert.equal(result.action, 'continue');
    assert.ok(!JSON.stringify(result).includes('[media:999]'));
  } finally { delete globalThis.utils; }
});

test('a summary service echoing its API key falls back without exposing it', () => {
  const ctx = context({ summary_mode: 'model', summary_url: 'https://example.com/v1/chat/completions',
    summary_model: 's', summary_key: 'test-summary-credential', tokenizer: 'utf8' }, 'ingress');
  globalThis.utils = { fetch: () => ({ status: 200, body: { choices: [{ message: { content: 'Leaked test-summary-credential' } }] } }) };
  try {
    const result = ingress(ctx, { body: { input: history(20, { text: 'log '.repeat(10000) }) } });
    assert.equal(result.action, 'continue');
    assert.ok(!JSON.stringify(result).includes('test-summary-credential'));
    assert.ok(result.findings.some(f => f.rule === 'history.summary_fallbacks'));
  } finally { delete globalThis.utils; }
});

test('Unicode UTF-8 accounting and special-token text are ordinary data', () => {
  const value = 'abc\u4e2d\u6587\ud83d\ude00\ud800';
  assert.equal(byteLength(value), Buffer.byteLength(value));
  assert.equal(new TextDecoder().decode(new TextEncoder().encode(value)), 'abc\u4e2d\u6587\ud83d\ude00\ufffd');
  const estimate = estimateTokens({ input: [{ role: 'user', content: '<|endoftext|> literal text' }] });
  assert.ok(estimate.count() > 0 && estimate.count() <= estimate.upper);
});

test('image allowance is independent of data URL length; huge unbroken identifiers terminate', () => {
  const estimate = estimateTokens({ input: [{ role: 'user', content: [{ type: 'input_image', image_url: 'data:image/png;base64,' + 'A'.repeat(500000) }] }] });
  assert.equal(estimate.images, 1); assert.ok(estimate.upper < 20000);
  const unbroken = estimateTokens({ input: [{ role: 'user', content: 'a'.repeat(300000) }] });
  assert.ok(unbroken.count() >= 300000);
});
