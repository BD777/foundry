# DEV-406 交付写下即生效：去掉逐条确认，本人修改合成一条消息

设计与决定见 [item-deliverables-contract](../design/item-deliverables-contract.md) 文末「2026-12-09 修订」。前置：[DEV-390](DEV-390-deliverable-trust.md)。

## 问题

本人 2026-12-09 在一条真实事项（Blinklet 股权激励）的交付页上提出五点（原话见设计文档）：

1. 每张卡底部都有同一句确认说明，而且看不懂。
2. 完成标准是一大段，难读。
3. 点确认很慢，也不知道它在做什么；确认后会话里出现消息，担心影响助理干活。
4. 不能批量确认，每条都要单独点。
5. 能否默认生效，有异议再改。

编排会话按第 5 点拍板：去掉逐条确认。

## 排查

数据来自 dev 数据库的只读查询，以及 Server 的慢请求日志（日志为 UTC−5，下文换算成 UTC）。

- **确认慢在哪里**：本人 08:12:29 和 08:13:45 的两次确认，POST 本身都没进慢请求日志（记录阈值 1 秒）。慢在之后的刷新：Web 的 `reloadAll` 要等事项列表和事项详情都返回，按钮才恢复。同一时段这两个接口分别用了 2.2–2.7 秒和 1.5–2.1 秒。SQLite 读连接池 4 个全占，每 10 秒累计读等待 19 秒到 1 分 46 秒。e2e-alice 的同类请求在服务器端是 30–160 ms，所以问题是负载下的排队，不是确认的逻辑本身。
- **确认是否往会话发消息**：没有。`ActOnDeliverable` 的确认分支不写收件箱，`pa_inbox` 里也没有这条事项在那个时段的记录。会话里出现的那条消息，是帮手 08:12:17 的完成报告加上事项空闲提醒：Foundry 先暂存，08:12:29.75 会话可以接收时合并送达，比确认晚 170 ms，看起来像是确认发的。
- **确认是否影响助理干活**：有影响。08:13:45 的第二次确认让事项 revision 加一，08:13:51 助理的 `update_list` 因「record changed; read its current revision」失败，只能重读再写。

## 改动

- **Server**（`sqlitestore/personal_agent_deliverables.go`、`assistant/deliverables.go`、`routes.go`）：
  - 去掉确认动作和 `POST …/deliverables/confirm` 路由。
  - agent 修改已有交付的 `text` 或 `doneWhen`、或把它标为 `dropped`，必须带 `changeReason`。时间线保留前后内容；本人修改也记前后内容，不需要理由。
  - agent 不能删除已有交付（报错提示改为带理由 `dropped`），本人可以删除。
  - `confirmedAt` 只作历史保留，规则不再读它，所以旧草案直接视为已生效，无需迁移数据。旧的 `deliverable_confirmed` 事件仍可在历史里显示。
  - 打回只记录在交付上，不再由 Server 单独发消息。
  - `doneWhen` 逐行去掉首尾空白和空行，上限从 300 字提到 500 字。
  - 事项文件不再显示「草案 / 已确认」，多行完成标准写成子列表。
- **合约**：更新 `doneWhen`、`confirmedAt`、`changeReason` 和动作输入的说明，动作输入的 `deliverableId` 改为必填。已用 `scripts/generate-contracts.mjs` 重新生成 TS、Go 和 JSON Schema。
- **MCP 与 Skill**：
  - `update_list` 发给 agent 的参数说明改为：改内容、改标准或放弃需要 `changeReason`；`doneWhen` 每行写一条可检查的标准。给本人看的 `limits` 写明「写下即生效」和留痕规则。为满足 Antigravity 的工具定义预算（每个工具 ≤ 2800 B，`TestEveryFoundryToolFitsAgySchemaBudget`），去掉了 v2 里的举例，`update_list` 现在是 2792 B（main 为 2766 B）。「写下即生效」对 agent 由助理 Skill 说明，违反时的报错也会写明。
  - `read_list` 的说明不再提「确认」。
  - 助理的 `assistant-memory-and-list` Skill 同步改写。提示词版本从 `2026-12-08.4` 升到 `2026-12-09.1`，`prompt_test.go` 记入新的内容摘要。旧摘要先用 Go 的同一算法核对过，与 `2026-12-08.4` 记录一致。
- **Web**（`features/personal-agent/`）：
  - 删除「确认」「确认全部草案」、草案标签、虚线边框、每张卡底部的说明，以及侧栏的「草案待你确认」。标签页上不另写规则。
  - 完成标准多行时显示为列表（`DeliverableCriteria`），单行原样显示。编辑框下加一行提示「每行一条，写能直接检查的短句」，提示用 `aria-describedby` 关联输入框。
  - 修改立即显示：先在界面上显示新值并关闭编辑器，再保存；保存失败时恢复原样并显示错误。列表和详情改为后台刷新，不再等它们返回。
  - 新增 `useDeliverableChanges`（由详情分栏持有）和分栏里的发送状态横带。本人这次的修改（编辑、新增、不做了、删除、改「完成即」、打回）合成一条消息，写入事项对话（`POST /inbox` 带 `itemId`，`messageId` 保证幂等）。发送时机有三种：最后一次修改后 20 秒内没有新修改（编辑器开着时暂停计时）、本人点「现在发送」、离开交付标签页或页面。状态依次显示：已保存 N 处修改、发送中、已发送，失败时可以重新发送。同一条交付改几遍只算一处修改。
  - 所有交付都可以删除，菜单文字「删除草案」改为「删除」。

## 检查（CanWendeMac-mini）

- Go 定向测试（另含提示词版本与内置 Skill 测试）：`sqlitestore` 的 `TestItemDeliverable*`、`TestItemPlan*`，其中新增的 `TestItemDeliverableInEffectOnceWritten` 覆盖：从没确认过的旧交付也要理由，`confirmedAt` 历史保留，agent 删除被拒，本人可以删除，新增不需要理由。另有 `assistant` 的 `TestItemFile*`，`httpapi` 的 `TestItemDeliverable*`（确认路由已移除；打回不写收件箱；本人修订记前后内容；多行标准规整）、`TestWorkspaceSessionRecordsDecisionsAndDeliverables`、`TestMCPTool*` 和 `TestRoute*`，以及 `go vet`。均通过。
- `generate-contracts --check` 通过。
- Web：`items-ui` 36 项和 `i18n` 测试通过，包括新增的「修改立即显示，并合成一条消息发给助理」：PUT 未返回时已显示列表；逐卡不发消息；点「现在发送」只发一条，内容完全一致；离开标签页时把剩余修改发出。另外 `typecheck` 和 16 项 UI 审计通过。
- 隔离的真实 Server + Worker + Chromium（`scripts/e2e/web-e2e.mjs --only-workspace-chat-tracking`）通过。`item-sidebar` 用例改为：页面上没有确认按钮；所有交付都能放弃或删除；改进展、打回和标为已交付后显示「3 changes saved」；在此之前没有发出消息；点「Send now」后只有一条 `POST /inbox`，里面含打回原因和新进展。
  - 截图顺序调整：会触发消息的修改移到截图循环之后。这个夹具的事项对话是一个普通工作区会话，事项第一次收到消息时 Foundry 会换一个事项对话会话，这是现有的路由行为。
  - 夹具改为多行完成标准和长进展，截图能看到列表的样子。

## e2e-alice 真实浏览器（2026-12-09）

- **环境**：dev 当时还没部署本补丁。方法沿用 DEV-078：在 sg-chaos 上用无头 Chromium，把非 `/api` 请求换成本补丁在 Mac 上构建的 Web 包，API 走真实 dev。
- **数据**：e2e-alice 的合成事项 `pai_21175a0116ec4134b3e24aa037739584`，改成了长内容：三条多行完成标准，一条超长的旧式段落标准，一条带「已验收」和证据的已交付项。
- **消息拦截**：事项对话的 `POST /inbox` 在浏览器内直接应答，没有触发 e2e-alice 助理的模型回合。这条消息在真实 Server 上的路径由隔离 e2e 覆盖。
- **结果**（1280 / 390 × 浅色 / 深色）：
  - 没有确认按钮，没有横向溢出，没有页面错误。
  - 多行完成标准显示为列表，旧段落原样显示。
  - 保存后 127–332 ms 内编辑器关闭、状态条出现，不等列表和详情刷新。
  - 「现在发送」后状态变为「Sent 1 change to the assistant」。消息正文逐条列出新的完成标准（见脚本输出）。
- **发现并修正**：
  - 第一轮截图里，状态条在标签页顶部，本人在下方编辑一张卡后看不到「已保存 / 发送中 / 已发送」。
  - 第二轮改成在滚动区里吸顶。编排会话复核 390 深色截图时指出：它像一张浮在列表上的卡片，边缘透出后面的卡，「进行中」标签从下面露出来。
  - 现在的做法：状态条是详情分栏的一条横带，位于标签切换栏和滚动区之间，占自己的位置，把内容往下推。整宽、不透明底色、底部分隔线。状态由分栏持有（`useDeliverableChanges` 上移到 `items-detail-pane.tsx`）；切到别的标签时，分栏把等待中的修改发出。
  - 复测四种组合：横带底边与滚动区顶边重合（1280 时都在 225 px，390 时都在 213 px），宽度等于分栏宽度（380 / 358 px），底色不透明，分隔线 1 px。1280 浅色下改一条后直接切到「背景与原话」，等待中的修改随即发出。
  - 修正后在 Mac 上复跑 `items-ui`（新增断言：横带位于滚动区之外，切换标签时发出等待中的修改）、`i18n`、typecheck 和 16 项 UI 审计，全部通过。
  - 中途 `items-ui` 有一次看起来卡住约 50 秒，是新断言写错：拿 DOM 节点做 `assert.equal`，失败时 Node 生成节点差异要算很久。用 `--prof` 定位到 `myersDiff`，改为布尔断言。
- **截图**在 `.foundry/attachments/20261209/dev406/`，按横带方案重拍，共 20 张。四种组合都有：交付页顶部、中段、编辑器、已保存待发送、已发送。

## dev 发布与部署后检查（2026-12-09，Agent 自验）

- **发布**：部署指挥会话发布 Server `b46dbc4df236`（s23 = s22 + DEV-406 v3 + DEV-399 的事项帮手和会话列表计时修复），10:48:43Z 重启后运行；以及 Web `512ae31466f37c29`（DEV-404 v2 + DEV-408 + DEV-406 v3），替换 `067122686ffe3cad`。补丁为 `DEV-406-v3.patch`，sha256 `2129fd72…`。部署前指挥会话在 s23 上跑过 sqlitestore、personalagent/...、builtinskills 和完整 httpapi（230 s），均通过。
- **版本核对**：sg-chaos 上运行中的 Server 二进制 sha256 前缀为 `b46dbc4df236`，日志显示 10:48:43Z 重启；`/version.json` 返回 `512ae31466f37c29`。
- **API（e2e-alice 合成事项 `pai_21175a0116ec4134b3e24aa037739584`）**：
  - `POST …/deliverables/confirm` 返回 405。
  - 不带 `deliverableId` 的验收返回 400。
  - 本人改完成标准时不写理由，返回 200。多出的空行被去掉，各行首尾空白被去掉。
  - 时间线的 `edited` 事件带改前和改后。
  - 发布后没有新的 `deliverable_confirmed` 事件。
- **浏览器（直接用已发布的 Web，不替换静态资源）**，1280 浅色和 390 深色：
  - 页面上没有确认按钮，也没有「After confirmation」说明，完成标准显示为列表。
  - 保存后 304–323 ms 出现「1 change saved」横带，位置和尺寸与发布前的截图一致。
  - 点「Send now」后显示「Sent 1 change to the assistant」，没有页面错误。
  - 事项对话的 `POST /inbox` 在浏览器内直接应答，没有触发 e2e-alice 助理的模型回合。消息正文已核对。
  - 截图 `*-live*.png` 在 `.foundry/attachments/20261209/dev406/`。
- **限制**：
  - 没有在 dev 上用真实 agent 会话验证「不带理由修改会被拒」：需要 agent 会话令牌。这一点由 Go 测试覆盖（`TestItemDeliverableTrustLifecycle`、`TestItemDeliverableInEffectOnceWritten`）。
  - 本人修改的消息真正进入事项对话这一步，由隔离 e2e 覆盖（真实 Server + Worker + Chromium），没有在 dev 上触发模型回合。

## 验收

1. 打开一条有助理写的交付的事项：卡片上没有「确认」和底部说明；侧栏不再出现「草案待你确认」。
2. 多行完成标准显示为列表；旧的一整段原样显示。
3. 改一条交付的完成标准，⌘↵ 保存：卡片立刻显示新内容。顶部出现「已保存 1 处修改，稍后合成一条消息发给助理」。
4. 再把另一条标为「不做了」，并打回一条已交付的：仍然只是一行「已保存 3 处修改」，事项对话里还没有新消息。点「现在发送」，或等 20 秒，或切到别的标签：事项对话里只出现一条你的消息，逐条列出这 3 处修改。
5. 让助理改一条交付的完成标准：它必须写理由，操作历史里能看到改前、改后和理由。
