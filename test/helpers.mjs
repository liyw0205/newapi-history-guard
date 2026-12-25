import jsonPatch from 'fast-json-patch';

export function history(turns, { tool = true, text = 'ok', image = false } = {}) {
  const items = [{ role: 'user', content: 'Build the project' }];
  for (let i = 0; i < turns; i++) {
    if (tool) {
      items.push({ type: 'function_call', call_id: `call_${i}`, name: 'exec_command', arguments: JSON.stringify({ cmd: `test-${i}` }) });
      items.push({ type: 'function_call_output', call_id: `call_${i}`, output: image && i === 1
        ? [{ type: 'input_text', text }, { type: 'input_image', image_url: '[media:0]' }]
        : `${i}: ${text}` });
    } else {
      items.push({ role: 'assistant', content: `Answer ${i}: ${text}` });
      items.push({ role: 'user', content: `Continue ${i}` });
    }
  }
  items.push({ role: 'user', content: 'Continue the pending work' });
  return items;
}

// Long agent-only history: model actions and their tool results, no user turn.
export function modelOnly(turns) {
  const items = [];
  for (let i = 0; i < turns; i++) {
    items.push({ type: 'function_call', call_id: `call_${i}`, name: 'exec_command',
      arguments: JSON.stringify({ cmd: `test-${i}` }) });
    items.push({ type: 'function_call_output', call_id: `call_${i}`, output: `${i}: ok` });
  }
  return items;
}

export function context(config = {}, stage = 'outbound') {
  return { stage, format: 'openai_responses', path: '/v1/responses', model: 'test-model', upstreamModel: 'test-model',
    channel: { id: 7, type: 1 }, instance: { id: 'history-guard', name: 'History guard' }, config, attempt: 0 };
}

export const TEST_TOOLS = [{ type: 'function', name: 'exec_command', parameters: { type: 'object' } }];

export function apply(body, result) {
  const copy = structuredClone(body);
  for (const effect of result.effects || []) {
    if (Array.isArray(effect.ops)) jsonPatch.applyPatch(copy, effect.ops, true, true);
  }
  return copy;
}
