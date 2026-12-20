// lib/codex-mcp-server.mjs — Dedicated single-peer Codex-as-MCP stdio server.
// Exposes ONLY `codex_run` and `codex_review` for external callers (such as AGY or DSH).
// Strictly separated from the shared peer-neutral MCP server (`lib/mcp-server.mjs`).

import { readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { runCodex, runCodexReview } from './adapters.mjs'
import { createStateBackend } from './backends/interface.mjs'

const PKG_VERSION = (() => {
  try {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
    return typeof pkg.version === 'string' ? pkg.version : '0.1.0'
  } catch {
    return '0.1.0'
  }
})()

export const MCP_PROTOCOL_VERSION = '2024-11-05'

export const CODEX_MCP_TOOLS = Object.freeze([
  {
    name: 'codex_run',
    description: 'Invoke local Codex CLI via `codex exec --json` (or `codex exec resume`). Defaults to `sandbox: "read-only"`.',
    inputSchema: {
      type: 'object',
      required: ['prompt'],
      additionalProperties: false,
      properties: {
        prompt: { type: 'string', description: 'Task instruction for Codex.' },
        cwd: { type: 'string', description: 'Working directory for Codex.' },
        sandbox: {
          type: 'string',
          enum: ['read-only', 'workspace-write', 'danger-full-access'],
          description: 'Sandbox mode (default: read-only).',
        },
        model: { type: 'string', description: 'Optional Codex model override.' },
        resumeSessionId: { type: 'string', description: 'Optional previous Codex thread/session ID to resume.' },
        ephemeral: { type: 'boolean', description: 'Run without persisting Codex session files.' },
        transport: {
          type: 'string',
          enum: ['exec', 'app-server'],
          description: 'Execution transport (default: exec).',
        },
        attachRagQuery: { type: 'string', description: 'Optional neutral RAG query whose redacted summary prefix is prepended read-only.' },
        ragCollections: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional RAG collections filter.',
        },
        ragMaxBytes: { type: 'integer', description: 'Maximum UTF-8 bytes for injected RAG prefix (default 8192).' },
        threadId: { type: 'string', description: 'Optional shared task board thread_id for summary-only redacted note sync.' },
        timeoutMs: { type: 'integer', description: 'Timeout in milliseconds (default 180000).' },
      },
    },
  },
  {
    name: 'codex_review',
    description: 'Run `codex review` non-interactively on a repository.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        cwd: { type: 'string', description: 'Repository directory.' },
        prompt: { type: 'string', description: 'Optional review focus instructions.' },
        base: { type: 'string', description: 'Compare against base branch.' },
        commit: { type: 'string', description: 'Review a specific commit SHA.' },
        uncommitted: { type: 'boolean', description: 'Review uncommitted changes.' },
        model: { type: 'string', description: 'Optional Codex model override.' },
        threadId: { type: 'string', description: 'Optional shared task board thread_id for summary-only redacted note sync.' },
        timeoutMs: { type: 'integer', description: 'Timeout in milliseconds (default 180000).' },
      },
    },
  },
])

export function createCodexMcpToolHandler({ stateBackend, adapters } = {}) {
  const backend = stateBackend || createStateBackend()
  const codexRunner = adapters?.runCodex || runCodex
  const codexReviewer = adapters?.runCodexReview || runCodexReview

  return async function handleCodexToolCall(name, args = {}) {
    switch (name) {
      case 'codex_run':
        return await codexRunner({
          ...args,
          sandbox: args.sandbox || 'read-only',
          stateBackend: backend,
        })
      case 'codex_review':
        return await codexReviewer({
          ...args,
          stateBackend: backend,
        })
      default:
        throw new Error(`Unknown tool: ${name}`)
    }
  }
}

export function startCodexMcpStdioServer({
  stateBackend,
  adapters,
  input = process.stdin,
  output = process.stdout,
} = {}) {
  const handleTool = createCodexMcpToolHandler({ stateBackend, adapters })
  const write = (payload) => {
    output.write(`${JSON.stringify(payload)}\n`)
  }

  const rl = createInterface({ input, crlfDelay: Infinity })
  rl.on('line', async (line) => {
    const trimmed = line.trim()
    if (!trimmed) return
    let req
    try {
      req = JSON.parse(trimmed)
    } catch {
      write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })
      return
    }
    const { id, method, params = {} } = req
    if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
      return
    }
    try {
      if (method === 'initialize') {
        write({
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: MCP_PROTOCOL_VERSION,
            capabilities: { tools: {} },
            serverInfo: { name: 'dsh-a2a-bridge-codex', version: PKG_VERSION },
          },
        })
        return
      }
      if (method === 'ping') {
        write({ jsonrpc: '2.0', id, result: {} })
        return
      }
      if (method === 'tools/list') {
        write({ jsonrpc: '2.0', id, result: { tools: CODEX_MCP_TOOLS } })
        return
      }
      if (method === 'tools/call') {
        const data = await handleTool(params.name, params.arguments || {})
        write({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
            isError: data?.ok === false,
          },
        })
        return
      }
      if (id !== undefined) {
        write({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } })
      }
    } catch (err) {
      if (id !== undefined) {
        write({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: err.message || String(err) }],
            isError: true,
          },
        })
      }
    }
  })

  return rl
}
