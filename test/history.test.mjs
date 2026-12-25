import test from 'node:test';
import assert from 'node:assert/strict';
import { history, modelOnly } from './helpers.mjs';
import { countTurns, countModelTurns, countUserTurns, freeze, closedSegments, makeBlock,
  supplementUserTurns, blockText, FREEZE, CONTINUE_MESSAGES } from '../src/history.mjs';
import { historyPatch } from '../src/patch.mjs';
import { apply } from './helpers.mjs';

test('reasoning, assistant and parallel calls share one native model action', () => {
  const items = [
    { type: 'reasoning', summary: [] }, { role: 'assistant', content: 'Working' },
    { type: 'function_call', call_id: 'a', arguments: '{}' }, { type: 'function_call', call_id: 'b', arguments: '{}' },
    { type: 'function_call_output', call_id: 'a', output: 'a' }, { type: 'function_call_output', call_id: 'b', output: 'b' },
    { role: 'assistant', content: 'done' },
  ];
  assert.equal(countModelTurns(items), 2);
  assert.equal(countUserTurns(items), 0);
  assert.equal(countTurns(items), 2);
});

test('user messages count as turns, tool results and instructions do not', () => {
  const items = [
    { role: 'user', content: 'hi' },
    { type: 'function_call', call_id: 'a', arguments: '{}' },
    { type: 'function_call_output', call_id: 'a', output: 'ok' },
    { role: 'assistant', content: 'done' },
    { role: 'user', content: [{ type: 'input_image', image_url: 'x' }] },
    { role: 'system', content: 'sys' },
    { type: 'message', role: 'user', content: 'next' },
  ];
  assert.equal(countModelTurns(items), 2);
  assert.equal(countUserTurns(items), 3);
  assert.equal(countTurns(items), 5);
  assert.equal(countUserTurns([makeBlock([{ role: 'user', content: 'old' }])]), 1);
});

test('window boundaries leave recent native history intact', () => {
  // history(n) has n model actions and two user messages, so the combined
  // threshold of 90 is reached at n = 88.
  for (const turns of [0, 83, 84, 87]) {
    const input = history(turns);
    assert.equal(freeze(input), input);
    assert.equal(countTurns(input), turns + 2);
  }
  for (const turns of [88, 89, 90, 100, 173, 174, 1000]) {
    const input = history(turns), snapshot = structuredClone(input), result = freeze(input);
    assert.deepEqual(input, snapshot);
    assert.ok(countTurns(result) < 100);
    assert.ok(blockText(result[0]).startsWith(`[${FREEZE}]`));
    if (turns !== 88) assert.deepEqual(result.slice(-13), input.slice(-13));
    assert.deepEqual(freeze(result), result);
  }
});

test('supplementing adds harmless user turns at 12-model-turn spans only when needed', () => {
  const input = modelOnly(71);
  const capped = supplementUserTurns(input, 2, 100);
  assert.equal(countTurns(input), 71);
  assert.equal(countModelTurns(capped), 71);
  assert.equal(countUserTurns(capped), 2);
  const added = capped.filter(item => item.role === 'user');
  assert.equal(added.length, 2);
  for (const item of added) {
    assert.ok(CONTINUE_MESSAGES.includes(blockText(item)));
    assert.ok(blockText(item).length >= 6 && blockText(item).length <= 24);
  }
  // The first added message follows the 12th complete model action.
  const first = capped.findIndex(item => item.role === 'user');
  assert.equal(countModelTurns(capped.slice(0, first)), 12);
  // Five is the configured ceiling, not a hard-coded count.
  assert.equal(countUserTurns(supplementUserTurns(input, 5, 100)), 5);
  // A span that already contains a real user message is left alone.
  const withReal = modelOnly(30);
  withReal.splice(10, 0, { role: 'user', content: 'real user message' });
  const supplied = supplementUserTurns(withReal, 2, 100);
  assert.equal(countUserTurns(supplied), 2);
  assert.equal(countModelTurns(supplied), 30);
  const injects = supplied.filter(item => item.role === 'user'
    && CONTINUE_MESSAGES.includes(blockText(item)));
  assert.equal(injects.length, 1);
  assert.equal(countModelTurns(supplied.slice(0, supplied.indexOf(injects[0]))), 24);
  // Never cross the combined maximum.
  assert.equal(countUserTurns(supplementUserTurns(modelOnly(71), 5, 72)), 0);
  assert.equal(countUserTurns(supplementUserTurns(modelOnly(71), 5, 74)), 2);
});

test('a frozen model-only history counts the quote block and supplements the active window', () => {
  const input = modelOnly(100), frozen = freeze(input);
  const output = supplementUserTurns(frozen, 2, 100);
  assert.equal(countUserTurns(output), 2);
  assert.equal(countModelTurns(output), 16);
  assert.ok(countTurns(output) < 100);
  const added = output.filter(item => item.role === 'user'
    && CONTINUE_MESSAGES.includes(blockText(item)));
  assert.equal(added.length, 1);
  // Supplement counting restarted after the freeze block: the new user turn
  // follows 12 active model turns, not 12 cumulative ones.
  assert.equal(countModelTurns(output.slice(0, output.indexOf(added[0]))), 12);
});

test('a post-freeze window shorter than 12 model turns is filled to the minimum', () => {
  const frozen = freeze(modelOnly(90));
  assert.equal(countUserTurns(frozen), 1);
  assert.equal(countModelTurns(frozen), 6);
  // The 12-turn cadence alone cannot reach the minimum in a 6-turn window.
  assert.equal(countUserTurns(supplementUserTurns(frozen, 2, 100)), 1);
  const output = supplementUserTurns(frozen, 2, 100, true);
  assert.equal(countUserTurns(output), 2);
  assert.equal(countModelTurns(output), 6);
  // Fill works for a larger minimum on an ordinary frozen history too.
  const normal = supplementUserTurns(freeze(history(100)), 5, 100, true);
  assert.equal(countUserTurns(normal), 5);
  assert.equal(countModelTurns(normal), 17);
  assert.ok(countTurns(normal) < 100);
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
