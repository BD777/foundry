# DEV-426 · 助理的可预期性：在跟进什么、结果和提问回到哪里（PA-40）

2026-12-22。本人原话：「你看现在的assistant，我现在对他缺了点可预期性，他现在像是在干活，但没有processing状态体现，也不确定他干完之后会不会跟我交流」。

## 问题

- 首页只在自己那一轮跑的时候显示「处理中」。委派出去的事项和帮手在跑时，标题旁仍是「就绪」，看不出助理在跟进什么。
- 交付物变成 `delivered` 时，不一定有汇报。有没有汇报取决于模型是否顺手写了 `op report`。
- 事项向本人的提问只在「等你处理」里，不在本人提出事项的对话里。
- 首页自己开的、没挂事项的帮手，它的 turn_end 汇报以「Foundry report: session … finished a turn」原样进首页（2026-12-22 07:19、07:33，本人：「chat的消息直接汇报给了assistant」）。
- 事实触发、在事项对话里折叠的那几轮，回复也会把事项标成 `unread_answer`。

## 做了什么

只用结构化事实，没有加提示词或文本判断。提示词总量不变。

### 1. 看得见在跑的工作（Web）

- **首页标题状态。** 首页自己不在跑时，如果有委派出去的工作在跑，显示「在跟进 N 件」，点开是事项列表。N 由两部分相加：
  - 本助理名下、`owner` 不是本人、未归档、`activity.tier=running` 的开放事项，每件算一次；
  - 首页会话自己开的、没挂事项、仍在运行（queued / running / blocked）的帮手任务。
  - 首页自己在跑时，仍显示「处理中」。
- **运行行。** 运行行显示转圈、在跑的是什么、已跑多久（`ProcessElapsed`）。
  - 在首页事项卡上：在跑的是什么取 activity 指向的帮手标题；没有帮手时，写成「事项对话 / 派发中 / 助理在回答」。
  - 首页自己开的、没挂事项的帮手：显示在引出它的那条本人消息下面。引出它的消息指同一会话里、帮手创建时刻之前的最后一条本人消息。
- 代码：`home-progress.ts`（`followingCount`、`itemRunning`、`helpersByMessage`、`homeHelperTasks`），`home-helper-rows.tsx`，`turn-handoff-rows.tsx`。

### 2. 结果和提问回到你提出的地方

- **交付物即汇报（Server）。**
  - `update_list op=update` 把交付物改为 `delivered` 时，Foundry 把该交付物的 `conclusion`（没有就用其文字）作为事项汇报送达。用的是 DEV-424 的同一个汇报库（`reportToPerson`），送达、标记、折叠规则不变。每个交付物、每次交付一条，事件带 `deliverableId`，没有新增工具字段。
  - **不重复汇报：**
    - 同一次调用已带结项或进入复核的汇报（`item.note`）时，不再补；
    - 同一轮（同一 `sessionId` + `inputId`）已对这个事项写过 `op report` 时，也不再补（`turnReported`）。
  - 工具回答里多一个 `deliverableReports` 字段（id 和送达处）。
- **提问到首页（Web）。**
  - 首页开的事项向本人的提问（question / needs_hands / connector_write / item_wait / assistant_question），按创建时间出现在首页对话里。
  - 署名「提问来自事项 · 事项名」，卡片就是「等你处理」的 `PendingItemCard`，可直接作答。
  - 提问由首页自己发出时，卡片不再写「来自 <首页会话标题>」（`askedHere`），避免显示首页会话的旧自动标题。
  - 「等你处理」里这张卡多一个「在助理首页查看」，链接到 `/assistants/<id>?message=pending:<entryId>`。首页按现有 `?message=` 聚焦（读一次、滚动后清除，单向），会等请求加载最多 10 s。
  - 已回答的提问从首页消失：首页只取开放的请求。
- **首页帮手汇报折叠（Web）。**
  - 首页里，由 `child_report` / `session` 输入开始、且输入指明来源会话的那一轮，只把这条输入折成一行「「帮手标题」完成了 · 查看」（另有失败 / 停止 / 发来消息的变体）。「查看」打开该帮手。
  - 首页的回复照常完整显示。
  - 用的是事项对话的同一个工作日志组件（`ItemWorkLog`，新增 `summary`、`action`），`foldFactTurns` 新增 `"helperReports"` 模式，只在首页用。

### 3. 只在属实时承诺

开放、助理负责的事项卡上，满足以下条件时，写「做完、交付或需要你决定时，会在这里告诉你」：

- 事项来自首页上本人亲手发的一条消息（不是事实触发的一轮）；
- 并且这条消息的 inbox 记录（读得到时）是 `channel=web`、没挂事项。

这正是 Foundry 把汇报送到首页的条件。同一条消息引出几个事项时，这句只写一次，写在最后一张满足条件的卡上。

### 4. 未读

`RecordHomeAnswer` 对事项会话里事实触发的轮次（`store.IsFactInput`，与 Web 的 `isFactInput` 同义）不再记 `unread_answer`。汇报和对本人亲手发的轮次的回复照旧记未读。

### 5. 交接行显示当前状态（复核后补，随 dev427 发布）

dev426 复核发现：首页回复下的「派出会话 DEV-426 统计文件数 · 助理 · 运行中」在帮手 08:28:39Z 结束、标题已回到「就绪」后仍写「运行中」。这个状态取自 `create_session` / `send_message` 的工具返回，是调用返回那一刻的状态。

- `viewHandoff` 对派出和发消息的会话只用宿主读到的当前状态，不再用工具返回里的状态。读不到时不写状态，不会留一个过时的「运行中」。
- 首页先读助理任务的状态（运行行用的同一来源），再读会话列表。对话页（`chatHandoffLookups`）读会话本身。Issue 记录（`sessionTranscriptItems`）没有查询，不写状态。
- 测试：`item-done-visibility`「a started helper's row shows its state now…」：帮手结束后同一行改为 completed，不需要重新加载；读不到时不写状态。

## 验证

### 自动检查（CanWendeMac-mini）

- **Go。** httpapi、personalagent、sqlitestore、feishu、store 全包通过。新增：
  - `TestDeliveredDeliverableReportsUnlessTheTurnDid`；
  - `home_answers_test` 的事实轮不置未读；
  - `TestAssistantInstructionsOnAnOlderWorkerAndNewerDefaults` 曾在全包负载下失败一次，单跑 5/5 通过，记为 DEVTOOL-25。
- **Web。** 单测 1126/1130 通过，4 项跳过，0 失败。新增 `assistant-home-progress.test.mjs`，以及 `item-done-visibility` 的「同一消息只承诺一次」。typecheck 通过，audit:ui 17/17，prettier 通过。
- **封闭 E2E。**
  - `home-predictability` 用例：真实 Server + Worker + 浏览器，帮手经 MCP `create_session` 由首页开出。验证了：
    - 「Following N」及其打开 `/items`；
    - 运行中的事项卡（含用时和承诺句）；
    - 首页帮手的运行行；
    - 提问卡带作答控件，且不写首页为来源；
    - 「等你处理」回链并滚动到位；
    - 交付物汇报；
    - 帮手真实汇报折叠并带「查看」。
  - `--only-item-reports` 通过；后端改动后完整套件 22/22 通过。

### dev 上的真实闭环（e2e-alice，真实模型，2026-12-22 08:25–08:35 UTC）

本人身份消息 `inbox_026d82c3…`：「[测试] DEV-426：请做三件事」——建事项并让帮手交付 `ls | wc -l`；开一个不挂事项的帮手报时；建一个提问事项。

- **运行中（08:26–08:28）：**
  - 标题显示「在跟进 2 件」（事项 `pai_2253f53e…` 的帮手 + 没挂事项的「DEV-426 报时」）。
  - 事项卡写「正在运行：DEV-426 统计文件数 · 50 秒」和承诺句。
  - 消息下另有「正在运行：DEV-426 报时 · 1 分 12 秒」。
  - 「提问来自事项 [测试] DEV-426 选个颜色」的卡片带红 / 蓝选项。
- **交付（08:29:02）：**
  - 事项对话在同一次调用里把 d1 改为 delivered，并带 `item.note` 进入复核。
  - 首页只有一条汇报 `pie_8962ffd8…`（「交付：… 的输出是 3。」，deliveredTo home），没有重复。
- **帮手汇报（08:29:49 之后）：**
  - 首页显示一行「「DEV-426 报时」完成了 · 查看」，随后是首页的完整回复（报出的时间）。
  - 跟进的事都结束后，标题回到「就绪」。
- 两种主题、1280 / 390 均无横向溢出。

截图：`.foundry/attachments/20261222/dev426/dev/`（running-_、after-_）和 `…/dev426/hermetic/`。

### 发布

- Server `ecd2e3d216a1`（dev426，08:21:06Z 起），回滚副本 `foundry-server.pre-dev426`。
- Web `4260490a09037a73`（dev426）。替换前，另一会话在 08:11 发布的 Web `3c862536`（主工作区未提交的 model-context / runtime labels 改动）已一并包含在构建里，没有被覆盖。

## 限制

- **Web 判断「首页开的事项」是近似。**
  - 有 `sourceSessionId` + `sourceInputId`、来源不是渠道、不是另一事项派生的，就算首页开的。提问到首页和「等你处理」的回链用这个判断。
  - 区分不了两种：首页在帮手汇报轮里建的事项，和在飞书单聊里提出的事项。这两种的汇报都不到首页。
  - 承诺句用的是更严格的判断，所以属实。
  - 精确做法是 Server 在事项或请求上给出 `reportDelivery` 的结果（home / feishu / item）。已记入 roadmap。
- 同一轮里先交付、后写 `op report` 时，两条都会留下：交付那一刻还没有该轮的汇报可比。
- 已回答的提问不在首页留痕。答复本身仍在事项对话里。
- 首页帮手交回的汇报在 PA-41 之前仍按事项路由（见 PA-41 / DEV-427）。

## 验收步骤

1. 在助理首页发一条消息，让助理建一个事项、开帮手做一件要 1–2 分钟的事，同时开一个不挂事项的帮手。
   - 预期：标题旁显示「在跟进 2 件」，点开是事项列表；事项卡显示「正在运行：<帮手名> · <用时>」和「做完、交付或需要你决定时，会在这里告诉你」；你的消息下有另一个帮手的运行行。
2. 等帮手交付。
   - 预期：首页出现一条「来自事项 …」的汇报，只有一条。
3. 等不挂事项的帮手完成。
   - 预期：首页只有一行「「<帮手名>」完成了 · 查看」，随后是助理的完整回复；全部完成后标题回到「就绪」。
4. 让助理建一个需要你选择的事项。
   - 预期：首页按时间出现「提问来自事项 …」卡片，可直接作答，不写「来自 <首页会话名>」。在「等你处理」打开这张卡，点「在助理首页查看」会跳回首页并滚动到它。
5. 换深色主题、手机宽度重复看一遍。
   - 预期：没有溢出或截断错误。
