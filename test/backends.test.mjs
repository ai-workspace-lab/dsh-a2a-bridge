import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'
import { after, describe, it } from 'node:test'
import { createStateBackend } from '../lib/backends/interface.mjs'
import { buildRagPromptPrefix } from '../lib/rag-context.mjs'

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

async function getClosedLoopbackPort() {
  const srv = net.createServer()
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve))
  const { port } = srv.address()
  await new Promise((resolve) => srv.close(resolve))
  return port
}

async function startMockQmdServer({ expectedToken = null, failMode = false } = {}) {
  const requests = []
  const sessionId = 'mock-qmd-session-42'

  const server = http.createServer(async (req, res) => {
    const body = await readJson(req)
    requests.push({
      method: req.method,
      url: req.url,
      headers: { ...req.headers },
      body,
    })

    if (failMode) {
      res.writeHead(503, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'service unavailable' }))
      return
    }

    if (expectedToken && req.headers.authorization !== `Bearer ${expectedToken}`) {
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id ?? null, error: { code: -32001, message: 'Unauthorized' } }))
      return
    }

    if (body.method === 'initialize') {
      res.writeHead(200, {
        'content-type': 'application/json',
        'mcp-session-id': sessionId,
      })
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: body.id,
        result: {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'mock-qmd-http', version: '2.8.3' },
        },
      }))
      return
    }

    if (body.method === 'notifications/initialized') {
      res.writeHead(202, { 'mcp-session-id': sessionId })
      res.end()
      return
    }

    if (body.method === 'tools/list') {
      res.writeHead(200, {
        'content-type': 'application/json',
        'mcp-session-id': sessionId,
      })
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: body.id,
        result: {
          tools: [
            { name: 'query' },
            { name: 'get' },
            { name: 'multi_get' },
            { name: 'status' },
            { name: 'task_catalog' },
            { name: 'task_board' },
            { name: 'task_resume' },
            { name: 'task_note' },
            { name: 'task_claim' },
            { name: 'task_release' },
            { name: 'task_handoff' },
          ],
        },
      }))
      return
    }

    if (body.method === 'tools/call') {
      const toolName = body.params?.name
      const args = body.params?.arguments || {}

      // Respond via SSE (text/event-stream) for multi_get and task_handoff to verify SSE parsing
      if (toolName === 'multi_get' || toolName === 'task_handoff') {
        const ssePayload = {
          jsonrpc: '2.0',
          id: body.id,
          result: {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  tool: toolName,
                  transport: 'sse',
                  echo: args,
                  docs: toolName === 'multi_get'
                    ? [{ path: 'docs/a.md', text: 'Doc A' }, { path: 'docs/b.md', text: 'Doc B' }]
                    : undefined,
                }),
              },
            ],
          },
        }
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'mcp-session-id': sessionId,
        })
        res.end(`event: message\ndata: ${JSON.stringify(ssePayload)}\n\n`)
        return
      }

      let payload
      switch (toolName) {
        case 'query':
          payload = {
            results: [
              {
                path: 'hot/architecture.md',
                title: 'Bridge Architecture',
                snippet: args.query === 'secret-doc'
                  ? `Token Bearer ${'eyJsecretToken1234567890.payload.sig'} and postgres://u:${'PassWord99'}@127.0.0.1:15432/qmd ` + 'A'.repeat(600)
                  : 'Neutral StateAndRagBackend with QMD HTTP preferred adapter.',
              },
            ],
          }
          break
        case 'get':
          payload = { path: args.path || 'hot/architecture.md', content: 'Full document body.' }
          break
        case 'status':
          payload = { ok: true, collections: ['hot', 'knowledge-reference'], indexedDocs: 12 }
          break
        case 'task_board':
          payload = { tasks: [{ thread_id: 'thr-1', title: 'Phase 1', status: 'in_progress' }] }
          break
        case 'task_note':
          payload = { recorded: true, receivedArgs: args }
          break
        default:
          payload = { tool: toolName, receivedArgs: args }
          break
      }

      res.writeHead(200, {
        'content-type': 'application/json',
        'mcp-session-id': sessionId,
      })
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: body.id,
        result: {
          content: [{ type: 'text', text: JSON.stringify(payload) }],
        },
      }))
      return
    }

    res.writeHead(400, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id ?? null, error: { code: -32601, message: 'Unknown method' } }))
  })

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  return {
    server,
    url: `http://127.0.0.1:${port}/mcp`,
    requests,
    sessionId,
    close: () => new Promise((resolve) => server.close(resolve)),
  }
}

describe('backends — QMD Streamable HTTP online, SSE, and redaction', () => {
  let mock
  const token = 'mock-backend-bearer-token'

  after(async () => {
    if (mock) await mock.close()
  })

  it('connects to mock QMD /mcp, caches Mcp-Session-Id, maps rag_* & board_* (JSON + SSE), and redacts board note secrets', async () => {
    mock = await startMockQmdServer({ expectedToken: token })
    const backend = createStateBackend({
      mode: 'auto',
      provider: 'qmd-http',
      url: mock.url,
      token,
      timeoutMs: 2000,
      ragTimeoutMs: 3000,
    })

    const health = await backend.health()
    assert.equal(health.ok, true)
    assert.equal(health.mode, 'online')
    assert.equal(health.provider, 'qmd-http')

    const qRes = await backend.ragQuery({ query: 'architecture', collections: ['hot'] })
    assert.equal(qRes.ok, true)
    assert.equal(qRes.stateBackend?.mode, 'online')

    const getRes = await backend.ragGet({ path: 'hot/architecture.md' })
    assert.equal(getRes.ok, true)

    // multi_get returns text/event-stream SSE response
    const multiRes = await backend.ragMultiGet({ paths: ['docs/a.md', 'docs/b.md'] })
    assert.equal(multiRes.ok, true)
    assert.match(JSON.stringify(multiRes), /Doc A/)

    const statusRes = await backend.ragStatus()
    assert.equal(statusRes.ok, true)

    const boardRes = await backend.boardCall('list', { status: 'open' })
    assert.equal(boardRes.ok, true)

    // boardCall('note', ...) must redact secrets before sending over HTTP
    const rawSecret = 'gho_' + 'SecretLeakTestToken1234567890abcdef'
    const rawPg = 'postgres://admin:' + 'DbPass123@127.0.0.1:15432/qmd'
    const noteRes = await backend.boardCall('note', {
      thread_id: 'thr-1',
      note: `Completed check. leak1=${rawSecret} leak2=${rawPg}`,
    })
    assert.equal(noteRes.ok, true)

    // task_handoff returns SSE response and should also redact secrets
    const handoffRes = await backend.boardCall('handoff', {
      thread_id: 'thr-1',
      next_action: `Verify with sk-${'SuperSecretKey1234567890abcdef'}`,
    })
    assert.equal(handoffRes.ok, true)

    // Inspect recorded HTTP requests
    const toolCalls = mock.requests.filter((r) => r.body.method === 'tools/call')
    const calledToolNames = toolCalls.map((r) => r.body.params.name)
    assert.ok(calledToolNames.includes('query'))
    assert.ok(calledToolNames.includes('get'))
    assert.ok(calledToolNames.includes('multi_get'))
    assert.ok(calledToolNames.includes('status'))
    assert.ok(calledToolNames.includes('task_board'))
    assert.ok(calledToolNames.includes('task_note'))
    assert.ok(calledToolNames.includes('task_handoff'))

    // Verify Mcp-Session-Id was re-sent after initialize
    assert.ok(toolCalls.every((r) => r.headers['mcp-session-id'] === mock.sessionId))
    // Verify Bearer token was sent
    assert.ok(toolCalls.every((r) => r.headers.authorization === `Bearer ${token}`))

    // Verify secrets were redacted BEFORE hitting HTTP server
    const noteReq = toolCalls.find((r) => r.body.params.name === 'task_note')
    const serializedNoteArgs = JSON.stringify(noteReq.body.params.arguments)
    assert.equal(serializedNoteArgs.includes(rawSecret), false, 'gho_ secret must be redacted before task_note')
    assert.equal(serializedNoteArgs.includes('DbPass123'), false, 'PG password must be redacted before task_note')

    const handoffReq = toolCalls.find((r) => r.body.params.name === 'task_handoff')
    const serializedHandoffArgs = JSON.stringify(handoffReq.body.params.arguments)
    assert.equal(serializedHandoffArgs.includes('SuperSecretKey1234567890abcdef'), false, 'sk- secret must be redacted before task_handoff')
  })
})

describe('backends — offline auto-degradation, circuit breaker, and mode=none', () => {
  it('auto-degrades quickly on closed loopback port and engages circuit breaker', async () => {
    const closedPort = await getClosedLoopbackPort()
    const backend = createStateBackend({
      mode: 'auto',
      provider: 'qmd-http',
      url: `http://127.0.0.1:${closedPort}/mcp`,
      timeoutMs: 800,
      ragTimeoutMs: 800,
      circuitCooldownMs: 30_000,
    })

    const first = await backend.ragQuery({ query: 'hello' })
    assert.equal(first.ok, false)
    assert.equal(first.degraded, true)
    assert.equal(first.stateBackend?.mode, 'degraded')

    const t0 = Date.now()
    const second = await backend.boardCall('list', {})
    const elapsed = Date.now() - t0
    assert.equal(second.ok, false)
    assert.equal(second.degraded, true)
    assert.equal(second.stateBackend?.mode, 'degraded')
    assert.ok(elapsed < 100, `expected circuit breaker fast-fail (<100ms), took ${elapsed}ms`)
  })

  it('circuit breaker avoids redundant network hits after failure', async () => {
    const failingMock = await startMockQmdServer({ failMode: true })
    try {
      const backend = createStateBackend({
        mode: 'auto',
        provider: 'qmd-http',
        url: failingMock.url,
        timeoutMs: 1000,
        circuitCooldownMs: 30_000,
      })

      const first = await backend.ragStatus()
      assert.equal(first.ok, false)
      assert.equal(first.degraded, true)
      const countAfterFirst = failingMock.requests.length
      assert.ok(countAfterFirst >= 1)

      const second = await backend.ragQuery({ query: 'should-short-circuit' })
      assert.equal(second.ok, false)
      assert.equal(second.degraded, true)
      assert.equal(failingMock.requests.length, countAfterFirst, 'circuit breaker must short-circuit without new HTTP requests')
    } finally {
      await failingMock.close()
    }
  })

  it('returns mode=disabled when configured with BRIDGE_BACKEND_MODE=none', async () => {
    const backend = createStateBackend({ mode: 'none' })
    const health = await backend.health()
    assert.equal(health.mode, 'disabled')
    assert.equal(backend.getStatusSnapshot().mode, 'disabled')

    const res = await backend.ragQuery({ query: 'anything' })
    assert.equal(res.ok, false)
    assert.equal(res.stateBackend?.mode, 'disabled')
  })
})

describe('rag-context.mjs — buildRagPromptPrefix', () => {
  it('truncates to maxBytes, redacts secrets, and degrades gracefully when offline', async () => {
    const mock = await startMockQmdServer()
    try {
      const onlineBackend = createStateBackend({
        mode: 'auto',
        provider: 'qmd-http',
        url: mock.url,
        timeoutMs: 2000,
        ragTimeoutMs: 3000,
      })

      const maxBytes = 256
      const { prefix, ragContext, stateBackend } = await buildRagPromptPrefix({
        backend: onlineBackend,
        query: 'secret-doc',
        collections: ['hot'],
        maxBytes,
      })

      assert.equal(ragContext.attached, true)
      assert.equal(ragContext.truncated, true)
      assert.ok(ragContext.bytes <= maxBytes, `expected bytes <= ${maxBytes}, got ${ragContext.bytes}`)
      assert.ok(Buffer.byteLength(prefix, 'utf8') > 0)
      assert.equal(prefix.includes('eyJsecretToken1234567890'), false, 'Bearer token must be redacted in RAG prefix')
      assert.equal(prefix.includes('PassWord99'), false, 'PG password must be redacted in RAG prefix')
      assert.equal(stateBackend?.mode, 'online')
    } finally {
      await mock.close()
    }

    const closedPort = await getClosedLoopbackPort()
    const offlineBackend = createStateBackend({
      mode: 'auto',
      provider: 'qmd-http',
      url: `http://127.0.0.1:${closedPort}/mcp`,
      timeoutMs: 500,
      ragTimeoutMs: 500,
    })

    const offlineResult = await buildRagPromptPrefix({
      backend: offlineBackend,
      query: 'anything',
      maxBytes: 512,
    })
    assert.equal(offlineResult.prefix, '')
    assert.equal(offlineResult.ragContext.attached, false)
    assert.equal(offlineResult.stateBackend?.mode, 'degraded')
  })
})
