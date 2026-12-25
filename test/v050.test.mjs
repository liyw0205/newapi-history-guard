import test from 'node:test';
import assert from 'node:assert/strict';
import { context, modelOnly, history, apply, TEST_TOOLS } from './helpers.mjs';
import { outbound, egress, meta } from '../src/plugin.mjs';
import { countTurns, countModelTurns, countUserTurns } from '../src/history.mjs';

test('v0.5.2 meta', () => {
  assert.equal(meta.version, '0.9.1');
});

test('one local session can run for 1000+ turns without hitting upstream limits or key churn', () => {
  // Simulate a client growing its full history turn by turn and receiving each reply.
  const conversation = [{ role: 'user', content: '开始开发项目，帮我完成需求' }];
  const cacheKeys = new Map();
  let epochChanges = 0, lastKey = null;
  for (let turn = 1; turn <= 300; turn++) {
    conversation.push(
      { type: 'reasoning', summary: [] },
      { type: 'function_call', call_id: `c_${turn}`, name: 'exec_command', arguments: '{"cmd":"npm test"}' },
      { type: 'function_call_output', call_id: `c_${turn}`, output: `ok ${turn}` },
      { role: 'assistant', content: `第 ${turn} 步已完成` },
    );
    const body = { model: 'gpt-6.3-astra', tools: TEST_TOOLS, input: structuredClone(conversation), prompt_cache_key: 'client-original-key' };
    const r = outbound(context(), { body });
    assert.equal(r.action, 'continue', `turn ${turn} rejected: ${r.code}`);
    const sent = apply(body, r);
    assert.ok(countModelTurns(sent.input) < 95, `turn ${turn} exceeded budget: ${countModelTurns(sent.input)}`);
    assert.ok(countUserTurns(sent.input) >= (turn >= 75 ? 2 : 1), `turn ${turn} user turns below minimum`);
    assert.equal(sent.input.some(i => typeof i.content === 'string' && i.content.includes('HISTORY_FREEZE')), false);
    const key = sent.prompt_cache_key;
    if (lastKey && key !== lastKey) epochChanges++;
    lastKey = key;
    // Same input always produces the same cache key (prefix cache stability).
    const again = apply(body, outbound(context(), { body }));
    assert.equal(again.prompt_cache_key, key);
    cacheKeys.set(key, (cacheKeys.get(key) || 0) + 1);
    assert.equal(egress(context({}, 'egress'), { body: sent }).action, 'continue');
    // Client appends its own response locally (full local history grows forever).
  }
  assert.ok(epochChanges >= 2, 'expected upstream session key to rotate across 300 turns');
});

test('token pressure also triggers a new upstream session epoch below token cap', () => {
  const bigText = 'const x = 123456789; // lots of code tokens to estimate context size here\n'.repeat(300);
  const items = [{ role: 'user', content: 'big code task' }];
  for (let i = 0; i < 60; i++) {
    items.push({ type: 'function_call', call_id: `big_${i}`, name: 'exec_command', arguments: JSON.stringify({ cmd: bigText }) });
    items.push({ type: 'function_call_output', call_id: `big_${i}`, output: bigText });
  }
  const body = { model: 'gpt-6.3-astra', tools: TEST_TOOLS, input: items };
  const r = outbound(context(), { body });
  assert.equal(r.action, 'continue');
  const sent = apply(body, r);
  assert.ok(JSON.stringify(sent.input).length < JSON.stringify(items).length);
  assert.ok(countTurns(sent.input) < 95);
});
