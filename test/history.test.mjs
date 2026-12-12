import test from 'node:test';
import assert from 'node:assert/strict';
import { history } from './helpers.mjs';
import { countTurns, freeze, closedSegments, makeBlock, blockText, FREEZE, budgetBlocks } from '../src/history.mjs';
import { historyPatch } from '../src/patch.mjs';
import { apply } from './helpers.mjs';

test('reasoning, assistant and parallel calls share one native model action', () => {
  assert.equal(countTurns([
    { type: 'reasoning', summary: [] }, { role: 'assistant', content: 'Working' },
    { type: 'function_call', call_id: 'a', arguments: '{}' }, { type: 'function_call', call_id: 'b', arguments: '{}' },
    { type: 'function_call_output', call_id: 'a', output: 'a' }, { type: 'function_call_output', call_id: 'b', output: 'b' },
    { role: 'assistant', content: 'done' },
  ]), 2);
});

test('window boundaries leave recent native history intact', () => {
  for (const turns of [0, 83, 84, 89, 90, 100, 173, 174, 1000]) {
    const input = history(turns), snapshot = structuredClone(input), result = freeze(input);
    assert.deepEqual(input, snapshot);
    assert.ok(countTurns(result) < 100);
    if (turns < 90) assert.equal(result, input);
    else {
      assert.ok(blockText(result[0]).startsWith(`[${FREEZE}]`));
      assert.deepEqual(result.slice(-13), input.slice(-13));
      assert.deepEqual(freeze(result), result);
    }
  }
});

test('frozen prefix is stable when the original full history grows', () => {
  const before = freeze(history(90)), after = freeze(history(110));
  assert.deepEqual(before[0], after[0]);
});

test('text conversations freeze without moving system or developer instructions', () => {
  const system = { role: 'system', content: 'Remain precise' }, developer = { role: 'developer', content: 'Test first' };
  const input = [system, ...history(45, { tool: false }), developer, ...history(60, { tool: false })];
  const result = freeze(input);
  assert.ok(result.includes(system)); assert.ok(result.includes(developer));
  assert.ok(countTurns(result) < 100);
  assert.equal(result.filter(i => i.role === 'system').length, 1);
});

test('unfinished parallel tools and unmatched outputs stay native', () => {
  const pending = [
    { type: 'function_call', call_id: 'a', arguments: '{}' }, { type: 'function_call', call_id: 'b', arguments: '{}' },
    { type: 'function_call_output', call_id: 'a', output: 'ok' },
  ];
  const result = freeze([...history(100), ...pending]);
  assert.deepEqual(result.slice(-3), pending);
  assert.equal(closedSegments(pending).segments.length, 0);
  const complete = [...pending, { type: 'function_call_output', call_id: 'b', output: 'ok' }];
  assert.equal(closedSegments(complete).segments.length, 1);
  assert.equal(closedSegments([{ type: 'function_call_output', call_id: 'missing', output: 'ok' }]).segments.length, 0);
});

test('standalone images, opaque and unknown items stay native', () => {
  const picture = { role: 'user', content: [{ type: 'input_image', image_url: 'https://example.com/a.png' }] };
  const unknown = { type: 'computer_call', id: 'protected' };
  const input = [...history(10), picture, unknown, ...history(100)];
  const result = freeze(input);
  assert.ok(result.includes(picture)); assert.ok(result.includes(unknown));
});

test('old opaque reasoning is quoted without encrypted replay; recent reasoning is untouched', () => {
  const reasoning = { type: 'reasoning', encrypted_content: 'old-secret', summary: [{ type: 'summary_text', text: 'plan' }] };
  assert.ok(!JSON.stringify(makeBlock([reasoning])).includes('old-secret'));
  const result = freeze([...history(100), reasoning]);
  assert.equal(result.at(-1), reasoning);
});

test('native media survives an atomic copy/move patch without literal placeholders', () => {
  const body = { model: 'm', stream: true, service_tier: 'auto', input: history(100, { image: true }) };
  const input = freeze(body.input), ops = historyPatch(body, input);
  assert.ok(ops.some(op => op.op === 'copy'));
  for (const op of ops) assert.ok(!JSON.stringify(op.value)?.includes('[media:'));
  assert.deepEqual(apply(body, { effects: [{ type: 'json.patch', ops }] }), { ...body, input });
  const real = structuredClone(body);
  real.input[4].output[1].image_url = 'data:image/png;base64,REAL_BYTES';
  const patched = apply(real, { effects: [{ type: 'json.patch', ops }] });
  assert.ok(JSON.stringify(patched).includes('REAL_BYTES'));
  assert.ok(!JSON.stringify(patched).includes('[media:'));
  assert.equal(Object.keys(patched).length, Object.keys(body).length);
  assert.equal(patched.service_tier, body.service_tier);
});

test('patch handles pointer escaping and scratch property collisions', () => {
  const original = { role: 'user', content: 'opaque [media:0]', 'a/b~c': '[media:1]' };
  const body = { input: [original], __history_guard_v1: 'user-value' };
  const ops = historyPatch(body, [{ ...original }]);
  assert.deepEqual(apply(body, { effects: [{ type: 'json.patch', ops }] }), body);
});

test('a literal placeholder cannot redirect the copy of a real media attachment', () => {
  const literal = { role: 'user', content: '[media:0]' };
  const body = { input: [literal, ...history(100, { image: true })] };
  const ops = historyPatch(body, freeze(body.input));
  const real = structuredClone(body);
  real.input[5].output[1].image_url = 'data:image/png;base64,ACTUAL_IMAGE';
  const modified = apply(real, { effects: [{ type: 'json.patch', ops }] });
  assert.equal(modified.input[0].content, '[media:0]');
  assert.equal(modified.input[1].content[1].image_url, 'data:image/png;base64,ACTUAL_IMAGE');
});

test('large history uses one replacement; too many media references fail explicitly', () => {
  const body = { input: history(1200) };
  assert.equal(historyPatch(body, freeze(body.input)).length, 1);
  const mediaBody = { input: Array.from({ length: 511 }, (_, i) => ({ role: 'user', content: `[media:${i}]` })) };
  assert.throws(() => historyPatch(mediaBody, [...mediaBody.input]), /Too many media/);
});

test('token compaction candidates exclude recent actions', () => {
  const input = history(20), plan = budgetBlocks(input, 6);
  assert.ok(plan.candidates.length);
  assert.deepEqual(plan.items.slice(-13), input.slice(-13));
});
