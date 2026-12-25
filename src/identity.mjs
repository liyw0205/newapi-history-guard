// Build upstream session identity patches that match official Codex CLI exactly.
// Real Codex CLI sends:
//   headers: session-id, thread-id, x-client-request-id, x-codex-window-id, x-codex-turn-metadata
//   body:    prompt_cache_key (= session_id), client_metadata.{session_id, thread_id,
//            x-codex-window-id, x-codex-turn-metadata, x-codex-installation-id, turn_id, root_turn_id}
// Keeping all of these consistent avoids upstream fingerprint checks flagging
// "session stripping / third-party proxy" behavior.

const CANONICAL_HEADERS = ['session-id', 'thread-id', 'x-client-request-id', 'x-codex-window-id', 'x-codex-turn-metadata'];
// Non-standard variants older plugin versions set; explicitly remove them so no
// duplicate case-variant session headers reach the upstream gateway.
const NONSTANDARD_HEADERS = [
  'Session-Id', 'Session_id', 'session_id', 'X-Session-Id', 'X-Session_id',
  'Thread_id', 'thread_id', 'Thread-Id', 'X-Thread-Id', 'X-Conversation-ID', 'X-Conversation-Id',
];

function hexHash32(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); }
  return (h >>> 0).toString(16).padStart(8, '0');
}

// Deterministic UUIDv7-shaped 36-char id from seed (matches official Codex UUIDv7 layout).
export function sessionUuidFromSeed(seed) {
  const a = hexHash32(seed) + hexHash32(seed + ':a');
  const b = hexHash32(seed + ':b');
  const c = hexHash32(seed + ':c') + hexHash32(seed + ':d');
  const variant = ['8', '9', 'a', 'b'][parseInt(b[4], 16) % 4];
  return `${a.slice(0, 8)}-${b.slice(0, 4)}-7${b.slice(4, 7)}-${variant}${b.slice(5, 8)}-${c.slice(0, 12)}`;
}

function updateTurnMetadataObject(meta, sid) {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return meta;
  const out = { ...meta };
  if ('session_id' in out || typeof out.session_id !== 'undefined') out.session_id = sid;
  out.session_id = sid;
  if ('thread_id' in out || true) out.thread_id = sid;
  out.window_id = `${sid}:0`;
  return out;
}

function updateClientMetadata(cm, sid) {
  const base = (cm && typeof cm === 'object' && !Array.isArray(cm)) ? { ...cm } : {};
  base.session_id = sid;
  base.thread_id = sid;
  base['x-codex-window-id'] = `${sid}:0`;
  if (typeof base['x-codex-turn-metadata'] === 'string') {
    try {
      const parsed = JSON.parse(base['x-codex-turn-metadata']);
      base['x-codex-turn-metadata'] = JSON.stringify(updateTurnMetadataObject(parsed, sid));
    } catch {
      // Leave malformed metadata string untouched rather than breaking request
    }
  }
  return base;
}

export function nativeIdentityEffect(body, sid) {
  const headerSet = {
    'session-id': sid,
    'thread-id': sid,
    'x-client-request-id': sid,
    'x-codex-window-id': `${sid}:0`,
  };
  // Keep existing x-codex-turn-metadata header consistent with the new session id.
  // Read from client_metadata.x-codex-turn-metadata if header not directly exposed,
  // or synthesize from original client_metadata so official shape is preserved.
  let turnMetaObj = null;
  const cm = body && body.client_metadata;
  if (cm && typeof cm === 'object' && typeof cm['x-codex-turn-metadata'] === 'string') {
    try { turnMetaObj = JSON.parse(cm['x-codex-turn-metadata']); } catch {}
  }
  if (!turnMetaObj) {
    turnMetaObj = {
      session_id: sid, thread_id: sid, window_id: `${sid}:0`,
      window_number: 0, request_kind: 'turn',
      ...(cm && cm.turn_id ? { turn_id: cm.turn_id, root_turn_id: cm.root_turn_id || cm.turn_id } : {}),
    };
  }
  headerSet['x-codex-turn-metadata'] = JSON.stringify(updateTurnMetadataObject(turnMetaObj, sid));

  const ops = [];
  const ck = sid; // Official Codex sets prompt_cache_key equal to session_id (UUID)
  ops.push({ op: body && body.prompt_cache_key !== undefined ? 'replace' : 'add', path: '/prompt_cache_key', value: ck });

  if (cm !== undefined && cm !== null && typeof cm === 'object' && !Array.isArray(cm)) {
    ops.push({ op: 'replace', path: '/client_metadata', value: updateClientMetadata(cm, sid) });
  }
  return {
    headerPatch: { type: 'header.patch', set: headerSet, remove: NONSTANDARD_HEADERS.slice() },
    bodyOps: ops,
  };
}
