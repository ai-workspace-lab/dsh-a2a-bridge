/**
 * Neutral `StateAndRagBackend` factory & contract wrapper for `@ai-workspace-lab/dsh-a2a-bridge`.
 *
 * Resolves `BRIDGE_BACKEND_MODE` (alias `QMD_BACKEND_MODE`),
 * `BRIDGE_BACKEND_PROVIDER`, `BRIDGE_BACKEND_URL` (alias `QMD_HTTP_URL`),
 * and `BRIDGE_BACKEND_TOKEN` (alias `QMD_HTTP_TOKEN`).
 */

import { redactObject, redactSecrets } from '../security.mjs';
import { LocalBackend } from './local-backend.mjs';
import { McpHttpBackend } from './mcp-http-backend.mjs';
import { DEFAULT_QMD_HTTP_URL, QmdHttpBackend } from './qmd-http-backend.mjs';

export const VALID_MODES = Object.freeze(['auto', 'http', 'none']);
export const VALID_PROVIDERS = Object.freeze(['qmd-http', 'mcp-http', 'local']);
export const VALID_BOARD_ACTIONS = Object.freeze([
  'catalog',
  'list',
  'resume',
  'note',
  'claim',
  'release',
  'handoff',
]);

const REDACTED_BOARD_ACTIONS = new Set(['note', 'handoff']);

function pickNonEmpty(...values) {
  for (const v of values) {
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return null;
}

/**
 * Resolves effective backend configuration from explicit options and environment variables.
 *
 * @param {object} [options]
 * @returns {{ configuredMode: 'auto' | 'http' | 'none', provider: 'qmd-http' | 'mcp-http' | 'local', url: string | null, token: string | null }}
 */
export function resolveBackendConfig(options = {}) {
  const env = options.env || process.env;

  const rawMode = (
    pickNonEmpty(options.mode, env.BRIDGE_BACKEND_MODE, env.QMD_BACKEND_MODE) || 'auto'
  ).toLowerCase();
  const configuredMode = VALID_MODES.includes(rawMode) ? rawMode : 'auto';

  const rawProvider = (
    pickNonEmpty(options.provider, env.BRIDGE_BACKEND_PROVIDER) || 'qmd-http'
  ).toLowerCase();
  const resolvedProvider = VALID_PROVIDERS.includes(rawProvider) ? rawProvider : 'qmd-http';

  const useLocal = configuredMode === 'none' || resolvedProvider === 'local';
  const provider = useLocal ? 'local' : resolvedProvider;

  const url = useLocal
    ? null
    : pickNonEmpty(options.url, env.BRIDGE_BACKEND_URL, env.QMD_HTTP_URL) || DEFAULT_QMD_HTTP_URL;

  const token = useLocal
    ? null
    : pickNonEmpty(options.token, env.BRIDGE_BACKEND_TOKEN, env.QMD_HTTP_TOKEN);

  return {
    configuredMode,
    provider,
    url,
    token,
  };
}

/**
 * Creates a neutral `StateAndRagBackend` instance.
 *
 * - In `none` mode (or `provider: 'local'`), uses `LocalBackend` (`mode: 'disabled'`).
 * - In `auto` mode, degrades gracefully on HTTP failure returning
 *   `{ ok: false, degraded: true, stateBackend: { provider, mode: 'degraded', url, reason }, error: reason }`.
 * - In `http` mode, reports strict offline status on HTTP failure returning
 *   `{ ok: false, degraded: false, stateBackend: { provider, mode: 'offline', url, reason }, error: reason }`.
 *
 * @param {object} [options]
 */
export function createStateBackend(options = {}) {
  const config = resolveBackendConfig(options);
  const { configuredMode, provider, url, token } = config;

  let inner;
  if (provider === 'local') {
    const reason =
      configuredMode === 'none'
        ? 'State backend disabled (BRIDGE_BACKEND_MODE=none)'
        : 'Configured backend provider is local';
    inner = new LocalBackend({ mode: 'disabled', reason });
  } else if (provider === 'mcp-http') {
    inner = new McpHttpBackend({
      url,
      provider: 'mcp-http',
      token,
      timeoutMs: options.timeoutMs,
      ragTimeoutMs: options.ragTimeoutMs,
      circuitCooldownMs: options.circuitCooldownMs,
      protocolVersion: options.protocolVersion,
      clientInfo: options.clientInfo,
      fetchImpl: options.fetchImpl,
      toolMap: options.toolMap,
    });
  } else {
    inner = new QmdHttpBackend({
      url,
      provider: 'qmd-http',
      token,
      timeoutMs: options.timeoutMs,
      ragTimeoutMs: options.ragTimeoutMs,
      circuitCooldownMs: options.circuitCooldownMs,
      protocolVersion: options.protocolVersion,
      clientInfo: options.clientInfo,
      fetchImpl: options.fetchImpl,
      toolMap: options.toolMap,
    });
  }

  function normalizeFailureMode() {
    if (provider === 'local') return 'disabled';
    return configuredMode === 'http' ? 'offline' : 'degraded';
  }

  function getStatusSnapshot() {
    const snap = inner.getStatusSnapshot();
    if (provider === 'local') {
      return {
        provider: 'local',
        mode: snap.mode,
        url: null,
        reason: snap.reason ?? null,
      };
    }
    const mode =
      snap.mode === 'degraded' && configuredMode === 'http'
        ? 'offline'
        : snap.mode;
    return {
      provider,
      mode,
      url,
      reason: snap.reason ?? null,
    };
  }

  function buildErrorResult(err) {
    const reason = redactSecrets(err?.message || String(err || 'Backend call failed'));
    const mode = normalizeFailureMode();
    const stateBackend = {
      provider,
      mode,
      url,
      reason,
    };
    return {
      ok: false,
      degraded: configuredMode === 'auto' && provider !== 'local',
      stateBackend,
      error: reason,
    };
  }

  async function runSafe(fn) {
    if (provider === 'local') {
      return fn();
    }
    try {
      const res = await fn();
      if (res && typeof res === 'object') {
        return {
          ...res,
          stateBackend: getStatusSnapshot(),
        };
      }
      return {
        ok: true,
        degraded: false,
        provider,
        data: res,
        stateBackend: getStatusSnapshot(),
      };
    } catch (err) {
      return buildErrorResult(err);
    }
  }

  return {
    provider,
    url,
    configuredMode,

    async health(opts) {
      if (provider === 'local') {
        return inner.health();
      }
      const res = await inner.health(opts);
      const mode = res.ok ? 'online' : normalizeFailureMode();
      return {
        ok: Boolean(res.ok),
        provider,
        mode,
        url,
        reason: res.ok ? null : redactSecrets(res.reason || 'Backend unavailable'),
      };
    },

    getStatusSnapshot,

    async ragQuery(args = {}) {
      return runSafe(() => inner.ragQuery(args));
    },

    async ragGet(args = {}) {
      return runSafe(() => inner.ragGet(args));
    },

    async ragMultiGet(args = {}) {
      return runSafe(() => inner.ragMultiGet(args));
    },

    async ragStatus(args = {}) {
      return runSafe(() => inner.ragStatus(args));
    },

    async boardCall(action, args = {}) {
      if (!VALID_BOARD_ACTIONS.includes(action)) {
        const error = `Unsupported board action: ${String(action)}`;
        return {
          ok: false,
          degraded: false,
          stateBackend: getStatusSnapshot(),
          error,
        };
      }
      const safeArgs = REDACTED_BOARD_ACTIONS.has(action)
        ? redactObject(args || {})
        : (args || {});
      return runSafe(() => inner.boardCall(action, safeArgs));
    },

    isCircuitOpen() {
      return typeof inner.isCircuitOpen === 'function' ? inner.isCircuitOpen() : false;
    },

    resetCircuit() {
      if (typeof inner.resetCircuit === 'function') inner.resetCircuit();
    },
  };
}
