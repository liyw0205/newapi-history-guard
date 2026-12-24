// Run only against a disposable New API container with its own empty database.
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { countTurns } from '../src/history.mjs';

const base = process.env.HISTORY_GUARD_TEST_URL || 'http://127.0.0.1:18973';
if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(base)) throw new Error('Use a disposable localhost container only');
let cookie = '';
let accessToken = '';
async function api(path, method = 'GET', body) {
  const response = await fetch(base + path, {
    method, headers: { 'Content-Type': 'application/json', Cookie: cookie, 'New-Api-User': '1',
      ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';')[0];
  const result = await response.json();
  if (!response.ok || result.success !== true) throw new Error(`${method} ${path}: ${JSON.stringify(result).slice(0, 500)}`);
  return result.data;
}

function history(turns, image) {
  const items = [{ role: 'user', content: 'Synthetic development task' }];
  for (let i = 0; i < turns; i++) {
    items.push({ type: 'function_call', call_id: `call_${i}`, name: 'exec_command', arguments: '{"cmd":"test"}' });
    items.push({ type: 'function_call_output', call_id: `call_${i}`, output: image && i === 1
      ? [{ type: 'input_text', text: 'Synthetic screenshot' }, { type: 'input_image', image_url: image }] : 'Synthetic result' });
  }
  items.push({ role: 'user', content: 'Continue' });
  return items;
}

const source = await readFile(process.argv[2] || 'dist/plugin.js', 'utf8');
const legacyConfig = {
  summary_mode: 'model', summary_url: 'http://host.docker.internal:18974/v1', tokenizer: 'utf8',
  summary_key: 'synthetic-summary-key', summary_model: 'synthetic-summary', summary_calls: 1,
  guard_tokens: true, context_limit: 300000, reserve_tokens: 40000,
};
const setup = await api('/api/setup');
assert.equal(setup.status, false, 'Refusing an already initialized server');
assert.equal(setup.root_init, false, 'Refusing a server with existing users');
const password = randomBytes(24).toString('hex') + 'Aa1!';
await api('/api/setup', 'POST', { username: 'guardtest', password, confirmPassword: password });
const login = await api('/api/user/login', 'POST', { username: 'guardtest', password });
accessToken = login.access_token;
// Seed a previous-version instance before updating: the host rejects removed
// fields on new saves, but existing stored config must still run after upgrade.
const legacySource = `export const meta = ${JSON.stringify({ apiVersion: 1, key: 'liyw0205_history_guard',
  name: 'History Guard legacy test stub', version: '0.1.5', author: { name: 'test' },
  configSchema: { type: 'object', properties: Object.fromEntries(Object.entries(legacyConfig)
    .map(([key, value]) => [key, { type: typeof value === 'number' ? 'integer' : typeof value, title: key }])) },
})}; export function outbound() { return { action: 'continue', effects: [] }; }`;
await api('/api/plugin/task', 'POST', { source: legacySource, enabled: true });
const instance = { id: 'history-guard-test', name: 'History guard test', plugin: 'liyw0205_history_guard',
  enabled: true, global: false, groups: [], models: [], config: legacyConfig };
await api('/api/request_plugin/instances', 'PUT', { instances: [instance] });
await api('/api/plugin/task', 'POST', { source, enabled: true });
await api('/api/plugin/task/liyw0205_history_guard/activate', 'POST', { version: '0.3.0' });

async function channel(name, model, bound) {
  await api('/api/channel/', 'POST', { mode: 'single', channel: {
    name, type: 1, key: 'synthetic-upstream-key', status: 1, models: model, group: 'default',
    base_url: 'http://host.docker.internal:18974',
    setting: JSON.stringify({ request_plugins: bound ? [instance.id] : [], pass_through_body_enabled: false }),
  } });
}
await channel('bound', 'gpt-4o', true);
await channel('unbound', 'gpt-4o-mini', false);
const channels = await api('/api/channel/');
const selected = channels.items || channels;
const bound = selected.find(c => c.name === 'bound');
const unbound = selected.find(c => c.name === 'unbound');
assert.ok(bound && unbound);
const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2Q1kAAAAASUVORK5CYII=';
const input = history(100, png);
for (const [channelId, shouldChange] of [[bound.id, true], [unbound.id, false]]) {
  const result = await api('/api/request_plugin/dry_run', 'POST', {
    format: 'openai_responses', path: '/v1/responses', model: 'gpt-4o', channel_id: channelId,
    body: { model: 'gpt-4o', input, stream: false },
  });
  if (result.error) throw new Error(`Dry run error: ${JSON.stringify(result.error)}`);
  const serialized = JSON.stringify(result);
  assert.ok(!serialized.includes('processing_failed'), serialized.slice(0, 1000));
  assert.equal(serialized.includes('HISTORY_FREEZE_V1'), shouldChange);
  assert.ok(serialized.includes(png), 'Native image bytes must survive the host patch');
}
console.log('PASS: upload, instance config, channel binding, host dry_run and native media');

let received, summaryRequests = 0;
const upstream = createServer(async (req, res) => {
  let text = '';
  for await (const chunk of req) text += chunk;
  const payload = JSON.parse(text);
  if (req.url.endsWith('/chat/completions')) {
    summaryRequests++;
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'Removed summary endpoint must never be called' } }));
    return;
  }
  received = payload;
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ id: 'resp_synthetic', object: 'response', created_at: 1, status: 'completed',
    model: received.model, output: [{ id: 'msg_synthetic', type: 'message', role: 'assistant', status: 'completed',
      content: [{ type: 'output_text', text: 'Synthetic pass', annotations: [] }] }],
    usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110,
      input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } }));
});
await new Promise(resolve => upstream.listen(18974, process.env.HISTORY_GUARD_UPSTREAM_BIND || '172.17.0.1', resolve));
try {
  const largeRequest = {
    format: 'openai_responses', path: '/v1/responses', model: 'gpt-4o', channel_id: bound.id,
    body: { model: 'gpt-4o', input: history(25).map(item => item.type === 'function_call_output'
      ? { ...item, output: 'Synthetic tool line. '.repeat(1800) } : item), stream: false },
  };
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await api('/api/request_plugin/dry_run', 'POST', largeRequest);
    assert.ok(!result.error, JSON.stringify(result.error));
    assert.ok(!JSON.stringify(result).includes('HISTORY_SUMMARY_V1'));
    assert.ok(!JSON.stringify(result).includes('context_unresolved'));
    assert.equal(summaryRequests, 0, 'Legacy settings must not enable removed summary calls');
  }
  console.log('PASS: legacy token limits and summary settings are inert in the native runtime');
  await api('/api/token/', 'POST', { name: 'synthetic-test', unlimited_quota: true, expired_time: -1, group: 'default' });
  const tokens = await api('/api/token/');
  const token = (tokens.items || tokens)[0];
  const secret = await api(`/api/token/${token.id}/key`, 'POST');
  for (const [model, shouldChange] of [['gpt-4o', true], ['gpt-4o-mini', false]]) {
    received = undefined;
    const response = await fetch(base + '/v1/responses', { method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${secret.key}` },
      body: JSON.stringify({ model, input, stream: false }) });
    const reply = await response.json();
    assert.equal(response.status, 200, JSON.stringify(reply).slice(0, 500));
    assert.ok(received, 'Mock upstream must receive the request');
    assert.equal(JSON.stringify(received.input).includes('HISTORY_FREEZE_V1'), shouldChange);
    assert.ok(JSON.stringify(received.input).includes(png));
    assert.equal(received.model, model);
    assert.equal(received.stream, false);
    if (shouldChange) {
      assert.ok(countTurns(received.input) < 100);
      assert.deepEqual(received.input.slice(-13), input.slice(-13));
    }
  }
  console.log('PASS: real relay forwards only selected-channel changes and preserves native media bytes');
  let firstBlock;
  for (const turns of [90, 100, 174, 1000, 1200]) {
    const full = history(turns);
    const response = await fetch(base + '/v1/responses', { method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${secret.key}` },
      body: JSON.stringify({ model: 'gpt-4o', input: full, stream: false }) });
    assert.equal(response.status, 200, JSON.stringify(await response.json()).slice(0, 500));
    assert.ok(countTurns(received.input) < 100);
    assert.deepEqual(received.input.slice(-13), full.slice(-13));
    firstBlock ||= received.input[0];
    assert.deepEqual(received.input[0], firstBlock);
  }
  assert.equal(summaryRequests, 0);
  console.log('PASS: growing histories from 90 to 1200 turns relay with a stable prefix and recent native tail');
  await api('/api/request_plugin/instances', 'PUT', { instances: [{ ...instance, config: {} }] });
  console.log('PASS: instance can be resaved with only current turn settings after upgrade');
} finally {
  await new Promise(resolve => upstream.close(resolve));
}
