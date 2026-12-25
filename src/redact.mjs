// High-confidence secret and token redaction for upstream requests.
// Replaces real-looking credentials with short, readable placeholders so upstream
// secret scanners do not flag the session, while keeping the surrounding code
// understandable to the model. Synthetic/example values are intentionally kept.

const SKIP_WORDS = /^(?:example|sample|dummy|placeholder|test|fake|redacted|your_|replace|insert|changeme|change_me|password123|xxxxx+|00000+|12345+|<[a-z_]+>|\[.*\]|none|null|true|false)$/i;

function looksSynthetic(value) {
  const v = String(value || '').trim();
  if (!v || v.length < 8) return true;
  if (SKIP_WORDS.test(v)) return true;
  if (/^(.)\1+$/.test(v)) return true; // aaaa..., 1111...
  // Low variety strings (e.g. "ababababab", "123123123") are usually placeholders.
  const distinct = new Set(v).size;
  if (v.length >= 16 && distinct <= 4) return true;
  return false;
}

// Linear-time patterns (no nested quantifiers that backtrack exponentially).
const RULES = [
  // OpenAI-style keys (sk-... and sk-proj-...) and New API sk keys
  { re: /\bsk-[A-Za-z0-9_-]{20,}\b/g, label: '[REDACTED_API_KEY]', filter: m => !looksSynthetic(m.slice(3)) },
  // GitHub personal access tokens / OAuth tokens
  { re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}\b/g, label: '[REDACTED_TOKEN]' },
  { re: /\bgithub_pat_[A-Za-z0-9_]{22,}\b/g, label: '[REDACTED_TOKEN]', filter: m => !looksSynthetic(m.slice(11)) },
  // AWS access key id
  { re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, label: '[REDACTED_AWS_KEY]' },
  // Slack tokens
  { re: /\bxox[baprs]-[A-Za-z0-9-]{12,}\b/g, label: '[REDACTED_TOKEN]' },
  // JWTs (header.payload.signature) - only long JWTs with realistic entropy
  { re: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{16,}\b/g, label: '[REDACTED_JWT]' },
  // PEM private key blocks
  { re: /-----BEGIN (?:RSA |EC |OPENSSH |DSA |ED25519 )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC |OPENSSH |DSA |ED25519 )?PRIVATE KEY-----/g, label: '[REDACTED_PRIVATE_KEY]', multiline: true },
  // Bearer tokens in Authorization headers (long opaque values, not placeholders)
  { re: /(\bAuthorization\b\s*[:=]\s*["']?Bearer\s+)([A-Za-z0-9._~+/-]{20,}=*)/gi, label: '[REDACTED_TOKEN]', keepPrefix: true, filter: (full, m1, m2) => !looksSynthetic(m2) },
  // key=value / "key": "value" style secret assignments with high-entropy values
  {
    re: /(\b(?:password|passwd|pwd|api_key|apikey|secret_key|secret|access_token|refresh_token|auth_token|private_token|client_secret)\b\s*\"?\s*[:=]\s*(?:\\?[\"'])??)([^\\\s\"']{12,})/gi,
    label: '[REDACTED_SECRET]',
    keepPrefix: true,
    keepQuote: true,
    filter: (full, m1, m2) => !looksSynthetic(m2),
  },
];

function redactString(text, customPatterns) {
  if (typeof text !== 'string' || text.length === 0) return { text, count: 0 };
  // Fast pre-check: skip pure strings without any trigger character when no custom rules.
  let current = text;
  let count = 0;
  for (const rule of RULES) {
    if (!rule.re.test(current)) {
      rule.re.lastIndex = 0;
      continue;
    }
    rule.re.lastIndex = 0;
    current = current.replace(rule.re, (...args) => {
      const full = args[0];
      if (rule.filter && !rule.filter(...args.slice(0, -2))) return full;
      count++;
      if (rule.keepPrefix) {
        const prefix = args[1];
        return `${prefix}${rule.label}`;
      }
      return rule.label;
    });
  }
  if (customPatterns && customPatterns.length) {
    for (const cp of customPatterns) {
      if (!cp || typeof cp.pattern !== 'string' || !cp.pattern) continue;
      let re;
      try { re = new RegExp(cp.pattern, cp.flags || 'g'); } catch { continue; }
      if (!re.global) re = new RegExp(re.source, re.flags + 'g');
      current = current.replace(re, m => { count++; return cp.replacement || '[REDACTED]'; });
    }
  }
  return { text: current, count };
}

// Patch only string values that changed. We emit targeted json.patch replace ops
// on scalar text fields (content string / text part text / tool output string /
// function arguments / instructions), never touching image_url data or media refs.
const PATCHABLE_PATHS = new Set(['content', 'text', 'output', 'arguments']);

function walkStrings(value, path, visit, depth = 0) {
  if (depth > 32) return;
  if (typeof value === 'string') { visit(value, path); return; }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) walkStrings(value[i], `${path}/${i}`, visit, depth + 1);
    return;
  }
  if (value && typeof value === 'object') {
    for (const k of Object.keys(value)) {
      if (k === 'image_url' || k === 'url' || k === 'file_data' || k === 'file_id') continue;
      walkStrings(value[k], `${path}/${k.replace(/~/g, '~0').replace(/\//g, '~1')}`, visit, depth + 1);
    }
  }
}

export function redactRequestSecrets(body, customPatterns) {
  const ops = [];
  let count = 0;
  const targets = [];
  if (typeof body.instructions === 'string') targets.push({ path: '/instructions', get: () => body.instructions });
  if (Array.isArray(body.input)) {
    body.input.forEach((item, i) => {
      if (!item || typeof item !== 'object') {
        if (typeof item === 'string') targets.push({ path: `/input/${i}`, get: () => body.input[i] });
        return;
      }
      for (const field of ['content', 'output', 'arguments', 'input']) {
        if (item[field] !== undefined) {
          walkStrings(item[field], `/input/${i}/${field}`, (str, p) => {
            targets.push({ path: p, get: () => str });
          });
        }
      }
    });
  }
  for (const t of targets) {
    const original = t.get();
    const r = redactString(original, customPatterns);
    if (r.count > 0) {
      count += r.count;
      ops.push({ op: 'replace', path: t.path, value: r.text });
    }
  }
  // Also top-level prompt/metadata if plain strings (rare, cheap)
  return { ops, count };
}
