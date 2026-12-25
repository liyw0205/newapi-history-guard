const label = (en, zh) => ({ en, zh });
const integer = (en, zh, value, minimum, maximum) => ({
  type: 'integer', title: label(en, zh), default: value, minimum, maximum,
});

export const properties = {
  enabled: { type: 'boolean', title: label('Enabled', '启用'), default: true },
  guard_turns: { type: 'boolean', title: label('Guard turns', '处理轮数'), default: true },
  max_turns: integer('Maximum turns', '轮数上限', 95, 16, 1000),
  window_actions: integer('Block tool calls', '每批工具调用数', 20, 12, 30),
  keep_actions: integer('Keep recent native turns', '保留近期原生轮数', 28, 16, 64),
  supplement_user_turns: { type: 'boolean', title: label('Supplement user turns', '补充用户轮数'), default: true },
  min_user_turns: integer('Minimum user turns', '用户轮数最低值', 2, 2, 5),
  session_turns: integer('Rotate upstream session every N model turns', '每满多少模型轮换上游会话标识', 82, 20, 95),
  session_token_limit: integer('Rotate upstream session at input token estimate', '估算输入达到多少 tokens 换上游会话标识', 190000, 40000, 240000),
  max_input_tokens: integer('Maximum estimated input tokens per upstream request', '单次请求允许的最大估算输入 tokens', 220000, 50000, 240000),
  redact_secrets: { type: 'boolean', title: label('Redact real-looking secret keys before upstream', '发往上游前自动脱敏真实密钥格式'), default: true },
  rotate_on_redact: { type: 'boolean', title: label('Rotate session identity when secrets are redacted', '发生密钥脱敏时同步更换上游会话标识（脱离已中毒会话）'), default: true },
  native_session_headers: { type: 'boolean', title: label('Use native Codex session headers and metadata', '使用官方 Codex 原生会话头与 client_metadata 格式'), default: true },
  custom_redact_patterns: { type: 'string', title: label('Custom redact regex patterns (one per line)', '自定义脱敏正则（每行一个，可匹配上游特定敏感词）'), default: '' },
  normalize_cache_key: { type: 'boolean', title: label('Map prompt_cache_key to stable native UUID', '将 prompt_cache_key 统一映射为官方原生 UUID（避开非 UUID key 风控与已拉黑 key）'), default: true },
  key_namespace: { type: 'string', title: label('Key namespace salt (bump to reset all upstream session keys)', '上游会话命名空间盐值（修改此值可让所有会话一键脱离上游黑名单）'), default: 'ns1' },
  official_codex_ua: { type: 'boolean', title: label('Set official Codex CLI User-Agent header', '设置官方 Codex CLI User-Agent 与 Originator 请求头（避免上游拒绝第三方客户端）'), default: true },
};

export function configuration(input = {}) {
  return Object.fromEntries(Object.entries(properties).map(([key, field]) =>
    [key, input[key] === undefined ? field.default : input[key]]));
}

export function parseCustomPatterns(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  const out = [];
  for (const line of raw.split(/\r?\n/)) {
    const s = line.trim();
    if (!s || s.startsWith('#')) continue;
    try { new RegExp(s, 'g'); out.push({ pattern: s }); } catch { /* ignore invalid regex */ }
  }
  return out;
}

export function validateConfig(input) {
  const c = configuration(input);
  for (const [key, field] of Object.entries(properties)) {
    const value = c[key];
    if (field.type === 'integer' && (!Number.isInteger(value) || value < field.minimum || value > field.maximum)) {
      throw new Error(`Invalid ${key}`);
    }
    if (field.type === 'boolean' && typeof value !== 'boolean') throw new Error(`Invalid ${key}`);
    if (field.type === 'string' && typeof value !== 'string') throw new Error(`Invalid ${key}`);
  }
  if (c.window_actions + c.keep_actions >= c.max_turns) {
    throw new Error('window_actions + keep_actions must be below max_turns');
  }
  if (c.session_turns >= c.max_turns) {
    throw new Error('session_turns must be below max_turns');
  }
  if (c.session_token_limit >= c.max_input_tokens) {
    throw new Error('session_token_limit must be below max_input_tokens');
  }
}
