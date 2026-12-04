# DEV-355 Foundry MCP 瘦身与跨 Runtime 渐进式披露（Progressive Disclosure）

- 日期：2026-12-04
- 状态：已自验并部署 dev（待本人实机验收）
- 影响范围：Server（`runtimes` / `httpapi`）、Worker（`session/connector-instance-secrets` / `session/runner/antigravity-turn`）

## 1. 背景与问题

- Foundry MCP 目录现有 63 个工具，总 schema 体积超过 72 KB（~19K–20K tokens）。
- Claude Code 原生支持 `_meta.anthropic/alwaysLoad`（仅 3 个工具常驻）+ `anthropic/searchHint` 延迟 Tool Search，首轮上下文仅 ~1.5K tokens；但 Codex 与 Antigravity 不支持 Anthropic 专有延迟加载，会在每轮系统提示中全量注入 `tools/list` 返回的 44–56 个工具（~14K–18K tokens/轮），既浪费上下文窗口，也稀释工具选择准确率，且容易触发客户端单工具体积限制。
- 同时发现 Antigravity 的 `mcpServers()` 此前直接把原始 `FOUNDRY_SERVER_URL` 传给 `foundry-cli.js mcp`，绕过了 Worker 本地回环 `serverMcpURL` forwarder（未走 Worker 代理与 `secretFiles` 拦截）。

## 2. 方案与改动

### Server

- **Runtime 能力驱动分流**（[registry.go](../../apps/server/internal/runtimes/registry.go)）：新增 `Capabilities.NativeMCPToolSearch`（`claude: true`，`codex: false`，`antigravity: false`）。遵守 Native Agents First：Claude 继续使用其原生 Tool Search，无原生 Tool Search 的运行时自动使用 Foundry 紧凑渐进式工具面（亦支持 `?surface=compact` / `?surface=full` 显式覆盖）。
- **紧凑工具面 + `foundry_tools` 元工具**（[mcp_progressive.go](../../apps/server/internal/httpapi/mcp_progressive.go)、[mcp.go](../../apps/server/internal/httpapi/mcp.go)、[mcp_instructions.go](../../apps/server/internal/httpapi/mcp_instructions.go)）：
  - 紧凑 `tools/list` 仅保留 8 个高频核心工具（`list_sessions`、`get_session`、`create_session`、`send_message`、`read_context`、`cancel_session`、`list_workspaces`、`list_resources`）+ 角色主工具（Assistant 加 `read_list`/`update_list`/`needs_you`/`dispatch_item`；Issue execution 加 `ask_person`/`get_issue`）+ 1 个轻量元工具 `foundry_tools`（~1.1 KB）。
  - 普通 Chat 的 `tools/list` 从 **44+ 工具（~14.5K tokens）** 降至 **9 工具（~3.3K tokens）**（缩减 ~77%）；Assistant 从 **56 工具（~18K tokens）** 降至 **13 工具（~4.7K tokens）**（缩减 ~74%）。
  - `foundry_tools(op="search")` 按当前角色权限（`mcpToolAvailability`）过滤可用工具；命中 ≤3 个或按 `name` 精确查询时直接附带完整 `description` 与 `inputSchema`，单轮即可调用。
  - `foundry_tools(op="call", name, arguments)` 复用完整 `executeMCPToolContent` + `boundMCPResult` + `resourceNoticeContent` 管线，拒绝递归自调用；所有 63 个工具的直接 `tools/call` 保持 100% 向后兼容（`foundry` CLI、外部客户端及已有测试零破坏）。
  - `mcpInstructions` 同步列出 Claude Code、Codex 与 Antigravity，并在紧凑模式下提示 `foundry_tools(op=search/call)`。
- **全目录描述再瘦身与永久守卫**（[mcp_tools.json](../../apps/server/internal/httpapi/mcp_tools.json)、[mcp_tool_hints_test.go](../../apps/server/internal/httpapi/mcp_tool_hints_test.go)）：
  - 将剩余 13 个超过 600B 的长描述（`foundry_settings`、`worker_groups`、`sign_in_subscription`、`read_list`、`save_model_provider`、`assistant_channels`、`connector_packages`、`dispatch_item`、`assistant_settings`、`update_worker`、`find_in_projects`、`create_workspace`、`list_resources`）精简至 ≤581B。
  - 新增永久单测守卫 `mcpToolDescriptionMaxBytes = 650` 与 `mcpToolSchemaMaxBytes = 2800`。

### Worker

- **`secretFiles` 透明解包**（[connector-instance-secrets.ts](../../packages/worker/src/session/connector-instance-secrets.ts)）：`prepareConnectorInstanceSecretRequest` 同时支持直调与经 `foundry_tools(op="call", name="connector_instances"|"edge_access", arguments={ secretFiles })` 转发的本地凭据文件解析。
- **Antigravity MCP 接入本地回环 Forwarder**（[antigravity-turn.ts](../../packages/worker/src/session/runner/antigravity-turn.ts)）：`mcpServers()` 将 `FOUNDRY_SERVER_URL` 经 `serverMcpURL(...)` 路由到本地 forwarder，与 Claude/Codex 一致享受 Worker 代理与 `secretFiles` 本地解析。

## 3. 验证记录

- Worker 本地测试：`node scripts/run-worker-tests.mjs -- test/connector-instance-secrets.test.mjs test/antigravity-turn.test.mjs test/antigravity-subagents.test.mjs` — 7/7 通过（含新增 `foundry_tools op=call` 解包 `secretFiles` 用例）。
- 规范审计：`pnpm audit:modules`（0 violations）、`pnpm audit:contract` 全绿。
- `byte-dev` 远程 Server 测试：
  - `go test -count=1 ./internal/runtimes/...` 与 `./internal/httpapi` 全部 MCP/FoundrySkill/ToolHints/Instructions/Connector/EdgeAccess 用例通过。
  - 新增 [mcp_progressive_test.go](../../apps/server/internal/httpapi/mcp_progressive_test.go)（`TestMCPProgressiveDisclosureCompactsNonSearchRuntimes`）通过，验证 Claude 全量、Codex/Antigravity 紧凑（≤10 工具且体积降幅 >50%）、`?surface=full|compact` 覆盖、`search` 返回 schema、`call` 执行与直调兼容、Verifier 写工具权限拦截及防递归。

## 4. 部署与版本证据（2026-12-04）

- dev 部署：
  - Server：`efc61aa426ec`（零停机 SIGHUP 交接，新 pid `3231196`）
  - Worker：`0.5.7-dev.519.g46ffd98d.local.1796365276`
- 在线设备升级（6/7：`CanWendeMac-mini`、`byte-dev`、`byte-dev-sg`、`cottoncpp`、`limen-canada`、`sg-chaos`；`macbook` 休眠待唤醒）。

## 5. 待本人验收步骤

1. 新建一个 Antigravity 或 Codex 普通会话，查看其加载的 Foundry MCP 工具列表：
   - 预期：顶层仅加载 9 个紧凑工具（8 个核心工具 + `foundry_tools`），首轮工具上下文开销从 ~14.5K tokens 降至 ~3.3K tokens。
2. 在该会话中让它调用 `foundry_tools(op="search", query="model")` 查看模型工具，并用 `foundry_tools(op="call", name="list_profiles", arguments={})` 执行：
   - 预期：搜索直接返回 schema，调用正常返回账号列表；若为只读 Verifier 会话，写工具既搜不到也调不通。
3. 新建一个 Claude Code 会话：
   - 预期：保持原生 Tool Search 体验不变（`NativeMCPToolSearch: true`）。
