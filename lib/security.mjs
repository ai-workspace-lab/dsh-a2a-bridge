/**
 * Security utilities for `@ai-workspace-lab/dsh-a2a-bridge`.
 * Pure Node.js ESM (>=22), zero third-party dependencies.
 */

const LOOPBACK_HOSTS = new Set([
  '127.0.0.1',
  '::1',
  '[::1]',
  'localhost',
  '::ffff:127.0.0.1',
]);

/**
 * Explicitly blocked environment variables that must never be inherited
 * by child agent subprocesses.
 */
export const BLOCKED_ENV_KEYS = Object.freeze([
  'VAULT_TOKEN',
  'VAULT_SECRET_ID',
  'GITHUB_TOKEN',
  'GH_TOKEN',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  'AWS_ACCESS_KEY_ID',
  'CLOUDFLARE_API_TOKEN',
  'GITEA_TOKEN',
  'GITLAB_TOKEN',
  'QMD_PG_URL',
  'DATABASE_URL',
  'PGPASSWORD',
  'A2A_BRIDGE_TOKEN',
  'BRIDGE_BACKEND_TOKEN',
  'QMD_HTTP_TOKEN',
  'ANTIGRAVITY_CSRF_TOKEN',
  'ANTIGRAVITY_SIDECAR_UI_TOKEN',
]);

const BLOCKED_ENV_SET = new Set(BLOCKED_ENV_KEYS.map((k) => k.toUpperCase()));

/**
 * Safe allowlist of environment variables permitted to pass through from
 * the parent environment into child agent subprocesses.
 */
export const SAFE_ENV_KEYS = Object.freeze([
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'TERM',
  'COLORTERM',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'LC_MESSAGES',
  'TZ',
  'TMPDIR',
  'TMP',
  'TEMP',
  'PWD',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_STATE_HOME',
  'XDG_CACHE_HOME',
  'XDG_RUNTIME_DIR',
  'NODE_ENV',
  'NODE_OPTIONS',
  'NODE_EXTRA_CA_CERTS',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'NO_COLOR',
  'FORCE_COLOR',
  'CI',
  'EDITOR',
  'VISUAL',
  'CODEX_HOME',
  'DSH_HOME',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
  'SYSTEMROOT',
  'COMSPEC',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'PATHEXT',
]);

const SAFE_ENV_SET = new Set(SAFE_ENV_KEYS);

/**
 * Returns true if `host` refers strictly to a local loopback address.
 * Fail-closed for empty, non-string, wildcard (`0.0.0.0`, `::`), or LAN/public hosts.
 *
 * @param {unknown} host
 * @returns {boolean}
 */
export function isLoopbackHost(host) {
  if (typeof host !== 'string') return false;
  const normalized = host.trim().toLowerCase();
  if (!normalized) return false;
  return LOOPBACK_HOSTS.has(normalized);
}

/**
 * Builds a scrubbed environment object for child subprocesses using an
 * explicit safe allowlist while always stripping sensitive credential vars.
 *
 * @param {Record<string, string | undefined>} [baseEnv=process.env]
 * @param {Record<string, string | undefined>} [extraEnv={}]
 * @returns {Record<string, string>}
 */
export function scrubEnv(baseEnv = process.env, extraEnv = {}) {
  const scrubbed = {};
  const source = baseEnv && typeof baseEnv === 'object' ? baseEnv : {};

  for (const [key, value] of Object.entries(source)) {
    if (value === undefined || value === null) continue;
    const upper = key.toUpperCase();
    if (BLOCKED_ENV_SET.has(upper)) continue;
    if (SAFE_ENV_SET.has(key) || SAFE_ENV_SET.has(upper) || upper.startsWith('LC_')) {
      scrubbed[key] = String(value);
    }
  }

  if (extraEnv && typeof extraEnv === 'object') {
    for (const [key, value] of Object.entries(extraEnv)) {
      const upper = key.toUpperCase();
      if (BLOCKED_ENV_SET.has(upper)) continue;
      if (value === undefined || value === null) {
        delete scrubbed[key];
      } else {
        scrubbed[key] = String(value);
      }
    }
  }

  for (const key of Object.keys(scrubbed)) {
    if (BLOCKED_ENV_SET.has(key.toUpperCase())) {
      delete scrubbed[key];
    }
  }

  return scrubbed;
}

const REDACTION_PATTERNS = [
  // Connection URLs with embedded user:pass@ credentials (PostgreSQL & common DB/cache schemes)
  {
    regex: /\b(postgres(?:ql)?|mysql|mariadb|redis(?:s)?|mongodb(?:\+srv)?|amqp(?:s)?):\/\/([^:@\s/]+):([^@\s/]+)@/gi,
    replace: '$1://[REDACTED]@',
  },
  // Authorization Bearer tokens (preserves prose like "Bearer token" or "Bearer of ...")
  {
    regex: /\b(Bearer)\s+(?!\[REDACTED\])(?!(?:token|auth|authentication|header|scheme|credentials?)\b(?![._~+/=-]))[A-Za-z0-9._~+/=-]{4,}/gi,
    replace: '$1 [REDACTED]',
  },
  // GitHub personal/OAuth/fine-grained tokens
  {
    regex: /\b(?:gho|ghp|ghu|ghs|ghr)_[A-Za-z0-9_]{6,}\b/g,
    replace: '[REDACTED]',
  },
  {
    regex: /\bgithub_pat_[A-Za-z0-9_]{6,}\b/g,
    replace: '[REDACTED]',
  },
  // OpenAI / Anthropic / Stripe-style sk-* API keys
  {
    regex: /\bsk-[A-Za-z0-9_-]{6,}\b/g,
    replace: '[REDACTED]',
  },
  // Google API keys (AIza...)
  {
    regex: /\bAIza[0-9A-Za-z_-]{8,}\b/g,
    replace: '[REDACTED]',
  },
  // HashiCorp Vault service tokens (hvs.*)
  {
    regex: /\bhvs\.[A-Za-z0-9_-]{8,}\b/g,
    replace: '[REDACTED]',
  },
  // AWS static access key IDs
  {
    regex: /\bAKIA[0-9A-Z]{16}\b/g,
    replace: '[REDACTED]',
  },
  // Query parameters and key=value assignments for token/password/secret/api_key
  {
    regex: /(\b[A-Za-z0-9_.-]*(?:token|password|passwd|api_?key|secret)\s*=\s*)(?!\[REDACTED\])(["']?)([^"'\s&;,\r\n\]\)\}]+)\2/gi,
    replace: '$1$2[REDACTED]$2',
  },
  // Header-style token/password/api-key values (e.g. "x-sidecar-token: abc123", "password: secret")
  {
    regex: /(\b(?:x-[a-z0-9-]*token|x-api-key|api-key|token|password|passwd)\s*:\s*)(?!\[REDACTED\])(?!Bearer\b)(["']?)([^"'\s&;,\r\n\]\)\}]+)\2/gi,
    replace: '$1$2[REDACTED]$2',
  },
];

/**
 * Redacts common secret patterns (Bearer tokens, PostgreSQL DSN credentials,
 * API tokens such as gho_/ghp_/sk-/AIza, and token=/password= query/header values)
 * while preserving non-secret text cleanly.
 *
 * @param {unknown} input
 * @returns {any}
 */
export function redactSecrets(input) {
  if (typeof input !== 'string') return input;
  if (!input) return input;

  let output = input;
  for (const { regex, replace } of REDACTION_PATTERNS) {
    output = output.replace(regex, replace);
  }
  return output;
}

/**
 * Recursively applies `redactSecrets` to all string values inside a plain
 * object or array without mutating the input.
 *
 * @param {unknown} value
 * @param {WeakSet<object>} [seen]
 * @returns {any}
 */
export function redactObject(value, seen = new WeakSet()) {
  if (typeof value === 'string') return redactSecrets(value);
  if (value === null || typeof value !== 'object') return value;

  if (seen.has(value)) return '[Circular]';
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => redactObject(item, seen));
  }

  const out = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = redactObject(v, seen);
  }
  return out;
}
