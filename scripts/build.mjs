import { build } from 'esbuild';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';

await mkdir('dist', { recursive: true });
await build({
  entryPoints: ['src/plugin.mjs'], outfile: 'dist/plugin.js', bundle: true,
  platform: 'neutral', format: 'esm', target: 'es2022', minify: true,
  legalComments: 'none', charset: 'ascii',
  banner: { js: '/*! History Guard: MIT. https://github.com/liyw0205/newapi-history-guard */' },
});
const source = await readFile('dist/plugin.js');
if ((await stat('dist/plugin.js')).size > 8 * 1024 * 1024) throw new Error('Plugin exceeds host upload limit');
if (/\b(?:import\s|async\s|await\s)/.test(source.toString())) throw new Error('Plugin must be synchronous and self-contained');
const hash = createHash('sha256').update(source).digest('hex');
await writeFile('dist/SHA256SUMS', `${hash}  plugin.js\n`);
console.log(`Built dist/plugin.js (${source.length} bytes, SHA256 ${hash})`);
