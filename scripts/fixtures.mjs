import { mkdir, writeFile } from 'node:fs/promises';
import { context, history } from '../test/helpers.mjs';
import { outbound, egress } from '../src/plugin.mjs';

const tools = [{ type: 'function', name: 'exec_command', parameters: { type: 'object' } }];
const cases = [];
function fixture(name, hook, ctx, body, hasTools = true) {
  if (hasTools) body = { tools, ...body };
  const args = [ctx, { body }];
  const fn = { outbound, egress }[hook];
  cases.push({ name, hook, args, expected: fn(...args) });
}

fixture('below-window', 'outbound', context(), { input: history(87) });
fixture('at-window', 'outbound', context(), { input: history(88) });
fixture('full-history-100-turns', 'outbound', context(), { model: 'm', stream: true, input: history(100) });
fixture('large-full-history-1200-turns', 'outbound', context(), { input: history(1200) });
fixture('parallel-unclosed-tail', 'outbound', context(), { input: [...history(100),
  { type: 'function_call', call_id: 'a', arguments: '{}' }, { type: 'function_call', call_id: 'b', arguments: '{}' },
  { type: 'function_call_output', call_id: 'a', output: 'partial' }] });
fixture('native-tool-image', 'outbound', context(), { input: history(100, { image: true }) });
fixture('literal-media-collision', 'outbound', context(), { input: [{ role: 'user', content: '[media:0]' },
  ...history(100, { image: true })] });
fixture('large-text-unchanged', 'outbound', context(), { input: history(25, { text: 'Tool output line. '.repeat(2000) }) });
fixture('large-instructions-unchanged', 'outbound', context(), { input: [{ role: 'developer', content: 'x'.repeat(300000) }] });
fixture('disabled-skipped', 'outbound', context({ enabled: false }), { input: history(100) });
fixture('unbound-skipped', 'outbound', { ...context(), channel: undefined }, { input: history(100) });
fixture('previous-response-skipped', 'outbound', context(), { previous_response_id: 'r', input: history(100) });
fixture('compact-path-skipped', 'outbound', { ...context(), path: '/v1/responses/compact' }, { input: history(100) });
fixture('legacy-token-summary-options-ignored', 'outbound', context({ guard_tokens: true, context_limit: 1,
  reserve_tokens: 300000, tokenizer: 'invalid', summary_mode: 'model', summary_url: 'invalid',
  summary_key: 'synthetic-key' }), { input: history(100) });
fixture('passthrough-egress-rejected', 'egress', context({}, 'egress'), { input: history(100) });
fixture('large-text-egress-unchanged', 'egress', context({}, 'egress'),
  { input: [{ role: 'user', content: ' test'.repeat(70000) }] }, false);
fixture('no-tools-definition-untouched', 'outbound', context(), { input: history(120) }, false);
fixture('pure-chat-tools-defined-untouched', 'outbound', context(), { input: history(120, { tool: false }) });
cases.push({ name: 'invalid-config', hook: 'validateConfig', args: [{ max_turns: 80 }],
  expectedError: 'below max_turns' });

await mkdir('dist', { recursive: true });
await writeFile('dist/fixtures.json', JSON.stringify({ cases }));
console.log(`Generated ${cases.length} synthetic native-host cases (no private data)`);
