# DEV-415 事项自动结项可见性与陈旧闲置信号止血

本人 2026-12-10 反馈：在助理首页提问「`@limen 看看limen是否需要一个1-year授权码什么的...`」，助理回复「查完马上告诉你」后，首页既看不到后续答复，右侧 `Items` 列表里也看不到对应事项。

## 问题与调查

核对线上会话（首页 `sess_1796887115848823593` → 帮手 `sess_1796887260582241931` → 事项独立对话 `sess_1796887329727344893`）与事项 `pai_254d422a3f824456b61cf99a304eea76` 后定位到两层根因：

1. **DEV-357 单向隔离后的「静默结项黑洞」**：
   - 助理在 3 分钟内完成了查证、在事项独立对话 `sess_1796887329727344893` 给出结论并将事项标为 `done`。
   - 因 DEV-357 切断了事项向助理首页的回调，结论只落在独立事项对话里，首页聊天流与未读红点均不可见；右栏 `Items` 只列 `open` 事项，当天结项事项默认折叠在 `Finished` 里；`Needs you` 也无结项通知；原消息下的 `Tracked as item` 只显示标题链接，不展示实时状态与结论摘要。
2. **服务端陈旧 `item_idle` 二次唤醒 Bug**：
   - 帮手结束时 `childReportReactions.SessionChanged` 连续调用 `reportChildTurn`（排队 `child_report`）与 `itemHelperEnded`（排队 `item_idle` 并触发 `sendWaitingItemSignals`）。
   - `StartItemSignalSession` 以 `child_report` 启动新事项对话后，循环把 `item_idle` 投递进该会话收件箱；首轮处理 `child_report` 时已将事项标 `done`，回合刚结束就被收件箱里陈旧的 `item_idle` 白唤醒跑了第二轮（浪费一轮调用，还把 `lastAnswer` 覆盖成「这件事已经核实完成并标记结束」）。

经本人确认（不限制助理自主判断何时建 Item；采用 `Needs you` 结项卡 + 右栏未读已结项前置 + 首页 `Tracked as item` 状态与摘要的组合方案），按以下改动落地。

## 方案与实现

### 1. Server：结项通知卡（`item_done`）与陈旧 `item_idle` 拦截

- **新增 `PendingSourceItemDone = "item_done"`**（`apps/server/internal/store/pending_items.go`、`apps/server/internal/personalagent/assistant/list.go`）：
  - 当非本人操作者（助理或工作区会话）将开放事项标为 `done` 时，`saveItem` 记录一条面向本人的 `item_done` 待处理卡（`Key: item_done:<itemId>`、`EventID: item_done:<itemId>@<closedAt>`、`WaitItemID: item.ID`、`Title: item.Text`、`Note`/`Excerpt` 优先取 `Summary` → 已交付 deliverable 结论 → `Plan.Evidence` 摘要 → 本地化兜底）。
  - 本人手动勾选完成不发卡；事项重新打开、改为 `dropped`、打回交付物（`ActOnDeliverable` `reject`）、归档（含同次提交结项并归档、7 天自动归档）或删除（`personal_agent_items.go`）时自动将未关闭的 `item_done` 卡置为 `superseded`；再次结项因 `ClosedAt` 变化生成新卡。
  - `item_close_cards.go`（DEV-396）跳过 `item_done`，避免结项清理反手清掉结项通知卡；`pending_item_links.go` 的 `showsOnItem` 排除 `item_done`，不把结项通知算作阻塞事项的未答问题，同时 `waitsOnPerson` 计入 `Needs you` 总数。
- **陈旧 `item_idle` 投递前拦截**（`apps/server/internal/sessions/service.go`、`inbox.go`、`httpapi/server.go`、`httpapi/item_signals.go`）：
  - `sessions.Service` 新增 `SetStaleInboxCheck`，`deliverHeld` 在启动下一轮前校验待投递消息；`httpapi.Server.staleInboxItem` 对 `item_idle` 通知实时核查事项状态：若事项已关闭/归档/删除（`item_closed` / `item_deleted`）、已转入等待本人（`waiting_on_person`，含 `plan.waitingOn` 及 `item_idle` 入队后新开的 `needs_you` 事项请求）或已有活跃帮手（`helper_active`，同时核对帮手底层 `agent_sessions` 实时活跃状态），直接将收件置为 `consumed` 并跳过唤醒。
  - `sendWaitingItemSignals` 投递前同样过滤并丢弃已失效的排队 `item_idle` 信号。

### 2. Web：三处结项可见性补齐

- **`Needs you` 结项卡片**（`apps/web/src/api/pending.ts`、`features/pending/pending-model.ts`、`pending-item-card.tsx`、`notice-item-card.tsx`、`pending-feature.tsx`、`item-pending-cards.tsx`、`app/active-view.tsx`、`features/personal-agent/assistant-side-card.tsx`）：
  - `item_done` 归入所属助理分组，使用绿色 `CircleCheck` 与 `Done`/`已完成` 徽标、直接展示事项标题与结论正文，提供「打开事项 →」（跳 `/items/<id>` 并自动将该未读完成卡标为已读 `dismissed`）与「知道了」（dismiss）按钮；直接进入 `/items/<id>` 浏览已结项事项时同样自动消除对应的未读 `item_done` 卡；在助理首页右栏 `Needs you` 里显示 `Done · <结论摘要>` 而非重复标题。
- **助理首页右栏 `ItemsCard`**（`features/personal-agent/items-card.tsx`、`items-model.ts`、`use-assistant.ts`、`assistant-home.tsx`）：
  - 有未忽略 `item_done` 卡片的未归档已结项事项（含跨零点 / 隔夜完成的未读事项）直接展现在 `Finished` 折叠之上，带绿色勾选图标、`Done · <时间>` 与一行结论摘要，不再静默消失在收起折叠或跨日过滤里；已读后当日结项自然归入 `Finished N`。
- **首页消息下 `Tracked as item` 行**（`components/conversation/turn-handoffs.ts`、`turn-handoff-rows.tsx`、`features/personal-agent/assistant-conversation.tsx`）：
  - 实时附带事项状态（`done` / `dropped` / `running` / `waiting on you`），结项后下方附一行紧凑结论摘要（`line-clamp-2`），点击直达事项。
- 中英文 i18n（`en`/`zh-CN` `pending.ts`、`conversation.ts`）同步补齐；顺手将 `pending-item-card.tsx` 的 `failureHint` 迁至 `pending-model.ts`（`pendingFailureHint`），保持单文件 ≤1000 行架构约束。

## 检查、部署与验证

- **新增自动化测试**：
  - Go：`apps/server/internal/httpapi/item_done_and_idle_test.go`（`TestItemDoneRecordsNeedsYouNoticeForAssistantNotPerson`、`TestStaleItemIdleInboxSettledWhenItemClosedOrHelperActive`）。
  - Web：`apps/web/test/item-done-visibility.test.mjs`（覆盖 `trackedItemsByMessage` / `TurnHandoffRows`、`ItemsCard` 未读已结项前置与折叠、`NoticeItemCard` / `groupPendingItems` / `NeedsYouSection`）。
- **回归检查**（`byte-dev` 远端 + 本机轻量检查）：
  - Go：`./internal/store`、`./internal/sessions`、`./internal/personalagent/...`、`./internal/httpapi`（新增 + `TestItemIdle` / `TestClosedItem` / `TestAssistantOneWay` / `TestPendingItemLinks` / `TestPersonalAgentItems` / `TestPersonalAgentList`）全绿。
  - Web：`pnpm typecheck`、全量测试（247 文件、1025 通过、0 失败）、16/16 UI 审计、模块边界审计、`gofmt`、`prettier` 全绿。
- **dev 部署**：
  - 首轮（`--label dev415`）：Server `d9bb62fe0b87`、Web `c91e098ae66ccc1d`。
  - 二轮复审补丁（与 [DEV-416](DEV-416-antigravity-model-efforts.md) 合并构建，`--label dev416`）：补齐 `done → dropped` / 交付打回 / 结项并归档的 `superseded` 清理、`item_idle` 后新开 `needs_you` 提问与实时帮手状态校验、跨零点未读结项保留以及点开事项详情自动已读；发布 Server `677c77661c9c`（`startedAt: 2026-12-10T10:10:47Z`，回滚副本 `foundry-server.pre-dev416`）、Web `d535fb21cdcf019b`（回滚目录 `releases/dev416/previous-20261210T101052Z`）。
- **真 Chromium 验收**（独立账号 `e2e-alice`，只读，验后登出关闭）：
  - `/version.json` 确认 `c91e098ae66ccc1d`；桌面 1280×800 亮色与移动 390×844 暗色下验证助理首页（右栏 `Needs you` 结项行、点击弹窗显示 `Done` 徽标/结论/`Open item`/`Got it`、`Items` 卡未读已结项直接露在 `Finished 1` 之上）与 `/pending`（归入助理分组、按钮与排版完整），零 page error、零横向溢出。
- **局限**：本次对 `e2e-alice` 仅用浏览器内只读路由叠加合成 `item_done` 与已结项事项做视觉核验，未触发真实模型跑完一轮端到端结项；待本人下次在 dev 让助理完成真实事项时验收端到端体验。

## 验收步骤

1. 在助理首页交办一项会建成 Item 的任务，等助理在事项对话里自动标 `done` 结项后回到助理首页：
   - 原提问气泡下方 `Tracked as item ... →` 后显示 `· done`（中文 `· 已完成`）及一行结论摘要；
   - 右栏 `Needs you` 出现该事项标题与 `Done · <结论摘要>`，点击弹窗可直接读结论、点「打开事项」进事项详情或点「知道了」关闭；
   - 右栏 `Items` 列表中，该未读已结项事项直接显示在 `Finished` 折叠之上（带绿色对勾与结论摘要）；在 `Needs you` 点「知道了」后，它自然归入 `Finished` 折叠。
2. 打开事项的独立对话，确认结项后不再出现被过期「Open assistant-owned item ... No helper running.」闲置通知白唤醒的第二轮无意义回复。

## 时间线

- 2026-12-10 定位 `pai_254d422a3f824456b61cf99a304eea76` 静默结项与 `sess_1796887329727344893` 过期 `item_idle` 二次唤醒根因；完成初版实现与部署（Server `d9bb62fe0b87`、Web `c91e098ae66ccc1d`）。同日经 `sess_1796895808995311379` 复审补齐 `dropped`/交付打回清理、`needs_you` 新提问拦截、跨零点未读结项保留与打开事项自动已读，随 `dev416` 更新部署（Server `677c77661c9c`、Web `d535fb21cdcf019b`）并通过 `e2e-alice` 真 Chromium 复验；待本人实机验收。
