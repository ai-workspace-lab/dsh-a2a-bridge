/**
 * Generic zero-dependency Streamable HTTP MCP backend client.
 * Supports JSON-RPC 2.0 `initialize`, `Mcp-Session-Id` caching,
 * `application/json` & `text/event-stream` (SSE) responses, `tools/list`,
 * `tools/call`, short timeouts, and a cooldown circuit breaker.
 */

import { redactSecrets } from '../security.mjs';

export const DEFAULT_PROTOCOL_VERSION = '2024-11-05';
export const DEFAULT_TIMEOUT_MS = 2500;
export const DEFAULT_RAG_TIMEOUT_MS = 5000;
export const DEFAULT_CIRCUIT_COOLDOWN_MS = 30000;

export const NEUTRAL_TOOL_MAP = Object.freeze({
  ragQuery: 'rag_query',
  ragGet: 'rag_get',
  ragMultiGet: 'rag_multi_get',
  ragStatus: 'rag_status',
  board: Object.freeze({
    catalog: 'board_catalog',
    list: 'board_list',
    resume: 'board_resume',
    note: 'board_note',
    claim: 'board_claim',
    release: 'board_release',
    handoff: 'board_handoff',
  }),
});

/**
 * Extracts a concise, secret-redacted diagnostic reason from any Error.
 *
 * @param {unknown} err
 * @returns {string}
 */
function formatErrorReason(err) {
  if (!err) return 'Unknown backend error';
  if (typeof err === 'string') return redactSecrets(err);

  const cause = err.cause;
  if (cause && typeof cause === 'object') {
    const causeMsg = cause.message || cause.code;
    if (causeMsg) return redactSecrets(String(causeMsg));
  }
  if (err.name === 'AbortError' || err.name === 'TimeoutError') {
    return redactSecrets(err.message || 'Request timed out');
  }
  return redactSecrets(err.message || String(err));
}

/**
 * Parses an SSE (`text/event-stream`) payload into JSON-RPC objects and picks
 * the response matching `expectedId` (or the last JSON-RPC response payload).
 *
 * @param {string} bodyText
 * @param {number | string} expectedId
 * @returns {any}
 */
function parseSseJsonRpc(bodyText, expectedId) {
  const normalized = bodyText.replace(/\r\n/g, '\n');
  const blocks = normalized.split('\n\n');
  const messages = [];

  for (const block of blocks) {
    if (!block.trim()) continue;
    const dataLines = [];
    for (const line of block.split('\n')) {
      if (line.startsWith('data:')) {
        let value = line.slice(5);
        if (value.startsWith(' ')) value = value.slice(1);
        dataLines.push(value);
      }
    }
    if (dataLines.length === 0) continue;
    const raw = dataLines.join('\n').trim();
    if (!raw || raw === '[DONE]') continue;
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        messages.push(...parsed);
      } else {
        messages.push(parsed);
      }
    } catch {
      // Ignore non-JSON SSE keepalive or comment payloads
    }
  }

  if (messages.length === 0) {
    throw new Error('Empty or unparseable SSE response from MCP backend');
  }

  const exact = messages.find(
    (m) => m && typeof m === 'object' && m.id === expectedId && ('result' in m || 'error' in m),
  );
  if (exact) return exact;

  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (m && typeof m === 'object' && ('result' in m || 'error' in m)) {
      return m;
    }
  }

  return messages[messages.length - 1];
}

/**
 * Extracts readable text and structured data from a standard MCP `tools/call` result.
 *
 * @param {any} rawResult
 * @returns {{ text: string, content: any[], structuredContent: any, data: any, isError: boolean }}
 */
function normalizeToolResult(rawResult) {
  const content = Array.isArray(rawResult?.content) ? rawResult.content : [];
  const textParts = [];
  for (const item of content) {
    if (item && typeof item === 'object' && typeof item.text === 'string') {
      textParts.push(item.text);
    } else if (typeof item === 'string') {
      textParts.push(item);
    }
  }
  const text = textParts.join('\n');
  const structuredContent =
    rawResult && typeof rawResult === 'object' && 'structuredContent' in rawResult
      ? rawResult.structuredContent
      : undefined;

  let data = structuredContent;
  if (data === undefined && text.trim()) {
    const trimmed = text.trim();
    if (
      (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
      (trimmed.startsWith('[') && trimmed.endsWith(']'))
    ) {
      try {
        data = JSON.parse(trimmed);
      } catch {
        data = trimmed;
      }
    } else {
      data = trimmed;
    }
  }
  if (data === undefined) {
    data = rawResult ?? null;
  }

  return {
    text,
    content,
    structuredContent,
    data,
    isError: Boolean(rawResult?.isError),
  };
}

function cleanArgs(args) {
  if (!args || typeof args !== 'object') return {};
  const cleaned = {};
  for (const [key, value] of Object.entries(args)) {
    if (value !== undefined) {
      cleaned[key] = value;
    }
  }
  return cleaned;
}

export class McpHttpBackend {
  #token = null;
  #nextId = 1;
  #initPromise = null;

  /**
   * @param {object} [options]
   * @param {string} [options.url]
   * @param {string} [options.provider='mcp-http']
   * @param {string | null} [options.token=null]
   * @param {number} [options.timeoutMs=2500]
   * @param {number} [options.ragTimeoutMs=5000]
   * @param {number} [options.circuitCooldownMs=30000]
   * @param {string} [options.protocolVersion='2024-11-05']
   * @param {{ name: string, version: string }} [options.clientInfo]
   * @param {typeof globalThis.fetch} [options.fetchImpl]
   * @param {typeof NEUTRAL_TOOL_MAP} [options.toolMap]
   */
  constructor(options = {}) {
    this.provider = options.provider || 'mcp-http';
    this.url = options.url || 'http://127.0.0.1:8182/mcp';
    this.#token = typeof options.token === 'string' && options.token.trim() ? options.token.trim() : null;
    this.timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_TIMEOUT_MS;
    this.ragTimeoutMs = Number.isFinite(options.ragTimeoutMs) && options.ragTimeoutMs > 0
      ? options.ragTimeoutMs
      : DEFAULT_RAG_TIMEOUT_MS;
    this.circuitCooldownMs = Number.isFinite(options.circuitCooldownMs) && options.circuitCooldownMs >= 0
      ? options.circuitCooldownMs
      : DEFAULT_CIRCUIT_COOLDOWN_MS;
    this.protocolVersion = options.protocolVersion || DEFAULT_PROTOCOL_VERSION;
    this.clientInfo = options.clientInfo || {
      name: '@ai-workspace-lab/dsh-a2a-bridge',
      version: '0.1.0',
    };
    this.fetchImpl = options.fetchImpl || globalThis.fetch;
    this.toolMap = options.toolMap || NEUTRAL_TOOL_MAP;

    this.sessionId = null;
    this.initialized = false;
    this.circuitOpenUntil = 0;
    this.lastError = null;
    this.lastOkAt = null;
    this.lastFailureAt = null;
    this.consecutiveFailures = 0;
  }

  isCircuitOpen(now = Date.now()) {
    return this.circuitOpenUntil > now;
  }

  resetCircuit() {
    this.circuitOpenUntil = 0;
    this.consecutiveFailures = 0;
    this.lastError = null;
  }

  #recordSuccess() {
    this.circuitOpenUntil = 0;
    this.consecutiveFailures = 0;
    this.lastError = null;
    this.lastOkAt = Date.now();
  }

  #recordFailure(reason, { resetSession = true } = {}) {
    const cleanReason = redactSecrets(String(reason || 'Backend request failed'));
    this.lastError = cleanReason;
    this.lastFailureAt = Date.now();
    this.consecutiveFailures += 1;
    if (this.circuitCooldownMs > 0) {
      this.circuitOpenUntil = this.lastFailureAt + this.circuitCooldownMs;
    }
    if (resetSession) {
      this.sessionId = null;
      this.initialized = false;
    }
    return cleanReason;
  }

  #assertCircuitClosed() {
    const now = Date.now();
    if (this.circuitOpenUntil > now) {
      const remainingMs = this.circuitOpenUntil - now;
      const err = new Error(
        `Backend circuit open (${remainingMs}ms remaining): ${this.lastError || 'recent failure'}`,
      );
      err.code = 'CIRCUIT_OPEN';
      err.circuitOpen = true;
      throw err;
    }
  }

  /**
   * Sends a single JSON-RPC 2.0 POST request to the Streamable HTTP MCP endpoint.
   *
   * @param {string} method
   * @param {Record<string, any>} [params]
   * @param {{ timeoutMs?: number, includeSession?: boolean }} [opts]
   * @returns {Promise<any>}
   */
  async #rpcRequest(method, params = {}, opts = {}) {
    this.#assertCircuitClosed();

    const timeoutMs = opts.timeoutMs ?? this.timeoutMs;
    const id = this.#nextId++;
    const payload = {
      jsonrpc: '2.0',
      id,
      method,
      params,
    };

    const headers = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    };
    if (opts.includeSession !== false && this.sessionId) {
      headers['mcp-session-id'] = this.sessionId;
    }
    if (this.#token) {
      headers.authorization = `Bearer ${this.#token}`;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort(new Error(`MCP HTTP request timed out after ${timeoutMs}ms (${method})`));
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();

    let response;
    try {
      response = await this.fetchImpl(this.url, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
    } catch (err) {
      const reason = this.#recordFailure(formatErrorReason(err), { resetSession: true });
      const wrapped = new Error(reason);
      wrapped.code = err?.cause?.code || err?.code || 'BACKEND_UNREACHABLE';
      wrapped.transportError = true;
      throw wrapped;
    } finally {
      clearTimeout(timer);
    }

    const nextSessionId = response.headers?.get?.('mcp-session-id');
    if (nextSessionId) {
      this.sessionId = nextSessionId;
    }

    const contentType = (response.headers?.get?.('content-type') || '').toLowerCase();
    const bodyText = await response.text();

    if (!response.ok) {
      const snippet = redactSecrets(bodyText.slice(0, 300).trim());
      const msg = `HTTP ${response.status} from MCP backend${snippet ? `: ${snippet}` : ''}`;
      const isSessionStale =
        opts.includeSession !== false &&
        Boolean(this.sessionId) &&
        (response.status === 404 || response.status === 400);
      if (isSessionStale) {
        const staleErr = new Error(msg);
        staleErr.sessionStale = true;
        staleErr.status = response.status;
        throw staleErr;
      }
      const reason = this.#recordFailure(msg, { resetSession: response.status >= 500 || response.status === 401 });
      const httpErr = new Error(reason);
      httpErr.status = response.status;
      httpErr.transportError = true;
      throw httpErr;
    }

    let message;
    try {
      if (contentType.includes('text/event-stream')) {
        message = parseSseJsonRpc(bodyText, id);
      } else {
        const parsed = bodyText.trim() ? JSON.parse(bodyText) : {};
        message = Array.isArray(parsed)
          ? parsed.find((m) => m && m.id === id) || parsed[parsed.length - 1]
          : parsed;
      }
    } catch (parseErr) {
      const reason = this.#recordFailure(`Invalid MCP response: ${formatErrorReason(parseErr)}`, {
        resetSession: true,
      });
      const err = new Error(reason);
      err.transportError = true;
      throw err;
    }

    if (message && typeof message === 'object' && message.error) {
      this.#recordSuccess();
      const rpcErr = new Error(
        redactSecrets(message.error.message || `MCP JSON-RPC error (${message.error.code ?? 'unknown'})`),
      );
      rpcErr.rpcCode = message.error.code;
      rpcErr.rpcError = message.error;
      throw rpcErr;
    }

    this.#recordSuccess();
    return message && typeof message === 'object' && 'result' in message ? message.result : message;
  }

  /**
   * Ensures an MCP session is initialized, caching `Mcp-Session-Id` if provided.
   *
   * @param {{ timeoutMs?: number, force?: boolean }} [opts]
   * @returns {Promise<any>}
   */
  async initialize(opts = {}) {
    if (this.initialized && !opts.force) {
      return { sessionId: this.sessionId };
    }
    if (this.#initPromise && !opts.force) {
      return this.#initPromise;
    }

    this.#initPromise = (async () => {
      const result = await this.#rpcRequest(
        'initialize',
        {
          protocolVersion: this.protocolVersion,
          capabilities: {},
          clientInfo: this.clientInfo,
        },
        {
          timeoutMs: opts.timeoutMs ?? this.timeoutMs,
          includeSession: false,
        },
      );
      this.initialized = true;
      return result;
    })();

    try {
      return await this.#initPromise;
    } finally {
      this.#initPromise = null;
    }
  }

  /**
   * Lists available tools from the remote Streamable HTTP MCP backend.
   *
   * @param {{ timeoutMs?: number }} [opts]
   * @returns {Promise<any>}
   */
  async listTools(opts = {}) {
    const timeoutMs = opts.timeoutMs ?? this.timeoutMs;
    await this.initialize({ timeoutMs });
    try {
      return await this.#rpcRequest('tools/list', {}, { timeoutMs });
    } catch (err) {
      if (err?.sessionStale) {
        this.sessionId = null;
        this.initialized = false;
        await this.initialize({ timeoutMs, force: true });
        return this.#rpcRequest('tools/list', {}, { timeoutMs });
      }
      throw err;
    }
  }

  /**
   * Calls an MCP tool via `tools/call`, auto-initializing and retrying once on stale session.
   *
   * @param {string} name
   * @param {Record<string, any>} [args]
   * @param {{ timeoutMs?: number }} [opts]
   * @returns {Promise<any>}
   */
  async callTool(name, args = {}, opts = {}) {
    const timeoutMs = opts.timeoutMs ?? this.timeoutMs;
    await this.initialize({ timeoutMs });

    let rawResult;
    try {
      rawResult = await this.#rpcRequest(
        'tools/call',
        { name, arguments: cleanArgs(args) },
        { timeoutMs },
      );
    } catch (err) {
      if (err?.sessionStale) {
        this.sessionId = null;
        this.initialized = false;
        await this.initialize({ timeoutMs, force: true });
        rawResult = await this.#rpcRequest(
          'tools/call',
          { name, arguments: cleanArgs(args) },
          { timeoutMs },
        );
      } else {
        throw err;
      }
    }

    const normalized = normalizeToolResult(rawResult);
    return {
      ok: !normalized.isError,
      degraded: false,
      provider: this.provider,
      tool: name,
      data: normalized.data,
      text: normalized.text,
      content: normalized.content,
      structuredContent: normalized.structuredContent,
      raw: rawResult,
      ...(normalized.isError
        ? { error: redactSecrets(normalized.text || `Tool ${name} returned an error`) }
        : {}),
      stateBackend: this.getStatusSnapshot(),
    };
  }

  /**
   * Synchronous snapshot of last known backend status.
   *
   * @returns {{ provider: string, mode: string, url: string, reason: string | null }}
   */
  getStatusSnapshot() {
    if (this.isCircuitOpen() || (this.lastFailureAt && (!this.lastOkAt || this.lastFailureAt > this.lastOkAt))) {
      return {
        provider: this.provider,
        mode: 'degraded',
        url: this.url,
        reason: this.lastError,
      };
    }
    if (this.lastOkAt) {
      return {
        provider: this.provider,
        mode: 'online',
        url: this.url,
        reason: null,
      };
    }
    return {
      provider: this.provider,
      mode: 'unprobed',
      url: this.url,
      reason: null,
    };
  }

  /**
   * Probes backend availability with a short timeout. Never throws.
   *
   * @param {{ timeoutMs?: number }} [opts]
   * @returns {Promise<{ ok: boolean, provider: string, mode: 'online' | 'degraded', url: string, reason: string | null }>}
   */
  async health(opts = {}) {
    try {
      await this.initialize({ timeoutMs: opts.timeoutMs ?? this.timeoutMs, force: !this.initialized });
      return {
        ok: true,
        provider: this.provider,
        mode: 'online',
        url: this.url,
        reason: null,
      };
    } catch (err) {
      const reason = formatErrorReason(err);
      return {
        ok: false,
        provider: this.provider,
        mode: 'degraded',
        url: this.url,
        reason,
      };
    }
  }

  async ragQuery(args = {}) {
    return this.callTool(this.toolMap.ragQuery, args, { timeoutMs: this.ragTimeoutMs });
  }

  async ragGet(args = {}) {
    return this.callTool(this.toolMap.ragGet, args, { timeoutMs: this.ragTimeoutMs });
  }

  async ragMultiGet(args = {}) {
    return this.callTool(this.toolMap.ragMultiGet, args, { timeoutMs: this.ragTimeoutMs });
  }

  async ragStatus(args = {}) {
    return this.callTool(this.toolMap.ragStatus, args, { timeoutMs: this.timeoutMs });
  }

  async boardCall(action, args = {}) {
    const toolName = this.toolMap.board?.[action];
    if (!toolName) {
      throw new Error(`Unsupported board action: ${String(action)}`);
    }
    return this.callTool(toolName, args, { timeoutMs: this.timeoutMs });
  }
}
