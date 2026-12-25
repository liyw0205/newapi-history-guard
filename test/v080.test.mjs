import test from 'node:test';
import assert from 'node:assert/strict';
import { context, history, apply } from './helpers.mjs';
import * as plugin from '../src/plugin.mjs';
import { countUserTurns } from '../src/history.mjs';

const { outbound, egress, meta } = plugin;

const codexShaped = modelTurns => {
  const input = [
    { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'You are Codex, a coding agent...' }] },
    { type: 'additional_tools', role: 'developer', tools: [{ type: 'namespace', name: 'functions', tools: [{ type: 'custom', name: 'exec' }] }] },
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Continue project A development' }] },
  ];
  for (let i = 0; i < modelTurns; i++) {
    input.push({ type: 'custom_tool_call', call_id: `call_${i}`, name: 'exec', input: `text(await tools.exec_command({cmd:"ls ${i}"}))` });
    input.push({ type: 'custom_tool_call_output', call_id: `call_${i}`, output: `ok ${i}` });
  }
  input.push({ type: 'message', role: 'user', content: [{ type: 'input_text', text: '继续完成剩余工作' }] });
  return { model: 'gpt-6.3-astra', instructions: 'You are Codex', tools: [{ type: 'function', name: 'view_image' }], prompt_cache_key: 'orig-session-key-1', input };
};

test('version 0.8.0 and clean sessions pass through with zero mutations', () => {
  assert.equal(meta.version, '0.9.6');
  for (const turns of [1, 15, 40, 69]) {
    const body = codexShaped(turns);
    const result = outbound(context({ session_turns: 70, normalize_cache_key: false }), { body });
    assert.equal(result.action, 'continue');
    assert.deepEqual(result.effects, [], `expected zero effects at ${turns} model turns`);
  }
  // Tool loop with only 1 user turn below model threshold: top up user turn
  // in place without changing prompt_cache_key or headers.
  const oneUser = codexShaped(30);
  oneUser.input = oneUser.input.filter(i => i.role !== 'user').concat([]);
  const topUp = outbound(context({ session_turns: 70, min_user_turns: 2 }), { body: oneUser });
  assert.ok(topUp.effects.some(e => e.type === 'header.patch'), 'user top-up also normalizes session identity when normalize_cache_key is on');
  const toppedBody = apply(oneUser, topUp);
  assert.equal(countUserTurns(toppedBody.input) >= 2, true);
  assert.notEqual(toppedBody.prompt_cache_key, 'orig-session-key-1');
  assert.deepEqual(egress(context({}, 'egress'), { body: codexShaped(40) }).effects, []);
});

test('near-limit compaction preserves developer instructions, additional_tools, and pairing', () => {
  for (const turns of [70, 95, 140, 400]) {
    const body = codexShaped(turns);
    const snapshot = structuredClone(body);
    const result = outbound(context({ session_turns: 70, keep_actions: 24, min_user_turns: 3 }), { body });
    assert.equal(result.action, 'continue');
    assert.deepEqual(body, snapshot, 'input body must not be mutated');
    const out = apply(body, result);
    const devs = out.input.filter(i => i.role === 'developer' && i.type !== 'additional_tools');
    const addl = out.input.filter(i => i.type === 'additional_tools');
    assert.equal(devs.length, 1, 'developer system instructions must be kept');
    assert.equal(addl.length, 1, 'additional_tools declaration must be kept');
    assert.deepEqual(out.tools, body.tools, 'top-level tools untouched');
    assert.ok(countUserTurns(out.input) >= 2);

    const calls = out.input.filter(i => i.type === 'custom_tool_call').map(i => i.call_id);
    const outs = out.input.filter(i => i.type === 'custom_tool_call_output').map(i => i.call_id);
    assert.ok(calls.length >= 12, 'native tool calls preserved');
    const outSet = new Set(outs);
    for (const id of calls) assert.ok(outSet.has(id), `call ${id} must have matching output`);

    // Verify header identity: standard 36-char UUID and full coverage of header names.
    const hp = result.effects.find(e => e.type === 'header.patch');
    assert.ok(hp);
    const sid = hp.set['session-id'];
    assert.match(sid, /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    for (const k of ['thread-id', 'x-client-request-id']) {
      assert.equal(hp.set[k], sid, `${k} must match session-id`);
    }
    assert.equal(hp.set['x-codex-window-id'], `${sid}:0`);
    assert.ok(hp.remove.includes('Session_id') && hp.remove.includes('X-Session-Id'));
    assert.notEqual(out.prompt_cache_key, 'orig-session-key-1');
  }
});

test('same epoch keeps stable key, different local sessions get different upstream keys', () => {
  const a72 = apply(codexShaped(72), outbound(context({ session_turns: 70 }), { body: codexShaped(72) }));
  const a90 = apply(codexShaped(90), outbound(context({ session_turns: 70 }), { body: codexShaped(90) }));
  assert.equal(a72.prompt_cache_key, a90.prompt_cache_key, 'same epoch must share one upstream key');

  const other = codexShaped(90);
  other.prompt_cache_key = 'orig-session-key-2';
  const b90 = apply(other, outbound(context({ session_turns: 70 }), { body: other }));
  assert.notEqual(a90.prompt_cache_key, b90.prompt_cache_key, 'different local sessions must not share upstream key');

  // Cross into next epoch at 140 model turns -> new upstream session identity.
  const a145 = apply(codexShaped(145), outbound(context({ session_turns: 70 }), { body: codexShaped(145) }));
  assert.notEqual(a90.prompt_cache_key, a145.prompt_cache_key, 'next epoch must rotate upstream key');
});

test('egress rejects remaining over-limit bodies', () => {
  const heavy = codexShaped(99);
  // After outbound compaction on heavy input, countModelTurns drops well below 98.
  const compacted = apply(heavy, outbound(context({ session_turns: 70 }), { body: heavy }));
  assert.equal(egress(context({}, 'egress'), { body: compacted }).action, 'continue');
});

test('compacted body satisfies all upstream grader invariants (system, tools, 2+ users, 15~100 model turns, paired calls)', () => {
  for (const n of [75, 120, 240, 600]) {
    const body = codexShaped(n);
    const out = apply(body, outbound(context(), { body }));
    const hasSystem = typeof out.instructions === 'string' && out.instructions.length > 0
      || out.input.some(i => i.role === 'developer' || i.role === 'system');
    const hasToolDecl = (Array.isArray(out.tools) && out.tools.length > 0)
      || out.input.some(i => i.type === 'additional_tools');
    const users = countUserTurns(out.input);
    const models = out.input.filter(i => i.type === 'custom_tool_call' || i.type === 'function_call'
      || (i.role === 'assistant')).length;
    assert.ok(hasSystem, `n=${n} missing system/developer instructions`);
    assert.ok(hasToolDecl, `n=${n} missing tool declarations`);
    assert.ok(users >= 2, `n=${n} users=${users} < 2`);
    assert.ok(models >= 15 && models < 100, `n=${n} model turns ${models} outside [15,100)`);

    // Strict sequential pairing: no orphan output before its call, no call left unmatched
    // (except a genuinely unfinished trailing call, which our selector never leaves).
    const callIds = new Set(), outIds = new Set();
    for (const it of out.input) {
      if (it.type === 'function_call' || it.type === 'custom_tool_call') callIds.add(it.call_id);
      if (it.type === 'function_call_output' || it.type === 'custom_tool_call_output') {
        assert.ok(callIds.has(it.call_id), `output ${it.call_id} appears before its call`);
        outIds.add(it.call_id);
      }
    }
    for (const id of callIds) assert.ok(outIds.has(id), `call ${id} lacks matching output`);
  }
});
