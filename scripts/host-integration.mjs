// Run only against a disposable New API container with its own empty database.
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';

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
const setup = await api('/api/setup');
assert.equal(setup.status, false, 'Refusing an already initialized server');
assert.equal(setup.root_init, false, 'Refusing a server with existing users');
const password = randomBytes(24).toString('hex') + 'Aa1!';
await api('/api/setup', 'POST', { username: 'guardtest', password, confirmPassword: password });
const login = await api('/api/user/login', 'POST', { username: 'guardtest', password });
accessToken = login.access_token;
await api('/api/plugin/task', 'POST', { source, enabled: true });
const instance = { id: 'history-guard-test', name: 'History guard test', plugin: 'liyw0205_history_guard',
  enabled: true, global: false, groups: [], models: [], config: {} };
await api('/api/request_plugin/instances', 'PUT', { instances: [instance] });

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

let received, summaryRequests = 0, failSummary = false;
const upstream = createServer(async (req, res) => {
  let text = '';
  for await (const chunk of req) text += chunk;
  const payload = JSON.parse(text);
  if (req.url.endsWith('/chat/completions')) {
    summaryRequests++;
    assert.equal(req.headers.authorization, 'Bearer synthetic-summary-key');
    if (failSummary) {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Synthetic summary failure' } }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: 'Synthetic goal, decisions, edited files and remaining work.' } }] }));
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
  const summaryConfig = {
    summary_mode: 'model', summary_url: 'http://host.docker.internal:18974/v1', tokenizer: 'utf8',
    summary_key: 'synthetic-summary-key', summary_model: 'synthetic-summary', summary_calls: 1,
  };
  await api('/api/request_plugin/instances', 'PUT', { instances: [{ ...instance, config: summaryConfig }] });
  const summaryRequest = {
    format: 'openai_responses', path: '/v1/responses', model: 'gpt-4o', channel_id: bound.id,
    body: { model: 'gpt-4o', input: history(25).map(item => item.type === 'function_call_output'
      ? { ...item, output: 'Synthetic tool line. '.repeat(1800) } : item), stream: false },
  };
  const summarized = await api('/api/request_plugin/dry_run', 'POST', summaryRequest);
  assert.ok(!summarized.error, JSON.stringify(summarized.error));
  assert.ok(summaryRequests > 0, `Host must call the explicitly configured summary endpoint: ${JSON.stringify(summarized).slice(0, 1800)}`);
  assert.ok(JSON.stringify(summarized).includes('history.model_summaries'));
  assert.ok(!JSON.stringify(summarized).includes('synthetic-summary-key'));
  console.log('PASS: late-ingress model summary uses host fetch and configured credentials');
  const previousCalls = summaryRequests;
  const cached = await api('/api/request_plugin/dry_run', 'POST', summaryRequest);
  assert.ok(!cached.error, JSON.stringify(cached.error));
  assert.equal(summaryRequests, previousCalls, 'Repeated history should reuse its cached summary');
  console.log('PASS: native runtime reuses summaries across consecutive requests');
  failSummary = true;
  await api('/api/request_plugin/instances', 'PUT', { instances: [{ ...instance,
    config: { ...summaryConfig, summary_model: 'synthetic-failing-summary', summary_calls: 4 } }] });
  const failed = await api('/api/request_plugin/dry_run', 'POST', summaryRequest);
  assert.ok(!failed.error, JSON.stringify(failed.error));
  assert.equal(summaryRequests, previousCalls + 1);
  const cooldown = await api('/api/request_plugin/dry_run', 'POST', summaryRequest);
  assert.ok(!cooldown.error, JSON.stringify(cooldown.error));
  assert.equal(summaryRequests, previousCalls + 1, 'Failed service should enter cooldown');
  assert.ok(JSON.stringify(cooldown).includes('history.summary_fallbacks'));
  console.log('PASS: native fetch failure falls back and avoids repeated calls during cooldown');
  await api('/api/request_plugin/instances', 'PUT', { instances: [instance] });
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
  }
  console.log('PASS: real relay forwards only selected-channel changes and preserves native media bytes');
} finally {
  await new Promise(resolve => upstream.close(resolve));
}
