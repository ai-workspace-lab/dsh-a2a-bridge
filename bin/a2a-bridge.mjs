#!/usr/bin/env node
// bin/a2a-bridge.mjs — CLI entrypoint for @ai-workspace-lab/dsh-a2a-bridge.
// Subcommands:
//   mcp        Start the shared peer-neutral stdio MCP server (a2a_* + optional rag_* / board_*)
//   codex-mcp  Start the dedicated single-peer Codex-as-MCP stdio server (codex_run / codex_review)
//   serve      Start the A2A HTTP + JSON-RPC 2.0 gateway (loopback default 127.0.0.1:41410)
//   card       Print the local bridge Agent Card or fetch a remote peer Agent Card
//   peers      Probe Codex / AGY / DSH / State Backend / QMD PG TCP / remote peers
//   send       Dispatch a one-shot A2A task from the command line
//   rag        Query the configured neutral RAG backend

import { readFileSync } from 'node:fs'
import { A2ATaskManager, buildAgentCard, createA2AHttpServer } from '../lib/a2a-server.mjs'
import { extractTaskText, fetchRemoteAgentCard, getPeersStatus } from '../lib/adapters.mjs'
import { createStateBackend } from '../lib/backends/interface.mjs'
import { startCodexMcpStdioServer } from '../lib/codex-mcp-server.mjs'
import { startMcpStdioServer } from '../lib/mcp-server.mjs'

function parseFlag(args, name, fallback) {
  const idx = args.indexOf(name)
  if (idx >= 0 && idx + 1 < args.length) return args[idx + 1]
  return fallback
}

function parseRepeatedFlag(args, name) {
  const values = []
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === name && i + 1 < args.length) {
      for (const part of String(args[i + 1]).split(',')) {
        const trimmed = part.trim()
        if (trimmed) values.push(trimmed)
      }
      i += 1
    }
  }
  return values
}

function hasFlag(args, name) {
  return args.includes(name)
}

function printUsage(stream = process.stderr) {
  stream.write(
    [
      'Usage: dsh-a2a-bridge <command> [options]',
      '',
      'Commands:',
      '  mesh --config <file> [--host 127.0.0.1] [--port 41412] Start the standalone HTTP MCP-to-A2A bridge',
      '  mcp                                    Start shared peer-neutral stdio MCP server',
      '  codex-mcp                              Start dedicated single-peer Codex-as-MCP stdio server',
      '  serve [--host 127.0.0.1] [--port 41410] Start A2A HTTP + JSON-RPC 2.0 gateway',
      '  card [url]                             Print local Agent Card or fetch remote Agent Card',
      '  peers                                  Probe Codex, AGY, DSH, stateBackend, and remote peers',
      '  send --target <t> --prompt <p> [opts]  Dispatch an A2A task (--cwd, --sandbox, --mode, --model, --attach-rag, --collection, --rag-max-bytes, --thread-id, --remote-url, --context-id, --no-wait)',
      '  rag "<query>" [--collection <name>]    Query the configured neutral RAG backend',
      '',
    ].join('\n'),
  )
}

async function main() {
  const [command = 'mcp', ...rest] = process.argv.slice(2)

  if (command === '--help' || command === '-h' || command === 'help') {
    printUsage(process.stdout)
    return
  }

  switch (command) {
    case 'mesh': {
      const { createMeshServer } = await import('../lib/mesh.mjs')
      const configPath = parseFlag(rest, '--config')
      if (!configPath) throw new Error('mesh requires --config <file>')
      const host = parseFlag(rest, '--host', '127.0.0.1')
      const port = Number(parseFlag(rest, '--port', '41412'))
      const config = JSON.parse(readFileSync(configPath, 'utf8'))
      createMeshServer({ host, config }).listen(port, host)
      return
    }

    case 'mcp':
      startMcpStdioServer()
      return

    case 'codex-mcp':
      startCodexMcpStdioServer()
      return

    case 'serve': {
      const host = parseFlag(rest, '--host', process.env.A2A_DEFAULT_HOST || '127.0.0.1')
      const port = Number(parseFlag(rest, '--port', process.env.A2A_DEFAULT_PORT || 41410))
      const { server } = createA2AHttpServer({ host, port })
      server.listen(port, host, () => {
        process.stderr.write(`[dsh-a2a-bridge] A2A HTTP server listening on http://${host}:${port}\n`)
        process.stderr.write(`[dsh-a2a-bridge] Agent Card: http://${host}:${port}/.well-known/agent.json\n`)
      })
      return
    }

    case 'card': {
      const targetUrl = rest[0] && !rest[0].startsWith('--') ? rest[0] : null
      const card = targetUrl
        ? await fetchRemoteAgentCard(targetUrl)
        : buildAgentCard({
            host: process.env.A2A_DEFAULT_HOST || '127.0.0.1',
            port: Number(process.env.A2A_DEFAULT_PORT || 41410),
          })
      process.stdout.write(`${JSON.stringify(card, null, 2)}\n`)
      return
    }

    case 'peers': {
      const stateBackend = createStateBackend()
      const status = await getPeersStatus({ stateBackend })
      process.stdout.write(`${JSON.stringify(status, null, 2)}\n`)
      return
    }

    case 'send': {
      const target = parseFlag(rest, '--target', 'codex')
      const remoteUrl = parseFlag(rest, '--remote-url', undefined)
      const cwd = parseFlag(rest, '--cwd', process.cwd())
      const sandbox = parseFlag(rest, '--sandbox', 'read-only')
      const mode = parseFlag(rest, '--mode', 'plan')
      const model = parseFlag(rest, '--model', undefined)
      const contextId = parseFlag(rest, '--context-id', undefined)
      const attachRagQuery = parseFlag(rest, '--attach-rag', undefined)
      const ragCollections = parseRepeatedFlag(rest, '--collection')
      const ragMaxBytesRaw = parseFlag(rest, '--rag-max-bytes', undefined)
      const ragMaxBytes = ragMaxBytesRaw !== undefined ? Number(ragMaxBytesRaw) : undefined
      const threadId = parseFlag(rest, '--thread-id', undefined)
      const prompt = parseFlag(rest, '--prompt', '')
      const wait = !hasFlag(rest, '--no-wait')

      if (!prompt) {
        process.stderr.write(
          'Usage: dsh-a2a-bridge send --target <codex|agy|dsh> --prompt <text> [--cwd <dir>] [--sandbox read-only] [--attach-rag <query>] [--thread-id <id>]\n',
        )
        process.exitCode = 2
        return
      }

      const stateBackend = createStateBackend()
      const manager = new A2ATaskManager({ stateBackend })
      const task = await manager.createAndDispatch({
        target,
        remoteUrl,
        cwd,
        sandbox,
        mode,
        model,
        contextId,
        attachRagQuery,
        ragCollections: ragCollections.length > 0 ? ragCollections : undefined,
        ragMaxBytes,
        threadId,
        prompt,
        wait,
      })
      process.stdout.write(
        `${JSON.stringify({ task, text: extractTaskText(task), stateBackend: task.metadata?.stateBackend || stateBackend.getStatusSnapshot?.() || null }, null, 2)}\n`,
      )
      return
    }

    case 'rag': {
      const collections = parseRepeatedFlag(rest, '--collection')
      const limitRaw = parseFlag(rest, '--limit', undefined)
      const limit = limitRaw !== undefined ? Number(limitRaw) : undefined
      const positional = []
      for (let i = 0; i < rest.length; i += 1) {
        if (rest[i] === '--collection' || rest[i] === '--limit') {
          i += 1
          continue
        }
        if (rest[i].startsWith('--')) continue
        positional.push(rest[i])
      }
      const query = positional.join(' ').trim()
      if (!query) {
        process.stderr.write('Usage: dsh-a2a-bridge rag "<query>" [--collection <name>] [--limit <n>]\n')
        process.exitCode = 2
        return
      }
      const stateBackend = createStateBackend()
      const result = await stateBackend.ragQuery({
        query,
        ...(collections.length > 0 ? { collections } : {}),
        ...(Number.isInteger(limit) && limit > 0 ? { limit } : {}),
      })
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
      if (result?.ok === false) process.exitCode = 1
      return
    }

    default:
      process.stderr.write(`Unknown command: ${command}\n`)
      printUsage(process.stderr)
      process.exitCode = 2
  }
}

main().catch((err) => {
  process.stderr.write(`[dsh-a2a-bridge] fatal: ${err.message || err}\n`)
  process.exitCode = 1
})
