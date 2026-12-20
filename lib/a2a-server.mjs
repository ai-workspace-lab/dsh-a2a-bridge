// lib/a2a-server.mjs — Lightweight A2A (Agent-to-Agent) Protocol HTTP + JSON-RPC 2.0 server.
// Implements /health, /.well-known/agent.json, /.well-known/agent-card.json,
// message/send, tasks/send, tasks/get, tasks/list, tasks/cancel, and agent/card
// with fail-closed non-loopback auth, atomic task persistence, RAG prefix injection,
// and optional summary-only redacted board note synchronization.

import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import http from 'node:http'
import { runAgy, runCodex, runDsh, sendRemoteA2A } from './adapters.mjs'
import { createStateBackend } from './backends/interface.mjs'
import { buildRagPromptPrefix } from './rag-context.mjs'
import { isLoopbackHost, redactSecrets } from './security.mjs'
import { TaskStore, syncTaskNote } from './task-store.mjs'

const MAX_BODY_BYTES = 2 * 1024 * 1024
const ALLOWED_CODEX_SANDBOXES = new Set(['read-only', 'workspace-write', 'danger-full-access'])
const ALLOWED_AGY_MODES = new Set(['plan', 'accept-edits', 'auto'])

const PKG_VERSION = (() => {
  try {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
    return typeof pkg.version === 'string' ? pkg.version : '0.1.0'
  } catch {
    return '0.1.0'
  }
})()

export function buildAgentCard({ host = '127.0.0.1', port = 41410, version = PKG_VERSION } = {}) {
  const hostFormatted = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host
  const url = `http://${hostFormatted}:${port}`
  return {
    name: 'dsh-a2a-bridge',
    description: 'Peer-neutral local A2A bridge connecting Codex CLI, Antigravity (AGY), and DeepSeek Harness (DSH) with optional neutral RAG/Task-Board backends.',
    url,
    version,
    protocolVersion: '0.2.5',
    capabilities: {
      streaming: false,
      pushNotifications: false,
      stateTransitionHistory: true,
    },
    defaultInputModes: ['text/plain', 'application/json'],
    defaultOutputModes: ['text/plain', 'application/json'],
    skills: [
      {
        id: 'codex',
        name: 'Codex CLI Delegate',
        description: 'Run Codex non-interactively via codex exec --json (read-only by default) with session resume.',
        tags: ['codex', 'code-review', 'analysis'],
      },
      {
        id: 'agy',
        name: 'Antigravity (AGY) Delegate',
        description: 'Run Google Antigravity CLI headless via agy --print --output-format json (plan mode by default) with conversation resume.',
        tags: ['agy', 'antigravity', 'planning'],
      },
      {
        id: 'dsh',
        name: 'DeepSeek Harness (DSH) Delegate',
        description: 'Forward A2A tasks to DSH via DSH_A2A_URL or local DSH CLI when configured.',
        tags: ['dsh', 'deepseek-harness'],
      },
    ],
  }
}

export class A2ATaskManager {
  constructor({ storePath, stateBackend, adapters } = {}) {
    this.store = new TaskStore({ storePath })
    this.stateBackend = stateBackend || createStateBackend()
    this.adapters = {
      runCodex,
      runAgy,
      runDsh,
      sendRemoteA2A,
      ...(adapters || {}),
    }
    this.controllers = new Map()
  }

  #pushState(task, state, text) {
    const now = new Date().toISOString()
    const safeText = text ? redactSecrets(String(text)) : null
    const message = safeText
      ? {
          role: 'agent',
          messageId: `msg-${randomUUID()}`,
          parts: [{ kind: 'text', text: safeText }],
        }
      : undefined
    task.status = {
      state,
      timestamp: now,
      ...(message ? { message } : {}),
    }
    task.history = task.history || []
    if (message) task.history.push(message)
    this.store.set(task)
  }

  get(taskId) {
    return this.store.get(taskId)
  }

  list({ limit = 20, peer } = {}) {
    return this.store.list({ limit, peer })
  }

  updateTaskMetadata(taskId, patch) {
    return this.store.updateMetadata(taskId, patch)
  }

  cancel(taskId) {
    const task = this.store.get(taskId)
    if (!task) return null
    const controller = this.controllers.get(taskId)
    if (controller) {
      controller.abort()
      this.controllers.delete(taskId)
    }
    if (!['completed', 'failed', 'canceled'].includes(task.status?.state)) {
      this.#pushState(task, 'canceled', 'Task canceled by caller.')
      if (task.metadata?.threadId && this.stateBackend) {
        syncTaskNote({
          stateBackend: this.stateBackend,
          task,
          summary: 'Task canceled by caller.',
        }).catch(() => {})
      }
    }
    return task
  }

  createAndDispatch({
    target = 'codex',
    remoteUrl,
    prompt,
    cwd,
    contextId,
    taskId,
    sandbox = 'read-only',
    model,
    mode = 'plan',
    timeoutMs = 180_000,
    wait = true,
    attachRagQuery,
    ragCollections,
    ragMaxBytes,
    threadId,
    metadata = {},
  }) {
    const effectiveSandbox = ALLOWED_CODEX_SANDBOXES.has(sandbox) ? sandbox : 'read-only'
    const effectiveMode = ALLOWED_AGY_MODES.has(mode) ? mode : 'plan'
    const id = taskId || `task-${randomUUID()}`
    const ctxId = contextId || `ctx-${randomUUID()}`
    const userMessage = {
      role: 'user',
      messageId: `msg-${randomUUID()}`,
      contextId: ctxId,
      taskId: id,
      parts: [{ kind: 'text', text: redactSecrets(String(prompt || '')) }],
    }
    const task = {
      kind: 'task',
      id,
      contextId: ctxId,
      status: {
        state: 'submitted',
        timestamp: new Date().toISOString(),
      },
      history: [userMessage],
      artifacts: [],
      metadata: {
        ...metadata,
        target: remoteUrl ? remoteUrl : target,
        cwd: cwd || null,
        ...(target === 'codex' && !remoteUrl ? { sandbox: effectiveSandbox } : {}),
        ...(target === 'agy' && !remoteUrl ? { mode: effectiveMode } : {}),
        ...(threadId ? { threadId } : {}),
        ...(attachRagQuery ? { attachRagQuery } : {}),
      },
    }
    this.store.set(task)

    const controller = new AbortController()
    this.controllers.set(id, controller)

    const execution = this.#execute(task, {
      target,
      remoteUrl,
      prompt,
      cwd,
      contextId,
      sandbox: effectiveSandbox,
      model,
      mode: effectiveMode,
      timeoutMs,
      attachRagQuery,
      ragCollections,
      ragMaxBytes,
      threadId,
      signal: controller.signal,
    }).finally(() => {
      this.controllers.delete(id)
    })

    if (wait) {
      return execution
    }
    execution.catch(() => {})
    return Promise.resolve(task)
  }

  async #execute(task, opts) {
    if (task.status?.state === 'canceled' || opts.signal.aborted) {
      if (task.status?.state !== 'canceled') {
        this.#pushState(task, 'canceled', 'Task execution canceled.')
      }
      return task
    }

    this.#pushState(task, 'working', `Dispatching to ${opts.remoteUrl || opts.target}`)

    let effectivePrompt = opts.prompt
    if (opts.attachRagQuery && this.stateBackend) {
      try {
        const ragRes = await buildRagPromptPrefix({
          backend: this.stateBackend,
          query: opts.attachRagQuery,
          collections: opts.ragCollections,
          maxBytes: opts.ragMaxBytes,
        })
        if (ragRes?.ragContext) {
          task.metadata.ragContext = ragRes.ragContext
        }
        if (ragRes?.stateBackend) {
          task.metadata.stateBackend = ragRes.stateBackend
        }
        if (ragRes?.prefix) {
          effectivePrompt = `${ragRes.prefix}\n\n${opts.prompt}`
        }
        this.store.set(task)
      } catch (err) {
        task.metadata.ragContext = {
          attached: false,
          bytes: 0,
          truncated: false,
          collections: opts.ragCollections || [],
          error: redactSecrets(err?.message || String(err)),
        }
        this.store.set(task)
      }
    }

    let finalSummary = ''
    try {
      let result
      if (opts.remoteUrl) {
        result = await this.adapters.sendRemoteA2A({
          url: opts.remoteUrl,
          prompt: effectivePrompt,
          peer: opts.target,
          contextId: opts.contextId,
          taskId: task.id,
          timeoutMs: opts.timeoutMs,
          signal: opts.signal,
        })
      } else if (opts.target === 'codex') {
        result = await this.adapters.runCodex({
          prompt: effectivePrompt,
          cwd: opts.cwd,
          sandbox: opts.sandbox,
          model: opts.model,
          resumeSessionId: opts.contextId,
          timeoutMs: opts.timeoutMs,
          signal: opts.signal,
        })
      } else if (opts.target === 'agy') {
        result = await this.adapters.runAgy({
          prompt: effectivePrompt,
          cwd: opts.cwd,
          model: opts.model,
          mode: opts.mode || 'plan',
          resumeSessionId: opts.contextId,
          timeoutMs: opts.timeoutMs,
          signal: opts.signal,
        })
      } else if (opts.target === 'dsh') {
        result = await this.adapters.runDsh({
          prompt: effectivePrompt,
          cwd: opts.cwd,
          resumeSessionId: opts.contextId,
          timeoutMs: opts.timeoutMs,
          signal: opts.signal,
        })
      } else {
        throw new Error(`Unsupported target agent: ${opts.target}. Expected codex, agy, dsh, or remoteUrl.`)
      }

      if (result?.threadId) {
        task.metadata.peerSessionId = result.threadId
      }

      if (task.status?.state === 'canceled' || opts.signal.aborted || result?.aborted) {
        finalSummary = 'Task execution canceled.'
        if (task.status?.state !== 'canceled') {
          this.#pushState(task, 'canceled', finalSummary)
        }
      } else if (result?.ok) {
        const safeText = redactSecrets(result.lastMessage || '')
        task.artifacts = [
          {
            artifactId: `artifact-${randomUUID()}`,
            name: `${opts.target}-response`,
            parts: [{ kind: 'text', text: safeText }],
          },
        ]
        finalSummary = safeText || 'Completed.'
        this.#pushState(task, 'completed', finalSummary)
      } else {
        finalSummary = redactSecrets(result?.error || 'Peer execution failed.')
        this.#pushState(task, 'failed', finalSummary)
      }
    } catch (err) {
      const safeErr = redactSecrets(err?.message || String(err))
      if (task.status?.state === 'canceled' || opts.signal.aborted) {
        finalSummary = 'Task execution canceled.'
        if (task.status?.state !== 'canceled') {
          this.#pushState(task, 'canceled', finalSummary)
        }
      } else {
        finalSummary = safeErr
        this.#pushState(task, 'failed', safeErr)
      }
    }

    if (task.metadata?.threadId && this.stateBackend) {
      const syncRes = await syncTaskNote({
        stateBackend: this.stateBackend,
        task,
        summary: finalSummary,
      })
      task.metadata.boardNoteSynced = syncRes.synced
      if (syncRes.stateBackend) {
        task.metadata.stateBackend = syncRes.stateBackend
      }
      this.store.set(task)
    } else if (!task.metadata.stateBackend && this.stateBackend?.getStatusSnapshot) {
      task.metadata.stateBackend = this.stateBackend.getStatusSnapshot()
      this.store.set(task)
    }

    return task
  }
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let total = 0
    const chunks = []
    req.on('data', (chunk) => {
      total += chunk.length
      if (total > MAX_BODY_BYTES) {
        reject(new Error('Request body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'))
      } catch {
        reject(new Error('Invalid JSON body'))
      }
    })
    req.on('error', reject)
  })
}

function extractPromptFromMessage(message) {
  if (!message) return ''
  if (typeof message.text === 'string') return message.text
  if (!Array.isArray(message.parts)) return ''
  return message.parts
    .map((p) => {
      if (typeof p?.text === 'string') return p.text
      if (p?.kind === 'data' && p?.data !== undefined) return JSON.stringify(p.data)
      return ''
    })
    .filter(Boolean)
    .join('\n')
}

export function createA2AHttpServer({
  host = process.env.A2A_DEFAULT_HOST || '127.0.0.1',
  port = Number(process.env.A2A_DEFAULT_PORT || 41410),
  token = process.env.A2A_BRIDGE_TOKEN?.trim() || null,
  stateBackend,
  taskManager,
  adapters,
  storePath,
} = {}) {
  const effectiveToken = typeof token === 'string' && token.trim() ? token.trim() : null

  if (!isLoopbackHost(host) && !effectiveToken) {
    throw new Error(
      `Refusing to bind A2A HTTP server to non-loopback host "${host}" without A2A_BRIDGE_TOKEN. Set A2A_BRIDGE_TOKEN or bind to a loopback address (127.0.0.1, ::1, localhost).`,
    )
  }

  const effectiveBackend = stateBackend || taskManager?.stateBackend || createStateBackend()
  const effectiveTaskManager = taskManager || new A2ATaskManager({
    storePath,
    stateBackend: effectiveBackend,
    adapters,
  })
  const card = buildAgentCard({ host, port })

  const server = http.createServer(async (req, res) => {
    const sendJson = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify(body))
    }

    const urlPath = (req.url || '/').split('?')[0]
    if (req.method === 'GET' && urlPath === '/health') {
      let backendHealth
      try {
        backendHealth = typeof effectiveBackend?.health === 'function'
          ? await effectiveBackend.health()
          : { ok: false, provider: 'local', mode: 'disabled', url: null, reason: 'no stateBackend configured' }
      } catch (err) {
        backendHealth = {
          ok: false,
          provider: effectiveBackend?.provider || 'unknown',
          mode: 'degraded',
          url: effectiveBackend?.url ?? null,
          reason: redactSecrets(err?.message || String(err)),
        }
      }
      return sendJson(200, {
        ok: true,
        service: 'dsh-a2a-bridge',
        host,
        port,
        stateBackend: backendHealth,
      })
    }
    if (req.method === 'GET' && (urlPath === '/.well-known/agent.json' || urlPath === '/.well-known/agent-card.json')) {
      return sendJson(200, card)
    }

    if (effectiveToken) {
      const auth = req.headers.authorization || ''
      if (auth !== `Bearer ${effectiveToken}`) {
        return sendJson(401, { jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Unauthorized' } })
      }
    }

    if (req.method !== 'POST' || (urlPath !== '/' && urlPath !== '/a2a')) {
      return sendJson(404, { error: 'Not Found' })
    }

    let body
    try {
      body = await readJsonBody(req)
    } catch (err) {
      return sendJson(400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: err.message } })
    }

    const { id = null, method, params = {} } = body
    try {
      switch (method) {
        case 'agent/card':
          return sendJson(200, { jsonrpc: '2.0', id, result: card })
        case 'message/send':
        case 'tasks/send': {
          const prompt = extractPromptFromMessage(params.message) || params.prompt || ''
          if (!prompt) {
            return sendJson(200, { jsonrpc: '2.0', id, error: { code: -32602, message: 'message text is required' } })
          }
          const metadata = params.metadata || {}
          const task = await effectiveTaskManager.createAndDispatch({
            target: metadata.target || 'codex',
            remoteUrl: metadata.remoteUrl,
            prompt,
            cwd: metadata.cwd,
            contextId: params.message?.contextId || params.contextId,
            taskId: params.id || params.message?.taskId,
            sandbox: metadata.sandbox || 'read-only',
            model: metadata.model,
            mode: metadata.mode || 'plan',
            timeoutMs: metadata.timeoutMs || 180_000,
            wait: metadata.wait !== false,
            attachRagQuery: metadata.attachRagQuery,
            ragCollections: metadata.ragCollections,
            ragMaxBytes: metadata.ragMaxBytes,
            threadId: metadata.threadId,
            metadata,
          })
          return sendJson(200, { jsonrpc: '2.0', id, result: task })
        }
        case 'tasks/get': {
          const task = effectiveTaskManager.get(params.id)
          if (!task) {
            return sendJson(200, { jsonrpc: '2.0', id, error: { code: -32004, message: `Task not found: ${params.id}` } })
          }
          return sendJson(200, { jsonrpc: '2.0', id, result: task })
        }
        case 'tasks/list':
          return sendJson(200, {
            jsonrpc: '2.0',
            id,
            result: { tasks: effectiveTaskManager.list({ limit: params.limit, peer: params.peer }) },
          })
        case 'tasks/cancel': {
          const task = effectiveTaskManager.cancel(params.id)
          if (!task) {
            return sendJson(200, { jsonrpc: '2.0', id, error: { code: -32004, message: `Task not found: ${params.id}` } })
          }
          return sendJson(200, { jsonrpc: '2.0', id, result: task })
        }
        default:
          return sendJson(200, { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } })
      }
    } catch (err) {
      return sendJson(200, { jsonrpc: '2.0', id, error: { code: -32603, message: redactSecrets(err.message || String(err)) } })
    }
  })

  return { server, card, taskManager: effectiveTaskManager, stateBackend: effectiveBackend }
}
