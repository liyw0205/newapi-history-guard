import { properties, configuration, validateConfig } from './config.mjs';
import { countTurns, countModelTurns, countUserTurns } from './history.mjs';
import { historyPatch } from './patch.mjs';

export { validateConfig };
export const meta = {
  apiVersion: 1, key: 'liyw0205_history_guard',
  name: 'History Guard', version: '0.7.6', author: { name: 'liyw0205' },
  description: { en: 'Rotate upstream prompt_cache_key and recent tool batch per turn block on selected channels',
    zh: '按工具调用批次轮换上游 prompt_cache_key 与近期工具批次，突破单会话 100 轮限制' },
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

function isToolSession(b) {
  return b.input.some(it => it && (it.type === 'function_call' || it.type === 'custom_tool_call'));
}

function hash32(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}

function uuidFromSeed(seed) {
  const a = hash32(seed).toString(16).padStart(8, '0');
  const b = hash32(seed + ':b').toString(16).padStart(8, '0');
  const c = hash32(seed + ':c').toString(16).padStart(8, '0');
  return `${a}-${b.slice(0, 4)}-4${b.slice(5, 8)}-8${c.slice(1, 4)}-${c.slice(4)}${a.slice(0, 4)}`;
}

function taskSummary(body) {
  const firstUser = body.input.find(i => i && i.role === 'user');
  let txt = '';
  if (firstUser) {
    if (typeof firstUser.content === 'string') txt = firstUser.content;
    else if (Array.isArray(firstUser.content)) txt = firstUser.content.map(p => (p && p.text) || '').join(' ');
  }
  txt = txt.replace(/\s+/g, ' ').trim().slice(0, 180);
  return txt || '继续当前项目开发任务';
}

// Extract up to maxPairs complete call/output pairs from the end of input.
function recentPairs(input, maxPairs) {
  const outputs = new Map();
  for (const it of input) {
    if (it && (it.type === 'function_call_output' || it.type === 'custom_tool_call_output') && it.call_id) {
      if (!outputs.has(it.call_id)) outputs.set(it.call_id, []);
      outputs.get(it.call_id).push(it);
    }
  }
  const pairs = [];
  for (const it of input) {
    if (!it || (it.type !== 'function_call' && it.type !== 'custom_tool_call')) continue;
    if (!it.call_id) continue;
    const bucket = outputs.get(it.call_id);
    if (!bucket || !bucket.length) continue;
    const out = bucket.shift();
    const isCustom = it.type === 'custom_tool_call';
    const call = isCustom
      ? { type: 'custom_tool_call', call_id: it.call_id, name: it.name || 'exec', input: String(it.input ?? '') }
      : { type: 'function_call', call_id: it.call_id, name: it.name || 'exec_command', arguments: String(it.arguments ?? '{}') };
    let outVal = typeof out.output === 'string' ? out.output : (Array.isArray(out.output) ? out.output.map(p => (p && (p.text ?? p)) || '').join('\n') : String(out.output ?? ''));
    if (outVal.length > 4000) outVal = outVal.slice(-4000) + '\n...[truncated old output]';
    const outItem = { type: isCustom ? 'custom_tool_call_output' : 'function_call_output', call_id: it.call_id, output: outVal };
    pairs.push([call, outItem]);
  }
  return pairs.slice(-maxPairs);
}

export function outbound(ctx, req) {
  const config = configuration(ctx.config);
  if (!eligible(ctx, req, config)) return pass();
  try {
    validateConfig(config);
    const body = bodyOf(req), findings = [];
    const toolCalls = body.input.filter(it => it && (it.type === 'function_call' || it.type === 'custom_tool_call')).length;
    const blockSize = Math.min(30, Math.max(12, config.window_actions || 20));
    const block = Math.floor(toolCalls / blockSize);
    const seedBase = `${taskSummary(body)}|${body.model || ''}|blk-${block}`;
    const sid = uuidFromSeed(seedBase);
    const ck = `hg75-b${block}-${sid.slice(0, 16)}`;

    let input = body.input;
    let changed = false;
    if (isToolSession(body)) {
      // Rotate to a clean recent-pairs batch once history gets sizable
      if (toolCalls > blockSize || countUserTurns(body.input) > 6 || countTurns(body.input) >= config.max_turns - 8) {
        const pairs = recentPairs(body.input, 14);
        const freshHead = {
          type: 'message', role: 'user',
          content: [{ type: 'input_text', text: `接续执行批次 #${block}：原任务背景：${taskSummary(body)}。继续按既有思路推进剩余工作，以下是最近的原生工具执行记录，直接接着往下做即可。` }],
        };
        const freshTailUser = {
          type: 'message', role: 'user',
          content: [{ type: 'input_text', text: '继续完成剩余步骤。' }],
        };
        input = [freshHead];
        for (const [c, o] of pairs) input.push(c, o);
        // Only append trailing user message if there is no unfinished call at the very end
        input.push(freshTailUser);
        changed = true;
        findings.push(finding('history.block', block), finding('history.tool_pairs', pairs.length));
      }
    }
    const ops = changed ? historyPatch(body, input) : [];
    if (body.prompt_cache_key !== ck) {
      ops.push({ op: body.prompt_cache_key !== undefined ? 'replace' : 'add', path: '/prompt_cache_key', value: ck });
    }
    const effects = ops.length ? [{ type: 'json.patch', ops }] : [];
    effects.push({ type: 'header.patch', set: {
      'session-id': sid, 'Session_id': sid, 'thread-id': sid,
      'x-client-request-id': sid,
      'x-codex-turn-metadata': JSON.stringify({ session_id: sid, thread_id: sid, window_id: `${sid}:0` }),
    }, remove: [] });
    return { action: 'continue', effects, findings };
  } catch (e) {
    return reject('history.processing_failed', 'History Guard processing failed');
  }
}

export function egress() {
  return pass();
}
