# Protocol & Tool Contract (`@ai-workspace-lab/dsh-a2a-bridge`)

本文档定义 `@ai-workspace-lab/dsh-a2a-bridge` 的五大协议契约：
1. **共享中立 MCP Server 契约**（`dsh-a2a-bridge mcp` 与 Phase 2 HTTP `POST /mcp`）
2. **独立 Codex-as-MCP 封装契约**（`dsh-a2a-bridge codex-mcp`，非共享）
3. **A2A（Agent-to-Agent）HTTP + JSON-RPC 2.0 协议**（含 Phase 2 SSE 流式事件）
4. **中立 `StateAndRagBackend` 接口与首选 QMD HTTP（`:8182/mcp`）适配器契约**
5. **CLI 与环境变量契约**

---

## 一、共享中立 MCP Server 契约（`dsh-a2a-bridge mcp`）

- **定位**：Codex、AGY、DSH 与任意 MCP 客户端对等接入的共享协同步口（**不含**单端专用的 Codex-as-MCP 工具，除非用户在单机显式启用兼容开关）。
- **协议版本**：`2024-11-05`
- **Stdio 传输（Phase 1）**：换行分隔 JSON-RPC 2.0（`stdin` / `stdout`）；`stdout` 严禁输出非 JSON-RPC 内容，所有诊断日志一律写往 `stderr`。
- **Streamable HTTP 传输（Phase 2）**：`dsh-a2a-bridge serve` 在同一回环端口复用暴露 `POST /mcp`（支持 `Mcp-Session-Id` 与 SSE 响应流）。
- **支持方法**：`initialize`、`notifications/initialized`、`notifications/cancelled`、`ping`、`tools/list`、`tools/call`。

### 1. A2A 互连工具组（常驻核心）

| 工具名 | 必填参数 | 可选参数 | 返回要点 |
|---|---|---|---|
| `a2a_peers` | 无 | 无 | 汇报 `codex`、`agy`、`dsh`、`stateBackend`（当前选中的中立后端，如 `qmd-http` `:8182/mcp` 及可选 `:15432` 健康探针）与 `remotePeers` 的实时可用性与降级原因 |
| `a2a_agent_card` | 无 | `url` | 不传 `url` 返回本机 Bridge Agent Card；传 `url` 则请求远端 `/.well-known/agent.json`（回退 `/.well-known/agent-card.json`） |
| `a2a_send` | `prompt` | `target` (`codex\|agy\|dsh`, 默认 `codex`)、`remoteUrl`、`cwd`、`contextId`、`sandbox`、`model`、`mode` (`plan\|accept-edits\|auto`)、`wait` (默认 `true`)、`attachRagQuery`、`ragCollections`、`ragMaxBytes`、`threadId`、`timeoutMs` | 返回 `{ task, text, ragContext?, stateBackend }` |
| `a2a_task_get` | `taskId` | 无 | 返回持久化 A2A `Task` 对象 |
| `a2a_task_list` | 无 | `peer`、`limit` (默认 `20`) | 返回按时间倒序排列的最近任务列表 |
| `a2a_task_cancel` | `taskId` | 无 | 终止在途子进程（`SIGTERM` → 3s → `SIGKILL`）并将状态更新为 `canceled` |

### 2. 中立 RAG 工具组（受 `A2A_EXPOSE_BACKEND_TOOLS` 控制，默认开启）

通过中立 `StateAndRagBackend` 接口调度（不绑定特定后端实现；当选用首选 `qmd-http` 后端时，映射到 `http://127.0.0.1:8182/mcp` 对应工具）：

| Bridge 中立工具名 | 首选 `qmd-http` 映射 | 说明 |
|---|---|---|
| `rag_query` | `query` | 混合检索（支持 `query` / `collections` / `limit` 及后端可选检索模式如 `lex`/`vec`/`hyde`） |
| `rag_get` | `get` | 按路径或文档标识读取单篇知识库文档 |
| `rag_multi_get` | `multi_get` | 批量读取多篇知识库文档 |
| `rag_status` | `status` | 查看当前 RAG 后端索引、集合与健康状态 |

### 3. 中立状态任务板工具组（受 `A2A_EXPOSE_BACKEND_TOOLS` 控制，默认开启）

| Bridge 中立工具名 | 首选 `qmd-http` 映射 | 说明 |
|---|---|---|
| `board_catalog` | `task_catalog` | 列出固定任务、共享项目目录、活跃租约与近期线程 |
| `board_list` | `task_board` | 查看共享任务板在途与待办任务 |
| `board_resume` | `task_resume` | 按 `cwd` 或 `thread_id` 拉取合并任务简报 |
| `board_note` | `task_note` | 写入决策、验证结论或踩坑笔记（入参经过敏感字段检查） |
| `board_claim` | `task_claim` | 申请文件/资源租约防多 Agent 冲突 |
| `board_release` | `task_release` | 释放文件/资源租约 |
| `board_handoff` | `task_handoff` | 写入 `next_action` 交接并同步更新本地 A2A 任务关联元数据 |

---

## 二、独立 Codex-as-MCP 封装契约（`dsh-a2a-bridge codex-mcp`，非共享）

- **定位**：单端专用 MCP Server，专为需要将本机 `codex-cli`（已移除原生 `codex mcp-server`）当作 MCP 工具直接调用的外部宿主（如 AGY、DSH）设计；**不是**多端共享 MCP Server。
- **独立暴露工具**：仅 `codex_run` 与 `codex_review`。

### `codex_run`

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|
| `prompt` | `string` | 是 | — | 任务指令 |
| `cwd` | `string` | 否 | 当前目录 | 工作目录 |
| `sandbox` | `"read-only" \| "workspace-write" \| "danger-full-access"` | 否 | `"read-only"` | 沙箱权限（写模式需调用方明确确认） |
| `model` | `string` | 否 | Codex 默认 | 模型覆盖 |
| `resumeSessionId` | `string` | 否 | — | 续聊已有 Codex `threadId` |
| `ephemeral` | `boolean` | 否 | `false` | 不持久化 Codex 会话文件 |
| `transport` | `"exec" \| "app-server"` | 否 | `"exec"` | Phase 2 支持切换至长连接 `app-server` |
| `attachRagQuery` | `string` | 否 | — | 可选：调用中立 `StateAndRagBackend` 检索 Top-K 片段注入 |
| `ragCollections` | `string[]` | 否 | 全部 | 限定 RAG 检索集合 |
| `ragMaxBytes` | `integer` | 否 | `8192` | 注入 RAG 上下文的最大字节上限 |
| `threadId` | `string` | 否 | — | 可选：关联共享任务板 `thread_id` 自动记录脱敏 `note` |
| `timeoutMs` | `integer` | 否 | `180000` | 超时毫秒数 |

返回结构：`{ ok, peer: "codex", threadId, sandbox, exitCode, timedOut, aborted, eventsCount, lastMessage, error, ragContext?, stateBackend }`。

### `codex_review`
封装 `codex review`，支持 `cwd`、`prompt`、`base`、`commit`、`uncommitted`（boolean）、`model`、`threadId`、`timeoutMs`。

---

## 三、A2A HTTP + JSON-RPC 2.0 协议契约

默认绑定 `127.0.0.1:41410`；请求体大小上限 `2 MiB`。若设置 `A2A_BRIDGE_TOKEN`，除 `/health` 与 `/.well-known/agent*.json` 外，所有 `POST` 请求强制校验 `Authorization: Bearer <token>`（未通过返回 HTTP `401` + JSON-RPC `-32001`）。

### 1. HTTP 端点

| 方法与路径 | 说明 |
|---|---|
| `GET /health` | 返回服务健康、监听地址与当前中立状态后端摘要（不含敏感信息） |
| `GET /.well-known/agent.json` | 返回标准 A2A Agent Card（`protocolVersion: "0.2.5"`，`skills: [codex, agy, dsh]`） |
| `GET /.well-known/agent-card.json` | `/.well-known/agent.json` 兼容别名 |
| `POST /a2a`（与 `POST /`） | JSON-RPC 2.0 调度入口 |
| `POST /mcp`（Phase 2） | 共享中立 Streamable HTTP MCP 入口 |

### 2. JSON-RPC 2.0 方法

| 方法 | 阶段 | 说明 |
|---|---|---|
| `agent/card` | Phase 1 | 返回当前 Agent Card |
| `message/send` / `tasks/send` | Phase 1 | 创建并派发任务；支持 `metadata.wait = false` 异步提交 |
| `tasks/sendSubscribe` / `message/stream` | Phase 2 | SSE（`text/event-stream`）流式推送 `TaskStatusUpdateEvent` 与 `TaskArtifactUpdateEvent` |
| `tasks/get` | Phase 1 | 按 `params.id` 查询任务 |
| `tasks/list` | Phase 1 | 按 `params.peer` / `params.limit` 列出任务 |
| `tasks/cancel` | Phase 1 | 取消在途任务并回收子进程 |

### 3. 任务状态机与本地持久化

```text
submitted ──▶ working ──┬──▶ completed (产出 Artifact + 可选中立后端 note)
                        ├──▶ failed    (产出结构化错误 + 可选中立后端 note)
                        └──▶ canceled  (SIGTERM -> 3s -> SIGKILL + 可选中立后端 note)
```

- 本地状态文件：`~/.local/state/dsh-a2a-bridge/tasks.json`（临时文件 + `rename` 原子落盘，权限 `0600`，保留最近有界窗口）。

---

## 四、中立 `StateAndRagBackend` 接口与首选 QMD HTTP 适配器契约

### 1. 中立接口定义（`lib/backends/interface.mjs`）

核心层只依赖以下中立契约，不感知底层是 QMD 还是其他 HTTP MCP 服务：

```js
// StateAndRagBackend (duck-typed ESM contract)
{
  provider: 'qmd-http' | 'mcp-http' | 'local',
  health(): Promise<{ ok, provider, mode: 'online' | 'degraded' | 'disabled', url?, reason? }>,
  ragQuery(params): Promise<RagResult>,
  ragGet(params): Promise<RagDoc>,
  ragMultiGet(params): Promise<RagDoc[]>,
  ragStatus(): Promise<object>,
  boardCall(action, params): Promise<object>, // catalog | list | resume | note | claim | release | handoff
}
```

### 2. 后端选择与降级策略（`BRIDGE_BACKEND_MODE`，兼容 `QMD_BACKEND_MODE`）

- **`auto`（默认）**：按 `BRIDGE_BACKEND_PROVIDER`（默认 `qmd-http`）优先直连 `BRIDGE_BACKEND_URL`（兼容 `QMD_HTTP_URL`，默认 `http://127.0.0.1:8182/mcp`）；不可达时自动降级到本地 `local` 后端（`tasks.json`），并在响应中显式返回：
  ```json
  {
    "stateBackend": {
      "provider": "qmd-http",
      "mode": "degraded",
      "url": "http://127.0.0.1:8182/mcp",
      "reason": "connect ECONNREFUSED 127.0.0.1:8182"
    }
  }
  ```
- **`http`**：强制期望外部 HTTP MCP 后端；不可达时对 `rag_*`/`board_*` 返回结构化错误，不伪造成功。
- **`none`**：完全禁用外部状态/RAG 后端，仅使用本地 `tasks.json`（`mode: "disabled"`）。

### 3. 短超时、熔断与 RAG 裁剪脱敏

- **短超时与熔断**：单次 HTTP 探活/状态调用默认 `2500ms` 超时（RAG 检索默认 `5000ms`）；连续失败后进入可配置熔断窗口（默认 `30s`），冷却结束后半开重试，确保离线后端永不卡死 A2A 主链路。
- **RAG 上下文裁剪（`lib/rag-context.mjs`）**：按 `ragMaxBytes`（默认 `8192` 字节）截断，经统一脱敏过滤器清除疑似密钥/DSN 后，再作为只读背景块注入目标委派提示词。

---

## 五、CLI 与环境变量契约

### 1. CLI 子命令（`dsh-a2a-bridge`）

| 命令 | 说明 |
|---|---|
| `dsh-a2a-bridge mcp` | 启动**共享中立** Stdio MCP Server（`a2a_*` + 可选 `rag_*` / `board_*`） |
| `dsh-a2a-bridge codex-mcp` | 启动**独立单端** Codex-as-MCP Stdio Server（仅 `codex_run` / `codex_review`，非共享） |
| `dsh-a2a-bridge serve [--host 127.0.0.1] [--port 41410]` | 启动 A2A HTTP 网关（Phase 2 同步暴露 `/mcp`） |
| `dsh-a2a-bridge ui [--host 127.0.0.1] [--port <port>]` | Phase 3：启动 Sidecar 轻量 Web UI |
| `dsh-a2a-bridge peers` | 输出 Codex / AGY / DSH / State Backend 健康状态 JSON |
| `dsh-a2a-bridge card [remoteUrl]` | 打印本机或远端 A2A Agent Card |
| `dsh-a2a-bridge send --target codex\|agy\|dsh --prompt "..."` | 命令行直发 A2A 任务 |
| `dsh-a2a-bridge rag "<query>" [--collection hot]` | 通过当前配置的中立 RAG 后端快捷检索 |

### 2. 环境变量清单

| 变量名（主名称） | 兼容别名 | 默认值 | 说明 |
|---|---|---|---|
| `BRIDGE_BACKEND_MODE` | `QMD_BACKEND_MODE` | `auto` | `auto \| http \| none` |
| `BRIDGE_BACKEND_PROVIDER` | — | `qmd-http` | `qmd-http \| mcp-http \| local` |
| `BRIDGE_BACKEND_URL` | `QMD_HTTP_URL` | `http://127.0.0.1:8182/mcp` | 首选直连本机 QMD HTTP MCP，亦可指向任意兼容 HTTP MCP 后端 |
| `BRIDGE_BACKEND_TOKEN` | `QMD_HTTP_TOKEN` | 空 | 远端 HTTP 后端可选 Bearer 鉴权（仅环境变量注入，绝不落盘） |
| `A2A_EXPOSE_BACKEND_TOOLS` | `A2A_EXPOSE_QMD_TOOLS` | `1` | `1` 暴露中立 `rag_*` / `board_*` 工具；`0` 隐藏透传工具 |
| `QMD_PG_HOST` / `QMD_PG_PORT` | — | `127.0.0.1` / `15432` | 可选诊断探针（仅 TCP 连通性检查，不持有 DSN） |
| `A2A_DEFAULT_HOST` / `A2A_DEFAULT_PORT` | — | `127.0.0.1` / `41410` | A2A HTTP 网关默认监听地址 |
| `A2A_BRIDGE_TOKEN` | — | 空 | A2A 网关可选 Bearer 鉴权（非回环绑定时强制要求） |
| `A2A_CODEX_BIN` / `A2A_AGY_BIN` / `A2A_DSH_BIN` | `DSH_CLI_BIN` | 自动探测 | 覆盖各端 CLI 路径 |
| `DSH_A2A_URL` | — | 空 | DSH 宿主暴露的 A2A HTTP 端点 URL |
| `A2A_REMOTE_PEERS` | — | 空 | JSON 格式命名远端 A2A Peer 映射 |
