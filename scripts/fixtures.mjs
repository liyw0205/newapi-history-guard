import { mkdir, writeFile } from 'node:fs/promises';
import { context, history } from '../test/helpers.mjs';
import { outbound, ingress, egress } from '../src/plugin.mjs';

const cases = [];
function fixture(name, hook, ctx, body) {
  const args = [ctx, { body }];
  const fn = { outbound, ingress, egress }[hook];
  cases.push({ name, hook, args, expected: fn(...args) });
}

fixture('below-window', 'outbound', context(), { input: history(89) });
fixture('full-history-100-turns', 'outbound', context(), { model: 'm', stream: true, input: history(100) });
fixture('large-full-history-1200-turns', 'outbound', context(), { input: history(1200) });
fixture('parallel-unclosed-tail', 'outbound', context(), { input: [...history(100),
  { type: 'function_call', call_id: 'a', arguments: '{}' }, { type: 'function_call', call_id: 'b', arguments: '{}' },
  { type: 'function_call_output', call_id: 'a', output: 'partial' }] });
fixture('native-tool-image', 'outbound', context(), { input: history(100, { image: true }) });
fixture('literal-media-collision', 'outbound', context(), { input: [{ role: 'user', content: '[media:0]' },
  ...history(100, { image: true })] });
fixture('context-local-compaction', 'outbound', context(), { input: history(25, { text: 'Tool output line. '.repeat(2000) }) });
fixture('recent-tail-adaptive-compaction', 'outbound', context({ guard_turns: false, context_limit: 35000,
  reserve_tokens: 5000, image_tokens: 1024, tokenizer: 'utf8', keep_actions: 6, summary_chars: 256 }),
{ input: history(12, { text: 'Recent tool output. '.repeat(1000) }) });
fixture('protected-context-rejected', 'outbound', context(), { input: [{ role: 'developer', content: 'x'.repeat(300000) }] });
fixture('unbound-skipped', 'outbound', { ...context(), channel: undefined }, { input: history(100) });
fixture('previous-response-skipped', 'outbound', context(), { previous_response_id: 'r', input: history(100) });
fixture('compact-path-skipped', 'outbound', { ...context(), path: '/v1/responses/compact' }, { input: history(100) });
fixture('ingress-local-no-fetch', 'ingress', context({}, 'ingress'), { input: history(100) });
fixture('summary-url-normalization-without-web-url', 'outbound', context({ summary_mode: 'model',
  summary_url: 'https://summary.example.com/v1/chat/completions', summary_model: 'summary-test',
  summary_key: 'synthetic-key' }), { input: [{ role: 'user', content: 'Short synthetic request' }] });
fixture('passthrough-egress-rejected', 'egress', context({}, 'egress'), { input: history(100) });
fixture('o200k-cold-large-estimate', 'outbound', context({ tokenizer: 'o200k_base' }),
  { input: [{ role: 'user', content: ' test'.repeat(70000) }] });
cases.push({ name: 'invalid-config', hook: 'validateConfig', args: [{ max_turns: 90 }],
  expectedError: 'below max_turns' });

await mkdir('dist', { recursive: true });
await writeFile('dist/fixtures.json', JSON.stringify({ cases }));
console.log(`Generated ${cases.length} synthetic native-host cases (no private data)`);
