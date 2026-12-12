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
  guard_tokens: { type: 'boolean', title: label('Guard context size', '处理上下文上限'), default: true },
  context_limit: integer('Context token limit', '上下文 token 上限', 300000, 4096, 2000000),
  reserve_tokens: integer('Token safety margin', 'token 安全余量', 40000, 1024, 500000),
  image_tokens: integer('Allowance per image', '每张图片预留 token', 16384, 1024, 65536),
  tokenizer: {
    type: 'string', title: label('Token estimate', 'token 估算方式'),
    default: 'o200k_base', enum: ['utf8', 'o200k_base'],
    enumTitles: [label('Conservative UTF-8 bound', '保守 UTF-8 字节上界'), label('o200k_base estimate', 'o200k_base 估算')],
  },
  summary_mode: {
    type: 'string', title: label('Old history compaction', '旧历史压缩方式'),
    default: 'extractive', enum: ['extractive', 'model'],
    enumTitles: [label('Local lossy extraction', '本地有损摘取'), label('Model summary with local fallback', '模型摘要并本地兜底')],
  },
  summary_chars: integer('Summary character limit', '每块摘要字符上限', 12000, 256, 64000),
  summary_url: {
    type: 'string', title: label('Summary API base URL or endpoint', '摘要 API Base URL 或完整地址'),
    format: 'url', default: '', visibleWhen: { summary_mode: 'model' },
  },
  summary_key: {
    type: 'string', title: label('Summary API key', '摘要 API 密钥'),
    format: 'password', default: '', maxLength: 4096, visibleWhen: { summary_mode: 'model' },
  },
  summary_model: {
    type: 'string', title: label('Summary model', '摘要模型'),
    default: '', maxLength: 128, visibleWhen: { summary_mode: 'model' },
  },
  summary_calls: { ...integer('Maximum summary calls', '摘要调用次数上限', 2, 1, 4), visibleWhen: { summary_mode: 'model' } },
};

export function configuration(input = {}) {
  return Object.fromEntries(Object.entries(properties).map(([key, field]) =>
    [key, input[key] === undefined ? field.default : input[key]]));
}

export function normalizeSummaryUrl(value) {
  if (typeof value !== 'string' || !value.trim() || /\s/.test(value)) throw new Error('Invalid summary_url');
  let url;
  try { url = new URL(value); } catch { throw new Error('Invalid summary_url'); }
  if (!['http:', 'https:'].includes(url.protocol) || !url.hostname || url.hash) {
    throw new Error('Invalid summary_url');
  }
  const path = url.pathname.replace(/\/+$/, '');
  if (/\/chat\/completions$/i.test(path)) url.pathname = path;
  else if (/\/v1$/i.test(path)) url.pathname = `${path}/chat/completions`;
  else url.pathname = `${path}/v1/chat/completions`;
  return url.toString();
}

export function validateConfig(input) {
  const c = configuration(input);
  for (const [key, field] of Object.entries(properties)) {
    const value = c[key];
    if (field.type === 'integer' && (!Number.isInteger(value) || value < field.minimum || value > field.maximum)) {
      throw new Error(`Invalid ${key}`);
    }
    if (field.type === 'boolean' && typeof value !== 'boolean') throw new Error(`Invalid ${key}`);
    if (field.type === 'string' && (typeof value !== 'string' || (field.enum && !field.enum.includes(value))
      || (field.maxLength && value.length > field.maxLength))) throw new Error(`Invalid ${key}`);
  }
  if (c.window_actions + c.keep_actions >= c.max_turns) {
    throw new Error('window_actions + keep_actions must be below max_turns');
  }
  if (c.reserve_tokens >= c.context_limit) throw new Error('reserve_tokens must be below context_limit');
  if (c.summary_mode === 'model') {
    if (!c.summary_model.trim() || !c.summary_key.trim()) {
      throw new Error('Model summaries require summary_url, summary_model and summary_key');
    }
    normalizeSummaryUrl(c.summary_url);
  }
  if (/[\r\n]/.test(c.summary_key)) throw new Error('Invalid summary_key');
}
