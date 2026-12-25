import test from 'node:test';
import assert from 'node:assert/strict';
import { context, history, modelOnly, apply, TEST_TOOLS } from './helpers.mjs';
import * as plugin from '../src/plugin.mjs';
import { configuration } from '../src/config.mjs';
import { countTurns, countModelTurns, countUserTurns, blockText } from '../src/history.mjs';

const { outbound, egress, validateConfig, meta } = plugin;
const legacy = { guard_tokens: true, context_limit: 1, reserve_tokens: 300000,
  tokenizer: 'invalid', summary_mode: 'model', summary_url: 'invalid-url',
  summary_key: 'private-test-key', summary_model: 'old-summary', summary_calls: 4 };

test('only turn settings and outbound/egress hooks remain; legacy settings are inert', () => {
  assert.equal(meta.key, 'liyw0205_history_guard');
  assert.equal(meta.version, '0.9.7');
  assert.equal(plugin.ingress, undefined);
  assert.deepEqual(Object.keys(meta.configSchema.properties),
    ['enabled', 'guard_turns', 'max_turns', 'window_actions', 'keep_actions',
      'supplement_user_turns', 'min_user_turns', 'session_turns', 'session_token_limit', 'max_input_tokens',
      'redact_secrets', 'rotate_on_redact', 'native_session_headers', 'custom_redact_patterns', 'normalize_cache_key', 'key_namespace', 'official_codex_ua']);
  assert.equal(configuration({}).supplement_user_turns, true);
  assert.equal(configuration({}).min_user_turns, 2);
  validateConfig({});
  validateConfig(legacy);
  assert.deepEqual(configuration(legacy), configuration());
  for (const config of [{ max_turns: 10 }, { max_turns: '100' }, { window_actions: 0 },
    { keep_actions: 1 }, { enabled: 'yes' }, { guard_turns: 1 }, { min_user_turns: 1 },
    { min_user_turns: 6 }, { min_user_turns: '2' }, { supplement_user_turns: 'yes' }]) {
    assert.throws(() => validateConfig(config));
  }
});

test('only bound full-history Responses requests are processed', () => {
  const body = { model: 'm', input: history(100) };
  for (const ctx of [context({ enabled: false }), context({ guard_turns: false }),
    { ...context(), channel: undefined },
    { ...context(), path: '/v1/responses/compact' }, { ...context(), path: '/v1/realtime' }]) {
    for (const hook of [outbound, egress]) assert.deepEqual(hook(ctx, { body }).effects, []);
  }
  for (const modified of [{ ...body, previous_response_id: 'r' }, { ...body, conversation: 'c' },
    { ...body, generate: false }, { ...body, input: 'text' }]) {
    assert.deepEqual(outbound(context(), { body: modified }).effects, []);
  }
  assert.deepEqual(outbound(context(), { body, form: {} }).effects, []);
});

const withTools = (body, extra = {}) => ({ ...body, tools: TEST_TOOLS, ...extra });

test('clean tool sessions below threshold pass through untouched regardless of token limits', () => {
  const body = withTools({ input: history(30), max_output_tokens: 16000, instructions: 'Keep working' });
  const snapshot = structuredClone(body), result = outbound(context({ normalize_cache_key: false }), { body });
  assert.deepEqual(result.effects, []);
  assert.deepEqual(body, snapshot);
  assert.equal(egress(context({}, 'egress'), { body }).action, 'continue');
});

test('near-limit histories compact to well-paired tool batches under the model-turn budget', () => {
  for (const turns of [95, 300, 1200]) {
    const body = withTools({ input: history(turns) });
    const result = outbound(context(), { body });
    assert.equal(result.action, 'continue');
    const transformed = apply(body, result);
    assert.ok(countModelTurns(transformed.input) < 90);
    assert.ok(countUserTurns(transformed.input) >= 2);
    const calls = transformed.input.filter(i => i.type === 'function_call').map(i => i.call_id);
    const outs = new Set(transformed.input.filter(i => i.type === 'function_call_output').map(i => i.call_id));
    assert.ok(calls.length > 0);
    for (const id of calls) assert.ok(outs.has(id));
    assert.equal(egress(context({}, 'egress'), { body: transformed }).action, 'continue');
  }
});

test('egress rejects bodies that somehow remain above 98 model turns', () => {
  const input = [];
  for (let i = 0; i < 99; i++) {
    input.push({ type: 'function_call', call_id: `k_${i}`, name: 'exec_command', arguments: '{}' });
    input.push({ type: 'function_call_output', call_id: `k_${i}`, output: 'ok' });
  }
  assert.equal(egress(context({}, 'egress'), { body: withTools({ input }) }).code, 'history.final_turns_exceeded');
});

test('pure chat (no model tool calls) without epoch trigger passes untouched', () => {
  const input = Array.from({ length: 40 }, (_, i) => ({ role: 'user', content: `message ${i}` }));
  const body = withTools({ input });
  assert.equal(outbound(context({ normalize_cache_key: false }), { body }).effects.length, 0);
});

test('processing errors expose only the stage and error class', () => {
  const result = outbound(context({ max_turns: 'private-test-value' }), { body: withTools({ input: history(100) }) });
  assert.equal(result.code, 'history.processing_failed');
  assert.match(result.message, /failed during configuration \(Error\)/);
  assert.ok(!JSON.stringify(result).includes('private-test-value'));
});
