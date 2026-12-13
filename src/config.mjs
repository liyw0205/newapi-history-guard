const label = (en, zh) => ({ en, zh });
const integer = (en, zh, value, minimum, maximum) => ({
  type: 'integer', title: label(en, zh), default: value, minimum, maximum,
});

export const properties = {
  enabled: { type: 'boolean', title: label('Enabled', '启用'), default: true },
  guard_turns: { type: 'boolean', title: label('Guard model turns', '处理模型轮数'), default: true },
  max_turns: integer('Maximum model turns', '模型轮数上限', 100, 16, 1000),
  window_actions: integer('Freeze window', '冻结窗口轮数', 84, 4, 900),
  keep_actions: integer('Keep recent native turns', '保留近期原生轮数', 6, 2, 64),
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
}
