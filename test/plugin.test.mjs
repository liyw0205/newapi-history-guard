import test from 'node:test';
import assert from 'node:assert/strict';
import { context, history, apply } from './helpers.mjs';
import * as plugin from '../src/plugin.mjs';
import { configuration } from '../src/config.mjs';
import { countTurns, blockText, FREEZE } from '../src/history.mjs';

const { outbound, egress, validateConfig, meta } = plugin;
const legacy = { guard_tokens: true, context_limit: 1, reserve_tokens: 300000,
  tokenizer: 'invalid', summary_mode: 'model', summary_url: 'invalid-url',
  summary_key: 'private-test-key', summary_model: 'old-summary', summary_calls: 4 };

test('only turn settings and outbound/egress hooks remain; legacy settings are inert', () => {
  assert.equal(meta.key, 'liyw0205_history_guard');
  assert.equal(meta.version, '0.2.0');
  assert.equal(plugin.ingress, undefined);
  assert.deepEqual(Object.keys(meta.configSchema.properties),
    ['enabled', 'guard_turns', 'max_turns', 'window_actions', 'keep_actions']);
  validateConfig({});
  validateConfig(legacy);
  assert.deepEqual(configuration(legacy), configuration());
  for (const config of [{ max_turns: 90 }, { max_turns: '100' }, { window_actions: 0 },
    { keep_actions: 1 }, { enabled: 'yes' }, { guard_turns: 1 }]) {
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

test('below the freeze window passes through; completed old turns freeze without changing other fields', () => {
  assert.deepEqual(outbound(context(), { body: { input: history(89) } }).effects, []);
  const instructions = { role: 'developer', content: 'Preserve the project constraints' };
  const body = { model: 'm', instructions: 'Keep working', stream: true, service_tier: 'auto',
    max_output_tokens: 16000, tools: [{ type: 'function', name: 'exec_command', parameters: {} }],
    input: [instructions, ...history(100)] };
  const snapshot = structuredClone(body), result = outbound(context(), { body });
  assert.equal(result.action, 'continue');
  const transformed = apply(body, result);
  assert.equal(countTurns(transformed.input), 16);
  assert.deepEqual(transformed.input[0], instructions);
  assert.deepEqual(transformed.input.slice(-13), body.input.slice(-13));
  assert.deepEqual({ ...transformed, input: [] }, { ...body, input: [] });
  assert.deepEqual(body, snapshot);
  assert.deepEqual(outbound(context(), { body: transformed }).effects, []);
  assert.equal(egress(context({}, 'egress'), { body: transformed }).action, 'continue');
});

test('removed token limits cannot truncate huge text, create summaries, or call a remote endpoint', () => {
  const body = { input: history(10, { text: 'Large code and tool output. '.repeat(20000) }) };
  let calls = 0;
  globalThis.utils = { fetch: () => { calls++; throw new Error('Unexpected network call'); } };
  try {
    for (const hook of [outbound, egress]) {
      const result = hook(context(legacy), { body });
      assert.equal(result.action, 'continue');
      assert.deepEqual(result.effects, []);
    }
    const long = { input: history(100) };
    const result = outbound(context(legacy), { body: long });
    assert.equal(result.action, 'continue');
    assert.deepEqual(result, outbound(context(), { body: long }));
    assert.equal(calls, 0);
    assert.ok(!JSON.stringify(result).includes('private-test-key'));
  } finally { delete globalThis.utils; }
});

test('continuous full-history requests past 1000 turns retain records and the current native tool group', () => {
  let firstBlock;
  for (let turns = 90; turns <= 1250; turns += 29) {
    const pending = [
      { type: 'reasoning', encrypted_content: 'recent-opaque-state', summary: [] },
      { type: 'function_call', call_id: 'pending-a', name: 'exec_command', arguments: '{}' },
      { type: 'function_call', call_id: 'pending-b', name: 'exec_command', arguments: '{}' },
      { type: 'function_call_output', call_id: 'pending-a', output: 'First parallel result' },
    ];
    const body = { input: [...history(turns), ...pending] };
    const result = outbound(context(), { body });
    assert.equal(result.action, 'continue');
    const transformed = apply(body, result);
    assert.ok(countTurns(transformed.input) < 100);
    assert.deepEqual(transformed.input.slice(-17), body.input.slice(-17));
    firstBlock ||= transformed.input[0];
    assert.deepEqual(transformed.input[0], firstBlock);
    const quoted = transformed.input.filter(item => blockText(item).startsWith(`[${FREEZE}]\n`))
      .flatMap(item => blockText(item).split('\n').slice(2, -1).map(line => JSON.parse(line)));
    const native = transformed.input.filter(item => !blockText(item).startsWith(`[${FREEZE}]\n`));
    for (const type of ['function_call', 'function_call_output']) {
      assert.deepEqual([...quoted, ...native].filter(item => item.type === type).map(item => item.call_id),
        body.input.filter(item => item.type === type).map(item => item.call_id));
    }
    assert.equal(egress(context({}, 'egress'), { body: transformed }).action, 'continue');
  }
});

test('custom turn limits freeze before the configured ceiling', () => {
  const config = { max_turns: 32, window_actions: 20, keep_actions: 4 };
  const body = { input: history(140) }, result = outbound(context(config), { body });
  assert.equal(result.action, 'continue');
  assert.ok(countTurns(apply(body, result).input) < 32);
});

test('protected history rejects explicitly without deleting unsupported data', () => {
  const input = history(105).map(item => item.type === 'function_call_output'
    ? { ...item, output: [{ type: 'input_file', file_id: 'f' }] } : item);
  const snapshot = structuredClone(input);
  assert.equal(outbound(context(), { body: { input } }).code, 'history.turns_unresolved');
  assert.deepEqual(input, snapshot);
});

test('egress catches body passthrough or a conflicting channel override', () => {
  const body = { input: history(100) };
  assert.equal(egress(context({}, 'egress'), { body }).code, 'history.final_turns_exceeded');
  assert.deepEqual(body.input, history(100));
});

test('processing errors expose only the stage and error class', () => {
  const result = outbound(context({ max_turns: 'private-test-value' }), { body: { input: history(100) } });
  assert.equal(result.code, 'history.processing_failed');
  assert.match(result.message, /failed during configuration \(Error\)/);
  assert.ok(!JSON.stringify(result).includes('private-test-value'));
});
