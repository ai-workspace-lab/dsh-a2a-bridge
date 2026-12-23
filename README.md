# DSH A2A Bridge (`@ai-workspace-lab/dsh-a2a-bridge`)

**Neutral A2A (Agent-to-Agent) interconnect & pluggable RAG/Task-Board bridge for Codex, Antigravity (AGY), and DeepSeek Harness (DSH) — plus a separate Codex-as-MCP wrapper.**

[![English](https://img.shields.io/badge/lang-English-blue.svg)](README.md) [![简体中文](https://img.shields.io/badge/lang-%E7%AE%80%E4%BD%93%E4%B8%AD%E6%96%87-red.svg)](README.zh-CN.md) [![license](https://img.shields.io/badge/license-MIT-2EA44F.svg)](LICENSE)

> **Two clean, decoupled roles in one zero-dependency Node.js (`>=22`) package:**
> 1. **Neutral Shared A2A Bridge (`mcp` / `serve`)** — Connects Codex, AGY, DSH, and remote A2A peers equally, backed by a **backend-neutral RAG & Task Board adapter** (preferring direct QMD Streamable HTTP MCP at `http://127.0.0.1:8182/mcp`, with automatic local `tasks.json` degradation).
> 2. **Dedicated Codex-as-MCP Wrapper (`codex-mcp`)** — A peer-specific MCP adapter that wraps `codex-cli` (`exec --json` / `review` / Phase 2 `app-server`) for external callers that want direct Codex MCP tools. **Codex-as-MCP is NOT the shared multi-agent MCP Server.**

---

## Key Capabilities

1. **Peer-Neutral A2A Interconnect (`a2a_*` + `POST /a2a`)** — Implements `GET /.well-known/agent.json`, `GET /health`, and JSON-RPC 2.0 `POST /a2a` (`127.0.0.1:41410` loopback-first, optional `A2A_BRIDGE_TOKEN`), routing live tasks between **Codex**, **AGY**, **DSH**, and arbitrary remote A2A peers.
2. **Backend-Neutral RAG & Shared Task Board (`rag_*`, `board_*`)** — Defines a pluggable `StateAndRagBackend` contract so the bridge never locks into a single vendor:
   - **Preferred optional adapter (`qmd-http`)**: connects directly to local QMD Streamable HTTP MCP (`http://127.0.0.1:8182/mcp`), requiring zero PostgreSQL credentials in this process;
   - **Generic adapter (`mcp-http`)**: connects to any compatible external Streamable HTTP MCP RAG/Task-Board server;
   - **Offline local fallback (`local` / `none`)**: degrades gracefully to local atomic `~/.local/state/dsh-a2a-bridge/tasks.json` with explicit `degraded: true` status.
3. **Separate Codex-as-MCP Adapter (`codex-mcp`)** — Exposes modern `codex-cli` (where `codex mcp-server` is no longer present) via `codex_run` and `codex_review` (`sandbox: "read-only"` by default) as a standalone peer-specific MCP entrypoint, cleanly separated from the shared A2A hub.
4. **Multi-Host Distribution** — Ships native bundles for **Antigravity** (`integrations/antigravity/` + AUX_PANE Sidecar UI), **Codex** (`integrations/codex/`), and **DeepSeek Harness** (`cordis.patch.yml` + `src/`).

---

## High-Level Architecture

```mermaid
flowchart TB
    CODEX["Codex CLI / Desktop<br/>(integrations/codex)"]
    AGY["Antigravity (AGY)<br/>(integrations/antigravity)"]
    DSH["DeepSeek Harness (DSH)<br/>(cordis.patch.yml / HTTP)"]

    CODEX --> SHARED
    AGY --> SHARED
    DSH --> SHARED

    subgraph SHARED["Shared Neutral A2A Bridge (dsh-a2a-bridge mcp | serve | ui)"]
        ENTRY["Protocol Entrypoints<br/>Neutral MCP (stdio & /mcp) | A2A JSON-RPC (/a2a :41410) | Sidecar UI"]
        BACKEND["Neutral RAG & State Backend Interface<br/>• Preferred optional: QMD HTTP MCP (:8182/mcp)<br/>• Generic: Any Streamable HTTP MCP backend<br/>• Fallback: Local atomic tasks.json (degraded)"]
        PEERS["Peer Delegation Adapters<br/>codex (exec / app-server) | agy (--print) | dsh (DSH_A2A_URL / CLI) | remote A2A"]
        ENTRY --> BACKEND
        ENTRY --> PEERS
    end

    CODEX_MCP["Dedicated Codex-as-MCP Wrapper (dsh-a2a-bridge codex-mcp)<br/>Single-peer MCP server (codex_run / codex_review)<br/>NOT the shared multi-agent MCP hub"]
    AGY -. "Optional direct Codex MCP" .-> CODEX_MCP
    DSH -. "Optional direct Codex MCP" .-> CODEX_MCP
```

---

## Tool Surfaces (Separated by Role)

### A. Neutral Shared Bridge (`dsh-a2a-bridge mcp` / `POST /mcp`)

| Group | Tools | Purpose |
|---|---|---|
| **A2A Interconnect** | `a2a_peers`, `a2a_agent_card`, `a2a_send`, `a2a_task_get`, `a2a_task_list`, `a2a_task_cancel` | Peer health checks (`codex`, `agy`, `dsh`, state backend HTTP, optional PG probe), Agent Card discovery, task dispatch, status lookup, and cancellation. |
| **Neutral RAG (Optional)** | `rag_query`, `rag_get`, `rag_multi_get`, `rag_status` | Dispatches via `StateAndRagBackend` (default: QMD HTTP `:8182/mcp`). |
| **Neutral Task Board (Optional)** | `board_catalog`, `board_list`, `board_resume`, `board_note`, `board_claim`, `board_release`, `board_handoff` | Dispatches via `StateAndRagBackend` (default: QMD HTTP `:8182/mcp`); syncs `board_handoff` with local A2A state. |

### B. Dedicated Codex-as-MCP Wrapper (`dsh-a2a-bridge codex-mcp`)

| Group | Tools | Purpose |
|---|---|---|
| **Codex-as-MCP (Peer-Specific)** | `codex_run`, `codex_review` | Single-peer wrapper over `codex exec --json` / `codex review` (Phase 2: `codex app-server`), `sandbox: "read-only"` by default. Mounted only by callers that want direct Codex MCP tools (never conflated with the shared hub). |

---

## Documentation

| Document | Description |
|---|---|
| [docs/MULTI-AGENT-ARCHITECTURE.md](docs/MULTI-AGENT-ARCHITECTURE.md) | Verified baseline, strict separation of Codex-as-MCP vs. Shared A2A Bridge, neutral pluggable backend design, multi-host layout, and ADRs. |
| [docs/PROTOCOL.md](docs/PROTOCOL.md) | Separated MCP schemas (`mcp` vs. `codex-mcp`), A2A JSON-RPC 2.0 / SSE contract, neutral `StateAndRagBackend` interface, and QMD HTTP adapter spec. |
| [docs/SECURITY-AND-COMPLIANCE.md](docs/SECURITY-AND-COMPLIANCE.md) | Read-only defaults, loopback binding, zero-secret handling, subprocess scrubbing, circuit breaker, and AGY/Codex/DSH compliance boundaries. |
| [docs/ROADMAP.md](docs/ROADMAP.md) | Phased delivery roadmap (Phase 0–4) and acceptance gates. |
| [AGENTS.md](AGENTS.md) | Repository engineering invariants and safety rules for AI coding agents. |

---

## License

[MIT](LICENSE)

[Standalone A2A + MCP mesh / 常驻服务网格](docs/MESH.md)

## License

`MIT AND LicenseRef-MITNC-1.0`

- Primary license: [MIT](LICENSE)
- Supplemental addendum: [LICENSE-MITNC-1.0](LICENSE-MITNC-1.0) (NO CLAUDE License / `MITNC-1.0`, referencing <https://github.com/the-shop/mitnc>; applies to Shipyard Products original works and modifications only while preserving upstream/third-party notices).
