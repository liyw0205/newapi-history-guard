import { properties, configuration, validateConfig } from './config.mjs';
import { planCompaction, countTurns, countModelTurns, countUserTurns, estimateTokens } from './history.mjs';
import { historyPatch } from './patch.mjs';

export { validateConfig };
export const meta = {
  apiVersion: 1, key: 'liyw0205_history_guard',
  name: 'History Guard', version: '0.5.0', author: { name: 'liyw0205' },
  description: { en: 'Keep one local Codex session alive by rotating upstream session keys and trimming old turns',
    zh: '在单一本地 Codex 会话内通过轮换上游会话标识与裁剪旧轮次突破 100 轮和 250K 输入限制' },
  configSchema: { type: 'object', properties },
};

const pass = (findings = []) => ({ action: 'continue', effects: [], findings });
const finding = (rule, count) => ({ rule, count });
const reject = (code, message, findings = []) => ({ action: 'reject', code, message, findings });

function eligible(ctx, req, config) {
  return config.enabled && config.guard_turns && ctx.channel && ctx.format === 'openai_responses'
    && /\/responses\/?$/.test(ctx.path || '') && !req.form && Array.isArray(req.body?.input)
    && !req.body.previous_response_id && !req.body.conversation && req.body.generate !== false;
}

// Upstream quality graders flag tool-less conversations and histories that
// lack tool calls or definitions as pure chat. Only touch real tool sessions.
function isToolSession(req) {
  const body = req.body;
  if (!Array.isArray(body?.tools) || body.tools.length === 0) return false;
  return body.input.some(item => item?.type === 'function_call' || item?.type === 'custom_tool_call');
}

function unresolved(findings, input, turns) {
  return reject('history.turns_unresolved',
    'History Guard: protected or unsupported history still exceeds the turn budget; use /compact or another channel',
    [...findings, finding('history.turns', turns),
      finding('history.model_turns', countModelTurns(input)),
      finding('history.user_turns', countUserTurns(input))]);
}

function sessionKeyOps(body, cacheKey) {
  if (body.prompt_cache_key === cacheKey) return [];
  const op = body.prompt_cache_key !== undefined ? 'replace' : 'add';
  return [{ op, path: '/prompt_cache_key', value: cacheKey }];
}

export function outbound(ctx, req) {
  const config = configuration(ctx.config);
  if (!eligible(ctx, req, config)) return pass();
  let stage = 'configuration';
  try {
    validateConfig(config);
    const body = req.body, findings = [];
    if (!isToolSession(req)) return pass();
    stage = 'turn compaction';
    const result = planCompaction(body.input, body, config);
    const input = result.input;
    const turns = result.afterTurns;
    if (result.removes.length) findings.push(finding('history.turns_removed', result.beforeTurns - countTurns(input)));
    if (result.addedMessages.length) findings.push(finding('history.user_turns_added', result.addedMessages.length));
    if (result.epoch > 0) findings.push(finding('history.upstream_session_epoch', result.epoch));
    if (turns >= config.max_turns) return unresolved(findings, input, turns);
    stage = 'patch generation';
    const ops = result.changed ? [...historyPatch(body, input), ...sessionKeyOps(body, result.cacheKey)] : [];
    if (ops.length > 512) return reject('history.processing_failed',
      'History Guard: patch exceeds the 512-op host limit for this history shape',
      [finding('history.patch_ops', ops.length)]);
    const effects = ops.length ? [{ type: 'json.patch', ops }] : [];
    // Rotate upstream session headers as well as prompt_cache_key. Keep
    // Originator/User-Agent intact so upstream still sees a real Codex client.
    effects.push({ type: 'header.patch',
      set: { 'Session-Id': result.sessionId, 'Session_id': result.sessionId },
      remove: ['Thread-Id', 'Thread_id'] });
    return { action: 'continue', effects, findings };
  } catch (error) {
    // Report only the internal stage and error class, never user data or exception text.
    const name = typeof error?.name === 'string' && /^[A-Za-z][A-Za-z0-9]*Error$/.test(error.name)
      ? error.name : 'Error';
    return reject('history.processing_failed', `History Guard failed during ${stage} (${name}); check instance settings or compact the client history`);
  }
}

export function egress(ctx, req) {
  const config = configuration(ctx.config);
  if (!eligible(ctx, req, config)) return pass();
  if (!isToolSession(req)) return pass();
  try {
    validateConfig(config);
    const turns = countTurns(req.body.input);
    if (turns >= config.max_turns) return reject('history.final_turns_exceeded',
      'History Guard: final body exceeds the turn limit; disable body passthrough and remove conflicting parameter overrides',
      [finding('history.turns', turns),
        finding('history.model_turns', countModelTurns(req.body.input)),
        finding('history.user_turns', countUserTurns(req.body.input))]);
    return pass();
  } catch {
    return reject('history.final_check_failed', 'History Guard could not verify the final turn limit');
  }
}
