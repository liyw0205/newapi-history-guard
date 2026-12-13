import { properties, configuration, validateConfig } from './config.mjs';
import { freeze, countTurns } from './history.mjs';
import { historyPatch } from './patch.mjs';
import { compact, tokenCount } from './compact.mjs';

export { validateConfig };
export const meta = {
  apiVersion: 1, key: 'liyw0205_history_guard',
  name: 'History Guard', version: '0.1.5', author: { name: 'liyw0205' },
  description: { en: 'Bound old Responses history by model turns and context budget on selected channels',
    zh: '按渠道处理 Responses 旧历史的模型轮数与上下文预算' },
  configSchema: { type: 'object', properties },
};

const pass = (findings = []) => ({ action: 'continue', effects: [], findings });
const finding = (rule, count) => ({ rule, count });
const reject = (code, message, findings = []) => ({ action: 'reject', code, message, findings });

function eligible(ctx, req, config) {
  return config.enabled && ctx.channel && ctx.format === 'openai_responses'
    && /\/responses\/?$/.test(ctx.path || '') && !req.form && Array.isArray(req.body?.input)
    && !req.body.previous_response_id && !req.body.conversation && req.body.generate !== false;
}

function process(ctx, req, allowFetch) {
  const config = configuration(ctx.config);
  if (!eligible(ctx, req, config)) return pass();
  let stage = 'configuration';
  try {
    validateConfig(config);
    const body = req.body, findings = [];
    stage = 'turn compaction';
    let input = config.guard_turns ? freeze(body.input, config.window_actions, config.keep_actions) : body.input;
    const originalTurns = countTurns(body.input);
    if (input !== body.input) findings.push(finding('history.turns_removed', originalTurns - countTurns(input)));
    if (config.guard_tokens) {
      stage = 'token compaction';
      const result = compact({ ...body, input }, config,
        allowFetch && config.summary_mode === 'model' ? request => utils.fetch(request) : undefined);
      input = result.input;
      if (result.summaries) findings.push(finding('history.model_summaries', result.summaries));
      if (result.fallbacks) findings.push(finding('history.summary_fallbacks', result.fallbacks));
      if (result.keepActions < config.keep_actions) {
        findings.push(finding('history.recent_actions_compacted', config.keep_actions - result.keepActions));
      }
      if (input !== body.input && result.summaries === 0) findings.push(finding('history.final_estimated_tokens', result.count));
      if (result.count > result.target) return reject('history.context_unresolved',
        `History Guard: estimated ${result.count} input tokens remain after eligible old-history compaction (budget ${result.target}; estimator ${config.tokenizer}); compact protected recent history or attachments, or use a larger-context channel`,
        [...findings, finding('history.estimated_tokens', result.count), finding('history.token_budget', result.target)]);
    }
    const turns = countTurns(input);
    if (config.guard_turns && turns >= config.max_turns) return reject('history.turns_unresolved',
      'History Guard: protected or unsupported history still exceeds the model-turn budget; use /compact or another channel',
      [...findings, finding('history.model_turns', turns)]);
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

export function ingress(ctx, req) {
  // Channel binding supplies late ingress, where fetching a summary is allowed.
  if (configuration(ctx.config).summary_mode !== 'model') return pass();
  return process(ctx, req, true);
}

export function outbound(ctx, req) {
  return process(ctx, req, false);
}

export function egress(ctx, req) {
  const config = configuration(ctx.config);
  if (!eligible(ctx, req, config)) return pass();
  try {
    const turns = countTurns(req.body.input);
    if (config.guard_turns && turns >= config.max_turns) return reject('history.final_turns_exceeded',
      'History Guard: final body exceeds the turn limit; disable body passthrough and remove conflicting parameter overrides',
      [finding('history.model_turns', turns)]);
    if (config.guard_tokens) {
      const result = tokenCount(req.body, config);
      if (result.count > result.target) return reject('history.final_context_exceeded',
        `History Guard: final body is estimated at ${result.count} input tokens (budget ${result.target}; estimator ${config.tokenizer}); disable body passthrough or remove conflicting parameter overrides`,
        [finding('history.estimated_tokens', result.count), finding('history.token_budget', result.target)]);
    }
    return pass();
  } catch {
    return reject('history.final_check_failed', 'History Guard could not verify the final context budget');
  }
}
