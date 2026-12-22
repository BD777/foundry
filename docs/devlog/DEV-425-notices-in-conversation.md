# DEV-425 · 提醒、每日小结和事项异常回到对话里（PA-37）

2026-12-22。本人对 PA-37 的回复：「按你建议吧」。

## 问题

[DEV-424](DEV-424-item-reports.md) 让事项把结果汇报到本人提出它的地方。但 Foundry 自己发的三类通知还是写进「等你处理」：

- **到点提醒**（`reminder`）；
- **每日小结**（`digest`）；
- **事项需要处理**（`item_attention`）。

这些通知不需要本人在「等你处理」里做什么，却和真正要决定的事混在一起，也脱离了对话上下文。盘点见 DEV-424「现有 plain-notice 来源盘点」。

## 做了什么

三类通知都改成 **Foundry 写的汇报**。它们用同一个汇报库，没有另建一套。

- **一个存储、一条送达路径。**
  - 汇报仍是事项事件 `kind=report`。作者为 `actor=foundry`，`detail.notice` 写明是哪一类，`item_attention` 还带 `detail.reason`。
  - 每日小结不属于任何事项，所以存为 `item_id=''` 的汇报事件，只允许 Foundry 写。
  - 送达沿用 `deliverReport`，规则和事项汇报一样：首页提出的到首页，飞书单聊提出的到飞书单聊。
  - 唯一不同：**Foundry 的通知不会只留在事项里**。按来源本该是 `item` 的，改为送到首页。
  - 送到首页会置未读。设置了飞书单聊时每条发一张卡片，Server 日志记下飞书消息 id。
- **到点提醒。** 在首页显示为「Foundry · 提醒 · 事项名」，附原有的提醒文字。可以回复，回复带引用发到事项的对话（沿用汇报的回复）。提醒仍只发一次（`ClaimPersonalAgentReminder`）。
- **每日小结。** 在设定时间作为「Foundry · 每日小结」出现在首页。没有事项链接，不能回复。它不是首页的一轮，内容是 Server 整理的确定数据，不经模型改写。每天一次（`ClaimPersonalAgentDigest`）。
- **事项需要处理。** 由 `item.FoundrySpeaks(reason, followerTold)` 决定 Foundry 是否开口。这是结构化过滤，不做语义判断。
  - **保留**（事项的对话自己说不了话）：
    - `holder_failed`：它那一轮失败了；
    - `device_offline`：它等的电脑离线；
    - 这次没有任何会话被告知：信号额度用完，或者事实还在等接手的会话。
  - **去掉**：`helper_stuck`、`helper_failed`、`dispatch_failed`、`dispatch_cancelled`、`claimed_working_idle`。跟进的会话已经被告知，由它用 `update_list op=report` 自己汇报。
  - 每次异常仍只升级一次，去掉的原因也不会反复通知跟进的会话。同一原因已经发过汇报的，不再重复发。
  - 发出的汇报署名「Foundry · 需要处理 · 事项名」。
- **旧卡。** 以前写进「等你处理」的提醒、小结和异常卡仍可查看、回复、关闭；`ResolveNeedsYou` 继续自动关闭旧的异常卡。
- **接口。**
  - `home-reports` 新增 `author`（item | foundry）和 `notice`。
  - 合同新增 `PersonalAgentReportNotice`。
  - 飞书 `TellPerson` 返回消息 id。
- **Web。**
  - 汇报消息组件根据作者和类别显示「Foundry · 提醒」「Foundry · 每日小结」「Foundry · 需要处理」，中英文都有。
  - 没有事项的汇报不显示链接和回复。
  - 事项时间线写「Foundry 向你发出提醒」或「Foundry 告诉你它需要处理」。
- **助理说明。**
  - Skill 把「posts … to Needs you」改为「posts … itself」，净减 6 B，提示词版本 `2026-12-22.2`。
  - `update_list` 设置提醒后的回答原来写 "Foundry will post the reminder in Needs you at …"，现改为 "Foundry will post the reminder to the person itself at …"，只陈述事实（dev425b）。
- **文档。** 更新了 `docs/personal-agent.md` §7，以及 DEV-424 盘点表上的说明。

## 去哪里：哪条规则决定的

PA-38 的测试事项 `pai_c7744fc5…` 是在 workspace 会话 `sess_1797857612804322776` 里建的，不是在首页，`source_inbox_id` 为空。

- 按「来源处」规则，它的事项汇报应当是 `deliveredTo=item`，只在事项自己的对话里显示。
- 但这是 Foundry 的通知，适用规则「Foundry 的通知不会只留在事项里」（`deliverReport`：`notice` 不为空且送达为 `item` 时改为 `home`）。
- 所以它到了首页。飞书推送和来源无关：设置了飞书单聊时，每条汇报（事项的和 Foundry 的）都发一张卡片。

## 语言

本人的提醒正文是英文（"Reminder due (15:26): …"）。查了 dev 上的设置：

- 本人账号 `locale = en`；
- 默认助理的 `language` 为空。

所以 `LanguageOf` 取账号语言，也就是英文。Web 登录后也以账号语言为准（`accounts-gate.tsx`：signed in, the account's choice wins），本人的界面是英文，通知和界面一致。旧的「等你处理」提醒卡正文用的也是同一段 Server 文字。e2e-alice（账号 `zh-CN`）的提醒和小结都是中文。本次没有改本人的设置。如果本人希望中文，在设置里选中文即可，Server 文字和界面会一起切换。

## 检查（CanWendeMac-mini）

- Go：
  - `./internal/personalagent/...`、`./internal/feishu`、`./internal/sqlitestore` 全过；
  - `./internal/httpapi` 定向子集（Report、Reminder、Digest、ItemWatch、ItemAttention、NeedsYou、Pending、Feishu、Tell、ItemConversation、Closing、Assistant、Item、MCP、Tool）全过，包括混合账号拼装测试 `TestDigestAndPromptSurviveExtensionAndPlainAccounts`。
  - 新增测试：
    - `TestFoundryNoticesReachTheHome`；
    - `TestFoundrySpeaksOnlyWhereTheConversationCannot`；
    - `TestItemWatchClaimedWorkingIdleTellsTheFollowerOnly`（原「之后问本人」的用例）。
  - 改写测试：`TestItemWatchHolderFailsThenAsksThePersonOnceAndResolves` 和提醒、小结相关测试。
- Web 单测 583/583 和 1125/1129（0 失败），typecheck 通过，audit:ui 17/17，prettier 通过。
- 封闭 E2E 全量 17 个用例全过。`item-reports` 新增一步：首页显示 Foundry 的提醒（有事项链接和回复）和每日小结（无链接、无回复），1280 和 390 宽度下无溢出。

## 发布

基础是 main `59debcbb`，叠加未提交的「结项必带汇报」修正（dev424e/f）。

- 2026-12-22 07:21 UTC 发布 dev425：Server `612e15775f36`（回滚副本 `foundry-server.pre-dev425`），Web `7e5e553c7e2e1959`。
- 07:31 UTC 发布 dev425b（提醒回答措辞）：Server `1cc9447c14a5`（回滚副本 `foundry-server.pre-dev425b`）。
- healthz ok。发布后约 15 分钟、1185 行日志：没有 panic，只有原有的飞书群 scope 99991672 和 upkeep digest 额度拒绝。

## 真实验证（dev）

- **e2e-alice（合成数据）。**
  - 首页发「[测试] DEV-425：请在 07:25 提醒我…」，助理建了待办 `pai_2341580a…`。
  - 07:25:30 Foundry 写出提醒汇报 `pie_3d95f594…`（`deliveredTo=home`）。
  - 临时打开每日小结，得到 `pie_a650fb70…`（`item_id=''`），之后已恢复关闭。
  - 浏览器（Mac mini 上的 Chromium，只带会话 cookie）在浅色和深色、1280 和 390 宽度下检查：
    - 「Foundry · 提醒」有回复按钮，「Foundry · 每日小结」没有；
    - 无溢出，0 个页面错误。
  - 截图在主工作区 `.foundry/attachments/20261222/dev425/`：`dev/` 4 张，`hermetic/` 2 张。
  - 同一组截图里，dev425 上那轮回答说「提醒会出现在你的『待你处理』里」，就是 dev425b 修正的旧措辞。
- **PA-38（本人飞书单聊）** 见 DEV-424。

## 局限

- `sendWorkspaceChatReview`（每日对话回顾）仍写进「等你处理」，不在本次的三类之内。
- 已经保存的旧异常卡不会迁移成汇报。
- 每日小结的内容是 Server 整理的列表，比较长时在首页折叠为 8 行，可以展开。
- 飞书卡片标题沿用事项名或「每日小结 · 日期」，卡片里不另写「Foundry」字样。

## 验收步骤

1. 让助理「X 分钟后提醒我 Y」。预期：到点后首页出现「Foundry · 提醒 · Y」，有回复按钮，侧栏「助理」有未读点；设置了飞书单聊时还收到一张卡片；「等你处理」里没有新卡。
2. 在设置里打开每日小结，时间设为刚过去的一分钟。预期：一分钟内首页出现「Foundry · 每日小结」，没有链接和回复；同一天不会再发。
3. 让一个事项的跟进对话失败一轮（或者让它等的电脑离线），超过 10 分钟后再看。预期：首页出现「Foundry · 需要处理 · 事项名」，写明原因和已经尝试过什么。其余原因只告诉事项的对话，Foundry 不另外通知。
4. 打开「等你处理」。预期：以前的提醒、小结和异常卡仍可查看和关闭，不再出现新的。
