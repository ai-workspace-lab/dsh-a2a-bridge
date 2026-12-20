---
trigger: model_decision
description: Rules for multi-agent A2A delegation, strict separation between the shared neutral bridge and Codex-as-MCP, read-only defaults, zero-secret hygiene, and honest backend degradation in Antigravity.
---

# DSH A2A Bridge Collaboration Rules

When using `dsh-a2a-bridge` MCP servers (`bridge` and `codex`) in Antigravity:

1. **Enforce Role Separation (`bridge` vs. `codex`)**:
   - Use the **shared neutral `bridge` server** (`a2a_*`, `rag_*`, `board_*`) for peer-neutral A2A routing across Codex, AGY, DSH, and remote A2A peers, as well as backend-neutral RAG retrieval and shared task-board coordination.
   - Use the **dedicated `codex` server** (`codex_run`, `codex_review`) strictly as a single-peer wrapper when invoking local `codex-cli` directly. Never treat or document Codex-as-MCP as the shared multi-agent MCP hub.
2. **Read-Only Default & Explicit Write Authorization**:
   - Keep `codex_run` and `a2a_send(target="codex")` at `sandbox: "read-only"` and `a2a_send(target="agy")` at `mode: "plan"` by default.
   - Never escalate to `workspace-write`, `danger-full-access`, `accept-edits`, or `auto` without explicit human user approval. When write execution is explicitly approved, prefer an isolated `git worktree` path (`cwd`).
3. **Loopback-Only & Fail-Closed Network Boundaries**:
   - Keep the A2A HTTP gateway (`127.0.0.1:41410`) and local HTTP MCP state/RAG backend (`http://127.0.0.1:8182/mcp`) bound to loopback by default.
   - Any non-loopback A2A exposure or remote backend connection MUST use Bearer authentication injected strictly via environment variables (`A2A_BRIDGE_TOKEN`, `BRIDGE_BACKEND_TOKEN` / `QMD_HTTP_TOKEN`).
4. **Zero Secrets or Raw Dumps in A2A & Shared Board Entries**:
   - Never place credentials, API keys, Bearer tokens, PostgreSQL DSNs (`QMD_PG_URL`), private keys, or machine-specific user home paths into `a2a_send` prompts, `codex_run` prompts, `board_note`, `board_handoff`, or configuration files.
   - Keep `board_note` entries structured and minimal (task ID, target agent, `peerSessionId`, status, concise conclusion) — never paste full command logs, raw diffs, or environment variables.
5. **Report Peer & Neutral Backend Degradation Honestly**:
   - Never fabricate peer outputs or silently swallow unreachable endpoints.
   - When `stateBackend` reports `mode: "degraded"` or `mode: "disabled"` (falling back to local `~/.local/state/dsh-a2a-bridge/tasks.json`), or when `dsh`, `codex`, `agy`, or a remote A2A peer is unavailable, explicitly report the structured status and reason to the user.
