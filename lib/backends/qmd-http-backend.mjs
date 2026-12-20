/**
 * Preferred optional QMD Streamable HTTP MCP backend adapter.
 * Connects directly to `http://127.0.0.1:8182/mcp` by default with zero
 * PostgreSQL credentials and maps neutral RAG/board operations to QMD tools.
 */

import { McpHttpBackend } from './mcp-http-backend.mjs';

export const DEFAULT_QMD_HTTP_URL = 'http://127.0.0.1:8182/mcp';

export const QMD_TOOL_MAP = Object.freeze({
  ragQuery: 'query',
  ragGet: 'get',
  ragMultiGet: 'multi_get',
  ragStatus: 'status',
  board: Object.freeze({
    catalog: 'task_catalog',
    list: 'task_board',
    resume: 'task_resume',
    note: 'task_note',
    claim: 'task_claim',
    release: 'task_release',
    handoff: 'task_handoff',
  }),
});

export class QmdHttpBackend extends McpHttpBackend {
  /**
   * @param {object} [options]
   * @param {string} [options.url='http://127.0.0.1:8182/mcp']
   * @param {string | null} [options.token=null]
   * @param {number} [options.timeoutMs=2500]
   * @param {number} [options.ragTimeoutMs=5000]
   * @param {number} [options.circuitCooldownMs=30000]
   * @param {typeof globalThis.fetch} [options.fetchImpl]
   */
  constructor(options = {}) {
    super({
      ...options,
      provider: options.provider || 'qmd-http',
      url: options.url || DEFAULT_QMD_HTTP_URL,
      toolMap: options.toolMap || QMD_TOOL_MAP,
    });
  }
}
