---
name: a2a-bridge
description: Delegate tasks from Codex to Antigravity (AGY), DeepSeek Harness (DSH), and remote A2A peers, and collaborate through backend-neutral RAG and shared Task Board tools (`a2a_*`, `rag_*`, `board_*`).
---

# DSH A2A Bridge (Codex Skill)

Codex connects strictly to the **peer-neutral shared A2A bridge** (`dsh-a2a-bridge mcp`). This host bundle intentionally does **not** mount the single-peer `codex-mcp` wrapper.

## Workflow

### 1. Inspect Peer & Backend Readiness (`a2a_peers`, `a2a_agent_card`)
- Call `a2a_peers` to check availability for `agy`, `dsh`, `remotePeers`, and the pluggable `stateBackend` (default `qmd-http` at `http://127.0.0.1:8182/mcp`, generic `mcp-http`, or local fallback `tasks.json`).
- Call `a2a_agent_card` (with optional `url`) to inspect the local Bridge Agent Card or fetch a remote peer's `/.well-known/agent.json`.

### 2. Collaborate via Neutral RAG & Shared Task Board (`rag_*`, `board_*`)
When neutral backend tools are exposed (`A2A_EXPOSE_BACKEND_TOOLS=1`, default):
- **RAG retrieval**: call `rag_query`, `rag_get`, `rag_multi_get`, and `rag_status` to search shared workspace knowledge without coupling to a specific backend implementation.
- **Task Board coordination**: call `board_resume` (with `cwd` or `thread_id`), `board_catalog`, and `board_list` to load active multi-agent context; call `board_claim` / `board_release` around shared file ownership; record concise, secret-free milestones with `board_note` and hand off next steps with `board_handoff`.
- If `stateBackend.mode` is `"degraded"` or `"disabled"`, report the fallback honestly and continue A2A delegation against local atomic task persistence (`~/.local/state/dsh-a2a-bridge/tasks.json`).

### 3. Delegate Tasks to AGY, DSH, or Remote Peers (`a2a_send`, `a2a_task_*`)
- Call `a2a_send` to dispatch work:
  - **Antigravity (`target: "agy"`)**: defaults to non-destructive `mode: "plan"`. Pass `contextId` to continue an existing AGY conversation.
  - **DeepSeek Harness (`target: "dsh"`)**: routes through `DSH_A2A_URL` or `A2A_DSH_BIN` / `DSH_CLI_BIN`.
  - **Remote A2A peer**: pass `remoteUrl` (or a configured peer from `A2A_REMOTE_PEERS`).
  - Optionally pass `attachRagQuery`, `ragCollections`, and `ragMaxBytes` (default `8192`) to attach bounded, redacted RAG context, and `threadId` to auto-record a structured summary note on task completion.
  - Set `wait: false` for asynchronous submission, then monitor or stop work with `a2a_task_get`, `a2a_task_list`, and `a2a_task_cancel`.

## Safety & Compliance Constraints

- **Non-destructive defaults**: Keep `target: "agy"` at `mode: "plan"` (and any peer delegation read-only) unless the user explicitly approves write permissions (`accept-edits`, `auto`, `workspace-write`, or `danger-full-access`). Prefer isolated `git worktree` paths when write access is approved.
- **Zero secrets or raw dumps**: Never put API keys, Bearer tokens, PostgreSQL DSNs (`QMD_PG_URL`), private keys, machine-specific user home paths, full logs, or raw diffs into A2A prompts or `board_note` / `board_handoff` entries.
- **Fail loudly and honestly**: Never fabricate peer replies when `dsh`, `agy`, a remote peer, or the state/RAG HTTP backend is offline or unconfigured; surface the exact error and `stateBackend` status.
