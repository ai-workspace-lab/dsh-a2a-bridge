// lib/adapters.mjs — Zero-dependency adapters for Codex CLI, Antigravity CLI (agy),
// DeepSeek Harness (DSH), remote A2A HTTP peers, and neutral backend / PG health probing.

import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import net from 'node:net'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'
import { createStateBackend } from './backends/interface.mjs'
import { buildRagPromptPrefix } from './rag-context.mjs'
import { redactSecrets, scrubEnv } from './security.mjs'

const DEFAULT_TIMEOUT_MS = 180_000
const MAX_CAPTURE_BYTES = 512 * 1024
const ALLOWED_CODEX_SANDBOXES = new Set(['read-only', 'workspace-write', 'danger-full-access'])
const ALLOWED_AGY_MODES = new Set(['plan', 'accept-edits', 'auto'])

export function resolveBin(envVar, candidates) {
  const fromEnv = process.env[envVar]?.trim()
  if (fromEnv && existsSync(fromEnv)) return fromEnv
  for (const candidate of candidates) {
    if (candidate && (candidate.includes(path.sep) ? existsSync(candidate) : true)) {
      if (!candidate.includes(path.sep)) return candidate
      return candidate
    }
  }
  return fromEnv || candidates[candidates.length - 1]
}

export function getCodexBin() {
  return resolveBin('A2A_CODEX_BIN', [
    path.join(homedir(), '.local', 'bin', 'codex'),
    '/opt/homebrew/bin/codex',
    'codex',
  ])
}

export function getAgyBin() {
  return resolveBin('A2A_AGY_BIN', [
    path.join(homedir(), '.local', 'bin', 'agy'),
    '/opt/homebrew/bin/agy',
    'agy',
  ])
}

export function getDshBin() {
  const fromEnv = process.env.A2A_DSH_BIN?.trim() || process.env.DSH_CLI_BIN?.trim()
  if (fromEnv && existsSync(fromEnv)) return fromEnv
  for (const candidate of [
    path.join(homedir(), '.local', 'bin', 'dsh'),
    '/opt/homebrew/bin/dsh',
    '/usr/local/bin/dsh',
  ]) {
    if (existsSync(candidate)) return candidate
  }
  return null
}

function appendBounded(current, chunk) {
  const currentBytes = Buffer.byteLength(current, 'utf8')
  if (currentBytes >= MAX_CAPTURE_BYTES) return current
  const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8')
  const remaining = MAX_CAPTURE_BYTES - currentBytes
  return current + buf.subarray(0, remaining).toString('utf8')
}

export function runSubprocess(command, args, { cwd, env, input, timeoutMs = DEFAULT_TIMEOUT_MS, signal } = {}) {
  return new Promise((resolve) => {
    let stdout = ''
    let stderr = ''
    let settled = false
    let timedOut = false
    let aborted = false
    let killTimer = null

    const child = spawn(command, args, {
      cwd: cwd || undefined,
      env: scrubEnv(process.env, env || {}),
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
    })

    const finish = (result) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      if (killTimer) clearTimeout(killTimer)
      if (signal) signal.removeEventListener('abort', onAbort)
      resolve(result)
    }

    const terminate = () => {
      try {
        child.kill('SIGTERM')
      } catch {
        // Ignore already exited processes.
      }
      killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL')
        } catch {
          // Ignore already exited processes.
        }
      }, 3_000)
      killTimer.unref?.()
    }

    const onAbort = () => {
      aborted = true
      terminate()
    }

    if (signal) {
      if (signal.aborted) {
        aborted = true
        terminate()
      } else {
        signal.addEventListener('abort', onAbort, { once: true })
      }
    }

    const timer = timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true
          terminate()
        }, timeoutMs)
      : null
    timer?.unref?.()

    child.stdout.on('data', (chunk) => {
      stdout = appendBounded(stdout, chunk)
    })
    child.stderr.on('data', (chunk) => {
      stderr = appendBounded(stderr, chunk)
    })
    child.on('error', (error) => {
      finish({
        exitCode: null,
        signal: null,
        stdout,
        stderr: stderr || error.message,
        timedOut,
        aborted,
        error: error.message,
      })
    })
    child.on('close', (exitCode, exitSignal) => {
      finish({
        exitCode,
        signal: exitSignal,
        stdout,
        stderr,
        timedOut,
        aborted,
      })
    })

    if (input !== undefined && input !== null) {
      child.stdin.write(input)
    }
    child.stdin.end()
  })
}

export function probeTcpPort(host, port, timeoutMs = 1_500) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port })
    let settled = false
    const done = (ok, detail) => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve({ ok, host, port, detail })
    }
    socket.setTimeout(timeoutMs)
    socket.once('connect', () => done(true, 'reachable'))
    socket.once('timeout', () => done(false, 'timeout'))
    socket.once('error', (err) => done(false, err.code || err.message))
  })
}

export function parseCodexJsonl(stdout) {
  let threadId = null
  const messages = []
  let eventsCount = 0
  let errorMessage = null

  for (const rawLine of String(stdout || '').split('\n')) {
    const line = rawLine.trim()
    if (!line || !line.startsWith('{')) continue
    try {
      const evt = JSON.parse(line)
      eventsCount += 1
      if (!threadId) {
        threadId = evt.thread_id || evt.threadId || evt.session_id || evt.sessionId || evt.conversation_id || null
      }
      if (evt.type === 'item.completed' && evt.item?.type === 'agent_message' && typeof evt.item.text === 'string') {
        messages.push(evt.item.text)
      } else if (evt.type === 'turn.failed' || evt.type === 'error') {
        errorMessage = evt.error?.message || evt.message || errorMessage
      }
    } catch {
      // Ignore non-JSON diagnostic lines.
    }
  }

  return {
    threadId,
    eventsCount,
    lastAgentMessage: messages.length > 0 ? messages[messages.length - 1] : null,
    errorMessage,
  }
}

function summarizeForBoard(text, maxChars = 240) {
  if (!text || typeof text !== 'string') return ''
  const compact = redactSecrets(text).replace(/\s+/g, ' ').trim()
  if (compact.length <= maxChars) return compact
  return `${compact.slice(0, Math.max(0, maxChars - 1))}…`
}

async function postDirectBoardNote({ stateBackend, threadId, action, peerSessionId, sandbox, ok, summary }) {
  if (!stateBackend || !threadId || typeof stateBackend.boardCall !== 'function') {
    return null
  }
  if (stateBackend.configuredMode === 'none' || stateBackend.provider === 'local') {
    return stateBackend.getStatusSnapshot?.() || { provider: stateBackend.provider, mode: 'disabled', url: null }
  }
  const state = ok ? 'completed' : 'failed'
  const concise = summarizeForBoard(summary || `${action} ${state}`)
  const segments = [
    `[${action}] target=codex`,
    `state=${state}`,
  ]
  if (sandbox) segments.push(`sandbox=${sandbox}`)
  if (peerSessionId) segments.push(`peerSessionId=${peerSessionId}`)
  if (concise) segments.push(`summary=${concise}`)

  try {
    const res = await stateBackend.boardCall('note', {
      thread_id: threadId,
      content: redactSecrets(segments.join(' | ')),
      summary: concise,
      target: 'codex',
      peerSessionId: peerSessionId || null,
      state,
    })
    return res?.stateBackend || stateBackend.getStatusSnapshot?.() || null
  } catch (err) {
    return stateBackend.getStatusSnapshot?.() || {
      provider: stateBackend.provider || 'unknown',
      mode: 'degraded',
      url: stateBackend.url ?? null,
      reason: redactSecrets(err?.message || String(err)),
    }
  }
}

export async function runCodex({
  prompt,
  cwd,
  sandbox = 'read-only',
  model,
  resumeSessionId,
  skipGitRepoCheck = true,
  ephemeral = false,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  signal,
  stateBackend,
  attachRagQuery,
  ragCollections,
  ragMaxBytes,
  threadId,
}) {
  if (!prompt || typeof prompt !== 'string') {
    throw new Error('prompt is required')
  }
  const effectiveSandbox = ALLOWED_CODEX_SANDBOXES.has(sandbox) ? sandbox : 'read-only'
  const codexBin = getCodexBin()

  let effectivePrompt = prompt
  let ragContext
  let backendStatus = stateBackend?.getStatusSnapshot?.() || null

  if (attachRagQuery && stateBackend) {
    const ragRes = await buildRagPromptPrefix({
      backend: stateBackend,
      query: attachRagQuery,
      collections: ragCollections,
      maxBytes: ragMaxBytes,
    })
    ragContext = ragRes.ragContext
    if (ragRes.stateBackend) backendStatus = ragRes.stateBackend
    if (ragRes.prefix) {
      effectivePrompt = `${ragRes.prefix}\n\n${prompt}`
    }
  }

  const tmpDir = mkdtempSync(path.join(tmpdir(), 'dsh-a2a-codex-'))
  const outputPath = path.join(tmpDir, 'last-message.txt')

  try {
    const args = resumeSessionId
      ? ['exec', 'resume', '--json', '-o', outputPath]
      : ['exec', '--json', '-s', effectiveSandbox, '-o', outputPath]

    if (!resumeSessionId && cwd) {
      args.push('-C', cwd)
    }
    if (model) {
      args.push('-m', model)
    }
    if (skipGitRepoCheck && !resumeSessionId) {
      args.push('--skip-git-repo-check')
    }
    if (ephemeral && !resumeSessionId) {
      args.push('--ephemeral')
    }
    if (resumeSessionId) {
      args.push(resumeSessionId, effectivePrompt)
    } else {
      args.push(effectivePrompt)
    }

    const res = await runSubprocess(codexBin, args, { cwd, timeoutMs, signal })
    const parsed = parseCodexJsonl(res.stdout)
    let lastMessage = parsed.lastAgentMessage
    if (existsSync(outputPath)) {
      const fileText = readFileSync(outputPath, 'utf8').trim()
      if (fileText) lastMessage = fileText
    }
    if (!lastMessage && res.exitCode === 0 && res.stdout.trim()) {
      lastMessage = res.stdout.trim()
    }

    const ok = res.exitCode === 0 && !res.timedOut && !res.aborted
    const redactedLastMessage = redactSecrets(lastMessage || '')
    const rawError = ok
      ? null
      : (parsed.errorMessage || res.error || res.stderr.trim() || `codex exited with code ${res.exitCode}`)
    const redactedError = rawError ? redactSecrets(rawError) : null
    const codexThreadId = parsed.threadId || resumeSessionId || null

    if (threadId && stateBackend) {
      const noteStatus = await postDirectBoardNote({
        stateBackend,
        threadId,
        action: 'codex_run',
        peerSessionId: codexThreadId,
        sandbox: effectiveSandbox,
        ok,
        summary: ok ? redactedLastMessage : redactedError,
      })
      if (noteStatus) backendStatus = noteStatus
    }

    return {
      ok,
      peer: 'codex',
      threadId: codexThreadId,
      sandbox: effectiveSandbox,
      exitCode: res.exitCode,
      signal: res.signal,
      timedOut: res.timedOut,
      aborted: res.aborted,
      eventsCount: parsed.eventsCount,
      lastMessage: redactedLastMessage,
      error: redactedError,
      ...(ragContext ? { ragContext } : {}),
      ...(backendStatus ? { stateBackend: backendStatus } : {}),
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
}

export async function runCodexReview({
  cwd,
  prompt,
  base,
  commit,
  uncommitted = false,
  model,
  threadId,
  stateBackend,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  signal,
}) {
  const codexBin = getCodexBin()
  const args = ['review']
  if (uncommitted) args.push('--uncommitted')
  if (base) args.push('--base', base)
  if (commit) args.push('--commit', commit)
  if (model) args.push('-m', model)
  if (prompt) args.push(prompt)

  const res = await runSubprocess(codexBin, args, { cwd, timeoutMs, signal })
  const ok = res.exitCode === 0 && !res.timedOut && !res.aborted
  const redactedLastMessage = redactSecrets(res.stdout.trim())
  const rawError = ok ? null : (res.error || res.stderr.trim() || `codex review exited with code ${res.exitCode}`)
  const redactedError = rawError ? redactSecrets(rawError) : null

  let backendStatus = stateBackend?.getStatusSnapshot?.() || null
  if (threadId && stateBackend) {
    const noteStatus = await postDirectBoardNote({
      stateBackend,
      threadId,
      action: 'codex_review',
      peerSessionId: null,
      sandbox: 'read-only',
      ok,
      summary: ok ? redactedLastMessage : redactedError,
    })
    if (noteStatus) backendStatus = noteStatus
  }

  return {
    ok,
    peer: 'codex',
    exitCode: res.exitCode,
    timedOut: res.timedOut,
    aborted: res.aborted,
    lastMessage: redactedLastMessage,
    error: redactedError,
    ...(backendStatus ? { stateBackend: backendStatus } : {}),
  }
}

export async function runAgy({
  prompt,
  cwd,
  model,
  resumeSessionId,
  mode = 'plan',
  effort,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  signal,
}) {
  if (!prompt || typeof prompt !== 'string') {
    throw new Error('prompt is required')
  }
  const effectiveMode = ALLOWED_AGY_MODES.has(mode) ? mode : 'plan'
  const agyBin = getAgyBin()
  const args = ['--print', prompt, '--output-format', 'json']
  if (resumeSessionId) args.push('--conversation', resumeSessionId)
  if (model) args.push('--model', model)
  if (effectiveMode) args.push('--mode', effectiveMode)
  if (effort) args.push('--effort', effort)
  if (cwd) args.push('--add-dir', cwd)

  const res = await runSubprocess(agyBin, args, { cwd, timeoutMs, signal })
  let parsed = null
  const trimmed = res.stdout.trim()
  if (trimmed) {
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      // Fallback to raw text.
    }
  }
  const threadId = parsed?.conversation_id || parsed?.conversationId || parsed?.session_id || resumeSessionId || null
  const rawLastMessage = (
    typeof parsed?.result === 'string' ? parsed.result :
    typeof parsed?.response === 'string' ? parsed.response :
    typeof parsed?.text === 'string' ? parsed.text :
    trimmed
  )
  const ok = res.exitCode === 0 && !res.timedOut && !res.aborted
  const rawError = ok ? null : (res.error || res.stderr.trim() || `agy exited with code ${res.exitCode}`)
  return {
    ok,
    peer: 'agy',
    mode: effectiveMode,
    threadId,
    exitCode: res.exitCode,
    timedOut: res.timedOut,
    aborted: res.aborted,
    lastMessage: redactSecrets(rawLastMessage),
    error: rawError ? redactSecrets(rawError) : null,
  }
}

export async function runDsh({
  prompt,
  cwd,
  resumeSessionId,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  signal,
}) {
  const remoteUrl = process.env.DSH_A2A_URL?.trim()
  if (remoteUrl) {
    return sendRemoteA2A({
      url: remoteUrl,
      prompt,
      peer: 'dsh',
      contextId: resumeSessionId,
      timeoutMs,
      signal,
    })
  }
  const dshBin = getDshBin()
  if (!dshBin) {
    return {
      ok: false,
      peer: 'dsh',
      threadId: null,
      exitCode: null,
      lastMessage: '',
      error: 'DSH CLI is not installed on PATH and DSH_A2A_URL is not configured. Set DSH_A2A_URL to a live DSH A2A endpoint or A2A_DSH_BIN to the DSH CLI binary.',
    }
  }
  const args = ['--print', prompt]
  if (resumeSessionId) args.push('--session', resumeSessionId)
  const res = await runSubprocess(dshBin, args, { cwd, timeoutMs, signal })
  const ok = res.exitCode === 0 && !res.timedOut && !res.aborted
  const rawError = ok ? null : (res.error || res.stderr.trim() || `dsh exited with code ${res.exitCode}`)
  return {
    ok,
    peer: 'dsh',
    threadId: resumeSessionId || null,
    exitCode: res.exitCode,
    timedOut: res.timedOut,
    aborted: res.aborted,
    lastMessage: redactSecrets(res.stdout.trim()),
    error: rawError ? redactSecrets(rawError) : null,
  }
}

export async function fetchRemoteAgentCard(baseUrl, timeoutMs = 5_000) {
  const normalized = baseUrl.replace(/\/+$/, '')
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  timer.unref?.()
  const headers = {}
  const token = process.env.A2A_BRIDGE_TOKEN?.trim()
  if (token) headers.authorization = `Bearer ${token}`
  try {
    for (const candidate of ['/.well-known/agent.json', '/.well-known/agent-card.json']) {
      const resp = await fetch(`${normalized}${candidate}`, {
        headers,
        signal: controller.signal,
      })
      if (resp.ok) {
        return await resp.json()
      }
    }
    throw new Error(`No agent card found at ${normalized}/.well-known/agent.json`)
  } finally {
    clearTimeout(timer)
  }
}

export async function sendRemoteA2A({
  url,
  prompt,
  peer,
  contextId,
  taskId,
  metadata = {},
  timeoutMs = DEFAULT_TIMEOUT_MS,
  signal,
}) {
  const endpoint = url.replace(/\/+$/, '')
  const rpcUrl = endpoint.endsWith('/a2a') ? endpoint : `${endpoint}/a2a`
  const controller = new AbortController()
  const onAbort = () => controller.abort()
  if (signal) {
    if (signal.aborted) controller.abort()
    else signal.addEventListener('abort', onAbort, { once: true })
  }
  const timer = timeoutMs > 0 ? setTimeout(() => controller.abort(), timeoutMs) : null
  timer?.unref?.()

  const headers = { 'content-type': 'application/json' }
  const token = process.env.A2A_BRIDGE_TOKEN?.trim()
  if (token) headers.authorization = `Bearer ${token}`

  try {
    const resp = await fetch(rpcUrl, {
      method: 'POST',
      headers,
      signal: controller.signal,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: `a2a-${Date.now()}`,
        method: 'message/send',
        params: {
          message: {
            role: 'user',
            messageId: `msg-${Date.now()}`,
            contextId: contextId || undefined,
            taskId: taskId || undefined,
            parts: [{ kind: 'text', text: prompt }],
          },
          metadata: peer ? { target: peer, ...metadata } : metadata,
        },
      }),
    })
    const payload = await resp.json()
    if (!resp.ok || payload.error) {
      return {
        ok: false,
        peer: peer || endpoint,
        error: redactSecrets(payload.error?.message || `HTTP ${resp.status}`),
        raw: payload,
      }
    }
    const task = payload.result
    const artifactText = redactSecrets(extractTaskText(task))
    return {
      ok: task?.status?.state !== 'failed' && task?.status?.state !== 'canceled',
      peer: peer || endpoint,
      threadId: task?.contextId || contextId || null,
      taskId: task?.id || null,
      lastMessage: artifactText,
      task,
    }
  } finally {
    if (timer) clearTimeout(timer)
    if (signal) signal.removeEventListener('abort', onAbort)
  }
}

export function extractTaskText(task) {
  if (!task) return ''
  const parts = []
  if (Array.isArray(task.artifacts)) {
    for (const artifact of task.artifacts) {
      for (const part of artifact?.parts || []) {
        if (typeof part?.text === 'string') parts.push(part.text)
      }
    }
  }
  if (parts.length === 0 && task.status?.message?.parts) {
    for (const part of task.status.message.parts) {
      if (typeof part?.text === 'string') parts.push(part.text)
    }
  }
  return parts.join('\n').trim()
}

export async function getPeersStatus({ stateBackend } = {}) {
  const codexBin = getCodexBin()
  const agyBin = getAgyBin()
  const dshBin = getDshBin()
  const qmdHost = process.env.QMD_PG_HOST || '127.0.0.1'
  const qmdPort = Number(process.env.QMD_PG_PORT || 15432)
  const dshHome = path.join(homedir(), '.dsh')
  const dshA2aUrl = process.env.DSH_A2A_URL?.trim() || null
  const backend = stateBackend || createStateBackend()

  const [codexVer, agyVer, backendHealth, qmdPgHealth] = await Promise.all([
    runSubprocess(codexBin, ['--version'], { timeoutMs: 5_000 }),
    runSubprocess(agyBin, ['--help'], { timeoutMs: 5_000 }),
    typeof backend?.health === 'function'
      ? backend.health().catch((err) => ({
          ok: false,
          provider: backend.provider || 'unknown',
          mode: 'degraded',
          url: backend.url ?? null,
          reason: redactSecrets(err?.message || String(err)),
        }))
      : Promise.resolve({
          ok: false,
          provider: 'local',
          mode: 'disabled',
          url: null,
          reason: 'no stateBackend configured',
        }),
    probeTcpPort(qmdHost, qmdPort, 1_500),
  ])

  const remotePeers = {}
  const rawPeers = process.env.A2A_REMOTE_PEERS?.trim()
  if (rawPeers) {
    try {
      Object.assign(remotePeers, JSON.parse(rawPeers))
    } catch {
      // Ignore malformed env JSON.
    }
  }

  return {
    codex: {
      available: codexVer.exitCode === 0,
      bin: codexBin,
      version: codexVer.stdout.trim() || null,
      transport: 'codex exec --json (dedicated single-peer codex-mcp wrapper available separately)',
    },
    agy: {
      available: agyVer.exitCode === 0,
      bin: agyBin,
      transport: 'agy --print --output-format json',
    },
    dsh: {
      available: Boolean(dshBin || dshA2aUrl),
      bin: dshBin,
      a2aUrl: dshA2aUrl,
      runtimeDirExists: existsSync(dshHome),
      transport: dshA2aUrl ? 'remote-a2a' : (dshBin ? 'cli' : 'unconfigured'),
    },
    stateBackend: backendHealth,
    qmdPg: {
      reachable: qmdPgHealth.ok,
      pgReachable: qmdPgHealth.ok,
      host: qmdHost,
      port: qmdPort,
      detail: qmdPgHealth.detail,
    },
    remotePeers,
  }
}
