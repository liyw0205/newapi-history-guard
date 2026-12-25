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
  assert.equal(meta.version, '0.4.0');
  assert.equal(plugin.ingress, undefined);
  assert.deepEqual(Object.keys(meta.configSchema.properties),
    ['enabled', 'guard_turns', 'max_turns', 'window_actions', 'keep_actions',
      'supplement_user_turns', 'min_user_turns']);
  assert.equal(configuration({}).supplement_user_turns, true);
  assert.equal(configuration({}).min_user_turns, 2);
  validateConfig({});
  validateConfig(legacy);
  assert.deepEqual(configuration(legacy), configuration());
  for (const config of [{ max_turns: 90 }, { max_turns: '100' }, { window_actions: 0 },
    { keep_actions: 1 }, { enabled: 'yes' }, { guard_turns: 1 }, { min_user_turns: 1 },
    { min_user_turns: 6 }, { min_user_turns: '2' }, { supplement_user_turns: 'yes' }]) {
    assert.throws(() => validateConfig(config));
  }
});

test('only bound full-history Responses requests are processed', () => {
  const body = { model: 'm', input: history(100) };
  for (const ctx of [context({ enabled: false }), context({ guard_turns: false }),
    { ...context(), channel: undefined }, { ...context(), format: 'openai' },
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

test('below the freeze window passes through; old segments drop without changing other fields', () => {
  assert.deepEqual(outbound(context(), { body: withTools({ input: history(87) }) }).effects, []);
  const instructions = { role: 'developer', content: 'Preserve the project constraints' };
  const body = withTools({ model: 'm', instructions: 'Keep working', stream: true, service_tier: 'auto',
    max_output_tokens: 16000, input: [instructions, ...history(100)] });
  const snapshot = structuredClone(body), result = outbound(context(), { body });
  assert.equal(result.action, 'continue');
  const transformed = apply(body, result);
  assert.ok(countTurns(transformed.input) < 100);
  assert.ok(countTurns(transformed.input) >= 6);
  assert.ok(!transformed.input.some(i => blockText(i).includes('HISTORY_')));
  assert.deepEqual(transformed.input[0], instructions);
  assert.equal(transformed.input[0], instructions);
  // The original trailing user message is still present as the last user item.
  assert.equal(transformed.input.filter(i => i.role === 'user').at(-1), body.input.at(-1));
  assert.deepEqual({ ...transformed, input: [] }, { ...body, input: [] });
  assert.deepEqual(body, snapshot);
  assert.deepEqual(outbound(context(), { body: transformed }).effects, []);
  assert.equal(egress(context({}, 'egress'), { body: transformed }).action, 'continue');
});

test('removed token limits cannot truncate huge text, create summaries, or call a remote endpoint', () => {
  const body = withTools({ input: history(10, { text: 'Large code and tool output. '.repeat(20000) }) });
  let calls = 0;
  globalThis.utils = { fetch: () => { calls++; throw new Error('Unexpected network call'); } };
  try {
    for (const hook of [outbound, egress]) {
      const result = hook(context(legacy), { body });
      assert.equal(result.action, 'continue');
      assert.deepEqual(result.effects, []);
    }
    const long = withTools({ input: history(100) });
    const result = outbound(context(legacy), { body: long });
    assert.equal(result.action, 'continue');
    assert.deepEqual(result, outbound(context(), { body: long }));
    assert.equal(calls, 0);
    assert.ok(!JSON.stringify(result).includes('private-test-key'));
  } finally { delete globalThis.utils; }
});

test('continuous full-history requests past 1000 turns retain native recent tool groups and user turns', () => {
  for (let turns = 90; turns <= 1250; turns += 29) {
    const pending = [
      { type: 'reasoning', encrypted_content: 'recent-opaque-state', summary: [] },
      { type: 'function_call', call_id: 'pending-a', name: 'exec_command', arguments: '{}' },
      { type: 'function_call', call_id: 'pending-b', name: 'exec_command', arguments: '{}' },
      { type: 'function_call_output', call_id: 'pending-a', output: 'First parallel result' },
    ];
    const body = withTools({ input: [...history(turns), ...pending] });
    const result = outbound(context(), { body });
    assert.equal(result.action, 'continue');
    const transformed = apply(body, result);
    assert.ok(countTurns(transformed.input) < 100);
    assert.deepEqual(transformed.input.slice(-pending.length), pending);
    assert.ok(countUserTurns(transformed.input) >= 2);
    // Tool pairs in the native tail stay matched and in original order.
    const calls = transformed.input.filter(i => i.type === 'function_call').map(i => i.call_id);
    const outputs = new Set(transformed.input.filter(i => i.type === 'function_call_output').map(i => i.call_id));
    for (const id of calls) assert.ok(outputs.has(id) || id === 'pending-b');
    assert.equal(egress(context({}, 'egress'), { body: transformed }).action, 'continue');
  }
});

test('custom turn limits compact before the configured ceiling', () => {
  const config = { max_turns: 32, window_actions: 20, keep_actions: 4 };
  const body = withTools({ input: history(140) }), result = outbound(context(config), { body });
  assert.equal(result.action, 'continue');
  assert.ok(countTurns(apply(body, result).input) < 32);
});

test('protected history rejects explicitly without deleting unsupported data', () => {
  const input = history(105).map(item => item.type === 'function_call_output'
    ? { ...item, output: [{ type: 'input_file', file_id: 'f' }] } : item);
  const snapshot = structuredClone(input);
  assert.equal(outbound(context(), { body: withTools({ input }) }).code, 'history.turns_unresolved');
  assert.deepEqual(input, snapshot);
});

test('egress catches body passthrough or a conflicting channel override', () => {
  const body = withTools({ input: history(100) });
  assert.equal(egress(context({}, 'egress'), { body }).code, 'history.final_turns_exceeded');
  assert.deepEqual(body.input, history(100));
});

test('long model-only history is compacted and supplemented with harmless user turns', () => {
  const body = withTools({ input: modelOnly(100) });
  const result = outbound(context(), { body });
  assert.equal(result.action, 'continue');
  const transformed = apply(body, result);
  assert.ok(countTurns(transformed.input) < 100);
  assert.ok(countModelTurns(transformed.input) > 0);
  assert.equal(countUserTurns(transformed.input), 2);
  const off = withTools({ input: modelOnly(71) });
  assert.deepEqual(outbound(context({ supplement_user_turns: false }), { body: off }).effects, []);
});

test('the configured minimum user turns is reached but never exceeded', () => {
  const body = withTools({ input: modelOnly(71) });
  for (const minimum of [2, 3, 4, 5]) {
    const transformed = apply(body, outbound(context({ min_user_turns: minimum }), { body }));
    assert.equal(countUserTurns(transformed.input), minimum);
    assert.equal(countModelTurns(transformed.input), 71);
    assert.ok(countTurns(transformed.input) < 100);
  }
});

test('combined user and model turns trigger the limit and can be rejected', () => {
  const input = Array.from({ length: 100 }, (_, i) => ({ role: 'user', content: `message ${i}` }));
  // 100 user messages with no model activity: tool-session guard skips it (no tool calls).
  const usersOnly = withTools({ input });
  assert.equal(outbound(context(), { body: usersOnly }).effects.length, 0);
  // Mixed unremovable tool/file barriers reaching 100 model turns are rejected.
  const heavy = withTools({ input: modelOnly(100).map((item, idx) => idx % 2
    ? { ...item, output: [{ type: 'input_file', file_id: 'f' }] } : item) });
  assert.equal(outbound(context(), { body: heavy }).code, 'history.turns_unresolved');
});

test('a compaction that leaves fewer than 12 active model turns still reaches the user minimum', () => {
  for (const [input, minimum] of [[modelOnly(90), 2], [history(100), 5]]) {
    const body = withTools({ input });
    const transformed = apply(body, outbound(context({ min_user_turns: minimum }), { body }));
    assert.equal(countUserTurns(transformed.input), minimum);
    assert.ok(countTurns(transformed.input) < 100);
    assert.equal(egress(context({}, 'egress'), { body: transformed }).action, 'continue');
  }
});

test('processing errors expose only the stage and error class', () => {
  const result = outbound(context({ max_turns: 'private-test-value' }), { body: { input: history(100) } });
  assert.equal(result.code, 'history.processing_failed');
  assert.match(result.message, /failed during configuration \(Error\)/);
  assert.ok(!JSON.stringify(result).includes('private-test-value'));
});
