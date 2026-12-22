import { createServer } from 'node:http'
import type { OutgoingHttpHeaders } from 'node:http'
import { randomUUID, timingSafeEqual } from 'node:crypto'

type PeerConfig = { url: string; cardUrl?: string; tokenEnv?: string }
type Peer = { rpc: URL; card: URL; token?: string }
type MeshOptions = {
  config?: Record<string, PeerConfig>
  env?: NodeJS.ProcessEnv
  host?: string
  token?: string
}
type MessageArguments = Record<string, string>

const versions = ['2025-11-25', '2025-06-18', '2025-03-26']
const limit = 1024 * 1024
const endpointFields = { agent: { type: 'string' } }
const taskFields = { ...endpointFields, taskId: { type: 'string' } }
const operations = {
  a2a_list_agents: ['List configured agent names.', {}, []],
  a2a_agent_card: ['Discover an agent’s public capabilities.', endpointFields, ['agent']],
  a2a_send: ['Send a message. Returns the remote task or message.', {
    ...endpointFields, text: { type: 'string' }, taskId: { type: 'string' },
    contextId: { type: 'string' }, messageId: { type: 'string' },
  }, ['agent', 'text']],
  a2a_task_get: ['Read remote task status and artifacts.', taskFields, ['agent', 'taskId']],
  a2a_task_cancel: ['Request cancellation of a remote task.', taskFields, ['agent', 'taskId']],
}

const tools = Object.entries(operations).map(([name, [description, properties, required]]) => ({
  name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false },
}))

async function readJson(stream: AsyncIterable<Uint8Array | string>) {
  const chunks = []
  let size = 0
  for await (const chunk of stream) {
    const bytes = Buffer.from(chunk)
    size += bytes.length
    if (size > limit) throw new Error('JSON body exceeds 1 MiB')
    chunks.push(bytes)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

function configuredUrl(value: string | URL) {
  const url = new URL(value)
  const local = ['127.0.0.1', '[::1]'].includes(url.hostname)
  if ((!local && url.protocol !== 'https:') ||
      !['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash || url.search) {
    throw new Error('Peer URLs must use HTTPS or loopback HTTP without credentials, query or fragment')
  }
  return url
}

function loadPeers(config: MeshOptions['config'], env: NodeJS.ProcessEnv): Map<string, Peer> {
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('Expected an agent map')
  return new Map(Object.entries(config).map(([name, entry]) => {
    if (!/^[a-zA-Z0-9_-]+$/.test(name)) throw new Error('Invalid agent name')
    const rpc = configuredUrl(entry.url)
    const card = configuredUrl(entry.cardUrl ?? new URL('/.well-known/agent-card.json', rpc))
    if (rpc.origin !== card.origin) throw new Error('Agent Card and RPC must share an origin')
    const token = entry.tokenEnv ? env[entry.tokenEnv] : undefined
    if (entry.tokenEnv && !token) throw new Error('Missing configured peer credential')
    return [name, { rpc, card, token }]
  }))
}

async function request(url: URL, { headers, ...options }: { headers?: Record<string, string>; method?: string; body?: string } = {}) {
  const response = await fetch(url, {
    ...options, redirect: 'error', signal: AbortSignal.timeout(10_000),
    headers: { accept: 'application/json', ...headers },
  })
  if (!response.ok) {
    await response.body?.cancel()
    throw new Error(`Agent returned HTTP ${response.status}`)
  }
  if (!response.body) throw new Error('Missing upstream response body')
  return readJson(response.body)
}

async function invoke(peers: Map<string, Peer>, name: string, args: MessageArguments = {}) {
  const tool = tools.find(tool => tool.name === name)
  if (!tool || !args || typeof args !== 'object' || Array.isArray(args) ||
      tool.inputSchema.required.some(key => !Object.hasOwn(args, key)) ||
      Object.entries(args).some(([key, value]) =>
        !Object.hasOwn(tool.inputSchema.properties, key) || typeof value !== 'string' || !value.trim())) {
    throw new Error('Unknown tool or invalid arguments')
  }
  if (name === 'a2a_list_agents') return { agents: [...peers.keys()] }
  const peer = peers.get(args.agent)
  if (!peer) throw new Error('Unknown configured agent')
  if (name === 'a2a_agent_card') return request(peer.card)

  const id = randomUUID()
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (peer.token) headers.authorization = `Bearer ${peer.token}`
  let method, params
  if (name === 'a2a_send') {
    method = 'message/send'
    const { taskId, contextId, text, messageId = randomUUID() } = args
    params = { message: {
      kind: 'message', messageId, role: 'user', parts: [{ kind: 'text', text }],
      ...(taskId && { taskId }), ...(contextId && { contextId }),
    }, configuration: { blocking: false } }
  } else {
    method = name === 'a2a_task_get' ? 'tasks/get' : 'tasks/cancel'
    params = { id: args.taskId }
  }
  const response = await request(peer.rpc, {
    method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  })
  if (response?.jsonrpc !== '2.0' || response.id !== id) throw new Error('Invalid A2A response')
  if (response.error) throw new Error(`A2A request failed (code ${Number(response.error.code)})`)
  if (!response.result || typeof response.result !== 'object') throw new Error('Missing A2A result')
  return response.result
}

export function createMeshServer({
  config, env = process.env, host = '127.0.0.1', token = env.A2A_BRIDGE_TOKEN,
}: MeshOptions = {}) {
  if (!['127.0.0.1', '::1'].includes(host) && !token) throw new Error('Remote listening requires A2A_BRIDGE_TOKEN')
  const peers = loadPeers(config, env)
  const expected = token ? Buffer.from(`Bearer ${token}`) : null

  return createServer({ requestTimeout: 15_000 }, async (req, res) => {
    const respond = (status: number, body?: object, headers?: OutgoingHttpHeaders) => {
      res.writeHead(status, { 'cache-control': 'no-store', ...(body && { 'content-type': 'application/json' }), ...headers })
      res.end(body ? JSON.stringify(body) : undefined)
    }
    if (req.url !== '/mcp') return respond(404)
    if (req.headers.origin) return respond(403)
    const auth = Buffer.from(req.headers.authorization ?? '')
    if (expected && (auth.length !== expected.length || !timingSafeEqual(auth, expected))) {
      return respond(401, undefined, { 'www-authenticate': 'Bearer' })
    }
    if (req.method !== 'POST') return respond(405, undefined, { allow: 'POST' })
    if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') return respond(415)
    if (req.headers['mcp-protocol-version'] && !versions.includes(req.headers['mcp-protocol-version'])) return respond(400)
    let message
    try {
      message = await readJson(req)
    } catch {
      if (!res.destroyed) respond(400)
      return
    }
    const rpc = { jsonrpc: '2.0', id: message?.id ?? null }
    if (message?.jsonrpc !== '2.0' || typeof message.method !== 'string') {
      return respond(400, { ...rpc, error: { code: -32600, message: 'Invalid Request' } })
    }
    if (message.id === undefined) return respond(202)
    let result
    switch (message.method) {
      case 'initialize': {
        const requested = message.params?.protocolVersion
        result = {
          protocolVersion: versions.includes(requested) ? requested : versions.at(-1),
          serverInfo: { name: 'dsh-a2a-mesh', version: '0.1.0' },
          capabilities: { tools: {} },
        }
        break
      }
      case 'ping': result = {}; break
      case 'tools/list': result = { tools }; break
      case 'tools/call': {
        try {
          const data = await invoke(peers, message.params?.name, message.params?.arguments)
          result = { content: [{ type: 'text', text: JSON.stringify(data) }] }
        } catch (error) {
          result = { isError: true, content: [{ type: 'text', text: error instanceof Error ? error.message : 'Agent request failed' }] }
        }
        break
      }
      default:
        return respond(200, { ...rpc, error: { code: -32601, message: 'Method not found' } })
    }
    respond(200, { ...rpc, result })
  })
}
