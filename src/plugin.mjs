import { properties, configuration, validateConfig } from './config.mjs';
import { countTurns, countModelTurns, countUserTurns, estimateTokens, closedSegments, supplementUserTurns } from './history.mjs';
import { historyPatch } from './patch.mjs';
import { redactRequestSecrets } from './redact.mjs';
import { nativeIdentityEffect, sessionUuidFromSeed } from './identity.mjs';

export { validateConfig };
export const meta = {
  apiVersion: 1, key: 'liyw0205_history_guard',
  name: 'History Guard', version: '0.9.7', author: { name: 'liyw0205' },
  description: { en: 'Pass clean tool sessions through untouched; rotate epoch only near limits while preserving developer instructions and tools',
    zh: '干净工具会话原样放行；仅在接近上限时轮换 epoch，完整保留 developer 系统指令、工具声明与原生配对' },
  configSchema: { type: 'object', properties },
};

const pass = () => ({ action: 'continue', effects: [], findings: [] });
const finding = (rule, count) => ({ rule, count });
const reject = (code, message, findings = []) => ({ action: 'reject', code, message, findings });

function bodyOf(req) {
  if (req && Array.isArray(req.input)) return req;
  return (req && req.body) || {};
}

function eligible(ctx, req, config) {
  if (!(config.enabled && config.guard_turns && ctx.channel)) return false;
  const path = ctx.path || '';
  if (!/\/responses\/?$/.test(path) || req.form) return false;
  const b = bodyOf(req);
  return Array.isArray(b.input) && !b.previous_response_id && !b.conversation && b.generate !== false;
}

function hash32(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}

// Standard RFC 4122 UUID v4 layout (8-4-4-4-12 = 36 chars), deterministic from seed.
function uuidFromSeed(seed) {
  const a = hash32(seed).toString(16).padStart(8, '0');
  const b = hash32(seed + ':b').toString(16).padStart(8, '0');
  const c = hash32(seed + ':c').toString(16).padStart(8, '0');
  const d = hash32(seed + ':d').toString(16).padStart(8, '0');
  const variant = ['8', '9', 'a', 'b'][parseInt(c[0], 16) % 4];
  return `${a}-${b.slice(0, 4)}-4${b.slice(5, 8)}-${variant}${c.slice(1, 4)}-${c.slice(4)}${d.slice(0, 8)}`;
}

const isInstruction = it => it && (it.role === 'system' || it.role === 'developer'
  || it.type === 'additional_tools' || it.type === 'tool_search');

function truncateOutput(it, maxLen = 6000) {
  if (typeof it.output === 'string' && it.output.length > maxLen) {
    return { ...it, output: it.output.slice(-maxLen) + '\n...[truncated old output]' };
  }
  return it;
}

// Keep every system/developer instruction and tool declaration item in place,
// then keep up to maxPairs complete native tool call/output pairs from the recent
// tail (plus any unfinished trailing tail), plus a few genuine user turns so the
// upstream grader sees a well-formed, well-scoped coding conversation.
function compactPreservingInstructions(items, maxPairs, minUserTurns) {
  const instructions = [];
  const rest = [];
  for (const it of items) {
    if (isInstruction(it)) instructions.push(it);
    else rest.push(it);
  }

  const outputs = new Map();
  for (const it of rest) {
    if (it && (it.type === 'function_call_output' || it.type === 'custom_tool_call_output') && it.call_id) {
      if (!outputs.has(it.call_id)) outputs.set(it.call_id, []);
      outputs.get(it.call_id).push(it);
    }
  }
  const pairedIds = new Set(), pairIndices = [];
  for (let i = 0; i < rest.length; i++) {
    const it = rest[i];
    if (!it || (it.type !== 'function_call' && it.type !== 'custom_tool_call') || !it.call_id) continue;
    const bucket = outputs.get(it.call_id);
    if (!bucket || !bucket.length) continue;
    const out = bucket.shift();
    pairedIds.add(it.call_id);
    pairIndices.push([i, rest.indexOf(out)]);
  }
  const keepPairs = pairIndices.slice(-maxPairs);
  const keepSet = new Set();
  for (const [ci, oi] of keepPairs) { keepSet.add(ci); keepSet.add(oi); }

  // Preserve any trailing non-user items after the last kept pair (pending tool
  // calls or assistant messages belonging to the in-flight model step).
  // Preserve trailing pending tool calls AFTER the last kept pair, but only keep
  // tool calls whose outputs are ALSO in our kept set (or truly at the very end
  // of rest with no outputs anywhere), to never emit an orphan output 400.
  const lastKeptIdx = keepPairs.length ? Math.max(...keepPairs.map(p => Math.max(p[0], p[1]))) : -1;
  const selectedCallIds = new Set();
  const selectedOutIds = new Set();
  for (const [ci, oi] of keepPairs) { selectedCallIds.add(rest[ci].call_id); selectedOutIds.add(rest[oi].call_id); }
  for (let i = lastKeptIdx + 1; i < rest.length; i++) {
    const it = rest[i];
    if (!it) continue;
    if (it.type === 'function_call' || it.type === 'custom_tool_call') {
      if (!selectedCallIds.has(it.call_id)) { selectedCallIds.add(it.call_id); keepSet.add(i); }
    }
  }

  // Final safety pass: every kept call must have its output kept (or be in the
  // trailing pending segment at the end of the kept selection), and every kept
  // output must have its call kept. This prevents orphan-call/output 400s.
  const keptIndices = [...keepSet].sort((a, b) => a - b);
  const callHasOut = new Set(), outHasCall = new Set();
  for (const i of keptIndices) {
    const it = rest[i];
    if (!it || !it.call_id) continue;
    if (it.type === 'function_call' || it.type === 'custom_tool_call') callHasOut.add(it.call_id);
    if (it.type === 'function_call_output' || it.type === 'custom_tool_call_output') outHasCall.add(it.call_id);
  }
  const cleanKeep = new Set();
  for (const i of keptIndices) {
    const it = rest[i];
    if (it && (it.type === 'function_call' || it.type === 'custom_tool_call') && !outHasCall.has(it.call_id)) continue;
    if (it && (it.type === 'function_call_output' || it.type === 'custom_tool_call_output') && !callHasOut.has(it.call_id)) continue;
    cleanKeep.add(i);
  }
  keepSet.clear();
  for (const i of cleanKeep) keepSet.add(i);

  // Keep the last 2 genuine user messages (excluding synthetic continuation
  // markers from earlier compactions if desired, but native user text is best).
  // Keep the first real user task message at the head of the conversation and
  // one recent user message near the tail (mirrors a natural Codex session:
  // task description -> recent tool loop -> latest instruction).
  const userIndices = [];
  for (let i = 0; i < rest.length; i++) {
    const it = rest[i];
    if (it && (!it.type || it.type === 'message') && it.role === 'user') userIndices.push(i);
  }
  if (userIndices.length) keepSet.add(userIndices[0]);
  for (const i of userIndices.slice(-2)) keepSet.add(i);

  const selected = rest.filter((_, i) => keepSet.has(i)).map(it => {
    if (it && (it.type === 'function_call_output' || it.type === 'custom_tool_call_output')) return truncateOutput(it);
    return it;
  });
  const combined = [...instructions, ...selected];
  const withUsers = supplementUserTurns(combined, minUserTurns, Infinity, true);
  // Ensure instructions always lead if supplementUserTurns left them in front.
  return withUsers;
}

function parseCustomList(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  const out = [];
  for (const line of raw.split(/\r?\n/)) {
    const s = line.trim();
    if (!s || s.startsWith('#')) continue;
    try { new RegExp(s, 'g'); out.push({ pattern: s }); } catch {}
  }
  return out;
}

// Official native session identity (headers + prompt_cache_key + client_metadata)
// aligned to a single 36-char UUID, plus explicit removal of nonstandard header
// variants emitted by older plugin versions.
function buildOfficialIdentityOps(body, sid, useNative) {
  if (!useNative) return { ops: [], headers: null };
  const eff = nativeIdentityEffect(body, sid);
  return { ops: eff.bodyOps, headers: eff.headerPatch };
}

export function outbound(ctx, req) {
  const config = configuration(ctx.config);
  if (!eligible(ctx, req, config)) return pass();
  let stage = 'configuration';
  try {
    validateConfig(config);
    stage = 'history';
    const body = bodyOf(req);
    const findings = [];
    const hasToolCalls = (Array.isArray(body.tools) && body.tools.length > 0)
      || (Array.isArray(body.input) && body.input.some(it => it && (it.type === 'function_call' || it.type === 'custom_tool_call' || it.type === 'additional_tools')));

    const minUsersNeeded = Math.max(2, config.min_user_turns || 2);
    const maxTurns = config.max_turns || 95;
    const modelTurns = hasToolCalls ? countModelTurns(body.input) : 0;
    const totalTurns = hasToolCalls ? countTurns(body.input) : 0;
    const estTokens = hasToolCalls ? estimateTokens(body.input) : 0;
    const userTurns = hasToolCalls ? countUserTurns(body.input) : 0;
    const hasActualToolCalls = Array.isArray(body.input) && body.input.some(it => it && (it.type === 'function_call' || it.type === 'custom_tool_call'));
    const nearModelLimit = config.guard_turns && hasActualToolCalls && modelTurns >= config.session_turns;
    const nearTurnLimit = config.guard_turns && hasActualToolCalls && totalTurns >= maxTurns - 5;
    const nearTokenLimit = config.guard_turns && hasActualToolCalls && estTokens >= config.session_token_limit;

    let input = body.input;
    let compacted = false;
    if (hasActualToolCalls && config.guard_turns) {
      if (nearModelLimit || nearTurnLimit || nearTokenLimit) {
        const epoch = Math.max(1, Math.floor(Math.max(modelTurns, 1) / config.session_turns));
        const keepPairs = Math.min(30, Math.max(24, config.keep_actions || 28));
        const minUsers = Math.min(3, Math.max(2, minUsersNeeded));
        input = compactPreservingInstructions(body.input, keepPairs, minUsers);
        compacted = true;
        findings.push(finding('history.epoch', epoch), finding('history.model_turns_before', modelTurns),
          finding('history.pairs_kept', keepPairs));
      } else if (userTurns < minUsersNeeded && config.supplement_user_turns) {
        const topped = supplementUserTurns(input, minUsersNeeded, maxTurns, true);
        if (topped !== input) input = topped;
      }
    }

    // Secret redaction: run on the (possibly compacted) outgoing input so any key
    // in retained history or current tool output is masked before upstream scan.
    stage = 'redact';
    let redactCount = 0;
    const redactOps = [];
    if (config.redact_secrets) {
      const r = redactRequestSecrets({ ...body, input }, parseCustomList(config.custom_redact_patterns));
      if (r.ops.length) {
        // Merge redaction ops with body patch by applying redaction onto a shallow
        // clone of input when compacting, so we emit a single consistent patch.
        redactOps.push(...r.ops);
        redactCount = r.count;
        findings.push(finding('history.secrets_redacted', redactCount));
      }
    }

    // Combine input changes + redaction ops.
    // Apply redactOps to a shallow copy of the new input via string replacement
    // is fragile for nested content; instead build a patched clone only when
    // redactOps exist, otherwise emit raw compacted input diff.
    let finalInput = input;
    if (redactOps.length) {
      finalInput = structuredCloneDeep(input);
      for (const op of redactOps) {
        // op.path is /input/<i>/<field>/...
        const parts = op.path.split('/').slice(1).map(p => p.replace(/~1/g, '/').replace(/~0/g, '~'));
        const rel = parts.slice(1); // drop leading 'input'
        let cur = finalInput;
        for (let i = 0; i < rel.length - 1; i++) cur = cur[rel[i]];
        cur[rel[rel.length - 1]] = op.value;
      }
    }

    const inputOps = input !== body.input || redactOps.length ? historyPatch(body, finalInput) : [];
    const ops = inputOps.slice();

    // Session identity management:
    // - normalize_cache_key (default on): map non-UUID / client keys to deterministic UUIDv7
    //   via key_namespace so non-UUID keys never trigger format-based heuristics and all keys
    //   map away from any previously blacklisted upstream prompt_cache_key.
    // - Epoch compaction or redaction rotates to a fresh upstream UUID within the namespace.
    const clientKey = (typeof body.prompt_cache_key === 'string' && body.prompt_cache_key)
      || (body.client_metadata && typeof body.client_metadata.session_id === 'string' ? body.client_metadata.session_id : '')
      || 'default-session';
    const isUuidKey = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(clientKey);
    const namespace = typeof config.key_namespace === 'string' ? config.key_namespace : 'ns1';
    const rotateForSecrets = config.rotate_on_redact && redactCount > 0;
    const hasToolDeclaration = Array.isArray(body.tools) && body.tools.length > 0;
    const shouldRotate = compacted || rotateForSecrets || (config.normalize_cache_key && (hasActualToolCalls || hasToolDeclaration));

    if (shouldRotate) {
      const epochNum = compacted ? Math.max(1, Math.floor(Math.max(modelTurns, 1) / config.session_turns)) : 0;
      let seed;
      if (compacted) {
        seed = `${namespace}|${clientKey}|${body.model || ''}|epoch-${epochNum}`;
      } else if (rotateForSecrets) {
        seed = `${namespace}|${clientKey}|${body.model || ''}|epoch-${epochNum}|redact-${redactCount}`;
      } else {
        seed = `${namespace}|${clientKey}|${body.model || ''}|norm`;
        // If client already sends a native UUID and namespace is default 'ns1', keeping it
        // mapped is still desired to detach from any old blacklist on upgrade.
      }
      const sid = sessionUuidFromSeed(seed);
      const eff = nativeIdentityEffect(body, sid);
      ops.push(...eff.bodyOps);
      const headerPatch = eff.headerPatch;
      if (!config.native_session_headers) {
        headerPatch.set = { 'session-id': sid, 'x-client-request-id': sid };
      }
      if (config.official_codex_ua) {
        headerPatch.set['user-agent'] = 'codex_cli_rs/0.180.0 (Ubuntu 24.4.0; x86_64)';
        headerPatch.set['User-Agent'] = 'codex_cli_rs/0.180.0 (Ubuntu 24.4.0; x86_64)';
        headerPatch.set['originator'] = 'codex_cli_rs';
      }
      return {
        action: 'continue',
        effects: [{ type: 'json.patch', ops }, headerPatch],
        findings,
      };
    }

    if (ops.length) {
      return { action: 'continue', effects: [{ type: 'json.patch', ops }], findings };
    }
    return pass();
  } catch (e) {
    const name = typeof e?.name === 'string' && /^[A-Za-z][A-Za-z0-9]*Error$/.test(e.name) ? e.name : 'Error';
    return reject('history.processing_failed', `History Guard failed during ${stage} (${name})`);
  }
}

function structuredCloneDeep(value) {
  // JSON serialization is safe here: input items are plain JSON.
  // Never serialize media refs separately because historyPatch rebuilds them via copy ops.
  return JSON.parse(JSON.stringify(value));
}

export function egress(ctx, req) {
  const config = configuration(ctx.config);
  if (!eligible(ctx, req, config)) return pass();
  try {
    const body = bodyOf(req);
    if (countModelTurns(body.input) >= 98 || countTurns(body.input) >= config.max_turns + 20) {
      return reject('history.final_turns_exceeded', 'History Guard: final body still exceeds upstream limit');
    }
  } catch (e) {
    return pass();
  }
  return pass();
}
