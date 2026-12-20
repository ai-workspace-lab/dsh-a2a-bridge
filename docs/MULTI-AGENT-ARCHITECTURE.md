# 多智能体协同架构规划：中立 A2A 互连 + 可选 RAG/状态后端 + 独立 Codex-as-MCP

> 本文档是 `@ai-workspace-lab/dsh-a2a-bridge` 的单一权威架构规划文档，参考 `@ai-workspace-lab/dsh-chat-import` 的多宿主插件工程范式编写。
> 配套文档：[协议与工具契约](PROTOCOL.md) · [安全与合规边界](SECURITY-AND-COMPLIANCE.md) · [分阶段实施路线](ROADMAP.md) · [仓库协作纪律](../AGENTS.md)。

---

## 一、已核验的运行现状（规划基线）

本规划建立在以下实机核验的组件契约与约束之上：

| 组件 | 实测基线状态 | 关键约束与架构影响 |
|---|---|---|
| **Codex CLI** | `~/.local/bin/codex`（`codex-cli 0.162.1`） | 已移除 `codex mcp-server` 子命令（`codex mcp` 仅用于管理外部 MCP 客户端）；可用的非交互与程序化接口为 `codex exec --json` / `codex exec resume`、`codex review`，以及实验性 `codex app-server --listen stdio://`（含 `daemon` / `generate-json-schema`）。 |
| **AGY CLI** | `~/.local/bin/agy`（`1.5.31`） | 支持无头调用 `--print --output-format json`、`--conversation` 续聊、`--mode plan\|accept-edits\|auto`、`--sandbox`，以及 `agy plugin validate --strict` 校验与 `sidecars/` 边栏 UI（`SIDECAR_UI_ENTRYPOINT_AUX_PANE`）。 |
| **DSH（DeepSeek Harness）** | `PATH` 中无独立 `dsh` 二进制；`~/.dsh/` 与 XWorkmate DSH Cordis 运行时存在 | 需支持两条路径：① 通过 `DSH_A2A_URL`（或 Phase 3 Cordis 插件暴露的本地回环 A2A 端点）双向互通；② 当存在独立 CLI 时通过 `A2A_DSH_BIN` / `DSH_CLI_BIN` 调用。 |
| **可选状态与 RAG 后端（首选 QMD）** | `@tobilu/qmd 2.8.3`（本机已安装，提供 14 个工具：RAG 4 个 `query/get/multi_get/status` + 任务板 10 个 `task_*`；默认集合 `hot`、`knowledge-reference`、`knowledge-platform-delivery`） | 本地由 LaunchAgent `plus.svc.qmd-local` 暴露 Streamable HTTP MCP（`http://127.0.0.1:8182/mcp`），底层依赖 OrbStack / Docker PostgreSQL（`127.0.0.1:15432`）。当容器或 LaunchAgent 未启动时 `:8182/mcp` 与 `:15432` 不可达——因此 **Bridge 后端必须保持中立可插拔，优先直连 QMD HTTP (`:8182/mcp`)，并具备离线自动降级能力**。 |
| **现有本地原型** | `~/.gemini/config/plugins/dsh-a2a-bridge`（`v0.1.0`） | 已具备 `plugin.json`、`mcp_config.json`、`bin/a2a-bridge.mjs`、`lib/{adapters,a2a-server,mcp-server}.mjs`、`rules/`、`skills/`，并通过语法校验、MCP 握手、A2A HTTP 冒烟与 `agy plugin validate --strict`（仅缺 `assets/logo.svg`）。待升级点：抽离独立仓库、严格区分「共享中立 A2A Bridge」与「单端 Codex-as-MCP」、抽象中立 RAG/状态后端并接入 QMD HTTP 适配器、补齐单测与多宿主包。 |

---

## 二、核心架构边界（两条不可混淆的红线）

### 边界 1：Codex-as-MCP **不是**共享 MCP Server

| 维度 | 共享中立桥接（Shared A2A Bridge：`dsh-a2a-bridge mcp \| serve`） | 独立 Codex-as-MCP 封装（`dsh-a2a-bridge codex-mcp`） |
|---|---|---|
| **定位** | **多端对等共享协同中枢**（Codex / AGY / DSH / 远端 A2A 均可挂载） | **单端专用工具封装**（仅把本机 `codex-cli` 暴露为 MCP Server） |
| **挂载方** | Codex、AGY、DSH 及任意支持 MCP / A2A 的宿主 | 仅由需要直接把 Codex 当 MCP 工具调用的外部宿主（如 AGY、DSH）按需挂载；**Codex 自身不挂载 Codex-as-MCP** |
| **暴露能力** | `a2a_*`（对等发现与派发）+ 可选中立 `rag_*` / `board_*` | 仅 `codex_run` / `codex_review`（底层 `codex exec --json` / `review` / Phase 2 `app-server`） |
| **为何解耦** | 避免把某个特定 Agent（Codex）的工具语义污染成所有 Agent 的公共总线，确保架构对 Codex / AGY / DSH / 未来 Peer 完全对等 | 弥补 `codex-cli 0.162.1` 移除 `codex mcp-server` 的缺口，同时可独立演进至 `codex app-server` |

### 边界 2：后端 RAG + MCP 状态板**保持中立**（QMD HTTP `:8182/mcp` 为首选可选实现）

- `dsh-a2a-bridge` 的核心协议层（A2A 路由器、MCP 入口、Task 生命周期）**不绑定 QMD 专有实现或 PostgreSQL 驱动**。
- 通过中立的 **`StateAndRagBackend` 适配器接口**抽象两类后端能力：
  1. **RAG 检索接口**：`query` / `get` / `multiGet` / `status`
  2. **共享状态板接口**：`catalog` / `list` / `resume` / `note` / `claim` / `release` / `handoff`
- **后端实现优先级（可插拔替换）**：
  1. **`qmd-http`（首选可选后端）**：优先直连本机 QMD Streamable HTTP MCP（`http://127.0.0.1:8182/mcp`），不持有 PostgreSQL 密码或直连连接池；
  2. **`mcp-http`（通用中立扩展）**：任何兼容 Streamable HTTP MCP 的第三方 RAG 或任务板服务均可通过标准配置接入；
  3. **`local` / `none`（内置兜底降级）**：后端未配置或 `:8182/mcp` 离线时，自动降级到本地原子 `~/.local/state/dsh-a2a-bridge/tasks.json` 并在返回值中明确标注 `stateBackend: { provider, mode: "degraded", reason }`，绝不阻断 A2A 互连主流程。

---

## 三、目标分层架构图

```mermaid
flowchart TB
    subgraph HOSTS["三端智能体宿主 (Multi-Host Distribution)"]
        CODEX["Codex CLI / Desktop<br/>integrations/codex/<br/>(只连共享中立 A2A Bridge)"]
        AGY["Antigravity (AGY)<br/>integrations/antigravity/<br/>(共享 Bridge + 可选 Codex-as-MCP)"]
        DSH["DeepSeek Harness (DSH)<br/>cordis.patch.yml + src/<br/>(共享 Bridge + 本地 A2A 端点)"]
    end

    CODEX --> ENTRY
    AGY --> ENTRY
    DSH --> ENTRY

    subgraph SERVER["@ai-workspace-lab/dsh-a2a-bridge — Shared Neutral Bridge (Zero-Dep Node >=22)"]
        subgraph ENTRY["Layer 3: 中立协议入口层"]
            MCP["Neutral MCP Server<br/>stdio (Phase 1) + HTTP /mcp (Phase 2)<br/>a2a_* + 可选中立 rag_* / board_*"]
            A2A["A2A HTTP + JSON-RPC 2.0 (/a2a)<br/>127.0.0.1:41410 · Bearer Token 可选<br/>/.well-known/agent.json | /health | SSE"]
            UI["Sidecar Web UI (Phase 3)<br/>dsh-a2a-bridge ui (AUX_PANE)"]
        end

        subgraph BACKEND["Layer 2: 中立可插拔 RAG & 状态后端 (StateAndRagBackend)"]
            IFACE["中立抽象层 + RAG 裁剪脱敏 + 任务同步器<br/>lib/backends/interface.mjs · rag-context.mjs · task-store.mjs"]
            QMD_AD["首选可选适配器: qmd-http<br/>直连 http://127.0.0.1:8182/mcp<br/>零 PG 凭据 · 短超时 + 熔断退避"]
            MCP_AD["通用适配器: mcp-http<br/>任意兼容 Streamable HTTP MCP 后端"]
            LOCAL_AD["降级适配器: local / none<br/>~/.local/state/dsh-a2a-bridge/tasks.json<br/>离线标 degraded: true"]
            IFACE --> QMD_AD
            IFACE --> MCP_AD
            IFACE --> LOCAL_AD
        end

        subgraph ADAPTERS["Layer 1: 对等 Agent 委派适配器层 (Zero Host Deps)"]
            AD_CODEX["codex: exec --json / review<br/>(Phase 2: app-server --listen stdio://)"]
            AD_AGY["agy: --print --output-format json<br/>(--conversation 续聊 · 默认 plan)"]
            AD_DSH["dsh: DSH_A2A_URL 远端/本地 Cordis A2A<br/>或 A2A_DSH_BIN CLI"]
            AD_REMOTE["remote: 任意标准 A2A Peer<br/>(A2A_REMOTE_PEERS)"]
        end

        MCP --> IFACE
        A2A --> IFACE
        UI --> IFACE
        IFACE --> ADAPTERS
    end

    subgraph CODEX_WRAPPER["独立单端入口 (非共享 MCP Server)"]
        CMCP["Codex-as-MCP (`dsh-a2a-bridge codex-mcp`)<br/>仅暴露 codex_run / codex_review<br/>复用 Layer 1 Codex Adapter"]
    end

    AGY -. "按需直调 Codex" .-> CMCP
    DSH -. "按需直调 Codex" .-> CMCP
    CMCP --> AD_CODEX

    EXT_QMD[("可选外部后端（首选）<br/>QMD Local HTTP MCP :8182/mcp<br/>(内部自管 PG :15432)")]
    QMD_AD <--> EXT_QMD
```

### 核心协作闭环（中立 RAG + 状态板 + A2A）

```mermaid
sequenceDiagram
    participant Caller as 调用方 Agent (AGY / Codex / DSH)
    participant Bridge as Shared Neutral Bridge (MCP / A2A)
    participant Backend as StateAndRagBackend (首选 QMD HTTP :8182/mcp)
    participant Target as 目标 Agent (Codex / AGY / DSH)

    Note over Caller,Backend: 1. 启动与检索（中立接口，后端可替换）
    Caller->>Bridge: rag_query(query, collections) / board_resume(cwd)
    Bridge->>Backend: Streamable HTTP MCP 调用（2–3s 短超时 + 熔断）
    Backend-->>Bridge: Top-K 知识片段 / 任务板简报与租约
    Bridge-->>Caller: 返回结果（若后端离线则标 stateBackend.mode="degraded"）

    Note over Caller,Target: 2. 委派前 RAG 注入 + 受控 A2A 派发
    Caller->>Bridge: a2a_send(target, prompt, attachRagQuery?, threadId?)
    opt 后端在线且提供 attachRagQuery
        Bridge->>Backend: rag_query 检索 Top-K 片段
        Bridge->>Bridge: 字节上限截断 + 敏感字段过滤
    end
    Bridge->>Bridge: 原子写入本地 tasks.json (submitted -> working)
    Bridge->>Target: 执行默认只读委派 (scrubEnv + shell:false + timeout)
    Target-->>Bridge: 返回 peerSessionId + Artifact / lastMessage

    Note over Bridge,Backend: 3. 自动入板（状态变迁脱敏同步）
    Bridge->>Bridge: 更新本地 tasks.json (completed / failed / canceled)
    opt 后端在线且绑定 threadId
        Bridge->>Backend: board.note(摘要、目标 Agent、peerSessionId、状态；不含原文日志/diff/密钥)
    end
    Bridge-->>Caller: 返回结构化 Task + text + stateBackend 状态
```

---

## 四、分离式工具面设计

### 1. 共享中立 Bridge MCP 工具面（`dsh-a2a-bridge mcp` / `POST /mcp`）

所有宿主（Codex / AGY / DSH）接入同一中立工具面；所有后端透传工具统一使用中立前缀 `rag_*` / `board_*`（避免与用户已单独挂载的 `qmd` MCP 冲突，可通过 `A2A_EXPOSE_BACKEND_TOOLS=0` / `A2A_EXPOSE_QMD_TOOLS=0` 关闭透传，只保留后端自动入板与 RAG 上下文注入）：

| 分组 | 工具名 | 核心职责 |
|---|---|---|
| **A2A 互连（核心常驻）** | `a2a_peers`、`a2a_agent_card`、`a2a_send`、`a2a_task_get`、`a2a_task_list`、`a2a_task_cancel` | `a2a_peers` 汇报 `codex`、`agy`、`dsh`、`stateBackend`（含首选 QMD HTTP `:8182` 及可选 PG `:15432` 探针）与 `remotePeers` 状态；`a2a_send` 支持可选 `attachRagQuery` 与 `threadId` |
| **中立 RAG（可选）** | `rag_query`、`rag_get`、`rag_multi_get`、`rag_status` | 通过 `StateAndRagBackend` 调度（默认 `qmd-http` 映射到 `query`/`get`/`multi_get`/`status`） |
| **中立状态板（可选）** | `board_catalog`、`board_list`、`board_resume`、`board_note`、`board_claim`、`board_release`、`board_handoff` | 通过 `StateAndRagBackend` 调度（默认 `qmd-http` 映射到 QMD `task_*`）；`board_handoff` 同步更新本地 A2A 状态 |

### 2. 独立 Codex-as-MCP 工具面（`dsh-a2a-bridge codex-mcp`，非共享）

| 分组 | 工具名 | 核心职责 |
|---|---|---|
| **Codex-as-MCP（单端专用）** | `codex_run`、`codex_review` | 专为 AGY / DSH / 第三方 MCP 客户端直接调用本地 `codex-cli` 提供；默认 `sandbox: "read-only"`，返回 `threadId`、`lastMessage`、`exitCode`；Phase 2 增加 `transport: "exec" \| "app-server"` |

> 说明：若单机用户在 AGY 侧希望减少进程数，可显式配置 `A2A_ENABLE_CODEX_TOOLS=1` 在本地 AGY 实例中附带启用 `codex_run`/`codex_review`，但**架构默认和 Codex 宿主配置中严格保持分离**，不把 Codex-as-MCP 混同为共享 MCP Server。

---

## 五、仓库与多宿主目录结构（对齐 `@ai-workspace-lab/dsh-chat-import`）

```text
dsh-a2a-bridge/
├── package.json                  # @ai-workspace-lab/dsh-a2a-bridge, bin: dsh-a2a-bridge, Node >=22
├── cordis.patch.yml              # [Phase 3] DSH Cordis 宿主挂载（对齐 dsh-chat-import）
├── marketplace.json              # [Phase 4] 自建 AGY Marketplace（Release ZIP URL + sha256）
├── AGENTS.md                     # 仓库级协作与安全纪律
├── LICENSE                       # MIT
├── README.md                     # 英文总览
├── README.zh-CN.md               # 简体中文总览
├── docs/
│   ├── MULTI-AGENT-ARCHITECTURE.md   # 本规划文档
│   ├── PROTOCOL.md                   # MCP / Codex-as-MCP / A2A JSON-RPC / 中立后端契约
│   ├── SECURITY-AND-COMPLIANCE.md    # 安全边界、脱敏策略与多宿主合规清单
│   └── ROADMAP.md                    # Phase 0–4 实施计划与验收门禁
├── bin/
│   └── a2a-bridge.mjs            # CLI: mcp | codex-mcp | serve | ui | card | peers | send | rag
├── lib/
│   ├── adapters.mjs              # Codex / AGY / DSH / Remote A2A + 健康探针 + scrubEnv
│   ├── backends/
│   │   ├── interface.mjs         # [Phase 1] 中立 StateAndRagBackend 接口与工厂 (auto/http/none)
│   │   ├── qmd-http-backend.mjs  # [Phase 1] 首选可选实现：直连 QMD HTTP MCP (:8182/mcp) + 熔断
│   │   ├── mcp-http-backend.mjs  # [Phase 1] 通用 Streamable HTTP MCP 后端客户端底座
│   │   └── local-backend.mjs     # [Phase 1] 本地原子 tasks.json 兜底降级后端
│   ├── rag-context.mjs           # [Phase 1] RAG 检索摘要裁剪与脱敏注入（后端无关）
│   ├── task-store.mjs            # [Phase 1] 本地原子任务存储 + 可选中立后端自动 note 同步
│   ├── a2a-server.mjs            # A2A Agent Card + JSON-RPC 2.0 HTTP 网关（Phase 2 增 SSE）
│   ├── mcp-server.mjs            # 共享中立 Stdio MCP Server（Phase 2 增 HTTP /mcp）
│   ├── codex-mcp-server.mjs      # [Phase 1] 独立 Codex-as-MCP Stdio Server（非共享）
│   ├── codex-app-server.mjs      # [Phase 2] codex app-server --listen stdio:// 长连接适配器
│   └── sidecar-ui.mjs            # [Phase 3] 边栏轻量 Web UI（服务于 `ui` 子命令）
├── src/                          # [Phase 3] DSH Cordis 插件入口（挂载 /a2a 与 /.well-known/agent.json）
├── integrations/
│   ├── antigravity/
│   │   ├── plugin.json
│   │   ├── mcp_config.json       # 默认挂共享 bridge (`mcp`)，可单独挂 `codex-mcp`
│   │   ├── assets/logo.svg       # 消除 agy plugin validate 无图标警告
│   │   ├── rules/AGENTS.md
│   │   ├── skills/a2a-bridge/SKILL.md
│   │   └── sidecars/a2a-bridge/sidecar.json  # [Phase 3] SIDECAR_UI_ENTRYPOINT_AUX_PANE
│   └── codex/
│       ├── .codex-plugin/plugin.json
│       ├── .mcp.json             # 仅挂共享中立 bridge (`mcp`)，不挂 `codex-mcp`
│       └── skills/a2a-bridge/SKILL.md
└── test/                         # node --test: mock HTTP MCP :8182、离线降级、分离式 MCP、A2A 状态机、脱敏
```

---

## 六、架构决策记录（ADRs）

| ADR | 决策内容 | 取舍与理由 |
|---|---|---|
| **ADR-01** | **独立仓库 `@ai-workspace-lab/dsh-a2a-bridge`** | 与 `@ai-workspace-lab/dsh-chat-import`（历史会话迁移）和 `@ai-workspace-lab/dsh-subagent-acp`（DSH 单向 ACP 子代理）职责清晰正交。 |
| **ADR-02** | **Codex-as-MCP 与共享 A2A MCP Server 严格分离** | Codex-as-MCP 是把单个 `codex-cli` 包装成 MCP Server 的单端适配层（`codex-mcp`），不是多端共享总线；共享层（`mcp` / `serve`）对 Codex / AGY / DSH 保持完全中立对等。 |
| **ADR-03** | **RAG + 状态板采用中立 `StateAndRagBackend`，QMD HTTP (`:8182/mcp`) 作为首选可选实现** | 保持桥接层对知识库与状态存储的中立性：优先直连本机 QMD HTTP MCP（零 PG 凭据），同时允许替换为任意标准 HTTP MCP 后端或纯本地降级，避免把核心协议锁死在单一后端上。 |
| **ADR-04** | **中立工具前缀 `rag_*` / `board_*` + 透传开关** | 避免与独立挂载的 `qmd` 或其他知识库 MCP 发生工具名冲突；支持 `A2A_EXPOSE_BACKEND_TOOLS=0` 关闭透传但保留自动入板与 RAG 上下文注入。 |
| **ADR-05** | **Codex 双阶段传输：`exec --json`（Phase 1）→ `app-server`（Phase 2）** | `codex-cli 0.162.1` 已移除 `codex mcp-server`；`exec --json` 稳定可控、立即可落地，Phase 2 再基于 `codex app-server generate-json-schema` 补齐常驻长连接与 SSE 流式事件。 |
| **ADR-06** | **零构建核心 + 离线自动降级** | 纯 ESM（Node `>=22`）、零运行时 npm 依赖；后端不可达时短超时熔断并自动降级为本地原子 `tasks.json`，响应中显式标记 `degraded: true`。 |
