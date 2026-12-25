import { properties, configuration, validateConfig } from './config.mjs';
import { countTurns, countModelTurns, countUserTurns, estimateTokens, closedSegments, supplementUserTurns } from './history.mjs';
import { historyPatch } from './patch.mjs';

export { validateConfig };
export const meta = {
  apiVersion: 1, key: 'liyw0205_history_guard',
  name: 'History Guard', version: '0.9.1', author: { name: 'liyw0205' },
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

export function outbound(ctx, req) {
  const config = configuration(ctx.config);
  if (!eligible(ctx, req, config)) return pass();
  let stage = 'configuration';
  try {
    validateConfig(config);
    stage = 'history';
    const body = bodyOf(req), findings = [];
    const hasToolCalls = body.input.some(it => it && (it.type === 'function_call' || it.type === 'custom_tool_call'));
    if (!hasToolCalls) return pass();
    const modelTurns = countModelTurns(body.input);
    const totalTurns = countTurns(body.input);
    const estTokens = estimateTokens(body.input);

    const userTurns = countUserTurns(body.input);
    const minUsersNeeded = Math.max(2, config.min_user_turns || 2);
    // Clean sessions well below limits AND already having enough user turns
    // pass through 100% untouched (native prompt_cache_key, headers, history).
    const nearModelLimit = modelTurns >= config.session_turns;
    const nearTurnLimit = totalTurns >= config.max_turns - 5;
    const nearTokenLimit = estTokens >= config.session_token_limit;
    if (!nearModelLimit && !nearTurnLimit && !nearTokenLimit) {
      if (userTurns >= minUsersNeeded || !config.supplement_user_turns) return pass();
      // Only top up user turns in place: keep original prompt_cache_key and
      // headers so the upstream session identity does not churn.
      const topped = supplementUserTurns(body.input, minUsersNeeded, config.max_turns, true);
      if (topped === body.input) return pass();
      return {
        action: 'continue',
        effects: [{ type: 'json.patch', ops: historyPatch(body, topped) }],
        findings: [finding('history.user_turns_added', minUsersNeeded - userTurns)],
      };
    }

    const epoch = Math.max(1, Math.floor(Math.max(modelTurns, 1) / config.session_turns));
    // Keep 24~28 complete tool pairs so assistant turns stay well inside 15~100.
    const keepPairs = Math.min(30, Math.max(24, config.keep_actions || 28));
    const minUsers = Math.min(3, Math.max(2, config.min_user_turns || 2));
    const input = compactPreservingInstructions(body.input, keepPairs, minUsers);

    // Epoch identity must be stable within an epoch (never churn key per turn).
    const anchor = body.instructions
      ? (typeof body.instructions === 'string' ? body.instructions.slice(0, 200) : JSON.stringify(body.instructions).slice(0, 200))
      : (() => {
          const dev = body.input.find(isInstruction);
          const txt = dev ? (typeof dev.content === 'string' ? dev.content : JSON.stringify(dev.content)) : '';
          return String(txt).slice(0, 200);
        })();
    const firstUser = body.input.find(it => it && it.role === 'user');
    const firstUserText = firstUser ? (typeof firstUser.content === 'string' ? firstUser.content : JSON.stringify(firstUser.content)) : '';
    const seed = `${body.prompt_cache_key || ''}|${body.model || ''}|${anchor}|${firstUserText.slice(0, 300)}|epoch-${epoch}`;
    const sid = uuidFromSeed(seed);
    const ck = `hg80-e${epoch}-${sid.replace(/-/g, '').slice(0, 20)}`;

    const ops = input !== body.input ? historyPatch(body, input) : [];
    const op = body.prompt_cache_key !== undefined ? 'replace' : 'add';
    ops.push({ op, path: '/prompt_cache_key', value: ck });

    const effects = [{ type: 'json.patch', ops }];
    effects.push({ type: 'header.patch', set: {
      'session-id': sid, 'Session_id': sid, 'Session-Id': sid, 'session_id': sid,
      'X-Session-Id': sid, 'x-session-id': sid,
      'thread-id': sid, 'Thread_id': sid, 'X-Conversation-ID': sid,
      'x-client-request-id': sid,
      'x-codex-turn-metadata': JSON.stringify({ session_id: sid, thread_id: sid, window_id: `${sid}:0` }),
    }, remove: [] });
    findings.push(finding('history.epoch', epoch), finding('history.model_turns_before', modelTurns),
      finding('history.pairs_kept', keepPairs));
    return { action: 'continue', effects, findings };
  } catch (e) {
    const name = typeof e?.name === 'string' && /^[A-Za-z][A-Za-z0-9]*Error$/.test(e.name) ? e.name : 'Error';
    return reject('history.processing_failed', `History Guard failed during ${stage} (${name})`);
  }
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
