import test from 'node:test';
import assert from 'node:assert/strict';
import { context, history, apply, TEST_TOOLS } from './helpers.mjs';
import { outbound, meta } from '../src/plugin.mjs';
import { redactRequestSecrets } from '../src/redact.mjs';

const FAKE_REAL_KEY = 'sk-' + 'A9b8C7d6E5f4' + 'Z3x2W1v0U9t8'; // 24-char random-looking suffix, not a real credential

test('redactRequestSecrets masks real-looking secrets and keeps JSON valid', () => {
  const input = [
    { role: 'user', content: `Here is my token ${FAKE_REAL_KEY} and password="S3cretPassw0rd!@#"` },
    { type: 'function_call', call_id: 'c1', name: 'exec_command', arguments: JSON.stringify({ api_key: FAKE_REAL_KEY }) },
    { type: 'function_call_output', call_id: 'c1', output: '-----BEGIN OPENSSH PRIVATE KEY-----\nAAAAB3NzaC1yc2EAAAADAQABAAAB\n-----END OPENSSH PRIVATE KEY-----' },
  ];
  const r = redactRequestSecrets({ input }, []);
  assert.equal(r.count, 4);
  const patched = apply({ input }, { effects: [{ type: 'json.patch', ops: r.ops }] });
  assert.ok(!JSON.stringify(patched.input).includes(FAKE_REAL_KEY));
  assert.ok(!JSON.stringify(patched.input).includes('S3cretPassw0rd'));
  assert.ok(!JSON.stringify(patched.input).includes('PRIVATE KEY'));
  JSON.parse(patched.input[1].arguments);
});

test('synthetic placeholders like sk-xxx or short test strings are not redacted', () => {
  const input = [{ role: 'user', content: 'Use sk-xxx, sk-test, password="changeme", password="xxxxxxxxxxxx" as placeholders' }];
  const r = redactRequestSecrets({ input }, []);
  assert.equal(r.count, 0);
});

test('redacting a secret in a below-threshold session also rotates native session id to detach from poisoned session', () => {
  const originalSid = '11111111-2222-7333-8444-555555555555';
  const cmTurn = JSON.stringify({ installation_id: 'install-1', session_id: originalSid, thread_id: originalSid, window_id: `${originalSid}:0`, turn_id: 'turn-1', request_kind: 'turn' });
  const body = {
    model: 'gpt-6.3-astra',
    tools: TEST_TOOLS,
    prompt_cache_key: originalSid,
    client_metadata: {
      session_id: originalSid, thread_id: originalSid, 'x-codex-window-id': `${originalSid}:0`,
      'x-codex-installation-id': 'install-1', turn_id: 'turn-1', root_turn_id: 'turn-1',
      'x-codex-turn-metadata': cmTurn,
    },
    input: [
      { role: 'user', content: `Use this key: ${FAKE_REAL_KEY}` },
      ...history(20),
    ],
  };
  const result = outbound(context(), { body });
  assert.equal(result.action, 'continue');
  const hp = result.effects.find(e => e.type === 'header.patch');
  assert.ok(hp, 'header patch must be present to rotate poisoned session');
  const out = apply(body, result);

  const sid = hp.set['session-id'];
  assert.match(sid, /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.notEqual(sid, originalSid, 'must rotate away from old session id');
  assert.equal(out.prompt_cache_key, sid, 'prompt_cache_key equals session id like official Codex');
  assert.equal(hp.set['thread-id'], sid);
  assert.equal(hp.set['x-client-request-id'], sid);
  assert.equal(hp.set['x-codex-window-id'], `${sid}:0`);

  // Official header shape: non-standard variants removed
  for (const k of ['Session_id', 'session_id', 'X-Session-Id', 'Thread_id']) {
    assert.ok(hp.remove.includes(k), `${k} must be removed`);
    assert.equal(hp.set[k], undefined);
  }
  const htm = JSON.parse(hp.set['x-codex-turn-metadata']);
  assert.equal(htm.session_id, sid);
  assert.equal(htm.window_id, `${sid}:0`);

  // Body client_metadata matches session
  assert.equal(out.client_metadata.session_id, sid);
  assert.equal(out.client_metadata.thread_id, sid);
  assert.equal(out.client_metadata['x-codex-window-id'], `${sid}:0`);
  assert.equal(JSON.parse(out.client_metadata['x-codex-turn-metadata']).session_id, sid);
  assert.equal(out.client_metadata['x-codex-installation-id'], 'install-1', 'installation_id stays stable');

  // Secret is masked, tool history untouched below threshold
  assert.ok(!JSON.stringify(out.input).includes(FAKE_REAL_KEY));
  assert.equal(out.input.length, body.input.length);

  // Stability: same input produces same deterministic sid
  const again = outbound(context(), { body });
  assert.equal(again.effects.find(e => e.type === 'header.patch').set['session-id'], sid);
});

test('custom_redact_patterns masks upstream-specific trigger words and triggers session rotation', () => {
  const body = { model: 'm', tools: TEST_TOOLS, input: history(10) };
  body.input.push({ role: 'user', content: 'some triggered phrase here' });
  const result = outbound(context({ custom_redact_patterns: 'triggered phrase' }), { body });
  const out = apply(body, result);
  assert.ok(!JSON.stringify(out.input).includes('triggered phrase'));
  assert.ok(JSON.stringify(out.input).includes('[REDACTED]'));
  assert.ok(result.effects.some(e => e.type === 'header.patch'), 'rotation happens on custom redaction');
});

test('clean sessions without secrets or epoch trigger still pass 100% untouched', () => {
  const body = { model: 'm', tools: TEST_TOOLS, prompt_cache_key: 'orig-key', input: history(30) };
  const snapshot = structuredClone(body);
  const r = outbound(context({ normalize_cache_key: false }), { body });
  assert.deepEqual(r.effects, []);
  assert.deepEqual(body, snapshot);
  assert.equal(meta.version, '0.9.7');
});
