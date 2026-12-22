# DEV-427 · 帮手汇报回到发出那一轮的对话（PA-41）

2026-12-22。首页让帮手「一步步来」，帮手做完后汇报却送到了事项对话，首页没收到，也没法接着说下一步。

## 问题

dev 上本人的助理，2026-12-22 UTC：

- 08:16 本人让助理首页（`sess_1797927115140648466`）读一段聊天，然后「step by step」处理资源。
- 08:18:36 首页用 MCP `send_message` 给已有的帮手 `sess_1797923584222692763` 发了下一步，带 `itemId=pai_f5425e244e11456bbee3c46fc75e23db`，并对本人说会把结果告诉他、再给出下一步。
  - 这一轮的输入记录了 `sentBySessionId = sess_1797927115140648466`（首页）。
  - 帮手的任务 `pat_205d1490…` 的 `conversation_session_id` 也是首页，`item_id` 在这时被设为该事项。
- 08:27:30 帮手这一轮结束。子会话汇报路径（`httpapi/child_reports.go` → `assistant.SignalTarget(ctx, child, child.ParentSessionID)`）进入 `signals.go` 的「在事项上」分支，第 1 步把汇报交给了事项的 holder `sess_1797921620952900755`。holder 没有这段对话。首页没被告知，没有新的一轮，没法接着一步步来。
- 同一个帮手更早的两次汇报（07:19、07:33）发生在它挂上 `itemId` 之前，都回到了首页并得到回答。

所以，给帮手挂上事项，会悄悄改掉「谁收到它的回答」。

另有一个记账问题：该事项的 `pa_item_events` 里，`helper_started` 和 `helper_ended`（to: done）的时间戳完全相同（08:18:35.930765055Z）。原因是把一个已空闲的帮手挂到事项时，`recordHelperEvents` 把「加入事项」和「状态已是 done」在同一次更新里各记了一条，而它的新一轮紧接着就开始了。

- 事项的 activity（`item/activity.go` `DeriveActivity`）**没有**漏掉那 9 分钟：它读的是帮手会话的实时状态（`helperFact` 优先用 `HelperSessionStates`），不读事件。首页「在跟进 N 件」和运行行在那段时间照常显示为运行。
- 但事项时间线写的是「开始 → 结束（完成）」，然后 9 分钟后又一条「结束」，和实际不符。

## 做了什么

规则：帮手一轮的汇报，回到发出这一轮输入的那个对话。`itemId` 只做记账（时间线、事项的帮手、activity），不是收件地址。

### 1. SignalTarget 第 0 步（`personalagent/assistant/signals.go`）

- `SignalTarget(ctx, session, follower, ofTurn bool)`：新增 `ofTurn`，表示这条信号属于该会话**当前这一轮**（`session.Input`）：它的汇报，或这一轮里提出的问题、审批、告警。
- 在事项分支最前面新增第 0 步：`ofTurn` 时，如果这一轮是助理首页发出的，且首页当前段仍活着，信号只交给首页当前段（`Via = SignalViaSender`，换段后 `TookOver = true`）。
  - 判断「首页」复用 `isHomeConversation`，换段复用 `CurrentPart`。
  - 「活着」指：存在、未归档、状态不是 canceled / failed。
  - 不满足时（发出方是事项对话、工作区会话、本人、定时器、Foundry、别的帮手，或首页已归档 / 停止 / 失败 / 删除），走原来第 1–5 步，行为不变。
- 第 0 步只交给首页这一个收件方：不再同时唤醒 holder。`SendWaitingItemSignals` 对 `SignalViaSender` 不发事项上排队的信号，那些仍留给事项的跟进方（DEV-357）。
- 事项仍照常记 `helper_ended`（`followTask` 的记账没有改）。
- 不在事项上的会话不走第 0 步：它们本来就按任务会话（首页发消息时 `AdoptTask` 已把任务移到首页）或 follower 路由。

各调用方：

| 调用方                                                      | `ofTurn` | 说明                                       |
| ----------------------------------------------------------- | -------- | ------------------------------------------ |
| `httpapi/child_reports.go` `childReportTarget`              | true     | turn_end 汇报                              |
| `httpapi/session_questions.go` `relayChildQuestion`         | true     | 转来的问题、审批                           |
| `httpapi/session_questions.go` `answerWaitingQuestion`      | true     | 谁的纯文本消息算作回答：发出该轮的首页     |
| `httpapi/mcp_sessions.go` `sendMessageForMCP`（问题集检查） | true     | 同上，口径一致                             |
| `httpapi/session_alerts.go` `sessionAlertRecipient`         | true     | 这一轮的告警                               |
| `personalagent/assistant/needs_you.go` `NotifyPendingItem`  | true     | 帮手的提问、连接器写入审批通知             |
| `personalagent/assistant/supervision.go` `noticeTask`       | false    | 闲置、卡住、不可达等巡检事实，不属任何一轮 |

报告正文的关系句：首页不是帮手创建者时（例如换段后），写「to which this conversation sent this turn」。

### 2. 多个发出方时取谁

一轮的发出方 = 这一轮输入记录的 `sentBySessionId`：

- `create_session` 的第一条消息：创建它的会话；
- `send_message`：发消息的会话；
- 多条暂存消息合成一轮（`mergedInboxInput`）：**第一条**消息的发出方（和 `sessions.TurnInitiator`、等子会话计数的口径一致）；
- 运行中插入（steer）的消息**不改变**发出方：steer 永远不会改写这一轮的汇报去向。因此首页向事项一侧发起的一轮里插话，不会把汇报拉回首页；反过来事项一侧插进首页那一轮的话，也不会把汇报带走。

### 3. 空闲帮手挂到事项时按「运行中」加入

- `MoveHelper`（`send_message itemId`）：给它挂事项的消息会开始或接上它的一轮，所以已结束的帮手按 `running` 加入（清空 `EndedAt` / `StuckSince`），只记 `helper_started`；`helper_ended` 等这一轮结束时由 `followTask` 记。
- 工作区会话的帮手走 `LinkPersonalAgentItemHelper`，新增参数 `starting`，同样处理；`create_session itemId` 和其他调用传 `false`，行为不变。
- `update_list taskId` 把已结束的任务挂到事项，仍是「开始 + 结束」两条：那是在记已做完的工作，没有新的一轮。
- 如果挂上之后消息没发出去，任务会暂时显示 running，下一次 `RefreshTasks`（读助理任务时）按会话状态改回 done，并补记 `helper_ended`。

### 4. 工具与技能文字（大小不增）

- `mcp_tools.json` `create_session.itemId`：「…reports route to its holder.」改为「Open person list item; turns report to its holder unless home sent them.」（72 → 72 字符）。
- Foundry 技能（`packages/worker/skills/foundry/SKILL.md` 与 `apps/server/internal/builtinskills/foundry/SKILL.md`，逐字节相同）：「report to the item's holder. Reports wait on the item…」改为「turns the Assistant home sent report home, others to the item's holder or wait on it.」（148 → 144 字符）；技能修订号 57 → 58，校验和记入 `builtinskills_test.go`。
- 助理提示词与它的技能没有改，提示词版本不变。

## 验证

### 自动检查（CanWendeMac-mini，remote-check）

新增 `httpapi/report_to_sender_test.go`：

- `TestHomeSentTurnReportsToTheHomeOnly`：首页 `create_session itemId` 开的帮手，这一轮汇报只到首页；holder 收件箱里没有该帮手的任何东西；事项上排队的旧信号没有被送到首页；事项记了 `helper_started`、`helper_ended`。
- `TestItemSideTurnsAndFactsNeverReachTheHome`：holder 发出的那一轮只汇报给 holder；holder 自己派出的帮手只汇报给 holder；同一帮手的巡检事实（`ofTurn=false`）仍到 holder；首页只收到它自己那一轮的一条。
- `TestHomeTurnReportFollowsItsNextPartOrTheItem`：首页换段后，前一段发出的那一轮汇报到下一段；发出那一轮的首页段归档后，汇报回到事项的 holder。
- `TestQuestionsOfAHomeTurnGoToTheHome`：首页下一段（不是帮手创建者）发出的一轮里，问题和审批都转给这一段，holder 没收到；这一段的纯文本消息被当作回答，holder 的消息不算。
- `TestAnIdleHelperMovedToAnItemJoinsRunning`：复现 12-22 场景。已空闲的帮手经 `MoveHelper` 挂到事项：只记 `helper_started`，任务为 running；新一轮运行时事项 activity 为 running 且指向该帮手；结束后记 `helper_ended`；汇报到首页，holder 没收到。

改动的既有用例：

- `TestItemHelperReportsToTheLiveHolder`：原来断言首页开的帮手汇报给 holder，这正是本次要改的行为。改为：首页发出的一轮到首页，holder 发出的下一轮到 holder。
- `TestItemSignalWithoutHolderSkipsItemConversations` 改用 `ofTurn=false`（巡检事实），仍断言不回落到首页；`TestItemSignalsFollowTheHolderIntoTheBreakNextPart` 用 `ofTurn=true`（发出方是事项对话），仍到 holder 的下一段。

结果：

- 定向：上面 5 个新用例和 `TestItemHelper*`、`TestItemSignal*`、`TestWorkspaceHelperShowsOnItsItem`、`TestHelperLinks*`、`TestAssistantOneWay*`、`TestAsyncHelperQuestion*` 通过；`go build ./...`、`go vet` 通过。
- 全包：见下方「全量结果」。

### 全量结果

2026-12-22 CanWendeMac-mini（remote-check，worktree `feat/pa41-report-sender`，含已暂存的 close-report / PA-37 / PA-40 改动）：

- `go vet ./...` 通过。
- `go test ./internal/personalagent/... ./internal/store ./internal/sqlitestore ./internal/builtinskills ./internal/sessions` 全部通过。
- `go test ./internal/httpapi` 全包通过（262 s）。
- `packages/worker` `foundry-skill.test.mjs` 5/5 通过（两份 Foundry 技能逐字节相同）。

### dev 上的真实闭环

dev427（Server `3ea919f4ab02`，09:04:09Z 起；Web `69cd0d7fa451b32b`），e2e-alice，真实模型，2026-12-22：

- 09:04:34 本人身份消息 `inbox_863cc00e…`：让首页用 `send_message` 带上事项「[测试] DEV-426 统计 workspace 文件数」（`pai_2253f53e…`），请原来的帮手 `sess_1797927959968620723` 再执行 `sleep 60 && date`，回来后告诉我时间。
- 09:05:33 帮手这一轮的输入记录 `sentBySessionId` = 首页 `sess_1797921817540262509`。
- 09:06:40 帮手结束，事项只记了一条 `helper_ended`。这次接手时没有再出现开始和结束同一时刻的一对事件。
- 09:06:53 `child_report` 作为首页的输入到达。首页在同一对话里回复：「帮手报回的时间是 Tue Dec 22 04:06:39 AM EST 2026，换成北京时间是今天 17:06:39」。
- 事项的 holder `sess_1797928123863422444` 09:00 之后没有任何一轮。本助理 09:00 之后没有新的事项汇报，即没有重复的事项汇报。

## 限制

- 帮手自己的子会话汇报开始的那一轮，发出方是那个子会话，不是首页，所以按事项路由。首页发出 N 轮、帮手结束后再被子会话唤起的 N+1 轮，汇报到 holder。
- 发出方只看输入记录的 `sentBySessionId`。很早的记录如果没有这个字段，不再从收件箱反查（`sessions.TurnInitiator` 的兜底），按事项路由。
- 首页发消息给事项对话自己派出的帮手时，那一轮也属于首页、汇报回首页。这是「谁发的回给谁」的直接结果；事项对话发出的轮次仍不进首页。
- 告警没有单独的新用例：它和汇报、问题走同一个 `SignalTarget` 第 0 步。
- 首页把消息插进（steer）一轮由事项对话发起的帮手回合时，这一轮的发出方仍是事项对话，汇报按事项路由，首页得不到答案。插话不改变一轮的发出方，所以首页想要结果需要单独发一轮。记为 PA-44。

## 验收步骤

1. 在助理首页让助理开一个帮手做一件 1–2 分钟的事，并挂到一个已有事项上（该事项有自己的事项对话）。
   - 预期：帮手做完后，首页收到它的汇报并接着回复你；事项对话没有因此被唤醒；事项时间线有「开始」和「结束」。
2. 在首页让助理给一个已空闲的帮手再发一步，并让它挂到某个事项（`send_message itemId`）。
   - 预期：首页标题显示「在跟进 N 件」，事项卡显示这个帮手在运行；事项时间线只在这一步开始时记「开始」，做完时才记「结束」；汇报回到首页。
3. 在事项对话里让它派一个帮手。
   - 预期：汇报回到事项对话，首页不被唤醒。
4. 让首页开的帮手在执行中提一个问题或需要审批。
   - 预期：问题出现在首页，在首页回答后帮手继续；事项对话没有收到。
