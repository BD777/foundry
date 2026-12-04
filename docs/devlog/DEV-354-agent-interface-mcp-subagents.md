# DEV-354 Agent Interface 完整封装补齐：Antigravity MCP 工具加载、环境注入、Server Effort 映射与原生子代理侧边栏

- 日期：2026-12-04
- 状态：已自验并部署 dev（待本人实机验收）
- 影响范围：Server（`store` / `httpapi` / `personalagent`）、Worker（`session/runner` / `session/tasks` / `session/workspace` / `harness/native`）、Web（`components/agent-runtime`）

## 1. 问题与定位（源于 `sess_1796318834529549611`）

在 `sess_1796318834529549611`（Antigravity `gemini-4-neon` on `sg-chaos`）的排查以及全仓 Agent Interface 复审中，发现五处跨三端封装缺漏：

1. **Antigravity 静默丢弃超过 ~3KB 的 Foundry MCP 工具（根因）**：
   - `agy` 在加载 MCP Server 工具声明时，会静默忽略 `{name, description, parameters}` JSON 超过 ~3,000 字节的工具。
   - Foundry 的 8 个核心工具超限被静默过滤：`update_list`（6,008B）、`operate_resource`（5,436B）、`create_session`（4,672B）、`needs_you`（3,677B）、`issues`（3,504B）、`read_context`（3,335B）、`send_message`（3,309B）、`connector_instances`（3,086B），以及逼近阈值的 `assistant_settings`（2,998B）。导致 Antigravity 既无法编排子会话（`create_session`/`send_message`/`read_context`），也无法在助理场景调用 `update_list`/`needs_you`。
   - 同时 `create_session` 与 `send_message` 的 schema `provider` 枚举和参数缺少 `antigravity`、`antigravityEffort`、`antigravityPermissionMode`。
2. **Antigravity 启动环境绕过 `sessionEnvironment()`**：
   - `packages/worker/src/session/runner/antigravity-turn.ts` 只沿用了极简环境变量白名单，未接入 `withoutSessionToken(sessionEnvironment(...))`，导致 Antigravity 的 shell 环境缺失 Foundry 托管工具 `PATH`、Connector 变量、`TMPDIR` 临时目录及 `FOUNDRY_SERVER_URL`/`FOUNDRY_WORKSPACE_ID`/`FOUNDRY_SESSION_ID`。
3. **Server 侧 Effort 读取/写入/校验散落二分支，丢弃 `AntigravityEffort`**：
   - `personalagent/run/resolve.go`、`personalagent/assistant/assistant.go`、`personalagent/assistant/inbox.go`、`httpapi/session_service.go`、`httpapi/session_work.go` 多处写死 `if runtime == "codex" { CodexReasoningEffort } else { ClaudeEffort }`，调度或续跑 Antigravity 会话时丢弃/误拒 `AntigravityEffort`。
4. **Worker `workspace.ts` 残留 5 处 `provider ===` 泄漏**：
   - 可执行文件解析、沙箱注入的 `FOUNDRY_*_BIN` 环境变量名、宿主机登录刷新（Claude `ensureFreshClaudeLogin`）和沙箱预准备（Antigravity `prepareAntigravitySandbox`）直接分支在 `workspace.ts` 中，未收归 `SessionRuntimeRunner`。
5. **Antigravity 原生子代理（`invoke_subagent`）未接入统一子代理接口与侧边栏**：
   - `antigravity-turn.ts` 仅把 `invoke_subagent` 当普通 `"Antigravity tool"` 发送，未发 Foundry 标准 `Starting subtask` / `Subtask completed` / `Subtask failed` 事件；
   - Worker 的 `subagent-transcript.ts` 写死只读 `claude-sdk.messages.jsonl`，未走 `SessionRuntimeRunner` 多态分发；
   - Web `runtime-registry.ts` 中 `antigravity.capabilities.supportsSubagents` 为 `false`，侧边栏完全不展示 Antigravity 原生子代理。

## 2. 修复方案

### Server

- **统一 Effort 接口**（[runtime_effort.go](../../apps/server/internal/store/runtime_effort.go)、[runtime_effort_test.go](../../apps/server/internal/store/runtime_effort_test.go)）：新增 `RuntimeEffort`、`ValidRuntimeEffort` 及 `AgentSession.Effort()` / `CreateAgentSessionInput.{Effort,SetEffort,FillEffort}` / `AgentProfileProjection.Effort()`；消除 `resolve.go`、`assistant.go`、`inbox.go`、`session_service.go`、`agent_defaults.go` 中所有二分支，并补齐 `session_work.go` 新建定时子会话透传 `AntigravityEffort`/`AntigravityPermissionMode`。
- **MCP 3KB 防护与 Antigravity 参数**（[mcp_tools.json](../../apps/server/internal/httpapi/mcp_tools.json)、[mcp_sessions.go](../../apps/server/internal/httpapi/mcp_sessions.go)、[mcp_tool_hints_test.go](../../apps/server/internal/httpapi/mcp_tool_hints_test.go)）：
  - 精简 12 个超长工具的描述与参数说明，保留全部参数、枚举、契约、`_meta`、`summary`、`limits`；全量工具序列化后最大为 `operate_resource`（2,650B）、`update_list`（2,472B）、`create_session`（2,431B）。
  - 新增永久并发单测守卫 `TestEveryFoundryToolFitsAgySchemaBudget`（上限 `2800` 字节）。
  - 为 `create_session` / `send_message` 补齐 `provider: "antigravity"` 及 `antigravityEffort` / `antigravityPermissionMode` 透传。

### Worker

- **Worker `SessionRuntimeRunner` & `HarnessRuntimeAdapter` 完整收口**：
  - 在 [runtime-registry.ts](../../packages/worker/src/session/runner/runtime-registry.ts) 上统一收归 `supportsSubagents`、`executableEnvKey`、`resolveExecutable()`、`prepareHostLogin?()`、`prepareSandbox?()`、`listSubagents?()`、`listSubagentDigests?()`、`readSubagentTranscript?()` 与 `allSessionRuntimeRunners()`；`workspace.ts` 移除全部 `provider ===` 分支（净减 36 行）。
  - DEV-354b：在 [types.ts](../../packages/worker/src/harness/runtimes/types.ts)（`HarnessRuntimeAdapter`）新增 `inspectAccount(options)` 与 `clearCachedHealth?()`；将 [native-quota-cache.ts](../../packages/worker/src/harness/native/native-quota-cache.ts) 60s single-flight 缓存泛化至全部 `NativeRuntimeId`（含 `profileId`）；[agents.ts](../../packages/worker/src/daemon/handlers/agents.ts) 移除 `input.runtime === "antigravity"` 分支；在 [native-quota.ts](../../packages/worker/src/harness/native/native-quota.ts) 与 [antigravity-inspection.ts](../../packages/worker/src/harness/native/antigravity-inspection.ts) 接入 `agy usage --json` 解析 `Gemini Models` / `Claude and GPT models` 的 5h 与 weekly 余量窗口（`usedPercent`、`windowMinutes`、`resetsAt`，丢弃 `1970-01-01` 占位重置时间，旧版 CLI 无 `usage` 时自动降级 `unsupported/not_exposed`）。
- **Antigravity 环境对齐**（[antigravity.ts](../../packages/worker/src/harness/native/antigravity.ts)、[antigravity-turn.ts](../../packages/worker/src/session/runner/antigravity-turn.ts)）：
  - `antigravityInvocationWithProxy` 接收 `baseEnv: withoutSessionToken(sessionEnvironment(cwd, profile, session))`，与 Claude 保持完全一致的安全边界（MCP 子进程持有 `FOUNDRY_SESSION_TOKEN`，shell 环境不暴露 token 且强制剥离 `GEMINI_API_KEY` / `GOOGLE_API_KEY` / `AGY_ADC_AUTH`，同时完整获得托管工具 `PATH`、Connector、临时目录与 `FOUNDRY_*` 元数据）。
- **Antigravity 原生子代理完整接入**（[antigravity-subagents.ts](../../packages/worker/src/session/tasks/antigravity-subagents.ts)、[claude-subagents.ts](../../packages/worker/src/session/tasks/claude-subagents.ts)、[subagent-transcript.ts](../../packages/worker/src/session/tasks/subagent-transcript.ts)、[antigravity-turn.ts](../../packages/worker/src/session/runner/antigravity-turn.ts)）：
  - **DEV-354c 实机根因修复（源于 `sess_1796315122450400174`）**：实查 `byte-dev` 线上会话事件与父 `transcript.jsonl` 发现，真实 `agy acp` 对 `invoke_subagent` 仅推送 `title: "Run invoke_subagent"` 与 `status: "completed"`，**完全不通过 ACP `tool_call_update.content` 下发 `Created the following subagent: { conversationId }`**，而是同步写入父会话原生 `transcript.jsonl`（`PLANNER_RESPONSE.tool_calls` + 紧随的 `GENERIC`）。
  - 在 `antigravity-subagents.ts` 新增 `discoverAntigravitySubagentsInParentTranscript()`（平衡括号 JSON + 正则兜底解析），并在 `antigravity-turn.ts` 中于 `invoke_subagent` 完成时、轮询周期（2s，带并发锁）及回合结束时同步扫描父 `transcript.jsonl` 发现所有新子代理（同时保留 ACP `content`/`rawOutput` 兼容路径），按 `baselineSubagentIds` 避免续跑重复上报旧回合子代理并将历史子代理自动补写入清单 `antigravity-subagents.json`。
  - 实时发 `Starting subtask`（`taskType: "local_agent"`），运行中与回合结束时结合父/子 `transcript.jsonl` 检测完成状态并带 `subagentUsage` 发 `Subtask completed` / `Subtask failed`。
  - `subagent-transcript.ts` 重构为基于 `allSessionRuntimeRunners()` 的运行时无关分发器；Antigravity 实现复用 `antigravityTranscriptRecord` 与 `antigravityRequestUsage` 读取 `<antigravityHome>/.gemini/antigravity-cli/brain/<conversationId>/.system_generated/logs/transcript.jsonl`。

### Web

- [runtime-registry.ts](../../apps/web/src/components/agent-runtime/runtime-registry.ts)：将 `antigravity.capabilities.supportsSubagents` 置为 `true`，侧边栏与 `subagentActivity` 自动按统一接口展示 Antigravity 原生子代理及其 transcript。

## 3. 验证记录（借力 DEV-353 新测试体系）

- 本地 T0 快速验证：
  - `packages/worker`：`node scripts/run-worker-tests.mjs -- test/antigravity-subagents.test.mjs test/antigravity-turn.test.mjs test/antigravity-sandbox.test.mjs test/subagent-transcript.test.mjs` — 9/9 通过（含新增 [antigravity-subagents.test.mjs](../../packages/worker/test/antigravity-subagents.test.mjs) 验证环境隔离 + 子代理事件 + 清单 + 完整 transcript 读取）。
  - `apps/web`：`node scripts/run-web-tests.mjs test/chat-subagent-refetch.test.mjs` — 15/15 通过（含新增 Antigravity `subagentActivity` 断言）。
  - 规范审计：`pnpm audit:web-ui`（15/15）、`pnpm audit:modules`（0 violations）、`pnpm audit:contract` 全部通过。
- `byte-dev` 远程全量验证（`scripts/remote-check.sh`）：
  - Go Server：`go test -count=1 ./internal/store/... ./internal/runtimes/... ./internal/personalagent/... ./internal/httpapi/...`（含新加 `TestRuntimeEffortHelpers`、`TestValidRuntimeEffort`、`TestEveryFoundryToolFitsAgySchemaBudget` 及 4 个 Worker CLI 集成测试）全部通过。
  - Worker：`antigravity-subagents`、`antigravity-turn`、`antigravity-sandbox`、`subagent-transcript`、`daemon-dispatch` 全部通过。
  - Web：`pnpm verify:web` 类型检查与 913/913 隔离用例通过（`agent-event-log.test.mjs` 1 处并发负载计时抖动已单独复跑 10/10 通过）。

## 4. 部署与版本证据（2026-12-04）

- 远程构建（`byte-dev`）：`scripts/remote-build.sh --server --web --worker --out /tmp/dev354`（SHA256SUMS 校验通过，部署后已立即清理 `/tmp/dev354`）。
- dev 部署结果：
  - Server：`efc61aa426ec`（零停机 SIGHUP 交接，pid `3231196`）
  - Web：`29120a3a950d196f`（`https://dev.foundryapp.app`）
  - Worker：`0.5.7-dev.519.g46ffd98d.local.1796395502`（DEV-354c 含真实 `agy acp` 空 `content` 父 transcript 子代理发现修复；前序依次为 `1796361269`、`1796362588`、`1796365276`）
- 全部 7 台在线设备均已升级至 `0.5.7-dev.519.g46ffd98d.local.1796395502` 并确认重连（`CanWendeMac-mini`、`byte-dev`、`byte-dev-sg`、`cottoncpp`、`limen-canada`、`macbook`、`sg-chaos`）。
- **DEV-354c 实机端到端验证（`sess_1796395671137931243` on `sg-chaos`）**：
  - 真实 Antigravity 会话调用原生 `invoke_subagent`（`TypeName="research"`, `Role="Package Inspector"`）：
  - `14:48:02.655Z` `Run invoke_subagent` 完成 → `14:48:02.668Z`（13ms 后）实时发出 `Starting subtask | Package Inspector`（`taskType: "local_agent"`, `taskId: "39d8aad8-4eb0-497c-8c52-dc9338534c96"`, `toolUseId: "call_10719301771893354131"`）；
  - `14:48:14.603Z`（父回合结束前 6 秒）实时发出 `Subtask completed`（带 `subagentUsage`）；
  - `read_context(scope="subagents")` 返回完整子代理列表与详情（27,100 tokens、2 toolUses、11,000 ms，含 `read_file`/`send_message` 工具调用与每步 `requestUsage`）；
  - 新增 Worker 回归用例（模拟真实 `agy acp` 空 `content` + 多并行 `invoke_subagent` + 续跑保留历史子代理）17/17 通过，`audit:modules` 0 violations、`audit:contract` 全绿。

## 5. 已知边界与待本人验收步骤

- **已知边界**：
  - 历史已完成会话（如 `sess_1796318834529549611`）因未记录 `antigravity-subagents.json` 与标准 subtask 事件，侧边栏不会追溯补显；新发起的 Antigravity 回合生效。
  - `antigravity-turn.ts` 回合结束时仍关闭 `agy acp` 进程，因此若父代理在未等待子代理回报的情况下主动结束回合，仍会由 `agy` 终止后台子代理，此时侧边栏会诚实标记为失败/停止（不会卡死在“运行中”）。
- **验收步骤**：
  1. 新建一个 Antigravity 会话（如 `gemini-4-neon`），让它查看自己加载的 Foundry MCP 工具，确认 `create_session`、`send_message`、`read_context`、`update_list`、`needs_you` 均可见且可直接拉起一个 Antigravity 子会话（`provider: "antigravity"`）。
  2. 在同一个 Antigravity 会话中让它通过原生 `invoke_subagent` 启动一个研究子代理并等待回报：
     - 预期：右侧边栏「子代理」区实时出现该子代理（运行中 → 已完成，显示 role 标题与 token/工具统计），点击可查看完整子代理思考/工具调用/回复记录。
  3. 在助理事项会话中使用 Antigravity 配置，确认 `update_list` / `needs_you` 与 `antigravityEffort` 正常工作。
