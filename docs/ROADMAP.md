# Implementation Roadmap (`@ai-workspace-lab/dsh-a2a-bridge`)

本路线图采用「底座可独立恢复 + 分阶段小步快跑 + 门禁驱动验收」策略，对齐 `@ai-workspace-lab/dsh-chat-import` 的多宿主交付标准，并严格遵守两条核心边界：
- **Codex-as-MCP 是单端专用封装（`codex-mcp`），不是共享 MCP Server**；
- **后端 RAG + 状态任务板通过 `StateAndRagBackend` 保持中立，优先直连本机 QMD HTTP（`:8182/mcp`），离线自动降级本地 `tasks.json`**。

---

## Phase 0 — 本机可选后端底座恢复（前置可选，不阻塞 Phase 1 编码与单测）

**目标**：恢复本机首选可选后端（QMD HTTP MCP + PostgreSQL），为端到端真机验收提供实时 RAG 与任务板服务。

- [ ] 启动 OrbStack / Docker daemon，恢复本地 PostgreSQL（`127.0.0.1:15432`）。
- [ ] 加载 LaunchAgent `plus.svc.qmd-local`，恢复 QMD Streamable HTTP MCP（`http://127.0.0.1:8182/mcp`）。
- [ ] **验收门禁**：
  - `curl -sS http://127.0.0.1:8182/mcp` 正常响应；
  - `~/Library/Logs/qmd-local/stderr.log` 不再出现 `ECONNREFUSED`；
  - `qmd status` 返回 `hot`、`knowledge-reference`、`knowledge-platform-delivery` 等集合健康状态。

---

## Phase 1 — 独立仓库 + 中立后端层（首选 QMD HTTP）+ 分离式 MCP 闭环

**目标**：将本地原型迁入 `ai-workspace-lab/dsh-a2a-bridge`，完成零依赖核心重构、中立 `StateAndRagBackend`（内置 `qmd-http` / `mcp-http` / `local`）、分离式 `mcp` 与 `codex-mcp` 入口、AGY/Codex 双宿主包及完整单测。

- [x] 建立独立仓库 `ai-workspace-lab/dsh-a2a-bridge`，补齐 `docs/`（架构规划、协议契约、安全合规、路线图）与 `AGENTS.md`。
- [ ] 初始化 `package.json`（`@ai-workspace-lab/dsh-a2a-bridge`，`bin: dsh-a2a-bridge`，`engines.node >= 22`）并迁入现有原型。
- [ ] 实现中立后端与协同核心：
  - `lib/backends/interface.mjs`：中立 `StateAndRagBackend` 契约与工厂（`BRIDGE_BACKEND_MODE=auto|http|none`）；
  - `lib/backends/mcp-http-backend.mjs`：零依赖通用 Streamable HTTP MCP 客户端（会话、2–3s 短超时与熔断退避）；
  - `lib/backends/qmd-http-backend.mjs`：首选可选适配器，直连 `http://127.0.0.1:8182/mcp` 映射 `rag_*` / `board_*`；
  - `lib/backends/local-backend.mjs` & `lib/task-store.mjs`：本地原子 `tasks.json` 持久化 + 在线时自动脱敏回写 `board.note` + 离线显式 `degraded: true`；
  - `lib/rag-context.mjs`：后端无关的 RAG Top-K 片段裁剪（`ragMaxBytes`）与敏感字段过滤。
- [ ] 严格拆分入口层：
  - `lib/mcp-server.mjs`（`dsh-a2a-bridge mcp`）：共享中立 MCP Server（`a2a_*` + 可选中立 `rag_*` / `board_*`）；
  - `lib/codex-mcp-server.mjs`（`dsh-a2a-bridge codex-mcp`）：独立单端 Codex-as-MCP Server（仅 `codex_run` / `codex_review`）。
- [ ] 在 `lib/adapters.mjs` 补齐 `scrubEnv` 环境变量清洗与 `redactSecrets` 输出脱敏，并在 `a2a_peers` 同时汇报 `codex`、`agy`、`dsh`、`stateBackend`（含首选 `:8182/mcp` 与可选 PG `:15432` 探针）。
- [ ] 补齐双宿主插件包：
  - `integrations/antigravity/`（含 `assets/logo.svg`、`plugin.json`、`mcp_config.json`、`rules/AGENTS.md`、`skills/a2a-bridge/SKILL.md`）；
  - `integrations/codex/`（`.codex-plugin/plugin.json`、`.mcp.json` 仅挂共享中立 `mcp`、`skills/a2a-bridge/SKILL.md`）。
- [ ] 补齐 `test/*.test.mjs`（mock Streamable HTTP MCP `:8182` 服务、离线熔断降级、分离式 `mcp` vs `codex-mcp` 握手、A2A 状态机、Codex JSONL 解析、环境清洗与脱敏）。
- [ ] **验收门禁**：
  - `node --test test/*.test.mjs` 全绿；
  - `agy plugin validate --strict integrations/antigravity` 零错误零警告；
  - 接入本地 Codex（`codex mcp add dsh-a2a-bridge ... mcp`）后实测 **AGY → Codex** 与 **Codex → `a2a_send(agy)`** 双向闭环；
  - 若 Phase 0 已恢复：实测 `rag_query` 经中立后端直连 `:8182/mcp` 返回检索结果，且 `a2a_send` 自动写入脱敏 `note`。

---

## Phase 2 — `codex app-server` 长连接 + HTTP `/mcp` + SSE 流式进度

**目标**：消除 `codex exec` 冷启动开销，补齐 A2A 流式进度与共享 HTTP `/mcp` 入口。

- [ ] 基于本机 `codex app-server generate-json-schema` 实现 `lib/codex-app-server.mjs`（`codex app-server --listen stdio://` 持久会话适配器），同时服务于 `a2a_send(target="codex")` 与独立 `codex-mcp`（支持 `transport: "exec" | "app-server"`）。
- [ ] 扩展 `lib/a2a-server.mjs` 支持 `tasks/sendSubscribe` / `message/stream`（SSE 流式推送 `TaskStatusUpdateEvent` 与 `TaskArtifactUpdateEvent`）。
- [ ] 扩展 `dsh-a2a-bridge serve` 在同一端口暴露共享中立 `POST /mcp`（Streamable HTTP MCP），减少多客户端重复拉起子进程。
- [ ] **验收门禁**：
  - 同一 `contextId` 连续两轮委派复用持久会话、无冷启动重建；
  - 流式 SSE 事件与中途 `tasks/cancel` 回收子进程单测全绿。

---

## Phase 3 — DSH Cordis 宿主挂载 + AGY Sidecar 监控面板

**目标**：打通 Codex ↔ AGY ↔ DSH 完整三角互连，并在 AGY 边栏提供可视化协作面板。

- [ ] 实现 `src/` 与 `cordis.patch.yml`：让 DSH 原生注册本地 A2A 端点（如 `127.0.0.1:41411`）及中立工具，通过 `DSH_A2A_URL` 与桥接双向互通。
- [ ] 实现 `lib/sidecar-ui.mjs` 与 `integrations/antigravity/sidecars/a2a-bridge/sidecar.json`（`SIDECAR_UI_ENTRYPOINT_AUX_PANE`）：
  - 顶部状态灯：`codex` / `agy` / `dsh` / 中立状态后端（如 `qmd-http :8182` + 可选 `PG :15432`）；
  - 快捷 RAG 检索框（后端无关，支持选择集合）；
  - 任务队列列表（状态、耗时、`peerSessionId`、一键取消）+ 快速委派表单。
- [ ] **验收门禁**：
  - AGY 边栏 Sidecar 面板正常打开、实时刷新状态且满足回环与 Token 校验；
  - **DSH ↔ AGY** 与 **DSH ↔ Codex** 任务往返闭环通过。

---

## Phase 4 — 分发与发布（复用 `dsh-chat-import` 通道）

**目标**：实现零硬编码路径的跨机一键安装与标准化发版。

- [ ] GitHub `ai-workspace-lab/dsh-a2a-bridge` Release：打包 `dsh-a2a-bridge-agy-vX.Y.Z.zip` 并生成 `sha256`。
- [ ] 新增并校验根目录 `marketplace.json`（指向 Release ZIP 与 `sha256`）。
- [ ] 发布 `@ai-workspace-lab/dsh-a2a-bridge` 至 npm（使 `integrations/*` 均通过 `npx -y @ai-workspace-lab/dsh-a2a-bridge mcp` 零硬编码运行）。
- [ ] 补齐 `CHANGELOG.md` 并更新双语 `README.md` / `README.zh-CN.md` 的安装与发版徽章。
- [ ] **验收门禁**：`npm pack --dry-run` 干净无泄漏，干净环境 `npx -y @ai-workspace-lab/dsh-a2a-bridge peers` 与插件校验一次通过。
