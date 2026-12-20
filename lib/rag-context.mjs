/**
 * Backend-neutral RAG context builder for `@ai-workspace-lab/dsh-a2a-bridge`.
 * Queries any `StateAndRagBackend`, formats a read-only context block,
 * redacts secrets, and safely truncates to a UTF-8 byte ceiling.
 */

import { redactSecrets } from './security.mjs';

export const DEFAULT_RAG_MAX_BYTES = 8192;

/**
 * Normalizes a collections parameter into an array of non-empty strings.
 *
 * @param {unknown} collections
 * @returns {string[]}
 */
function normalizeCollections(collections) {
  if (!collections) return [];
  if (typeof collections === 'string') {
    return collections
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  }
  if (Array.isArray(collections)) {
    return collections
      .map((item) => (typeof item === 'string' ? item.trim() : ''))
      .filter(Boolean);
  }
  return [];
}

/**
 * Truncates `text` to at most `maxBytes` UTF-8 bytes without ever splitting
 * a multi-byte Unicode codepoint or surrogate pair.
 *
 * @param {string} text
 * @param {number} maxBytes
 * @returns {{ text: string, bytes: number, truncated: boolean }}
 */
export function truncateUtf8Bytes(text, maxBytes) {
  if (typeof text !== 'string' || !text || !Number.isFinite(maxBytes) || maxBytes <= 0) {
    return { text: '', bytes: 0, truncated: Boolean(text) };
  }

  const limit = Math.floor(maxBytes);
  const fullBytes = Buffer.byteLength(text, 'utf8');
  if (fullBytes <= limit) {
    return { text, bytes: fullBytes, truncated: false };
  }

  let acc = '';
  let used = 0;
  for (const ch of text) {
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (used + chBytes > limit) break;
    acc += ch;
    used += chBytes;
  }

  return { text: acc, bytes: used, truncated: true };
}

/**
 * Extracts readable snippet text from heterogeneous RAG query results.
 *
 * @param {any} result
 * @returns {string}
 */
function formatRagResultBody(result) {
  if (!result) return '';

  const data = result.structuredContent ?? result.data;
  const items = Array.isArray(data)
    ? data
    : Array.isArray(data?.results)
      ? data.results
      : Array.isArray(data?.documents)
        ? data.documents
        : Array.isArray(data?.hits)
          ? data.hits
          : null;

  if (items && items.length > 0) {
    const formatted = items
      .map((item, idx) => {
        if (typeof item === 'string') return `[${idx + 1}] ${item}`;
        if (!item || typeof item !== 'object') return '';
        const title = item.title || item.path || item.file || item.uri || item.id || `Document ${idx + 1}`;
        const metaParts = [];
        if (item.collection) metaParts.push(`collection: ${item.collection}`);
        if (item.path && item.path !== title) metaParts.push(`path: ${item.path}`);
        if (item.score !== undefined) metaParts.push(`score: ${item.score}`);
        const meta = metaParts.length > 0 ? ` (${metaParts.join(', ')})` : '';
        const body = item.snippet || item.text || item.content || item.summary || '';
        return `[${idx + 1}] ${title}${meta}${body ? `\n${String(body).trim()}` : ''}`;
      })
      .filter(Boolean);
    if (formatted.length > 0) return formatted.join('\n\n');
  }

  if (typeof result.text === 'string' && result.text.trim()) {
    return result.text.trim();
  }

  if (typeof data === 'string' && data.trim()) {
    return data.trim();
  }

  if (data && typeof data === 'object') {
    const json = JSON.stringify(data, null, 2);
    if (json && json !== '{}' && json !== '[]') return json;
  }

  return '';
}

/**
 * Queries the configured `StateAndRagBackend`, formats a read-only background
 * prompt prefix, redacts secrets, and safely truncates to `maxBytes` UTF-8 bytes.
 * Never throws; returns `prefix: ''` and `attached: false` when offline/degraded.
 *
 * @param {object} params
 * @param {any} params.backend
 * @param {string} params.query
 * @param {string[] | string} [params.collections]
 * @param {number} [params.maxBytes=8192]
 * @param {number} [params.limit]
 * @returns {Promise<{ prefix: string, ragContext: { attached: boolean, bytes: number, truncated: boolean, collections: string[], error?: string }, stateBackend: any }>}
 */
export async function buildRagPromptPrefix({
  backend,
  query,
  collections,
  maxBytes = DEFAULT_RAG_MAX_BYTES,
  limit,
} = {}) {
  const normalizedCollections = normalizeCollections(collections);
  const safeMaxBytes =
    Number.isFinite(Number(maxBytes)) && Number(maxBytes) > 0
      ? Math.floor(Number(maxBytes))
      : DEFAULT_RAG_MAX_BYTES;

  const fallbackState = backend?.getStatusSnapshot
    ? backend.getStatusSnapshot()
    : {
        provider: 'local',
        mode: 'disabled',
        url: null,
        reason: 'No state backend configured',
      };

  if (!backend || typeof backend.ragQuery !== 'function') {
    return {
      prefix: '',
      ragContext: {
        attached: false,
        bytes: 0,
        truncated: false,
        collections: normalizedCollections,
        error: 'State backend does not support ragQuery',
      },
      stateBackend: fallbackState,
    };
  }

  const trimmedQuery = typeof query === 'string' ? query.trim() : '';
  if (!trimmedQuery) {
    return {
      prefix: '',
      ragContext: {
        attached: false,
        bytes: 0,
        truncated: false,
        collections: normalizedCollections,
      },
      stateBackend: fallbackState,
    };
  }

  const queryArgs = { query: trimmedQuery };
  if (normalizedCollections.length > 0) {
    queryArgs.collections = normalizedCollections;
  }
  if (Number.isFinite(limit) && limit > 0) {
    queryArgs.limit = Math.floor(limit);
  }

  let result;
  try {
    result = await backend.ragQuery(queryArgs);
  } catch (err) {
    const error = redactSecrets(err?.message || 'RAG query failed');
    return {
      prefix: '',
      ragContext: {
        attached: false,
        bytes: 0,
        truncated: false,
        collections: normalizedCollections,
        error,
      },
      stateBackend: backend.getStatusSnapshot ? backend.getStatusSnapshot() : fallbackState,
    };
  }

  const stateBackend =
    result?.stateBackend ||
    (backend.getStatusSnapshot ? backend.getStatusSnapshot() : fallbackState);

  if (!result || result.ok === false) {
    const error = redactSecrets(result?.error || stateBackend?.reason || 'RAG backend unavailable');
    return {
      prefix: '',
      ragContext: {
        attached: false,
        bytes: 0,
        truncated: false,
        collections: normalizedCollections,
        error,
      },
      stateBackend,
    };
  }

  const rawBody = formatRagResultBody(result);
  if (!rawBody) {
    return {
      prefix: '',
      ragContext: {
        attached: false,
        bytes: 0,
        truncated: false,
        collections: normalizedCollections,
      },
      stateBackend,
    };
  }

  const redactedQuery = redactSecrets(trimmedQuery);
  const redactedBody = redactSecrets(rawBody);
  const collectionsLabel =
    normalizedCollections.length > 0 ? normalizedCollections.join(', ') : 'default';

  const header = `[Read-Only RAG Context]\nQuery: ${redactedQuery}\nCollections: ${collectionsLabel}\n---\n`;
  const footer = '\n---\n[End Read-Only RAG Context]\n\n';
  const truncMarker = '\n...[truncated]';

  const fullBlock = `${header}${redactedBody}${footer}`;
  const fullBytes = Buffer.byteLength(fullBlock, 'utf8');

  let prefix;
  let bytes;
  let truncated = false;

  if (fullBytes <= safeMaxBytes) {
    prefix = fullBlock;
    bytes = fullBytes;
  } else {
    truncated = true;
    const overhead = Buffer.byteLength(header + truncMarker + footer, 'utf8');
    if (safeMaxBytes > overhead) {
      const bodyBudget = safeMaxBytes - overhead;
      const slicedBody = truncateUtf8Bytes(redactedBody, bodyBudget);
      prefix = `${header}${slicedBody.text}${truncMarker}${footer}`;
      bytes = Buffer.byteLength(prefix, 'utf8');
    } else {
      const sliced = truncateUtf8Bytes(fullBlock, safeMaxBytes);
      prefix = sliced.text;
      bytes = sliced.bytes;
    }
  }

  return {
    prefix,
    ragContext: {
      attached: bytes > 0,
      bytes,
      truncated,
      collections: normalizedCollections,
    },
    stateBackend,
  };
}
