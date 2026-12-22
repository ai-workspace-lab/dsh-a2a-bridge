import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import path from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { CODEX_MCP_TOOLS } from '../lib/codex-mcp-server.mjs'
import { getNeutralMcpTools } from '../lib/mcp-server.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const CLI_PATH = path.resolve(__dirname, '../bin/a2a-bridge.mjs')

function runStdioMcpSession(args, messages, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_PATH, ...args], {
      env: {
        ...process.env,
        BRIDGE_BACKEND_MODE: 'none',
        ...extraEnv,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
    })

    let stdoutBuf = ''
    let stderrBuf = ''
    const responses = []

    const expectedResponseCount = messages.filter((m) => m.id !== undefined).length
    let closedStdin = false

    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL')
      } catch {
        // ignore
      }
      reject(new Error(`stdio MCP session timed out. stderr=${stderrBuf} responses=${JSON.stringify(responses)}`))
    }, 8_000)

    child.stdout.on('data', (chunk) => {
      stdoutBuf += chunk.toString('utf8')
      let idx
      while ((idx = stdoutBuf.indexOf('\n')) !== -1) {
        const line = stdoutBuf.slice(0, idx).trim()
        stdoutBuf = stdoutBuf.slice(idx + 1)
        if (!line) continue
        try {
          responses.push(JSON.parse(line))
        } catch (err) {
          clearTimeout(timer)
          child.kill('SIGKILL')
          reject(new Error(`Non-JSON line on stdout: ${line} (${err.message})`))
          return
        }
        if (!closedStdin && responses.length >= expectedResponseCount) {
          closedStdin = true
          child.stdin.end()
        }
      }
    })

    child.stderr.on('data', (chunk) => {
      stderrBuf += chunk.toString('utf8')
    })

    child.on('error', (err) => {
      clearTimeout(timer)
      reject(err)
    })

    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ code, responses, stderr: stderrBuf })
    })

    for (const msg of messages) {
      child.stdin.write(`${JSON.stringify(msg)}\n`)
    }
  })
}

describe('mcp-servers — strict role separation (unit)', () => {
  it('shared neutral MCP server exposes a2a_* + rag_* + board_* and hides codex_* by default', () => {
    const names = getNeutralMcpTools({ exposeBackendTools: true, enableCodexTools: false }).map((t) => t.name)

    for (const expected of [
      'a2a_peers',
      'a2a_agent_card',
      'a2a_send',
      'a2a_task_get',
      'a2a_task_list',
      'a2a_task_cancel',
      'rag_query',
      'rag_get',
      'rag_multi_get',
      'rag_status',
      'board_catalog',
      'board_list',
      'board_resume',
      'board_note',
      'board_claim',
      'board_release',
      'board_handoff',
    ]) {
      assert.ok(names.includes(expected), `expected neutral MCP tool ${expected}`)
    }

    assert.equal(names.includes('codex_run'), false, 'shared MCP server must NOT expose codex_run by default')
    assert.equal(names.includes('codex_review'), false, 'shared MCP server must NOT expose codex_review by default')
  })

  it('hides rag_* and board_* when exposeBackendTools is false while retaining a2a_*', () => {
    const names = getNeutralMcpTools({ exposeBackendTools: false, enableCodexTools: false }).map((t) => t.name)
    assert.ok(names.includes('a2a_peers'))
    assert.ok(names.includes('a2a_agent_card'))
    assert.ok(names.includes('a2a_send'))
    assert.equal(names.some((n) => n.startsWith('rag_')), false, 'rag_* must be hidden')
    assert.equal(names.some((n) => n.startsWith('board_')), false, 'board_* must be hidden')
    assert.equal(names.includes('codex_run'), false)
    assert.equal(names.includes('codex_review'), false)
  })

  it('dedicated codex-mcp-server exposes ONLY codex_run and codex_review', () => {
    const names = CODEX_MCP_TOOLS.map((t) => t.name).sort()
    assert.deepEqual(names, ['codex_review', 'codex_run'])
  })
})

describe('mcp-servers — end-to-end stdio JSON-RPC handshake', () => {
  it('dsh-a2a-bridge mcp handles initialize, tools/list, and tools/call a2a_agent_card', async () => {
    const { code, responses } = await runStdioMcpSession(
      ['mcp'],
      [
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '0.1.0' } },
        },
        { jsonrpc: '2.0', method: 'notifications/initialized', params: {} },
        { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
        { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'a2a_agent_card', arguments: {} } },
      ],
      { A2A_EXPOSE_BACKEND_TOOLS: '1', A2A_ENABLE_CODEX_TOOLS: '0' },
    )

    assert.equal(code, 0)
    assert.equal(responses.length, 3)

    const initResp = responses.find((r) => r.id === 1)
    assert.equal(initResp.result.protocolVersion, '2024-11-05')
    assert.ok(initResp.result.capabilities?.tools)

    const listResp = responses.find((r) => r.id === 2)
    const toolNames = listResp.result.tools.map((t) => t.name)
    assert.ok(toolNames.includes('a2a_agent_card'))
    assert.ok(toolNames.includes('rag_query'))
    assert.ok(toolNames.includes('board_list'))
    assert.equal(toolNames.includes('codex_run'), false)
    assert.equal(toolNames.includes('codex_review'), false)

    const callResp = responses.find((r) => r.id === 3)
    assert.equal(Boolean(callResp.result?.isError), false)
    const cardText = callResp.result.content.map((c) => c.text).join('\n')
    const card = JSON.parse(cardText)
    assert.equal(card.name, 'dsh-a2a-bridge')
    assert.equal(card.protocolVersion, '0.2.5')
    assert.ok(Array.isArray(card.skills))
    assert.ok(card.skills.some((s) => s.id === 'codex'))
    assert.ok(card.skills.some((s) => s.id === 'agy'))
    assert.ok(card.skills.some((s) => s.id === 'dsh'))
  })

  it('A2A_EXPOSE_BACKEND_TOOLS=0 and alias A2A_EXPOSE_QMD_TOOLS=0 hide rag_* and board_*', async () => {
    for (const envOverride of [
      { A2A_EXPOSE_BACKEND_TOOLS: '0', A2A_EXPOSE_QMD_TOOLS: '' },
      { A2A_EXPOSE_BACKEND_TOOLS: '', A2A_EXPOSE_QMD_TOOLS: '0' },
    ]) {
      const { code, responses } = await runStdioMcpSession(
        ['mcp'],
        [
          { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {} } },
          { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
        ],
        envOverride,
      )
      assert.equal(code, 0)
      const listResp = responses.find((r) => r.id === 2)
      const toolNames = listResp.result.tools.map((t) => t.name)
      assert.ok(toolNames.includes('a2a_peers'))
      assert.ok(toolNames.includes('a2a_send'))
      assert.equal(toolNames.some((n) => n.startsWith('rag_')), false, `rag_* should be hidden for ${JSON.stringify(envOverride)}`)
      assert.equal(toolNames.some((n) => n.startsWith('board_')), false, `board_* should be hidden for ${JSON.stringify(envOverride)}`)
    }
  })

  it('dsh-a2a-bridge codex-mcp exposes ONLY codex_run and codex_review over stdio', async () => {
    const { code, responses } = await runStdioMcpSession(
      ['codex-mcp'],
      [
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '0.1.0' } },
        },
        { jsonrpc: '2.0', method: 'notifications/initialized', params: {} },
        { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
      ],
    )

    assert.equal(code, 0)
    assert.equal(responses.length, 2)
    const listResp = responses.find((r) => r.id === 2)
    const toolNames = listResp.result.tools.map((t) => t.name).sort()
    assert.deepEqual(toolNames, ['codex_review', 'codex_run'])
  })
})
