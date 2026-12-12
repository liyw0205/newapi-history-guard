import { build } from 'esbuild';
import { mkdir, readFile, stat, writeFile, copyFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';

await mkdir('dist', { recursive: true });
await build({
  entryPoints: ['src/plugin.mjs'], outfile: 'dist/plugin.js', bundle: true,
  platform: 'neutral', format: 'esm', target: 'es2022', minify: true,
  inject: ['src/utf8.mjs'], legalComments: 'none', charset: 'ascii',
  banner: { js: '/*! History Guard: MIT. Bundled js-tiktoken / o200k_base: Copyright (c) 2022 OpenAI, Shantanu Jain; base64-js: Copyright (c) 2014 Jameson Little. MIT license: https://github.com/liyw0205/newapi-history-guard/blob/main/licenses/THIRD_PARTY_LICENSES.txt */' },
});
const source = await readFile('dist/plugin.js');
if ((await stat('dist/plugin.js')).size > 8 * 1024 * 1024) throw new Error('Plugin exceeds host upload limit');
if (/\b(?:import\s|async\s|await\s)/.test(source.toString())) throw new Error('Plugin must be synchronous and self-contained');
const hash = createHash('sha256').update(source).digest('hex');
await writeFile('dist/SHA256SUMS', `${hash}  plugin.js\n`);
await copyFile('licenses/THIRD_PARTY_LICENSES.txt', 'dist/THIRD_PARTY_LICENSES.txt');
console.log(`Built dist/plugin.js (${source.length} bytes, SHA256 ${hash})`);
