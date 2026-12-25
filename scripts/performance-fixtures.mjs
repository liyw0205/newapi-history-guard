import { mkdir, writeFile } from 'node:fs/promises';
import { context, history, apply } from '../test/helpers.mjs';
import { outbound, egress } from '../src/plugin.mjs';
import { countTurns } from '../src/history.mjs';

const text = Array.from({ length: 45000 }, (_, i) =>
  `src/module-${i % 200}.mjs:${i}: const value${i % 100} = await readFile(path, 'utf8'); // preserve existing behavior\n`).join('');
const tools = [{ type: 'function', name: 'exec_command', parameters: { type: 'object' } }];
const body = { model: 'synthetic', tools, input: [{ role: 'user', content: text }] };
const cases = [];
function fixture(name, hook, body) {
  const ctx = context({}, hook);
  const start = performance.now();
  const expected = { outbound, egress }[hook](ctx, { body });
  if (expected.action !== 'continue') throw new Error(`Unexpected ${hook} result: ${expected.code}`);
  if (countTurns(apply(body, expected).input) >= 100) throw new Error('Unresolved turn limit');
  cases.push({ name, hook, args: [ctx, { body }], expected });
  console.log(`${name}: ${Math.round(performance.now() - start)}ms in Node`);
}
for (const hook of ['outbound', 'egress']) fixture(`large-code-${hook}`, hook, body);
const longBody = { model: 'synthetic', tools, input: history(1200, { text: text.slice(0, 3800) }) };
fixture('large-code-1200-turn-freeze', 'outbound', longBody);
fixture('large-code-1200-turn-final-check', 'egress', apply(longBody, cases.at(-1).expected));
await mkdir('dist', { recursive: true });
await writeFile('dist/performance-fixtures.json', JSON.stringify({ cases }));
console.log(`Generated ${cases.length} large-code host cases (${text.length} source characters)`);
