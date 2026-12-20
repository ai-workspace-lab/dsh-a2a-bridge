# AGENTS.md — `@ai-workspace-lab/dsh-a2a-bridge`

This file defines the engineering discipline, architecture invariants, and safety boundaries for contributors and coding agents working in `ai-workspace-lab/dsh-a2a-bridge`.

Read [docs/MULTI-AGENT-ARCHITECTURE.md](docs/MULTI-AGENT-ARCHITECTURE.md), [docs/PROTOCOL.md](docs/PROTOCOL.md), [docs/SECURITY-AND-COMPLIANCE.md](docs/SECURITY-AND-COMPLIANCE.md), and [docs/ROADMAP.md](docs/ROADMAP.md) before modifying code or host integrations.

---

## 1. Architecture Invariants (Aligned with `dsh-chat-import`)

- **D1 — Pure ESM, Zero-Dependency Core**: Keep the runtime core, MCP Server, A2A HTTP/JSON-RPC server, pluggable HTTP MCP backend client, and CLI in pure Node.js ESM (`engines.node >= 22`) with zero third-party runtime dependencies.
- **D2 — Strict Role Separation (Codex-as-MCP ≠ Shared MCP Server)**:
  - **Shared Bridge (`mcp` / `serve`)** is peer-neutral: Codex, AGY, DSH, and remote A2A peers connect to it as equal participants for A2A routing (`a2a_*`) and optional neutral RAG / Task Board capabilities (`rag_*`, `board_*`).
  - **Codex-as-MCP (`codex-mcp`)** is a dedicated, single-peer wrapper exposing `codex-cli` (`codex_run`, `codex_review`) as an MCP Server for external callers (such as AGY or DSH). Do NOT treat or couple Codex-as-MCP as the shared multi-agent MCP hub.
- **D3 — Protocol Core Decoupled from Both Hosts and Backends**:
  - `lib/` must never import Cordis, Antigravity, or Codex host internals. Host-specific manifests and adapters live strictly under `integrations/` and `src/`.
  - Core A2A / MCP orchestration MUST remain **backend-neutral** via the pluggable `StateAndRagBackend` interface (`lib/backends/`). QMD HTTP (`http://127.0.0.1:8182/mcp`) is the preferred optional backend adapter, not a hard-coded core dependency.
- **D4 — Fail Loudly & Report Degradation Honestly**: Never fabricate peer responses or swallow unreachable endpoints. When `dsh` is unconfigured, the optional state/RAG backend (`:8182/mcp`) is offline, PG (`:15432`) is down, or a peer returns an error, surface structured status and `stateBackend: { provider, mode: "degraded", reason }` explicitly.
- **D12 — Read-Only Default & Non-Destructive Execution**:
  - `codex_run` and `a2a_send(target="codex")` MUST default to `sandbox: "read-only"`.
  - `a2a_send(target="agy")` MUST default to `mode: "plan"`.
  - Write permissions (`workspace-write`, `danger-full-access`, `accept-edits`) require explicit caller approval and should prefer isolated `git worktree` execution when touching repository files.
- **D21 — Single Source of Truth for Contracts**: Tool schemas, A2A Agent Card definitions, error codes, and secret-redaction rules live in one canonical module and drive stdio MCP, HTTP `/mcp`, A2A HTTP `/a2a`, CLI, and DSH Cordis hosts together.

---

## 2. Security & Reliability Boundaries

1. **Loopback by default**: A2A HTTP (`127.0.0.1:41410`) and Sidecar UI MUST bind to `127.0.0.1` by default. Any remote exposure requires `A2A_BRIDGE_TOKEN` Bearer authentication.
2. **Zero secrets on disk or in shared boards**:
   - Never commit or write PostgreSQL DSNs, passwords (`QMD_PG_URL`), API keys, Bearer tokens, or private keys into repo files, config templates, `tasks.json`, or board `note` entries.
   - Prefer local loopback HTTP backend (`http://127.0.0.1:8182/mcp`); remote backend auth MUST be injected via environment variable (`BRIDGE_BACKEND_TOKEN` / `QMD_HTTP_TOKEN`) only.
   - Child agent subprocesses MUST run with `shell: false`, explicit environment scrubbing (`scrubEnv`), bounded stdout/stderr capture, timeout handling, and `SIGTERM` → 3s → `SIGKILL` termination on cancel.
3. **Resilient neutral backend integration**:
   - HTTP backend client uses short timeouts (2–3s) and a circuit-breaker window so an offline `:8182/mcp` never stalls A2A or Codex calls.
   - `BRIDGE_BACKEND_MODE` (alias `QMD_BACKEND_MODE`) supports `auto` (default), `http`, and `none`.
   - Neutral RAG/Board pass-through tools use `rag_*` and `board_*` prefixes to avoid collisions with any standalone `qmd` or RAG MCP server, controlled by `A2A_EXPOSE_BACKEND_TOOLS` (alias `A2A_EXPOSE_QMD_TOOLS`, default `1`).
4. **Public-repo hygiene**: Keep all docs, fixtures, commit messages, and PR bodies free of user-specific home paths, credentials, tokens, or internal-only hostnames.

---

## 3. Git & PR Workflow

- Trunk-based development on `main`. Never push directly to `main`; land every change (including docs-only updates) via a Pull Request from a topic branch (`feature/*`, `bugfix/*`).
- Keep local `main` clean as an integration mirror; perform active work in isolated `git worktree` directories.
- Required verification before opening a PR (as phases are implemented):
  - `node --test test/*.test.mjs`
  - `agy plugin validate --strict integrations/antigravity`
  - Secret / path leak inspection on `git diff`
