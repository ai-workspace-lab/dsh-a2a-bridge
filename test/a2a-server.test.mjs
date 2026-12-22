import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, describe, it } from 'node:test'
import { A2ATaskManager, createA2AHttpServer } from '../lib/a2a-server.mjs'
import { runCodex } from '../lib/adapters.mjs'
import { createStateBackend } from '../lib/backends/interface.mjs'

function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'))
      } catch (err) {
        reject(err)
      }
    })
    req.on('error', reject)
  })
}

async function startMockBackendServer() {
  const noteCalls = []
  const queryCalls = []

  const server = http.createServer(async (req, res) => {
    const body = await readJson(req)
    if (body.method === 'initialize') {
      res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'a2a-test-sess' })
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: body.id,
        result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'mock-qmd', version: '2.8.3' } },
      }))
      return
    }
    if (body.method === 'notifications/initialized') {
      res.writeHead(202, { 'mcp-session-id': 'a2a-test-sess' })
      res.end()
      return
    }
    if (body.method === 'tools/call') {
      const name = body.params?.name
      const args = body.params?.arguments || {}
      if (name === 'query') {
        queryCalls.push(args)
        const payload = {
          results: [
            {
              path: 'hot/context.md',
              title: 'Phase 1 Context',
              snippet: `Architecture summary with secret Bearer ${'eyJmockRagSecretToken99999.body.sig'} ` + 'X'.repeat(500),
            },
          ],
        }
        res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'a2a-test-sess' })
        res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: JSON.stringify(payload) }] } }))
        return
      }
      if (name === 'task_note') {
        noteCalls.push(args)
        res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'a2a-test-sess' })
        res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: JSON.stringify({ ok: true }) }] } }))
        return
      }
      if (name === 'status') {
        res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'a2a-test-sess' })
        res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: JSON.stringify({ ok: true }) }] } }))
        return
      }
    }
    res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'a2a-test-sess' })
    res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id ?? null, result: { content: [{ type: 'text', text: '{}' }] } }))
  })

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    noteCalls,
    queryCalls,
    close: () => new Promise((resolve) => server.close(resolve)),
  }
}

describe('a2a-server — fail-closed security check', () => {
  it('throws when binding non-loopback host without Bearer token', () => {
    assert.throws(
      () => createA2AHttpServer({ host: '0.0.0.0', token: null }),
      /token|loopback|auth/i,
    )
    assert.throws(
      () => createA2AHttpServer({ host: '192.168.1.10', token: '' }),
      /token|loopback|auth/i,
    )
  })

  it('allows non-loopback host configuration when Bearer token is provided', () => {
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'dsh-a2a-failclosed-'))
    try {
      const storePath = path.join(tmpDir, 'tasks.json')
      const stateBackend = createStateBackend({ mode: 'none' })
      const taskManager = new A2ATaskManager({ storePath, stateBackend })
      const instance = createA2AHttpServer({ host: '0.0.0.0', port: 0, token: 'strong-test-token', taskManager })
      assert.ok(instance.server)
      instance.server.close()
    } finally {
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})

describe('a2a-server — HTTP endpoints, Bearer auth, RAG injection, board note sync, and cancel', () => {
  const tmpDir = mkdtempSync(path.join(tmpdir(), 'dsh-a2a-server-test-'))
  const authToken = 'bridge-secret-token-42'
  let httpServer
  let baseUrl
  let mockBackend
  const receivedAdapterCalls = []
  let cancelObserved = false

  after(async () => {
    if (httpServer) await new Promise((resolve) => httpServer.close(resolve))
    if (mockBackend) await mockBackend.close()
    rmSync(tmpDir, { recursive: true, force: true })
  })

  it('serves health, agent cards, enforces Bearer auth, dispatches with RAG + board.note, and cancels in-flight tasks', async () => {
    mockBackend = await startMockBackendServer()
    const stateBackend = createStateBackend({
      mode: 'auto',
      provider: 'qmd-http',
      url: mockBackend.url,
      timeoutMs: 2000,
      ragTimeoutMs: 3000,
    })

    const mockAdapters = {
      runCodex: async (opts) => {
        receivedAdapterCalls.push(opts)
        if (opts.prompt.includes('SLEEP_UNTIL_CANCEL')) {
          return new Promise((resolve) => {
            const onAbort = () => {
              cancelObserved = true
              resolve({
                ok: false,
                peer: 'codex',
                threadId: null,
                sandbox: opts.sandbox,
                exitCode: null,
                timedOut: false,
                aborted: true,
                eventsCount: 0,
                lastMessage: '',
                error: 'aborted',
              })
            }
            if (opts.signal?.aborted) {
              onAbort()
              return
            }
            opts.signal?.addEventListener('abort', onAbort, { once: true })
          })
        }

        const leakedSecret = 'gho_' + 'AdapterOutputSecret1234567890abcdef'
        return {
          ok: true,
          peer: 'codex',
          threadId: 'codex-thread-99',
          sandbox: opts.sandbox || 'read-only',
          exitCode: 0,
          timedOut: false,
          aborted: false,
          eventsCount: 3,
          lastMessage: `Audit finished cleanly. token=${leakedSecret}`,
          error: null,
        }
      },
    }

    const taskManager = new A2ATaskManager({
      storePath: path.join(tmpDir, 'tasks.json'),
      stateBackend,
      adapters: mockAdapters,
    })

    const built = createA2AHttpServer({
      host: '127.0.0.1',
      port: 0,
      token: authToken,
      taskManager,
      stateBackend,
    })
    httpServer = built.server
    await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve))
    const { port } = httpServer.address()
    baseUrl = `http://127.0.0.1:${port}`

    // 1. GET /health (no auth required)
    const healthResp = await fetch(`${baseUrl}/health`)
    assert.equal(healthResp.status, 200)
    const healthJson = await healthResp.json()
    assert.equal(healthJson.ok, true)
    assert.ok(healthJson.stateBackend)

    // 2. GET /.well-known/agent.json and /.well-known/agent-card.json
    const cardResp1 = await fetch(`${baseUrl}/.well-known/agent.json`)
    assert.equal(cardResp1.status, 200)
    const card1 = await cardResp1.json()
    assert.equal(card1.name, 'dsh-a2a-bridge')
    assert.equal(card1.protocolVersion, '0.2.5')

    const cardResp2 = await fetch(`${baseUrl}/.well-known/agent-card.json`)
    assert.equal(cardResp2.status, 200)
    const card2 = await cardResp2.json()
    assert.deepEqual(card2, card1)

    // 3. Bearer auth check on POST /a2a: 401 without token or with bad token
    const unauthResp = await fetch(`${baseUrl}/a2a`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tasks/list', params: {} }),
    })
    assert.equal(unauthResp.status, 401)
    const unauthBody = await unauthResp.json()
    assert.equal(unauthBody.error?.code, -32001)

    const badAuthResp = await fetch(`${baseUrl}/a2a`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer wrong-token' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tasks/list', params: {} }),
    })
    assert.equal(badAuthResp.status, 401)

    const rpc = async (method, params = {}, id = 1) => {
      const resp = await fetch(`${baseUrl}/a2a`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${authToken}`,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
      })
      assert.equal(resp.status, 200)
      return resp.json()
    }

    // 4. POST /a2a message/send with attachRagQuery + threadId
    const sendRes = await rpc('message/send', {
      message: {
        role: 'user',
        parts: [{ kind: 'text', text: 'Inspect phase1 contract' }],
      },
      metadata: {
        target: 'codex',
        attachRagQuery: 'architecture',
        ragMaxBytes: 256,
        threadId: 'thr-a2a-01',
      },
    }, 10)

    assert.equal(sendRes.error, undefined)
    const completedTask = sendRes.result
    assert.equal(completedTask.status.state, 'completed')
    assert.equal(completedTask.metadata.peerSessionId, 'codex-thread-99')

    // Verify RAG query ran and injected redacted, truncated context into adapter prompt
    assert.equal(mockBackend.queryCalls.length, 1)
    assert.equal(receivedAdapterCalls.length, 1)
    const dispatchedPrompt = receivedAdapterCalls[0].prompt
    assert.ok(dispatchedPrompt.includes('Inspect phase1 contract'))
    assert.ok(dispatchedPrompt.includes('Architecture summary') || dispatchedPrompt.includes('hot/context.md'))
    assert.equal(dispatchedPrompt.includes('eyJmockRagSecretToken99999'), false, 'RAG secret must be redacted before injection')
    assert.ok(Buffer.byteLength(dispatchedPrompt, 'utf8') < 700, 'Injected RAG context must be truncated near ragMaxBytes')

    // Verify automatic board.note was called on completion and secrets were redacted
    assert.ok(mockBackend.noteCalls.length >= 1, 'expected automatic board.note call when threadId is set')
    const serializedNote = JSON.stringify(mockBackend.noteCalls[mockBackend.noteCalls.length - 1])
    assert.ok(serializedNote.includes('thr-a2a-01'))
    assert.equal(serializedNote.includes('AdapterOutputSecret1234567890abcdef'), false, 'secret must be redacted in automatic board.note')

    // 5. tasks/get and tasks/list
    const getRes = await rpc('tasks/get', { id: completedTask.id }, 11)
    assert.equal(getRes.result.id, completedTask.id)
    assert.equal(getRes.result.status.state, 'completed')

    const listRes = await rpc('tasks/list', { limit: 10 }, 12)
    assert.ok(Array.isArray(listRes.result.tasks))
    assert.ok(listRes.result.tasks.some((t) => t.id === completedTask.id))

    // 6. tasks/cancel on an in-flight async task
    const asyncSendRes = await rpc('message/send', {
      message: {
        role: 'user',
        parts: [{ kind: 'text', text: 'SLEEP_UNTIL_CANCEL' }],
      },
      metadata: {
        target: 'codex',
        wait: false,
      },
    }, 13)
    const runningTaskId = asyncSendRes.result.id
    assert.ok(runningTaskId)

    // Give event loop a tick to enter working state
    await new Promise((resolve) => setTimeout(resolve, 25))

    const cancelRes = await rpc('tasks/cancel', { id: runningTaskId }, 14)
    assert.equal(cancelRes.result.id, runningTaskId)
    assert.equal(cancelRes.result.status.state, 'canceled')

    await new Promise((resolve) => setTimeout(resolve, 25))
    assert.equal(cancelObserved, true, 'expected mock adapter AbortSignal to fire on tasks/cancel')
  })
})

describe('adapters.mjs — runCodex with fake codex binary (read-only default, JSONL parsing, scrubEnv)', () => {
  it('defaults to read-only sandbox, extracts threadId & lastMessage from JSONL, and scrubs sensitive env vars', async () => {
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'dsh-a2a-fake-codex-'))
    const fakeCodexPath = path.join(tmpDir, 'fake-codex.mjs')
    const capturedPath = path.join(tmpDir, 'captured.json')

    const script = `#!/usr/bin/env node
import { writeFileSync } from 'node:fs'

const args = process.argv.slice(2)
const outIdx = args.indexOf('-o')
const outFile = outIdx !== -1 ? args[outIdx + 1] : null

const sensitiveSeen = {
  VAULT_TOKEN: 'VAULT_TOKEN' in process.env,
  GITHUB_TOKEN: 'GITHUB_TOKEN' in process.env,
  QMD_PG_URL: 'QMD_PG_URL' in process.env,
  A2A_BRIDGE_TOKEN: 'A2A_BRIDGE_TOKEN' in process.env,
  AWS_SECRET_ACCESS_KEY: 'AWS_SECRET_ACCESS_KEY' in process.env,
}

writeFileSync(${JSON.stringify(capturedPath)}, JSON.stringify({ args, sensitiveSeen }))

console.log(JSON.stringify({ type: 'thread.started', thread_id: 'thr-fake-codex-777' }))
console.log(JSON.stringify({
  type: 'item.completed',
  item: { type: 'agent_message', text: 'Fake Codex JSONL message OK' },
}))
console.log(JSON.stringify({ type: 'turn.completed' }))

if (outFile) {
  writeFileSync(outFile, 'Fake Codex JSONL message OK')
}
`
    writeFileSync(fakeCodexPath, script, { mode: 0o755 })
    chmodSync(fakeCodexPath, 0o755)

    const prevEnv = {
      A2A_CODEX_BIN: process.env.A2A_CODEX_BIN,
      VAULT_TOKEN: process.env.VAULT_TOKEN,
      GITHUB_TOKEN: process.env.GITHUB_TOKEN,
      QMD_PG_URL: process.env.QMD_PG_URL,
      A2A_BRIDGE_TOKEN: process.env.A2A_BRIDGE_TOKEN,
      AWS_SECRET_ACCESS_KEY: process.env.AWS_SECRET_ACCESS_KEY,
    }

    try {
      process.env.A2A_CODEX_BIN = fakeCodexPath
      process.env.VAULT_TOKEN = 'hvs.' + 'should-be-scrubbed'
      process.env.GITHUB_TOKEN = 'ghp_' + 'shouldbescrubbed123456'
      process.env.QMD_PG_URL = ['postgres:', '//u', ':p@127.0.0.1:15432/qmd'].join('')
      process.env.A2A_BRIDGE_TOKEN = 'bridge-token-should-be-scrubbed'
      process.env.AWS_SECRET_ACCESS_KEY = 'aws-key-should-be-scrubbed'

      const res = await runCodex({
        prompt: 'summarize architecture',
        cwd: tmpDir,
        // intentionally omit sandbox to verify read-only default
      })

      assert.equal(res.ok, true, `expected ok=true, got error=${res.error}`)
      assert.equal(res.peer, 'codex')
      assert.equal(res.sandbox, 'read-only')
      assert.equal(res.threadId, 'thr-fake-codex-777')
      assert.equal(res.lastMessage, 'Fake Codex JSONL message OK')
      assert.ok(res.eventsCount >= 3)

      const { readFileSync } = await import('node:fs')
      const captured = JSON.parse(readFileSync(capturedPath, 'utf8'))
      assert.equal(captured.args[0], 'exec')
      assert.ok(captured.args.includes('--json'))
      const sIdx = captured.args.indexOf('-s')
      assert.ok(sIdx !== -1, 'expected -s sandbox flag')
      assert.equal(captured.args[sIdx + 1], 'read-only')

      assert.deepEqual(captured.sensitiveSeen, {
        VAULT_TOKEN: false,
        GITHUB_TOKEN: false,
        QMD_PG_URL: false,
        A2A_BRIDGE_TOKEN: false,
        AWS_SECRET_ACCESS_KEY: false,
      })

      // Also verify invalid sandbox value falls back to read-only
      const fallbackRes = await runCodex({
        prompt: 'invalid sandbox check',
        cwd: tmpDir,
        sandbox: 'root-unrestricted',
      })
      assert.equal(fallbackRes.ok, true)
      assert.equal(fallbackRes.sandbox, 'read-only')
    } finally {
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})
