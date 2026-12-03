# DEV-351 Agent Runtime 统一适配层与 Antigravity Skill 能力对齐

## 问题

1. 在工作区授权 Skill 后，新建 Antigravity 对话并在输入框输入 `/` 时，既看不到 Foundry 内置技能（如 `/foundry-orchestration`、`/foundry`），也看不到 Antigravity 官方斜杠命令，工作区已授权的 Skill 在真实 Antigravity 回合中也无法加载。
2. 根因在于 Server / Worker / Web 三层存在大量硬编码 `"claude" | "codex"` 的分支与联合类型：
   - **Server**：内置技能清单、工作区 Skill 准备、Skill 根目录匹配、自动重试/自动标题/账号挑选等直接枚举 `claude` / `codex`，未为 `antigravity` 生成 Foundry 内置技能。
   - **Worker**：官方技能采集和健康检查只遍历 `claude` / `codex`；Antigravity 回合复用了 Codex 的 `.agents/skills/` 软链方案，而实测官方 `agy` 会忽略指向工作区外部的 `.agents/skills/` 软链与 `.agents/skills.json`，导致 Foundry 只读 `skill-sets` 快照无法被 `agy` 读取。
   - **Web**：`composer-slash.ts` 写死了 `type Agent = "claude" | "codex"` 及 `provider === "claude" || provider === "codex"`，直接丢弃了 Antigravity 的 `/` 补全菜单；Chat 状态卡未展示 `antigravityPermissionMode`。

## 设计与修复

按 **Runtime Adapter + Registry + Capabilities** 架构在三端统一抽象，业务主流程通过注册表和能力声明查询，不再硬编码具体 Agent 名称（同时完整保留 DEV-328 的 Antigravity ToS 边界 B1–B5：官方 `agy` 原生二进制、OS keyring 登录、不注入 `systemPrompt.append`、不开启自动派单/自动标题/API 端点/服务端自动重试）：

- **Server (`apps/server`)**
  - 新增 `internal/runtimes`（`registry.go`、`registry_test.go`）：定义 `Runtime` 接口（`Name()`、`DisplayName()`、`Capabilities()`）与注册表（`claude`、`codex`、`antigravity`），并在 `scripts/audit-module-boundaries.mjs` 登记模块边界。
  - `internal/builtinskills/builtinskills.go`：共享的 Foundry 内置技能（`foundry`、`foundry-orchestration`）自动为所有声明 `HasFoundryBuiltinSkills: true` 的运行时生成（包含 `antigravity`）。
  - `internal/httpapi`（`skill_preparation.go`、`connector_skills.go`、`session_retries.go`、`chat_title_service.go`、`session_accounts.go`、`execution_defaults.go`、`profiles.go`、`session_background_tasks.go`）：改为经 `runtimes.All()` / `runtimes.Caps()` / `runtimes.ReadsSkillRoot()` 查询。

- **Worker (`packages/worker`)**
  - 新增 `src/harness/runtimes/{types,claude,codex,antigravity,index}.ts`：统一 `HarnessRuntimeAdapter` 接口（`id`、`displayName`、`cli()`、`health()`、`readOfficialSkills()`）与穷尽注册表；`official-skills.ts`、`provider-health.ts`、`daemon/handlers/{agents,native-sign-in}.ts` 全部改为遍历注册表，登录完成后自动刷新官方技能缓存。
  - `src/harness/native/antigravity-inspection.ts`：新增 `readAntigravityOfficialSkills()`，通过空闲 `agy acp` `initialize` + `session/new`（零模型请求）捕获 `available_commands_update`。
  - 新增 `src/skills/antigravity-skills.ts` 与 `src/skills/runtime-skills.ts`（`RuntimeSkillAdapter` 注册表）：通过每回合隔离的 `--gemini-dir` 下的 `config/skills.json` 直接挂载 Foundry 验证后的只读 `<pluginDir>/skills` 快照（同时将 `antigravity-cli` 与非 skills 的 `config/*` 软链回 profile home 以保持 `session/resume`，不污染工作区 `.agents/skills/`），回合结束在 `finally` 安全清理软链。
  - 新增 `src/session/runner/runtime-registry.ts`（`SessionRuntimeRunner` 注册表），重构 `src/session/workspace.ts` 经注册表分发，`antigravity-turn.ts` 接入 `RuntimeSkillAdapter`。

- **Web (`apps/web`)**
  - 新增 `src/components/agent-runtime/runtime-registry.ts`（`RuntimeDescriptor` + `RuntimeCapabilities`），`runtime-mark.tsx` 基于注册表驱动。
  - `src/components/conversation/composer-slash.ts`、`use-workspace-slash-items.ts`、`use-conversation-input.ts`：移除 `"claude" | "codex"` 硬编码，改用 `NativeRuntimeId` 与 `isNativeRuntime(provider)`，Antigravity 输入 `/` 完整展示 Foundry 内置技能、Antigravity 官方命令和工作区已授权 Skill。
  - `src/features/chat/{chat-types.ts,context/chat-context-model.ts,context/chat-session-status.tsx,context/chat-subagent-policy.ts,thread/turn-activity.ts}` 与中英文文案：支持在 Chat 状态卡展示 Antigravity 权限模式，并清理剩余按名称写死的判断。

## 部署与版本证据（2026-12-03）

- **Server**：`222eba8aa1b8`（热交接 SIGHUP 成功，`/healthz` 正常；回滚备份 `foundry-server.pre-dev351`）。
- **Web**：`26ea7764ceb86ba9`（`https://dev.foundryapp.app/version.json` 核对一致；旧版 `e81450454c7de809` 保存在 `releases/dev351/`）。
- **Worker**：`0.5.7-dev.504.g38d28264.local.1796299101`（回滚备份 `release.json.pre-dev351`）。
- **已更新并在线的 Worker 设备**：
  - `sg-chaos`（`dev_cd7e38ee-f3e8-44e7-9107-40df843469dd`）：新版执行宿主 PID `990000` 已运行，且自动采回 Antigravity 1.5.23 的 13 个官方命令写入 `~/.foundry/official-skills.json`。
  - `CanWendeMac-mini`（`dev_d783b240-ed8a-404d-96ba-2f7266363d4b`）：已更新并重连。
  - `byte-dev`（`dev_ab623721-12b2-4b36-9a23-ae28e2f99854`）：已更新并重连。

## 验证

- **本地与远端自动化检查**：
  - Go 单元测试：`internal/runtimes`、`internal/builtinskills` 与 `byte-dev` 上 `internal/httpapi`（`TestSessionsGetTheirAgentsBuiltinSkills`、`TestBuiltinSkillPackageIsServedFromTheServer`、`TestAntigravity*`、`TestFoundryData*`）全部通过。
  - 模块边界审计：`node scripts/audit-module-boundaries.mjs` 0 违规通过。
  - Worker 测试（`byte-dev`）：`antigravity-turn.test.mjs`、`antigravity-native.test.mjs`（3/3 通过），验证 `--gemini-dir` `config/skills.json` 挂载、软链清理与官方命令解析。
  - Web 检查：`apps/web/test/composer-slash.test.mjs`（2/2 通过）、`--web typecheck` 通过、全部 15 项 `apps/web/scripts/audit-*.mjs` 通过。
- **实时 API 与真实 Chromium 验证（`e2e-alice` 只读合成叠加，已登出清理）**：
  - 实时 `/api/foundry-data?fields=builtinSkills` 确认返回 `runtime: "antigravity"` 的 `['foundry', 'foundry-orchestration']`。
  - 桌面 `1280×800` 亮色模式 `/chats`：切换为 `Antigravity Local` 后输入 `/`，菜单渲染全部 17 项（含 `/foundry-orchestration`、`/foundry`、`/plan`、`/agy-customizations`、`/agent-browser`、`/feishu-cli-docs`）；输入 `/foundry-orch` 回车正确补全 `/foundry-orchestration `。
  - 窄屏 `390×844` 暗色模式 `/chats`：确认无横向溢出（`scrollWidth: 390, innerWidth: 390`）。

## 已知边界 / 未覆盖范围

- 未消耗本人 Antigravity 订阅额度发起真实付费模型对话回合；`agy` 加载外部只读 `skills.json` 的能力已通过本机 `agy acp` 空闲探测（零模型请求）与 `antigravity-turn.test.mjs` 验证，真实业务回合体验留待本人验收。
- `e2e-alice` 名下无在线真实设备，工作区 `/skills` 标签页的 Antigravity 官方分组以代码检查与真实 API 返回为准，待本人在 `sg-chaos` 在线工作区中直接查看确认。

## 完整重构与一等公民对齐（DEV-351b，2026-12-03 21:24 UTC+8）

按本人决策完成全量重构（保留 B1–B4 防封底线：官方 `agy` 二进制 / 原生 OS keyring 登录 / 不改 `systemPrompt.append` / 官方 ACP `mcpServers`；解除 B5 限制，Antigravity 与 Claude / Codex 成为一等公民）：

1. **统一回合统计（Turn Usage / Request Usage）**：
   - `AgentSessionRunResult` 纳入 `turnUsage?: AgentTurnUsage`。
   - `packages/worker/src/session/usage/turn-usage.ts` 新增 `parseAntigravityPlannerSteps` 与 `antigravityTurnUsage`（合并 `agy` 原生 `transcript.jsonl` 的 `PLANNER_RESPONSE` 步级 `input_tokens + cache_read_tokens`、`output_tokens`、`model` 与 ACP `session/prompt` 返回的 `result.usage`，结合回合 TTFT / tool 耗时算出 `modelMs` 与输出速度 `tok/s`）。
   - `antigravity-turn.ts` 每回合上报 `requestUsage` 与 `turnUsage`，消息下方统计胶囊、悬浮详情卡、右侧状态卡和全局统计页自动点亮。
2. **统一 `askUser` 问题卡片协议（ACP `elicitation/create`）**：
   - 抽取共享的 `packages/worker/src/session/runner/elicitation-questions.ts`（Codex MCP elicitation 与 Antigravity ACP `elicitation/create` 共用，支持单选/多选/布尔/数值/文本及 `select + write-in` 配对合并为单题卡片）。
   - `acp-client.ts` 在 `initialize` 声明 `clientCapabilities: { elicitation: { form: {} } }` 并处理服务端发来的 `elicitation/create` 请求；`antigravity-turn.ts` 通过 `parseAgentQuestionReply` 按题号回收单题与多题答复。
3. **解除 B5 与全仓硬编码收口**：
   - **Server**：`internal/runtimes` 新增 `AllowSteer`、`AllowNativeChatSync`、`GoalControl`、`IsKnown`，为 `antigravity` 开启 `AllowAutoDispatch / AllowAutoTitle / AllowServerRetry / AllowNativeChatSync` 及 `GoalControl: "command"`；解除 `store/sessions.go` `CheckSubscriptionChat()` 和 `sqlitestore/agent_sessions.go` / `native_sessions.go` 对 Antigravity 切档/非 Chat 回合的挡板；将 `issues`、`personalagent`、`sqlitestore`（`worker_groups`、`execution_defaults`、`evidence_clarification`、`native_archive`、`workspace_native_sessions`、`session_work`、`chat_archives`）与 `httpapi`（`chat_queue`、`session_goals`、`mcp_issues_write`、`feishu_issues`）全部收口到 `runtimes` 注册表与能力位。
   - **Worker**：`HarnessRuntimeAdapter` 新增 `listNativeModels` 统一 `harness/models.ts`；`execution-host/server.ts` 改为遍历 `allHarnessRuntimes()`；新增 `session/chat/transcript-adapters/antigravity.ts`、`session/chat/antigravity-native-chat.ts` 与 `antigravityNativeUsage`，打通 Antigravity 原生对话同步与归档。
   - **Web**：`runtime-registry.ts` 放开 `antigravity.capabilities.supportsAutoDispatch = true`，新增 `goalControl` 与 `isSteerableRuntime`；`lib/agent-effort.ts` 新增穷尽分发的 `runtimeEffortOptions`；收口 `execution-default-fields.tsx`、`assistant-model.ts`、`settings-models.tsx`、`worker-groups-section.tsx`、`agent-picker.ts`、`chat-context-goal.tsx`、`steer-status.tsx`、`use-issue-models.ts`、`device-readiness.ts`；更新中英文输入框占位文案为通用表述。

### DEV-351b 部署与验证证据

- **线上版本**：
  - Server：`bb15bbcb90c8`（SIGHUP 热交接 PID `1159674`，`/healthz` 正常；回滚备份 `foundry-server.pre-dev351b`）
  - Web：`8e73dd9e1b8215b1`（`https://dev.foundryapp.app`，旧版 `26ea7764ceb86ba9` 存于 `releases/dev351b/`）
  - Worker：`0.5.7-dev.504.g38d28264.local.1796303967`（`sg-chaos` 新执行宿主 PID `1162306`、`CanWendeMac-mini`、`byte-dev` 全部更新成功并在线）
- **自动化验证**：
  - 模块边界审计（0 违规）、全部 15 项 Web UI 审计、本地 Web 单测 81/81（含 `composer-slash`、`personal-agent`、`profiles-feature`）全部通过。
  - `byte-dev` 远端检查：Go `internal/httpapi` 定向测试全通过、Worker `tsc` + 15/15 定向测试（含 `antigravity-turn` 的 `elicitation/create` 多题+自定义输入与 `turnUsage/requestUsage`、`codex-questions` 共享 elicitation、`native-chat`、`antigravity-native`）全通过、Web `typecheck` 全通过。

### DEV-351c 补丁：`bypassPermissions` 权限提示彻底静默放行（2026-12-03 21:35 UTC+8）

- **问题（`sess_1796302889499419834`）**：用户在 `macbook` 上明明选了 **Bypass permissions**，却仍反复收到 `ls -la /Users/bytedance/.foundry-stacks/...` 的 `Allow / Deny` 权限卡片。
- **根因**：
  1. `macbook`（`dev_ca742456-…`）还停在 DEV-350 之前的旧 Worker（`.1796289090`），没有传 `--dangerously-skip-permissions`；
  2. 即使传了 `--dangerously-skip-permissions`，`agy` 对工作区外路径或策略规则仍可能发 `session/request_permission`，而此前 `antigravity-turn.ts` 的 `permission()` 回调未对 `bypass === true` 做自动放行兜底。
- **修复与部署**：
  - `packages/worker/src/session/runner/antigravity-turn.ts` 在 `bypass === true` 收到 `session/request_permission` 时自动选择 `allow_once / allow_always` 选项直接放行（`elicitation/create` 的真实多选问答仍正常弹卡片）；`antigravity-turn.test.mjs` 新增 `bypass-perm` 用例并在 `byte-dev` 实测通过。
  - 发布 Worker `0.5.7-dev.504.g38d28264.local.1796304768`（回滚备份 `release.json.pre-dev351c`），并已更新 `macbook`、`sg-chaos`、`CanWendeMac-mini`、`byte-dev`、`byte-dev-sg` 五台在线设备。

## 本人验收

1. 在 `https://dev.foundryapp.app` 打开任意 `sg-chaos` 工作区（例如 `foundry`）的新建对话，底部选择 **Antigravity Local**（同时确认输入框占位提示已不再写死 Codex 或 Claude）。
2. 在输入框输入 `/`：确认弹出菜单包含 `/foundry-orchestration`、`/foundry`、Antigravity 官方命令及当前工作区已授权的 Skill；输入 `/foundry-orch` 回车补全。
3. 发送一条真实 Antigravity 消息：
   - 完成后确认消息下方出现耗时、输入/缓存命中/输出 token 与 `tok/s` 统计胶囊，悬停展开完整悬浮卡；全局「统计」页可见该次用量。
   - 若本轮触发 `ask_question`（或多选询问），确认渲染为 Foundry 交互式问答卡片，点选或填自定义回答后当前回合继续执行。
4. 在工作区 **Skills**、**模型服务 → Worker 分组**、**助理设置 → 模型** 与 **新建 Issue** 中确认 Antigravity 均可按需选用，且本机既有 Antigravity 对话可同步进工作区对话列表。
