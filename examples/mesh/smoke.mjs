import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const here = fileURLToPath(new URL('.', import.meta.url))
const root = fileURLToPath(new URL('../../', import.meta.url))
const tmp = await mkdtemp(join(tmpdir(), 'a2a-mesh-'))
const children = []

function start(cmd, args) {
  const child = spawn(cmd, args, { stdio: ['ignore', 'ignore', 'inherit'] })
  const done = once(child, 'close').catch(() => {})
  children.push({ child, done })
}

async function eventually(action) {
  for (let attempt = 0; attempt < 80; attempt++) {
    const value = await action()
    if (value !== undefined) return value
    await sleep(100)
  }
  throw new Error('Timed out waiting for service or task')
}

try {
  const sockets = Array.from({ length: 3 }, () => createServer().listen(0, '127.0.0.1'))
  await Promise.all(sockets.map(socket => once(socket, 'listening')))
  const [python, go, mesh] = sockets.map(socket => socket.address().port)
  await Promise.all(sockets.map(socket => new Promise(resolve => socket.close(resolve))))
  const binary = join(tmp, 'go-agent')
  execFileSync('go', ['build', '-o', binary, join(here, 'go_agent.go')], { stdio: 'inherit' })
  const config = join(tmp, 'peers.json')
  await writeFile(config, JSON.stringify({
    python: { url: `http://127.0.0.1:${python}/a2a` },
    go: { url: `http://127.0.0.1:${go}/a2a` },
  }))
  start('python3', [join(here, 'python_agent.py'), '--port', String(python)])
  start(binary, ['-port', String(go)])
  start(process.execPath, [join(root, 'bin/a2a-bridge.mjs'), 'mesh', '--config', config, '--port', String(mesh)])

  let nextID = 0
  async function rpc(method, params = {}, { ready = false } = {}) {
    const id = ++nextID
    const notification = method.startsWith('notifications/')
    let response
    try {
      response = await fetch(`http://127.0.0.1:${mesh}/mcp`, {
        method: 'POST', signal: AbortSignal.timeout(3000),
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream',
          'mcp-protocol-version': '2025-11-25' },
        body: JSON.stringify({ jsonrpc: '2.0', method, params, ...(!notification && { id }) }),
      })
    } catch (error) {
      if (ready && error.cause?.code === 'ECONNREFUSED') return
      throw error
    }
    if (notification) return assert.equal(response.status, 202)
    const envelope = await response.json()
    assert.equal(envelope.id, id)
    assert.ok(envelope.result, JSON.stringify(envelope))
    return envelope.result
  }

  async function tool(name, args, { ready = false } = {}) {
    const result = await rpc('tools/call', { name, arguments: args })
    if (ready && result.isError) return
    assert.ok(!result.isError, JSON.stringify(result))
    return JSON.parse(result.content[0].text)
  }

  async function artifact(agent, taskId) {
    const task = await tool('a2a_task_get', { agent, taskId })
    if (task.status.state === 'completed') return task.artifacts[0].parts[0].text
    assert.equal(task.status.state, 'working')
  }

  async function exercise(agent, text, expected) {
    const card = await eventually(() => tool('a2a_agent_card', { agent }, { ready: true }))
    assert.equal(card.protocolVersion, '0.3.0')
    assert.ok(card.skills.length)
    const task = await tool('a2a_send', { agent, text })
    const current = await tool('a2a_task_get', { agent, taskId: task.id })
    assert.equal(current.status.state, 'working')
    const output = await eventually(() => artifact(agent, task.id))
    assert.equal(output, expected)
    const pending = await tool('a2a_send', { agent, text: 'cancel this task' })
    assert.equal((await tool('a2a_task_cancel', { agent, taskId: pending.id })).status.state, 'canceled')
    assert.equal((await tool('a2a_task_get', { agent, taskId: pending.id })).status.state, 'canceled')
    console.log(`${agent}: discovery, send, working, completed, artifact and cancel passed`)
    return output
  }

  const initialized = await eventually(() => rpc('initialize', { protocolVersion: '2025-11-25' }, { ready: true }))
  assert.equal(initialized.protocolVersion, '2025-11-25')
  await rpc('notifications/initialized')
  assert.equal((await rpc('tools/list')).tools.length, 5)
  assert.deepEqual((await tool('a2a_list_agents')).agents.sort(), ['go', 'python'])

  const goOutput = await exercise('go', 'one two three', 'ONE TWO THREE')
  const pythonOutput = await exercise('python', goOutput, '3')
  const reverse = await tool('a2a_send', { agent: 'go', text: `word count: ${pythonOutput}` })
  assert.equal(await eventually(() => artifact('go', reverse.id)), 'WORD COUNT: 3')
  console.log('Go → Python → Go artifacts through the same MCP endpoint passed')
} finally {
  for (const { child } of children) child.kill()
  await Promise.all(children.map(({ done }) => done))
  await rm(tmp, { recursive: true, force: true })
}
