const label = (en, zh) => ({ en, zh });
const integer = (en, zh, value, minimum, maximum) => ({
  type: 'integer', title: label(en, zh), default: value, minimum, maximum,
});

export const properties = {
  enabled: { type: 'boolean', title: label('Enabled', '启用'), default: true },
  guard_turns: { type: 'boolean', title: label('Guard turns', '处理轮数'), default: true },
  max_turns: integer('Maximum turns sent upstream', '发给上游的单会话轮数上限', 95, 16, 1000),
  window_actions: integer('Freeze window', '冻结窗口轮数', 60, 4, 900),
  keep_actions: integer('Keep recent native turns', '保留近期原生轮数', 24, 4, 64),
  supplement_user_turns: { type: 'boolean', title: label('Supplement user turns', '补充用户轮数'), default: true },
  min_user_turns: integer('Minimum user turns', '用户轮数最低值', 3, 2, 5),
  session_turns: integer('Rotate upstream session every N model turns', '每满多少模型轮换上游会话标识', 85, 20, 95),
  session_token_limit: integer('Rotate upstream session at input token estimate', '估算输入达到多少 tokens 换上游会话标识', 200000, 40000, 240000),
  max_input_tokens: integer('Maximum estimated input tokens per upstream request', '单次请求允许的最大估算输入 tokens', 220000, 50000, 240000),
};

export function configuration(input = {}) {
  return Object.fromEntries(Object.entries(properties).map(([key, field]) =>
    [key, input[key] === undefined ? field.default : input[key]]));
}

export function validateConfig(input) {
  const c = configuration(input);
  for (const [key, field] of Object.entries(properties)) {
    const value = c[key];
    if (field.type === 'integer' && (!Number.isInteger(value) || value < field.minimum || value > field.maximum)) {
      throw new Error(`Invalid ${key}`);
    }
    if (field.type === 'boolean' && typeof value !== 'boolean') throw new Error(`Invalid ${key}`);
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
