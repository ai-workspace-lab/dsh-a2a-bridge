# DSH A2A Bridge（`@ai-workspace-lab/dsh-a2a-bridge`）

**面向 Codex、Antigravity（AGY）与 DeepSeek Harness（DSH）的中立 A2A 互连与可插拔 RAG / 状态板桥接器（附独立的 Codex-as-MCP 封装入口）。**

[![English](https://img.shields.io/badge/lang-English-blue.svg)](README.md) [![简体中文](https://img.shields.io/badge/lang-%E7%AE%80%E4%BD%93%E4%B8%AD%E6%96%87-red.svg)](README.zh-CN.md) [![license](https://img.shields.io/badge/license-MIT-2EA44F.svg)](LICENSE)

> **核心架构边界（在同一零依赖 Node `>=22` 包内严格分层、互不混淆）：**
> 1. **中立共享 A2A + 可选后端 MCP/HTTP 桥接（`mcp` / `serve`）**：三端宿主（Codex / AGY / DSH）对等接入，负责 A2A 协议互连与**中立可插拔的 RAG + 状态任务板后端**（优先直连本机 QMD HTTP MCP `http://127.0.0.1:8182/mcp`，同时保持后端中立，离线自动降级本地 `tasks.json`）。
> 2. **独立 Codex-as-MCP 封装（`codex-mcp`）**：专用于把 `codex-cli` 暴露为单端 MCP 工具服务（`codex_run` / `codex_review`），**不是**多端共享 MCP Server，仅由需要直调 Codex 的外部调用方（如 AGY / DSH）按需挂载。

---

## 核心能力

1. **对等中立的 A2A 协议互连（`a2a_*` + `POST /a2a`）**：实现 `GET /.well-known/agent.json`、`GET /health` 与 JSON-RPC 2.0 `POST /a2a`（默认仅监听 `127.0.0.1:41410`，远程可选 `A2A_BRIDGE_TOKEN` Bearer 鉴权），贯通 **Codex ↔ AGY ↔ DSH** 及任意远端 A2A Peer。
2. **中立可插拔的后端 RAG + 状态任务板（`StateAndRagBackend`）**：核心层不与 QMD 强耦合，通过中立适配器契约暴露 `rag_*` 与 `board_*`：
   - **首选可选实现（`qmd-http`）**：优先直连本机 QMD Streamable HTTP MCP（`http://127.0.0.1:8182/mcp`），零 PostgreSQL 凭据；
   - **通用 HTTP MCP 适配器（`mcp-http`）**：可无侵入接入任意遵循标准 HTTP MCP 的知识库或任务板后端；
   - **本地离线降级（`local` / `none`）**：外部后端不可达时自动降级到本地原子 `~/.local/state/dsh-a2a-bridge/tasks.json` 并显式标明 `degraded: true`。
3. **独立的 Codex-as-MCP 封装（`codex-mcp`）**：针对 `codex-cli 0.162.1` 移除 `codex mcp-server` 的现状，提供单端专用 MCP 封装（默认 `sandbox: "read-only"`，Phase 1 基于 `codex exec --json` / `codex review`，Phase 2 支持 `codex app-server --listen stdio://`），与共享 A2A 桥接解耦。
4. **多宿主统一分发**：对齐 `@ai-workspace-lab/dsh-chat-import`，提供 **AGY 原生插件**（含 Sidecar UI 边栏面板）、**Codex 原生插件**与 **DSH Cordis 宿主插件**。

---

## 总体架构

```text
   Codex CLI/Desktop          Antigravity (AGY)           DeepSeek Harness (DSH)
  (integrations/codex)    (integrations/antigravity)     (cordis.patch.yml / HTTP)
           │                          │                             │
           └──────────────────────────┼─────────────────────────────┘
                                      ▼
┌──────────────────────────────────────────────────────────────────────────────┐
│        Shared Neutral A2A Bridge (`dsh-a2a-bridge mcp | serve | ui`)         │
│                                                                              │
│  • 协议入口层: 中立 MCP (stdio & /mcp) | A2A JSON-RPC (/a2a :41410) | UI     │
│  • 中立后端层 (StateAndRagBackend):                                          │
│      1. 首选可选: QMD HTTP MCP (`http://127.0.0.1:8182/mcp`, 零 PG 凭据)     │
│      2. 通用扩展: 任意兼容 Streamable HTTP MCP RAG / 状态板后端              │
│      3. 离线降级: 本地原子 `~/.local/state/dsh-a2a-bridge/tasks.json`        │
│  • Agent 委派层: codex (exec/app-server) | agy (--print) | dsh | remote A2A  │
└──────────────────────────────────────────────────────────────────────────────┘

┌──────────────────────────────────────────────────────────────────────────────┐
│     Dedicated Codex-as-MCP Wrapper (`dsh-a2a-bridge codex-mcp`) — 非共享     │
│  • 单端专用封装: `codex_run` / `codex_review` (默认 sandbox: read-only)      │
│  • 仅供外部调用方（如 AGY / DSH）直调 Codex CLI 使用，不作为共享协同中枢     │
└──────────────────────────────────────────────────────────────────────────────┘
```

---

## 分离式 MCP 工具面

### A. 中立共享桥接面（`dsh-a2a-bridge mcp` / `POST /mcp`）

| 分组 | 工具名 | 说明 |
|---|---|---|
| **A2A 互连** | `a2a_peers` / `a2a_agent_card` / `a2a_send` / `a2a_task_get` / `a2a_task_list` / `a2a_task_cancel` | 对等路由 Codex / AGY / DSH / 远端 A2A；`a2a_peers` 汇报各 Peer 与后端状态 |
| **中立 RAG（可选）** | `rag_query` / `rag_get` / `rag_multi_get` / `rag_status` | 经由 `StateAndRagBackend` 调度（首选直连 QMD HTTP `:8182/mcp`，可替换） |
| **中立状态任务板（可选）** | `board_catalog` / `board_list` / `board_resume` / `board_note` / `board_claim` / `board_release` / `board_handoff` | 经由 `StateAndRagBackend` 调度（首选直连 QMD HTTP `:8182/mcp`），`board_handoff` 同步本地 A2A 状态 |

### B. 独立 Codex-as-MCP 封装面（`dsh-a2a-bridge codex-mcp`，非共享）

| 分组 | 工具名 | 说明 |
|---|---|---|
| **Codex-as-MCP（单端专用）** | `codex_run` / `codex_review` | 将本地 `codex-cli` 暴露为单端 MCP 工具（默认 `sandbox: "read-only"`，Phase 2 支持 `transport: "app-server"`）；不属于共享 MCP Server |

> 可通过 `A2A_EXPOSE_BACKEND_TOOLS=0`（兼容 `A2A_EXPOSE_QMD_TOOLS=0`）关闭 `rag_*` / `board_*` 工具透传，仅保留后端自动入板与 RAG 上下文注入。

---

## 文档导航

| 文档 | 内容说明 |
|---|---|
| [docs/MULTI-AGENT-ARCHITECTURE.md](docs/MULTI-AGENT-ARCHITECTURE.md) | 完整架构规划：实机核验基线、Codex-as-MCP 与共享中立桥接边界、中立后端适配器、多宿主目录结构与 ADRs |
| [docs/PROTOCOL.md](docs/PROTOCOL.md) | 协议与工具契约：`mcp` 与 `codex-mcp` 分离契约、A2A JSON-RPC 2.0 / SSE 规范、中立 `StateAndRagBackend` 与 QMD HTTP 适配器契约 |
| [docs/SECURITY-AND-COMPLIANCE.md](docs/SECURITY-AND-COMPLIANCE.md) | 安全与合规边界：默认只读、回环绑定、零密钥落盘、子进程环境清洗与 AGY/Codex/DSH 审核清单 |
| [docs/ROADMAP.md](docs/ROADMAP.md) | 分阶段实施路线（Phase 0–4）、验收门禁与跨端协同分工 |
| [AGENTS.md](AGENTS.md) | 仓库级工程纪律与 AI 智能体安全约束 |

---

## 许可证

[MIT](LICENSE)

[Standalone A2A + MCP mesh / 常驻服务网格](docs/MESH.md)
