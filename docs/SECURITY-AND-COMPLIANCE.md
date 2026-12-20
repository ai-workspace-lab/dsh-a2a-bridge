# Security, Permissions & Multi-Host Compliance (`@ai-workspace-lab/dsh-a2a-bridge`)

本文档面向 **Antigravity (AGY)**、**Codex** 与 **DeepSeek Harness (DSH)** 插件审核与安全评审，明确 `@ai-workspace-lab/dsh-a2a-bridge` 的角色隔离、权限最小化、网络边界、零密钥落盘、子进程安全以及诚实降级契约。

---

## 1. 角色分离与最小权限原则

1. **共享中立桥接与单端 Codex-as-MCP 分离**：
   - `dsh-a2a-bridge mcp` 仅暴露中立的 A2A 互连与可选 RAG/状态板工具，供 Codex / AGY / DSH 对等接入；
   - `dsh-a2a-bridge codex-mcp` 仅作为单端 Codex CLI 封装按需挂载给外部调用方，避免越权暴露或把 Codex 语义混入共享总线。
2. **Codex 委派默认只读**：`codex_run` 与 `a2a_send(target="codex")` 默认强制 `sandbox: "read-only"`，并对无效沙箱枚举值回退至 `read-only`。
3. **AGY 委派默认规划模式**：`a2a_send(target="agy")` 默认 `mode: "plan"`，不自动传递 `--dangerously-skip-permissions`。
4. **写操作显式授权**：任何提升至 `workspace-write`、`danger-full-access` 或 `accept-edits` 的请求必须由人类用户明确批准（由宿主规则 `rules/AGENTS.md` 强制约束）。

---

## 2. 回环监听与网络鉴权边界

1. **A2A HTTP 网关（`serve`）**：
   - 默认仅绑定 `127.0.0.1:41410`，拒绝在无鉴权配置下暴露公网或局域网接口。
   - 若用户显式配置非回环监听地址（非 `127.0.0.1` / `::1` / `localhost`），强制要求配置 `A2A_BRIDGE_TOKEN` 并以 `Authorization: Bearer <token>` 鉴权，否则启动即拒绝（fail-closed）。
2. **Sidecar Web UI（Phase 3 `ui`）**：
   - 仅绑定 `127.0.0.1` 与宿主注入的 `ANTIGRAVITY_SIDECAR_WEB_PORT`（未设置时使用临时回环端口）。
   - 当宿主注入 `ANTIGRAVITY_SIDECAR_UI_TOKEN` 时，所有写接口（任务派发、任务取消）强制校验 `x-sidecar-token` 或 `?token=`，失败返回 HTTP `401`。
   - 所有响应携带 `Cache-Control: no-store`；前端仅以相对路径 `./api/*` 请求并使用 `textContent` 渲染动态内容，杜绝 XSS。
3. **零遥测与零隐蔽外联**：除用户显式配置的本机回环服务（如首选后端 `127.0.0.1:8182/mcp`、网关 `127.0.0.1:41410`）或用户显式配置的 `DSH_A2A_URL` / `A2A_REMOTE_PEERS` / `BRIDGE_BACKEND_URL` 外，本组件不发起任何外部网络请求。

---

## 3. 零密钥落盘与信息脱敏

1. **不持有数据库凭据，后端保持中立**：
   - 后端协同优先通过本机回环 HTTP MCP（默认 QMD `http://127.0.0.1:8182/mcp`，亦可指向其他标准 HTTP MCP 后端）完成；
   - `:15432` 仅作为可选诊断 TCP 连通性探针，绝不读取、拼接、存储或打印 `QMD_PG_URL` 与任何数据库密码。
2. **配置与状态文件零密钥**：
   - 仓库代码、文档、示例配置、`integrations/*/mcp_config.json`、`.mcp.json`、`~/.local/state/dsh-a2a-bridge/tasks.json` 均严禁出现任何 Token、密码、私钥或个人敏感路径。
   - 远端鉴权令牌（`A2A_BRIDGE_TOKEN`、`BRIDGE_BACKEND_TOKEN` / `QMD_HTTP_TOKEN`）仅通过进程环境变量在内存读取。
3. **子进程环境清洗（`scrubEnv`）**：
   - 派生 `codex` / `agy` / `dsh` 子进程时采用白名单 + 敏感变量剥离策略，剥离 `VAULT_TOKEN`、`VAULT_SECRET_ID`、`GITHUB_TOKEN`、`GH_TOKEN`、`AWS_SECRET_ACCESS_KEY`、`AWS_SESSION_TOKEN`、`CLOUDFLARE_API_TOKEN`、`QMD_PG_URL`、`A2A_BRIDGE_TOKEN`、`BRIDGE_BACKEND_TOKEN`、`QMD_HTTP_TOKEN` 等凭据环境变量。
4. **出站脱敏（`redactSecrets`）与共享板保护**：
   - 写入状态板 `board.note`（如 QMD `task_note`）的自动入板内容仅包含结构化摘要（`taskId`、目标 Agent、`peerSessionId`、状态、耗时、简短结论），严禁写入完整命令日志、源码 diff、原始凭证或环境变量。
   - RAG 注入内容与任务输出经过统一脱敏处理后再透出或落盘。

---

## 4. 子进程控制、资源上限与熔断保护

- **杜绝 Shell 注入**：所有子进程统一通过 `child_process.spawn(bin, args, { shell: false })` 执行，绝不拼接 shell 命令字符串。
- **有界内存捕获**：stdout / stderr 捕获设置严格字节上限（如 `512 KiB`），防止异常输出耗尽宿主内存。
- **确定性取消与超时回收**：支持任务级 `timeoutMs` 与 `tasks/cancel` 主动取消；终止流程统一为 `SIGTERM` → 等待 `3s` → `SIGKILL`，防止孤儿进程残留。
- **后端熔断机制**：外部 HTTP MCP 后端（如 `:8182/mcp`）断连时短超时（`2–3s`）返回并触发熔断退避窗口，避免每次工具调用都被离线后端拖慢或卡死。

---

## 5. 诚实报告与公开仓库合规检查清单

- **绝不伪造结果**：`dsh` 未配置、HTTP 后端不可达、`:15432` 未启动、Codex 报错或超时均如实返回结构化错误码与状态字段（含 `stateBackend: { provider, mode: "degraded", reason }`）。
- **AGY 插件上架前必检项**：
  - `integrations/antigravity/assets/logo.svg` 图标存在；
  - `agy plugin validate --strict integrations/antigravity` 零 error、零 warning；
  - `git diff` 与 `npm pack --dry-run` 确认零密钥、零本机绝对用户路径（如 `/Users/<user>/...`）、零临时日志或状态文件打包入发布产物。
