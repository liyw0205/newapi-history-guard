import { properties, configuration, validateConfig } from './config.mjs';
import { compactToolHistory, countTurns, countModelTurns, countUserTurns } from './history.mjs';
import { editPatch } from './patch.mjs';

export { validateConfig };
export const meta = {
  apiVersion: 1, key: 'liyw0205_history_guard',
  name: 'History Guard', version: '0.4.0', author: { name: 'liyw0205' },
  description: { en: 'Compact old Responses tool turns and supplement user turns on selected channels',
    zh: '按渠道裁剪 Responses 旧工具轮次并按需补充用户轮次，保留原生工具结构' },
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

export function outbound(ctx, req) {
  const config = configuration(ctx.config);
  if (!eligible(ctx, req, config)) return pass();
  let stage = 'configuration';
  try {
    validateConfig(config);
    const body = req.body, findings = [];
    if (!isToolSession(req)) return pass();
    stage = 'turn compaction';
    const before = countTurns(body.input);
    const result = compactToolHistory(body.input, config, true);
    const input = result.input;
    const turns = countTurns(input);
    const removedCount = result.removes.reduce((n, [a, b]) => n + (b - a), 0);
    const addedCount = result.inserts.reduce((n, ins) => n + ins.messages.length, 0);
    if (input !== body.input) findings.push(finding('history.turns_removed', countTurns(body.input) - turns));
    if (addedCount) findings.push(finding('history.user_turns_added', addedCount));
    if (turns >= config.max_turns) return unresolved(findings, input, turns);
    stage = 'patch generation';
    const ops = removedCount || addedCount ? editPatch(body, input, result.removes, result.inserts) : [];
    if (ops.length > 512) return reject('history.processing_failed',
      'History Guard: patch exceeds the 512-op host limit for this history shape',
      [finding('history.patch_ops', ops.length)]);
    return { action: 'continue', effects: ops.length ? [{ type: 'json.patch', ops }] : [], findings };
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
