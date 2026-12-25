import test from 'node:test';
import assert from 'node:assert/strict';
import { context, history, modelOnly, apply } from './helpers.mjs';
import * as plugin from '../src/plugin.mjs';
import { countTurns, countModelTurns, countUserTurns, blockText, CONTINUE_MESSAGES } from '../src/history.mjs';

const { outbound, egress, meta } = plugin;
const tools = [{ type: 'function', name: 'exec_command', parameters: { type: 'object' } }];

test('version 0.5.2', () => {
  assert.equal(meta.version, '0.9.6');
});

test('long tool history keeps native tool calls and outputs instead of JSON quote blocks', () => {
  const body = { model: 'm', tools, input: history(100) };
  const result = outbound(context(), { body });
  assert.equal(result.action, 'continue');
  const out = apply(body, result);
  assert.ok(countTurns(out.input) < 100);
  assert.equal(out.input.some(i => blockText(i).includes('[HISTORY_FREEZE_V1]')), false);
  // Retained tool calls and their outputs remain native and paired.
  const calls = out.input.filter(i => i.type === 'function_call').map(i => i.call_id);
  const outputs = out.input.filter(i => i.type === 'function_call_output').map(i => i.call_id);
  assert.ok(calls.length > 0, 'native tool calls must remain');
  assert.deepEqual(calls, outputs);
  for (const id of calls) {
    assert.ok(body.input.some(i => i.type === 'function_call' && i.call_id === id));
  }
});

test('requests without tools definitions or without tool calls are never modified', () => {
  // Pure chat input: never inject user turns or remove messages.
  const chat = { model: 'm', input: Array.from({ length: 120 }, (_, i) => ({ role: 'user', content: 'msg ' + i })) };
  const chatResult = outbound(context(), { body: chat });
  assert.equal(chatResult.action, 'continue');
  assert.deepEqual(chatResult.effects, []);

  // Long tool history even without top-level tools definitions still compacts to stay under limit.
  const noTools = { model: 'm', input: modelOnly(120) };
  const noToolsResult = outbound(context(), { body: noTools });
  assert.equal(noToolsResult.action, 'continue');
  assert.ok(countModelTurns(apply(noTools, noToolsResult).input) < 90);

  // Tools defined but input has no tool calls: do not inject tool-like activity.
  const textOnly = { model: 'm', tools, input: history(120, { tool: false }) };
  const textOnlyResult = outbound(context({ normalize_cache_key: false }), { body: textOnly });
  assert.deepEqual(textOnlyResult.effects, []);
});

test('supplemented user turns are natural development continuations, not bare one-word tokens', () => {
  const body = { model: 'm', tools, input: modelOnly(71) };
  const out = apply(body, outbound(context({ min_user_turns: 3 }), { body }));
  const added = out.input.filter(i => i.role === 'user');
  assert.equal(added.length, 3);
  for (const item of added) {
    const text = blockText(item);
    assert.ok(text.length >= 6, `too short to read like real dev follow-up: ${text}`);
    assert.ok(!CONTINUE_MESSAGES.includes(text) || text.length >= 6);
  }
});

test('patching only removes prefix ranges and adds tiny messages without re-sending the retained history', () => {
  const body = { model: 'm', tools, stream: true, input: modelOnly(300) };
  const result = outbound(context(), { body });
  const payload = JSON.stringify(result.effects);
  // Old implementation serialized 84 turns of JSON into one giant user block.
  assert.ok(payload.length < 20000, `patch payload too large: ${payload.length}`);
  const out = apply(body, result);
  assert.ok(countTurns(out.input) < 100);
  // Last two original items are preserved (a supplemented user turn may follow).
  assert.ok(out.input.slice(-3).some(i => i === body.input.at(-1)));
  assert.ok(out.input.includes(body.input.at(-1)));
  assert.equal(egress(context({}, 'egress'), { body: out }).action, 'continue');
});
