// lib/task-store.mjs — Atomic local A2A task store (~/.local/state/dsh-a2a-bridge/tasks.json)
// with optional summary-only redacted note synchronization to a pluggable StateAndRagBackend.

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { redactSecrets } from './security.mjs'

export const DEFAULT_STORE_PATH = path.join(homedir(), '.local', 'state', 'dsh-a2a-bridge', 'tasks.json')
export const MAX_STORED_TASKS = 100
const MAX_NOTE_SUMMARY_CHARS = 280

function summarizeText(text, maxChars = MAX_NOTE_SUMMARY_CHARS) {
  if (!text || typeof text !== 'string') return ''
  const singleLine = redactSecrets(text).replace(/\s+/g, ' ').trim()
  if (singleLine.length <= maxChars) return singleLine
  return `${singleLine.slice(0, Math.max(0, maxChars - 1))}…`
}

export class TaskStore {
  constructor({ storePath = DEFAULT_STORE_PATH, maxTasks = MAX_STORED_TASKS } = {}) {
    this.storePath = storePath || DEFAULT_STORE_PATH
    this.maxTasks = Number.isInteger(maxTasks) && maxTasks > 0 ? maxTasks : MAX_STORED_TASKS
    this.tasks = new Map()
    this.#load()
  }

  #load() {
    try {
      if (!existsSync(this.storePath)) return
      const data = JSON.parse(readFileSync(this.storePath, 'utf8'))
      if (Array.isArray(data?.tasks)) {
        for (const task of data.tasks.slice(-this.maxTasks)) {
          if (task?.id) this.tasks.set(task.id, task)
        }
      }
    } catch {
      // Ignore missing or corrupt store files on load.
    }
  }

  #enforceBound() {
    while (this.tasks.size > this.maxTasks) {
      const oldestKey = this.tasks.keys().next().value
      if (oldestKey === undefined) break
      this.tasks.delete(oldestKey)
    }
  }

  save() {
    try {
      this.#enforceBound()
      mkdirSync(path.dirname(this.storePath), { recursive: true })
      const tasks = Array.from(this.tasks.values()).slice(-this.maxTasks)
      const tmp = `${this.storePath}.${process.pid}.${Date.now()}.tmp`
      writeFileSync(tmp, JSON.stringify({ tasks }, null, 2), { mode: 0o600 })
      try {
        chmodSync(tmp, 0o600)
      } catch {
        // Ignore platforms that do not support chmodSync.
      }
      renameSync(tmp, this.storePath)
    } catch (err) {
      process.stderr.write(`[dsh-a2a-bridge] failed to persist tasks: ${err.message}\n`)
    }
  }

  get(taskId) {
    return this.tasks.get(taskId) || null
  }

  set(task) {
    if (!task?.id) return
    if (this.tasks.has(task.id)) {
      this.tasks.delete(task.id)
    }
    this.tasks.set(task.id, task)
    this.#enforceBound()
    this.save()
  }

  updateMetadata(taskId, patch = {}) {
    const task = this.tasks.get(taskId)
    if (!task) return null
    task.metadata = {
      ...(task.metadata || {}),
      ...patch,
    }
    this.save()
    return task
  }

  list({ limit = 20, peer } = {}) {
    let items = Array.from(this.tasks.values())
    if (peer) items = items.filter((t) => t.metadata?.target === peer)
    const boundedLimit = Number.isInteger(limit) && limit > 0 ? limit : 20
    return items
      .sort((a, b) => (b.status?.timestamp || '').localeCompare(a.status?.timestamp || ''))
      .slice(0, boundedLimit)
  }

  values() {
    return Array.from(this.tasks.values())
  }
}

export async function syncTaskNote({ stateBackend, task, summary } = {}) {
  const fallbackStatus = (mode, reason) => ({
    provider: stateBackend?.provider || 'local',
    mode,
    url: stateBackend?.url ?? null,
    reason,
  })

  if (!stateBackend || typeof stateBackend.boardCall !== 'function') {
    return {
      synced: false,
      stateBackend: fallbackStatus('disabled', 'stateBackend not configured'),
    }
  }

  const threadId = task?.metadata?.threadId
  if (!threadId) {
    return {
      synced: false,
      stateBackend: stateBackend.getStatusSnapshot?.() || fallbackStatus('online', null),
    }
  }

  if (stateBackend.configuredMode === 'none' || stateBackend.provider === 'local') {
    return {
      synced: false,
      stateBackend: stateBackend.getStatusSnapshot?.() || fallbackStatus('disabled', 'backend disabled'),
    }
  }

  const target = task.metadata?.target || 'unknown'
  const peerSessionId = task.metadata?.peerSessionId || null
  const state = task.status?.state || 'unknown'
  const conciseSummary = summarizeText(
    summary || task.status?.message?.parts?.[0]?.text || `Task ${state}.`,
  )

  const noteSegments = [
    `[a2a] taskId=${task.id}`,
    `target=${target}`,
    `state=${state}`,
  ]
  if (peerSessionId) noteSegments.push(`peerSessionId=${peerSessionId}`)
  if (conciseSummary) noteSegments.push(`summary=${conciseSummary}`)

  const noteText = redactSecrets(noteSegments.join(' | '))

  try {
    const res = await stateBackend.boardCall('note', {
      thread_id: threadId,
      content: noteText,
      summary: conciseSummary,
      taskId: task.id,
      target,
      peerSessionId,
      state,
    })

    const backendStatus = res?.stateBackend
      || stateBackend.getStatusSnapshot?.()
      || fallbackStatus(res?.ok === false ? 'degraded' : 'online', res?.error || null)

    return {
      synced: res?.ok !== false,
      stateBackend: backendStatus,
      ...(res?.ok === false && res?.error ? { error: redactSecrets(String(res.error)) } : {}),
    }
  } catch (err) {
    const reason = redactSecrets(err?.message || String(err))
    return {
      synced: false,
      stateBackend: stateBackend.getStatusSnapshot?.() || fallbackStatus('degraded', reason),
      error: reason,
    }
  }
}
