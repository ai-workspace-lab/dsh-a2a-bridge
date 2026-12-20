---
name: a2a-bridge
description: Coordinate multi-agent work across Codex, Antigravity (AGY), DeepSeek Harness (DSH), and remote A2A peers using the shared neutral A2A bridge (`a2a_*`, `rag_*`, `board_*`) and the dedicated single-peer Codex-as-MCP wrapper (`codex_run`, `codex_review`). Use when inspecting peer health, delegating tasks, running Codex reviews, querying shared RAG knowledge, or syncing shared task board state.
---

# DSH A2A Bridge (Antigravity Skill)

This plugin exposes two cleanly separated MCP servers:

- **`bridge` (`dsh-a2a-bridge mcp`)** — Peer-neutral shared A2A interconnect (`a2a_*`) plus optional backend-neutral RAG (`rag_*`) and Task Board (`board_*`) tools.
- **`codex` (`dsh-a2a-bridge codex-mcp`)** — Dedicated single-peer Codex-as-MCP wrapper (`codex_run`, `codex_review`) for calling local `codex-cli` directly from Antigravity.

## Workflow

### 1. Check Peer & Neutral Backend Health (`a2a_peers`, `a2a_agent_card`)
- Call `a2a_peers` to inspect live availability for `codex`, `agy`, `dsh`, `remotePeers`, and `stateBackend` (default provider `qmd-http` at `http://127.0.0.1:8182/mcp`, generic `mcp-http`, or local `tasks.json` fallback).
- Call `a2a_agent_card` (with optional `url`) to inspect the local Bridge Agent Card or discover a remote A2A peer's `/.well-known/agent.json`.

### 2. Retrieve Knowledge & Coordinate via Neutral RAG / Board (`rag_*`, `board_*`)
When backend tool pass-through is enabled (`A2A_EXPOSE_BACKEND_TOOLS=1`, default):
- **RAG search**: use `rag_query`, `rag_get`, `rag_multi_get`, and `rag_status` to fetch relevant workspace docs through the pluggable `StateAndRagBackend`.
- **Shared Task Board**: use `board_resume` (by `cwd` or `thread_id`), `board_catalog`, and `board_list` to align with other agents; use `board_claim` / `board_release` to avoid concurrent file edits; record concise, secret-free outcomes with `board_note` and hand off next steps with `board_handoff`.
- If `stateBackend.mode` is `"degraded"` or `"disabled"`, continue A2A delegation using the local atomic task store (`~/.local/state/dsh-a2a-bridge/tasks.json`) and surface the degraded status honestly.

### 3. Delegate Across Peers via Shared A2A (`a2a_send`, `a2a_task_*`)
- Call `a2a_send` with:
  - `prompt` (required) and `target` (`"codex"`, `"agy"`, or `"dsh"`, default `"codex"`) or `remoteUrl` for an external A2A endpoint.
  - `cwd`, `contextId` (for continuing a session), `model`, `timeoutMs`, and `wait` (default `true`; set `false` for async dispatch).
  - Optional `attachRagQuery`, `ragCollections`, and `ragMaxBytes` (default `8192`) to inject bounded, redacted RAG context into the delegated prompt.
  - Optional `threadId` to automatically sync a redacted task summary note to the shared board on completion/failure/cancellation.
- Track or abort tasks with `a2a_task_get`, `a2a_task_list`, and `a2a_task_cancel`.

### 4. Invoke Codex Directly via Dedicated Codex-as-MCP (`codex_run`, `codex_review`)
- Use `codex_run` for direct single-peer `codex exec --json` execution:
  - Defaults to `sandbox: "read-only"`. Supports `cwd`, `model`, `resumeSessionId`, `ephemeral`, `attachRagQuery`, `ragCollections`, `ragMaxBytes`, `threadId`, and `timeoutMs`.
- Use `codex_review` for direct `codex review` analysis:
  - Supports `cwd`, `prompt`, `base`, `commit`, `uncommitted` (`true`/`false`), `model`, `threadId`, and `timeoutMs`.

## Safety & Hygiene Constraints

- **Read-only by default**: Keep `sandbox: "read-only"` (Codex) and `mode: "plan"` (AGY) unless the user explicitly approves write permissions (`workspace-write`, `danger-full-access`, `accept-edits`, or `auto`). Prefer an isolated `git worktree` when writing files.
- **Zero secrets**: Never include API keys, Bearer tokens, PostgreSQL DSNs, private keys, or personal home paths in prompts or `board_note` / `board_handoff` entries.
- **Honest status reporting**: Never fabricate responses when a peer (`dsh`, `codex`, `agy`, remote) or the HTTP state/RAG backend is offline; report the exact error and `stateBackend` status.
