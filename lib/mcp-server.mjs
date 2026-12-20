// lib/mcp-server.mjs — Shared peer-neutral stdio MCP Server (JSON-RPC 2.0).
// Exposes core A2A interconnect tools (`a2a_*`) plus optional neutral RAG (`rag_*`)
// and Task Board (`board_*`) tools via the pluggable StateAndRagBackend interface.
// Does NOT expose Codex-as-MCP tools (`codex_run`, `codex_review`) by default;
// use the dedicated `dsh-a2a-bridge codex-mcp` entrypoint for Codex-as-MCP.
// Strictly writes only JSON-RPC lines to stdout; diagnostics go to stderr.

import { readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { A2ATaskManager, buildAgentCard } from './a2a-server.mjs'
import {
  extractTaskText,
  fetchRemoteAgentCard,
  getPeersStatus,
  runCodex,
  runCodexReview,
} from './adapters.mjs'
import { createStateBackend } from './backends/interface.mjs'
import { CODEX_MCP_TOOLS } from './codex-mcp-server.mjs'
import { redactSecrets } from './security.mjs'

const PKG_VERSION = (() => {
  try {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
    return typeof pkg.version === 'string' ? pkg.version : '0.1.0'
  } catch {
    return '0.1.0'
  }
})()

export const MCP_PROTOCOL_VERSION = '2024-11-05'

const A2A_CORE_TOOLS = Object.freeze([
  {
    name: 'a2a_peers',
    description: 'Check availability of Codex CLI, AGY CLI, DSH CLI/A2A URL, pluggable stateBackend (default QMD HTTP :8182/mcp), optional QMD PG TCP probe (:15432), and remote A2A peers.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'a2a_agent_card',
    description: 'Return this local bridge A2A Agent Card, or fetch a remote peer card from `/.well-known/agent.json`.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        url: { type: 'string', description: 'Optional remote A2A base URL.' },
      },
    },
  },
  {
    name: 'a2a_send',
    description: 'Send an A2A task/message (`message/send`) to `codex`, `agy`, `dsh`, or a remote A2A peer URL, with optional neutral RAG prefix injection and board note sync.',
    inputSchema: {
      type: 'object',
      required: ['prompt'],
      additionalProperties: false,
      properties: {
        target: {
          type: 'string',
          enum: ['codex', 'agy', 'dsh'],
          description: 'Local target agent (default: codex).',
        },
        remoteUrl: { type: 'string', description: 'Optional remote A2A HTTP endpoint URL.' },
        prompt: { type: 'string', description: 'Message text to send.' },
        cwd: { type: 'string', description: 'Workspace directory.' },
        contextId: { type: 'string', description: 'Optional context/session ID to continue.' },
        sandbox: {
          type: 'string',
          enum: ['read-only', 'workspace-write', 'danger-full-access'],
          description: 'Sandbox when target=codex (default: read-only).',
        },
        model: { type: 'string', description: 'Optional model override.' },
        mode: {
          type: 'string',
          enum: ['plan', 'accept-edits', 'auto'],
          description: 'Optional AGY mode override (default: plan).',
        },
        wait: { type: 'boolean', description: 'Wait for task completion (default: true). Set false to run in background.' },
        attachRagQuery: { type: 'string', description: 'Optional neutral RAG query whose redacted summary prefix is prepended read-only.' },
        ragCollections: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional RAG collections filter.',
        },
        ragMaxBytes: { type: 'integer', description: 'Maximum UTF-8 bytes for injected RAG prefix (default 8192).' },
        threadId: { type: 'string', description: 'Optional shared task board thread_id for automatic summary-only redacted note sync.' },
        timeoutMs: { type: 'integer', description: 'Timeout in milliseconds (default 180000).' },
      },
    },
  },
  {
    name: 'a2a_task_get',
    description: 'Retrieve a persisted A2A task by ID.',
    inputSchema: {
      type: 'object',
      required: ['taskId'],
      additionalProperties: false,
      properties: {
        taskId: { type: 'string' },
      },
    },
  },
  {
    name: 'a2a_task_list',
    description: 'List recent A2A tasks tracked by this bridge.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        peer: { type: 'string', description: 'Optional target filter (codex, agy, dsh).' },
        limit: { type: 'integer', description: 'Maximum tasks to return (default 20).' },
      },
    },
  },
  {
    name: 'a2a_task_cancel',
    description: 'Cancel an in-flight A2A task by ID (SIGTERM -> 3s -> SIGKILL).',
    inputSchema: {
      type: 'object',
      required: ['taskId'],
      additionalProperties: false,
      properties: {
        taskId: { type: 'string' },
      },
    },
  },
])

const BACKEND_RAG_TOOLS = Object.freeze([
  {
    name: 'rag_query',
    description: 'Query the configured neutral RAG backend (maps to `query` on QMD HTTP).',
    inputSchema: {
      type: 'object',
      additionalProperties: true,
      properties: {
        query: { type: 'string', description: 'Search query text.' },
        collections: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional collections to search.',
        },
        limit: { type: 'integer', description: 'Maximum results to return.' },
      },
    },
  },
  {
    name: 'rag_get',
    description: 'Fetch a single document from the configured neutral RAG backend (maps to `get` on QMD HTTP).',
    inputSchema: {
      type: 'object',
      additionalProperties: true,
      properties: {
        file: { type: 'string', description: 'Document path or docid.' },
        path: { type: 'string', description: 'Alias for document path.' },
      },
    },
  },
  {
    name: 'rag_multi_get',
    description: 'Fetch multiple documents from the configured neutral RAG backend (maps to `multi_get` on QMD HTTP).',
    inputSchema: {
      type: 'object',
      additionalProperties: true,
      properties: {
        pattern: { type: 'string', description: 'Glob pattern or comma-separated document list.' },
        files: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional list of document paths.',
        },
      },
    },
  },
  {
    name: 'rag_status',
    description: 'Inspect index, collections, and health of the configured neutral RAG backend (maps to `status` on QMD HTTP).',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
])

const BACKEND_BOARD_TOOLS = Object.freeze([
  {
    name: 'board_catalog',
    description: 'List shared projects, pinned tasks, active leases, and recent threads from the neutral task board.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: true },
  },
  {
    name: 'board_list',
    description: 'List active and queued tasks on the neutral shared task board.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: true },
  },
  {
    name: 'board_resume',
    description: 'Fetch a merged task briefing by cwd or thread_id from the neutral shared task board.',
    inputSchema: {
      type: 'object',
      additionalProperties: true,
      properties: {
        cwd: { type: 'string', description: 'Workspace directory to match.' },
        thread_id: { type: 'string', description: 'Thread identifier to resume.' },
      },
    },
  },
  {
    name: 'board_note',
    description: 'Record a redacted summary decision, verification note, or finding on the neutral shared task board.',
    inputSchema: {
      type: 'object',
      additionalProperties: true,
      properties: {
        thread_id: { type: 'string', description: 'Target thread identifier.' },
        content: { type: 'string', description: 'Concise note content (secrets are redacted automatically).' },
      },
    },
  },
  {
    name: 'board_claim',
    description: 'Claim a file or resource lease on the neutral shared task board to avoid multi-agent conflicts.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: true },
  },
  {
    name: 'board_release',
    description: 'Release a previously claimed file or resource lease on the neutral shared task board.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: true },
  },
  {
    name: 'board_handoff',
    description: 'Write a structured handoff (`next_action`) to the neutral task board and sync matching local A2A task metadata when `taskId` is provided.',
    inputSchema: {
      type: 'object',
      additionalProperties: true,
      properties: {
        taskId: { type: 'string', description: 'Optional local A2A task ID whose metadata will be updated with handoff info.' },
        thread_id: { type: 'string', description: 'Target thread identifier.' },
        next_action: { type: 'string', description: 'Next concrete action for the receiving agent.' },
        summary: { type: 'string', description: 'Concise handoff summary.' },
      },
    },
  },
])

function resolveExposeBackendTools(override) {
  if (typeof override === 'boolean') return override
  const raw = process.env.A2A_EXPOSE_BACKEND_TOOLS?.trim() || process.env.A2A_EXPOSE_QMD_TOOLS?.trim() || '1'
  return raw !== '0'
}

function resolveEnableCodexTools(override) {
  if (typeof override === 'boolean') return override
  return String(process.env.A2A_ENABLE_CODEX_TOOLS || '').trim() === '1'
}

export function getNeutralMcpTools({ exposeBackendTools, enableCodexTools } = {}) {
  const tools = [...A2A_CORE_TOOLS]
  if (resolveExposeBackendTools(exposeBackendTools)) {
    tools.push(...BACKEND_RAG_TOOLS, ...BACKEND_BOARD_TOOLS)
  }
  if (resolveEnableCodexTools(enableCodexTools)) {
    tools.push(...CODEX_MCP_TOOLS)
  }
  return Object.freeze(tools)
}

export function createMcpToolHandler({
  taskManager,
  stateBackend,
  adapters,
  exposeBackendTools,
  enableCodexTools,
} = {}) {
  const backend = stateBackend || taskManager?.stateBackend || createStateBackend()
  const manager = taskManager || new A2ATaskManager({ stateBackend: backend, adapters })
  const backendToolsEnabled = resolveExposeBackendTools(exposeBackendTools)
  const codexToolsEnabled = resolveEnableCodexTools(enableCodexTools)

  const peerStatusFn = adapters?.getPeersStatus || getPeersStatus
  const cardFetchFn = adapters?.fetchRemoteAgentCard || fetchRemoteAgentCard
  const codexRunner = adapters?.runCodex || runCodex
  const codexReviewer = adapters?.runCodexReview || runCodexReview

  const requireBackendTools = (toolName) => {
    if (!backendToolsEnabled) {
      throw new Error(`Tool "${toolName}" is disabled because A2A_EXPOSE_BACKEND_TOOLS=0`)
    }
  }

  return async function handleToolCall(name, args = {}) {
    switch (name) {
      case 'a2a_peers':
        return await peerStatusFn({ stateBackend: backend })
      case 'a2a_agent_card':
        return args.url
          ? await cardFetchFn(args.url)
          : buildAgentCard({
              host: process.env.A2A_DEFAULT_HOST || '127.0.0.1',
              port: Number(process.env.A2A_DEFAULT_PORT || 41410),
              version: PKG_VERSION,
            })
      case 'a2a_send': {
        const task = await manager.createAndDispatch({
          target: args.target || 'codex',
          remoteUrl: args.remoteUrl,
          prompt: args.prompt,
          cwd: args.cwd,
          contextId: args.contextId,
          sandbox: args.sandbox || 'read-only',
          model: args.model,
          mode: args.mode || 'plan',
          wait: args.wait !== false,
          attachRagQuery: args.attachRagQuery,
          ragCollections: args.ragCollections,
          ragMaxBytes: args.ragMaxBytes,
          threadId: args.threadId,
          timeoutMs: args.timeoutMs || 180_000,
        })
        return {
          task,
          text: extractTaskText(task),
          ...(task.metadata?.ragContext ? { ragContext: task.metadata.ragContext } : {}),
          stateBackend: task.metadata?.stateBackend || backend.getStatusSnapshot?.() || null,
        }
      }
      case 'a2a_task_get': {
        const task = manager.get(args.taskId)
        if (!task) throw new Error(`Task not found: ${args.taskId}`)
        return task
      }
      case 'a2a_task_list':
        return { tasks: manager.list({ limit: args.limit, peer: args.peer }) }
      case 'a2a_task_cancel': {
        const task = manager.cancel(args.taskId)
        if (!task) throw new Error(`Task not found: ${args.taskId}`)
        return task
      }

      // Neutral RAG tools
      case 'rag_query':
        requireBackendTools(name)
        return await backend.ragQuery(args)
      case 'rag_get':
        requireBackendTools(name)
        return await backend.ragGet(args)
      case 'rag_multi_get':
        requireBackendTools(name)
        return await backend.ragMultiGet(args)
      case 'rag_status':
        requireBackendTools(name)
        return await backend.ragStatus(args)

      // Neutral Task Board tools
      case 'board_catalog':
        requireBackendTools(name)
        return await backend.boardCall('catalog', args)
      case 'board_list':
        requireBackendTools(name)
        return await backend.boardCall('list', args)
      case 'board_resume':
        requireBackendTools(name)
        return await backend.boardCall('resume', args)
      case 'board_note':
        requireBackendTools(name)
        return await backend.boardCall('note', args)
      case 'board_claim':
        requireBackendTools(name)
        return await backend.boardCall('claim', args)
      case 'board_release':
        requireBackendTools(name)
        return await backend.boardCall('release', args)
      case 'board_handoff': {
        requireBackendTools(name)
        const { taskId, ...boardArgs } = args
        const boardResult = await backend.boardCall('handoff', boardArgs)
        let localTask = null
        if (taskId) {
          localTask = manager.updateTaskMetadata(taskId, {
            handoff: {
              timestamp: new Date().toISOString(),
              threadId: boardArgs.thread_id || boardArgs.threadId || null,
              nextAction: typeof (boardArgs.next_action ?? boardArgs.nextAction) === 'string'
                ? redactSecrets(boardArgs.next_action ?? boardArgs.nextAction)
                : null,
              summary: typeof boardArgs.summary === 'string' ? redactSecrets(boardArgs.summary) : null,
              backendOk: boardResult?.ok !== false,
            },
          })
        }
        return {
          ...boardResult,
          ...(localTask ? { localTask } : {}),
        }
      }

      // Optional single-host compatibility override only (default OFF; use `dsh-a2a-bridge codex-mcp`)
      case 'codex_run':
        if (!codexToolsEnabled) {
          throw new Error('Unknown tool: codex_run (Codex-as-MCP is separated; run `dsh-a2a-bridge codex-mcp` or set A2A_ENABLE_CODEX_TOOLS=1)')
        }
        return await codexRunner({ ...args, sandbox: args.sandbox || 'read-only', stateBackend: backend })
      case 'codex_review':
        if (!codexToolsEnabled) {
          throw new Error('Unknown tool: codex_review (Codex-as-MCP is separated; run `dsh-a2a-bridge codex-mcp` or set A2A_ENABLE_CODEX_TOOLS=1)')
        }
        return await codexReviewer({ ...args, stateBackend: backend })

      default:
        throw new Error(`Unknown tool: ${name}`)
    }
  }
}

export function startMcpStdioServer({
  taskManager,
  stateBackend,
  adapters,
  exposeBackendTools,
  enableCodexTools,
  input = process.stdin,
  output = process.stdout,
} = {}) {
  const tools = getNeutralMcpTools({ exposeBackendTools, enableCodexTools })
  const handleTool = createMcpToolHandler({
    taskManager,
    stateBackend,
    adapters,
    exposeBackendTools,
    enableCodexTools,
  })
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
            serverInfo: { name: 'dsh-a2a-bridge', version: PKG_VERSION },
          },
        })
        return
      }
      if (method === 'ping') {
        write({ jsonrpc: '2.0', id, result: {} })
        return
      }
      if (method === 'tools/list') {
        write({ jsonrpc: '2.0', id, result: { tools } })
        return
      }
      if (method === 'tools/call') {
        const data = await handleTool(params.name, params.arguments || {})
        write({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
            isError: data?.ok === false || data?.task?.status?.state === 'failed',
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
