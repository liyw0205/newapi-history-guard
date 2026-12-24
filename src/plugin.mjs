import { properties, configuration, validateConfig } from './config.mjs';
import { freeze, countTurns, countModelTurns, countUserTurns, supplementUserTurns } from './history.mjs';
import { historyPatch } from './patch.mjs';

export { validateConfig };
export const meta = {
  apiVersion: 1, key: 'liyw0205_history_guard',
  name: 'History Guard', version: '0.3.0', author: { name: 'liyw0205' },
  description: { en: 'Freeze completed old Responses turns and supplement user turns on selected channels',
    zh: '按渠道冻结 Responses 已完成的旧轮次并按需补充用户轮次，保留近期原生工具状态' },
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
    stage = 'turn compaction';
    const before = countTurns(body.input);
    let input = freeze(body.input, config.window_actions, config.keep_actions);
    let turns = countTurns(input);
    if (input !== body.input) findings.push(finding('history.turns_removed', before - turns));
    if (turns >= config.max_turns) return unresolved(findings, input, turns);
    stage = 'user turn supplement';
    if (config.supplement_user_turns) {
      const users = countUserTurns(input);
      const supplemented = supplementUserTurns(input, config.min_user_turns, config.max_turns,
        input !== body.input);
      if (supplemented !== input) {
        findings.push(finding('history.user_turns_added', countUserTurns(supplemented) - users));
        input = supplemented;
        turns = countTurns(input);
        if (turns >= config.max_turns) return unresolved(findings, input, turns);
      }
    }
    stage = 'patch generation';
    const ops = historyPatch(body, input);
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
