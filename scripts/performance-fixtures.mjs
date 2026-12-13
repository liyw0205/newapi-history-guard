import { mkdir, writeFile } from 'node:fs/promises';
import { context } from '../test/helpers.mjs';
import { outbound, egress } from '../src/plugin.mjs';

const text = Array.from({ length: 45000 }, (_, i) =>
  `src/module-${i % 200}.mjs:${i}: const value${i % 100} = await readFile(path, 'utf8'); // preserve existing behavior\n`).join('');
const body = { model: 'synthetic', input: [{ role: 'user', content: text }] };
const cases = [];
for (const hook of ['outbound', 'egress']) {
  const ctx = context({ guard_turns: false, context_limit: 2000000, reserve_tokens: 40000 }, hook);
  const start = performance.now();
  const expected = { outbound, egress }[hook](ctx, { body });
  if (expected.action !== 'continue') throw new Error(`Unexpected ${hook} result: ${expected.code}`);
  cases.push({ name: `large-code-${hook}`, hook, args: [ctx, { body }], expected });
  console.log(`${hook}: ${Math.round(performance.now() - start)}ms in Node`);
}
await mkdir('dist', { recursive: true });
await writeFile('dist/performance-fixtures.json', JSON.stringify({ cases }));
console.log(`Generated ${cases.length} large-code host cases (${text.length} source characters)`);
