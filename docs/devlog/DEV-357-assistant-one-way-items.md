# DEV-357 助理首页与事项单向控制：切断后台事项回调、首页排序与状态修复、提醒/小结迁入「等你处理」

本人 2026-12-05 反馈：助理首页在聊完新话题后，突然被 11 月 30 日的旧事项对话占据版面，且页头常驻绿点 `• Running` 令人困惑；希望确立「Assistant 主入口（唯一对话流）单向向下指挥 Item，Item 自己管自己、绝不反向回调 Assistant，提醒与每日小结进 Needs you」的清晰职责边界。

## 问题与调查

核对线上助理工作区（`ws_240d283d-1f97-447b-aae8-afb6ec8166a3`）与代码后定位到两层根因：

1. **具体 Bug 链**：
   - 2026-12-05 01:30–01:31 本人在 `sess_1796404925560576092`（Antigravity）聊天；3 分钟后（01:34），旧事项 `pai_4f6caa92…` 的闲置信号唤醒了 11 月 30 日的旧首页会话 `sess_1796021312532311853`（绑死已触发周限额的 Claude Opus）。
   - `sessions/inbox_waits.go` 对失败回合的自动重试无上限、未拦截永久配额错误，导致该旧会话每 30 分钟重试撞限额一次（累计 85 条消息、153 个报错）。
   - 每次续写会覆写 `session.startedAt`；前端 `recentAssistantSessions`（`apps/web/src/features/personal-agent/assistant-model.ts`）按 `startedAt` 升序排列，把 11 月 30 日的旧会话瞬移到了 12 月 5 日最新聊天的最下方。
   - 页头状态徽章（`apps/web/src/features/personal-agent/assistant-home.tsx`）在 `!stopped` 时无条件显示 `• Running`，未区分“已启用但空闲”与“正在处理”。
2. **结构性矛盾**：
   - `Items`（DEV-340 / DEV-343）已经承接了持续工作的独立对话与状态，但 `signals.go` 仍允许首页会话作为 `HolderSessionID` 并在找不到 holder 时回退塞进助理首页，`SendReminders` / `SendDigests` 也往首页对话插系统消息。

## 方案与实现

### 1. 不可变创建时间与失败重试止血

- **契约与存储**：在 `contracts/models/sessions.yaml` 为 `AgentSession` 增加不可变 `createdAt` 并重新生成契约产物；`sqlitestore/agent_sessions.go` 创建时写入并在 `agentSessionSummarySQL` / `agentSessionSlimSQL` 投影已有列的 `created_at`。
- **前端排序与状态**：`recentAssistantSessions` 改按 `createdAt`（回退 `startedAt ?? lastActivityAt`）+ `id` 排序，旧会话永不瞬移；`AssistantHome` 页头徽章区分「已暂停（warn）」「处理中（online）」「就绪（neutral）」。
- **重试止血**：`sessions/inbox_waits.go` 增加自动重试上限（`failedTurnRetryMaxAttempts = 5`）及不可恢复错误识别（周限额/配额耗尽、上下文过长、认证/计费失败），触发后将滞留收件转入 `failed`（`turn_failed_exhausted`）停止死循环。

### 2. 单向控制（Assistant → Item），彻底切断反向回调

- **信号路由隔离**（`personalagent/assistant/signals.go`、`item_conversation.go`、`httpapi/item_signals.go`、`operations.go`）：
  - 新增 `isHomeConversation`、`liveItemFollower` 与 `itemOwnConversation`（`conversationItemID` 同步沿 `ConversationBreakBefore` 回溯）；事项信号（帮手回报、闲置事实、操作排队通知）永不认领、回退或唤醒助理首页会话，也不再向首页发送移交通知。
  - 当开放事项没有活跃非首页 holder（含旧版挂在首页会话上的遗留事项）时，信号泵经 `StartItemSignalSession` 按助理**当前最新模型配置**自动起该事项自己的只读独立对话并完成 `HolderSessionID` 移交；`claimPersonalAgentItem` 同步更新 `pa_item_signals.merge_key` 避免接手本身重触发 24 小时闲置事实。
  - 助理首页会话调用 `update_list op="claim"` 被拒绝并引导改用 `op="steer"`。
  - 后续（2026-12-22，PA-41）：首页自己发给帮手的那一轮（`create_session` / `send_message`，带不带 `itemId`），汇报和该轮的提问回首页，不再送到事项；事项一侧发出的轮次和巡检事实仍不唤醒首页。见 [DEV-427](DEV-427-report-to-sender.md)。
- **向下指挥原语**（`update_list op="steer"`）：
  - 在 `update_list` 新增 `op: "steer"` 与 `item.instruction`（≤4000 字，支持可选 `item.quote` 原话校验），由助理主对话单向把指令投递进目标开放事项的独立对话（`InputSource.Kind = "session_message"`），返回 `itemLink` 且不抢占 `Holder`。
  - 同步更新 `mcp_tools.json`、`assistant-memory-and-list/SKILL.md` 及提示词版本 `2026-12-05.1`。
  - Web `turn-handoffs.ts` / `turn-handoff-rows.tsx` 解析 `update_list op="steer"`，在助理回复下方展示可点击的事项链接与实时状态。

### 3. 到点提醒与每日小结迁入「等你处理」

- 新增 `store.PendingSourceReminder = "reminder"` 与 `store.PendingSourceDigest = "digest"`。
- `SendReminders` / `SendDigests` 不再向助理首页注入消息，改为记录面向本人的 `PendingItem`（提醒通过 `WaitItemID` 关联到对应事项，在 `Needs you` 计数但 `needsYouByItem` 不将其计为阻塞结项的未答问题）。
- Web `Needs you`（`pending-model.ts`、`pending-item-card.tsx`、`notice-item-card.tsx` 及中英文 i18n）将提醒与每日小结归入所属助理分组，使用铃铛/摘要图标展示正文、事项跳转链接与「知道了」按钮。

## 检查与验证

- **契约与模块边界**：`node scripts/generate-contracts.mjs --check`（14 个 `x-stored` schema 零破坏性变更）、`node scripts/audit-module-boundaries.mjs`、`prettier --check .` 通过。
- **Go 回归**（CanWendeMac-mini 远端）：
  - `internal/sessions`（含新增 `TestFailedTurnRetryStopsOnPermanentFailureAndCapsAttempts`）通过；
  - `internal/personalagent/...`（含 `prompt` 版本哈希 `2026-12-05.1`）与 `internal/sqlitestore` 全包通过；
  - `internal/httpapi` 全量回归 + 新增 `TestAssistantOneWayItemSteeringAndIsolatedSignals`、`TestAgentSessionIncludesImmutableCreatedAt` 及更新后的 4 组事项/提醒/操作测试全部通过。
- **Web 回归**（CanWendeMac-mini 远端）：`@bd777/foundry-protocol` 构建、`pnpm typecheck`、`pnpm audit:ui`、新增 `test/assistant-one-way-items.test.mjs` 及全量 Web 单测通过。
- **GitHub Actions CI（PR #337）**：14/14 项全绿（`Verify/changes`、`lint`、`contracts`、`web`、`worker-1`、`worker-2`、`go-core`、`go-httpapi-1`、`go-httpapi-2`、`go-race`、`e2e`、`verify`、`Windows Worker/pack-server-release`、`Windows Worker/windows-worker`）。
- **部署与真浏览器验收（dev）**：
  - 合入 `main`：PR #337（merge commit `2cf2ecc6`，head `d6e3859f`）。
  - dev 部署（由 `byte-dev-sg` 远端交叉构建 `SHA256SUMS` 校验，`scripts/deploy-dev.sh --label dev357 --server --web`）：
    - Server：`cdef5151c504`（SIGHUP 492ms 无缝接管，`startedAt: 2026-12-04T19:04:32Z`，回滚副本 `foundry-server.pre-dev357`）；
    - Web：`da080ce0b3ffaefc`（`https://dev.foundryapp.app`，入口资源与 `/version.json` 一致）；
    - Worker：本项未改 Worker 代码，不涉及更新。
  - 真 Chromium 验收（独立账号 `e2e-alice`，只读，验后登出关闭）：
    - `GET /api/foundry-data` 返回 9/9 条会话均带不可变 `createdAt`；
    - `/assistants/asst_3fc8b4a2107893e6b1e36425a39aacdb`（桌面 1280×800 亮色 + 移动 390×844 暗色）：页头展示新 3 态徽章（无旧 `Running`/`运行中`）、零横向溢出、零 page error；
    - `/pending`（浏览器内只读路由叠加合成 `reminder` + `digest` 条目，不写库）：桌面 1280×800 亮色与移动 390×844 暗色均正常渲染提醒徽章、原事项跳转链接、每日小结多行正文与「知道了」按钮，零横向溢出、零 page error。

## 验收步骤

1. 打开助理首页：空闲时页头显示「就绪」（非绿点「运行中」），发消息回复期间显示「处理中」，暂停后显示「已暂停」。
2. 历史会话顺序稳定：即使某旧会话被触发或失败，助理首页仍按会话创建时间顺序展示，旧会话不再跳到最新聊天下方。
3. 在助理首页交代一项需跟进事项并指挥已有事项：助理通过 `update_list op="steer"` 将指令发入对应事项对话，回复下方出现可点击的「已交由事项：…」链接；后续帮手汇报与闲置巡检留在事项对话内，不再打断或唤醒助理首页。
4. 触发到点提醒或每日小结：消息出现在「等你处理」并计入未读数（提醒附带原事项跳转链接），点击「知道了」可关闭，助理首页对话保持安静。

## 时间线

- 2026-12-05 根因调查、业界模式对照、本人确认四层单向职责边界与提醒/小结归属；在独立 worktree `work/dev357-assistant-one-way-items` 完成实现与远端 Go/Web/契约校验。
- 2026-12-05 提交 PR #337（14/14 CI 全绿）并合入 `main`（`2cf2ecc6`）；部署 dev Server `cdef5151c504` 与 Web `da080ce0b3ffaefc`，完成 `e2e-alice` 真 Chromium 验收；待本人实机验收。
