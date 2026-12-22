# DEV-424 · 事项向本人提出处汇报（PA-36）

2026-12-21 本人确认了[调研与方案](../research/assistant-item-report-back-20261221.md)。助理派出事项后，首页对话就断了：结果只能在事项页或「等你处理」里找到，后者还脱离了聊天上下文。本人原话：「plain notices 直接在assistant输出出来给人看到就好了吧，不用包到needs you notice了吧。因为needs_you其实有个弊端就是他脱离的聊天上下文，这会造成一些理解困难。」另一个约束：「希望你的设计不要过度的prompt injection, remember native-first」。

## 做了什么

**汇报动作（A）**

事项的对话调用 `update_list op="report"`，带 `item.note`（1–1000 字）和可选的 `item.refs`。`refs` 与交付 refs 同形同校验，经 `NormalizeRefs` 去重，file ref 落到工作区（`PlaceFileRefs`）。汇报只存一次，是一条 `report` 事项事件（`pa_item_events.detail_json`：`note`、`refs`、`sessionId`、`inputId`、`deliveredTo`）。

送达位置在写入时按事项来源的收件箱条目决定（`reportDelivery`）：

| 本人在哪里提出               | `deliveredTo` | 本人在哪里看到                                                              |
| ---------------------------- | ------------- | --------------------------------------------------------------------------- |
| 助理首页（web 条目）         | `home`        | 首页对话的对应时间位置：事项署名并链接到事项，置首页未读（DEV-278）         |
| 飞书单聊                     | `feishu`      | 飞书单聊里的 Bot 卡片：事项标题、汇报正文、「打开查看」链接，没有裸链接预览 |
| 事项对话、消息通道或没有来源 | `item`        | 只在事项自己的对话里                                                        |

本人配了飞书单聊时，每条汇报都推一张卡（`TellPerson`），与原 `tell` 一致。每条汇报也在事项对话里显示为单独的「给你的汇报」消息。

汇报不是任何会话的输入，首页不会因此得到一轮。只有 Foundry 存储、投递、按结构化字段投影和通知；何时汇报、写什么由事项对话判断。

- `needs_you op=tell` 已移除。错误提示为 "op is list, ask, answer, hand_over or resolve"，并在工具说明里指向 `update_list op report`。
- `recordItemDoneNotice` 已停用：结项不再生成 `item_done` 卡。
- 已有的 `notice` 和 `item_done` 行照常可读、可关闭；事项重新打开或删除时，`item_done` 行仍会解决。两个 source 的注释已标为 retired。
- `update_list` 只允许 op `report` 带 `note`/`refs`，其他 op 带了会被拒绝。

**首页事项卡（B）**

- 首页「已作为事项跟进」一行改为实时卡片，复用 turn-handoff 行，纯投影：
  - 状态，需要注意时用警示色；
  - 等你处理数、交付数；
  - 结论（`itemSummary`），没有结论时显示下一步（`plan.nextAction`）；
  - 链接。
- 事项改为按消息所在会话向 Server 读取：`GET …/items?sourceSession=<id>`，可重复，最多 50 个，含已关闭和已归档。这样修好了 PA-22：更早关闭的事项也能在它的来源消息下显示。

**回复汇报（C）**

- 首页的每条汇报有「回复」：
  - 行内输入框，Ctrl/⌘+Enter 发送，Esc 关闭；
  - 回复以本人消息发到事项对话（inbox `itemId`）；
  - 汇报摘录作为聊天引用附在消息里，即原生 annotation，`sourceEventId` 为汇报事件 id，没有隐藏元数据。
- 汇报下方显示「你已在它的对话里回复 N 次 · 打开对话」。Server 从事项收件箱里引用该汇报的 annotation 推出这一行。
- 在首页自由输入，消息仍发给首页。

**事实回合折叠（D）**

在事项对话里，一轮如果是事实触发的，就折叠起来，连续几轮合成一行可展开的「处理了 N 条进展」。事实触发指输入来源不是本人：主对话的简报或 steer（`session`）、帮手回报（`child_report`）、定时、通道，以及 `question_answer` 和 `decision_note` 以外的 `foundry_notice`。这样的一轮如果做了汇报，汇报留在折叠外，显示全文，它是这一轮唯一可见的输出。正在输出的一轮和开启对话的一轮不折叠。

本人发起的一轮（来源是 `person`，或转述本人原话的通知），回复照常显示。这一轮做的汇报只显示一个紧凑标记：「已汇报给你 · 在助理首页查看」（送到飞书的写「已发到飞书」）。标记可以用键盘展开看全文（`aria-expanded`）。这样同一个结论在事项对话里不会出现两次。首页的显示不变。

判断只看结构化字段：`inputSource`，以及汇报事件记下的 `sessionId:inputId`（就是那一轮输入行的 id）。不看文字，也不加提示词。

**提示词（E）**

- `system.md` Step 2 的「Follow it…」改写：跟进到本轮之后的工作是事项，由它自己的对话跟进、判断并汇报；为当前问题临时取数仍是向你汇报的帮手。
- `assistant-memory-and-list` 改为：事项的对话在出结果、需要决定、卡住或失败时用 `update_list op report (note, refs)` 告诉本人；本人看到的是汇报，看不到它对 Foundry 事实的回复。
- 提醒和摘要那两行去掉了过时的「不进主对话」说法。
- 提示词版本 `2026-12-21.1`，总字节 29547 → 29530（−17）。
- 没有往每轮上下文或工具结果里加任何东西。

## 工具形状与理由

选 `update_list op="report"`（`item.note` ≤1000，`item.refs`），不用 `needs_you`，理由如下：

- 汇报属于事项，由事项的对话发出，本人也明确不要 Needs-you 这个载体。
- 送达由 Server 按事项来源决定，模型不需要也不能选目标，这是结构化事实，不是语义判断。
- 按渐进披露原则，不新开工具。`update_list` 已经是事项的写入入口，加一个 op 只多 60 来字节。

Antigravity 每个工具的 schema 预算是 2800 字节：

- `update_list` 加入 report 后是 2947 字节，超了。删去重复和遗留的 schema 文字后回到 2788：
  - 删去 legacy 的 `plan.acceptance`（Server 仍按 legacy 输入解码）；
  - 删去 `verification.refs` 的描述；
  - 缩短 deliverables 的描述。
- `needs_you`：2557 字节，描述 617/650。

## 现有 plain-notice 来源盘点（只盘点，不迁移）

> 2026-12-22 更新：`digest`、`reminder`、`item_attention` 已按 PA-37 迁到对话里，见 [DEV-425](DEV-425-notices-in-conversation.md)。下表保留盘点时的原样。

Source 定义在 `store/pending_items.go`。

| Source                             | 现在是什么                       | 建议                                                                             |
| ---------------------------------- | -------------------------------- | -------------------------------------------------------------------------------- |
| `notice`（`tell`）                 | 助理说给本人、无需决定的一句话   | **本次退役**，由事项汇报取代                                                     |
| `item_done`（DEV-415）             | 事项结项卡                       | **本次退役**，结果由事项对话汇报                                                 |
| `digest`（DEV-357）                | 每日摘要，无动作                 | 候选迁移：按首页消息（不成为输入）或飞书卡片送达，不进 Needs you                 |
| `reminder`（DEV-357）              | 事项到点提醒                     | 候选迁移：跟汇报一样回到事项的来源处。本人要做的事仍可留在 Needs you。需本人决定 |
| `item_attention`（DEV-422）        | 事项通知跟进者后仍需注意         | 先保留作安全网；观察事项对话是否会自行汇报卡住或失败，再决定是否去掉             |
| `helper_stuck`                     | 帮手连不上模型或超时             | 保留：需要本人处理（账号、限额）                                                 |
| `assistant_inbox`                  | 消息没处理成（失败、离线、暂停） | 保留：有重试动作                                                                 |
| `turn_failed`                      | 会话一轮失败                     | 保留：有重试动作                                                                 |
| `message_channel`                  | 消息通道积压或缺口               | 保留：需要本人处理                                                               |
| `bundle_update`                    | Skill 包更新停住                 | 保留：给维护者                                                                   |
| `account` / `connector`            | 需要重新授权                     | 保留：需要本人处理                                                               |
| `project_upkeep` / `memory_upkeep` | 已退役（DEV-256）                | 不需要处理                                                                       |

后续迁移登记为 roadmap PA-37。

## DEV-374 来源链接

问题卡回链所需的字段代码没动：`sessionId`、`askedInputId` 和 `waitItemId`。dev 上 e2e-alice 未结的 `assistant_question` 仍带齐这三个字段。旧 `notice` 行的来源字段不变，Go 测试 `TestNeedsYouLegacyNoteStaysDismissableAndTellIsGone` 覆盖了它们的列出、不计数和关闭。

## 检查

所有检查都在 CanWendeMac-mini 上用 `remote-check.sh` 跑。

**Go**

- httpapi 宽口径（`-run 'TestDigestAndPromptSurviveExtensionAndPlainAccounts|TestAssistantComputerFilesGoOnlyToWorkersThatTakeThem|Assistant|Item|NeedsYou|PersonalAgent|Pending|Tell|Feishu|MCP|Tool'`）通过，120.8 s，包括混合账号的装配路径测试和 Agy schema 预算测试。
- `personalagent/...`、`feishu`、`sqlitestore` 的定向测试通过。
- gofmt、go vet 通过。
- 新增或改写的测试：
  - `TestItemReportGoesWhereThePersonAsked`
  - `TestNeedsYouLegacyNoteStaysDismissableAndTellIsGone`
  - `TestItemDoneOpensNoNoticeAndLegacyNoticeStillResolves`
  - `TestDeliveredRefsMustResolve` 增加了 report 的 refs 去重
  - feishu `TestTellPerson*` 改为新签名

**Web**

- tsc 通过，`audit:ui` 17/17，prettier 通过。
- 定向测试 12 个文件、66 项通过，其中新增 `test/assistant-item-reports.test.mjs`。

**封闭浏览器 E2E**

- 新增 `scripts/e2e/item-reports.mjs`（`--only-item-reports`，已并入默认整套），流程如下：
  1. 写入一条首页汇报；
  2. API `home-reports` 读出该汇报；
  3. 1280 和 390 宽度下汇报带署名、文档 chip，且没有横向溢出；
  4. 回复的 POST 带 `itemId`，引用的 `sourceEventId` 为汇报 id；
  5. 回复后显示「已回复」行；
  6. 事项对话里汇报不带署名、没有回复按钮，本人回复可见。
- 这个用例发现了一个缺陷并已修好：事项对话在汇报之后才开始时，汇报被「早于已加载历史」的过滤藏掉了。
- PR #413 的 CI（run 50837828697）中 `checkAssistantSlashSkills` 失败过一次：追踪对话收到的 prompt 是 `@workspace Check the synthetic figures…`。这是测试里的竞态，与本改动无关。
  - 选择器插入 token 后，composer 在下一帧恢复光标；Playwright 的 `fill()` 则分两步：先选中，再插入。如果恢复光标那一帧恰好落在这两步之间，选区会被折叠，新文本就被追加到旧文本后面，composer 里变成 `@workspace @workspace …`，去掉一个提及后正好是 CI 收到的 prompt。
  - 在 Mac 上让这一帧落在两步之间可以稳定复现，得到的就是这个文本。不加干预时，即使把 CPU 降速 4–8 倍，6 次也都没有复现。
  - 修复：每次选择器插入之后先等一帧，再 `fill()`（`composerSettled`）；另外直接断言发出的 tracked-chat prompt。修复后整套 20 项在 Mac 上通过。
- 之后的 CI（run 50848444988）中 `home-switch` 报「one windowed read of the home」，读到 0 次。这也是已有问题：同样把 CPU 降速 4 倍，main 上 2 次里失败 1 次，本分支 5 次全失败。
  - 原因：负载下，侧栏「助理」入口会先挂载记住的首页（这时 home-thread 已读过一次），随后在同一地址退回助理列表。测试从列表出现 Open 时才开始计数，于是这次读不在计数窗口里；之后首页已被持有，也不会再读。
  - 修复：测试改为从点击入口时开始计数，断言失败时会列出窗口内的全部请求。降速 4 倍跑 2 次、不降速跑 1 次都通过。
  - 应用里「首页先闪一下再变成列表」这个问题另记为 roadmap PA-39。

## 发布

基础是 main `a7a47201`，分支 `feat/pa36-item-reports`。

- 2026-12-21 15:02 UTC 发布 dev Server `27652f47f59349b5…`（SIGHUP 接管；回滚副本 `foundry-server.pre-dev424`）和 Web `ba0a478c0dffc9d8`。
- 15:23 UTC 发布 Web 修正 `d383bb55176f11a6`（`dev424b`）。
- 15:37 和 15:42 UTC 发布汇报标记修正 `697ba47ddd780b38`（`dev424c`）和 `2417b79a4962cbe8`（`dev424d`），现网为后者。
- 来源清单核对：现网 Server 和 Web 与 main 只差 4 个非运行时文件（`scripts/lib/hermetic-stack.mjs`、DEV-423 devlog、一个 Worker 测试、`docs/roadmap.md`），所以用 `--replaces` 明确替换，没有丢掉别人已上线的运行代码。
- 发布后检查：
  - healthz ok；
  - 所有设备都已重连；
  - 2 分钟服务端日志里没有 panic，也没有新的错误，只有原有的飞书群 scope 99991672。

## 真实验证（dev，e2e-alice，合成数据）

- 三轮首页合成消息都正常开始并完成，冒烟通过。其中第二轮「请把这件事记成一个事项并跟进：比较 example.com 和 example.org…」的全过程：
  1. 首页建了事项 `pai_5ab8ac88…`；
  2. 事项对话抓取并比较后，调用 `update_list op report`；
  3. 汇报 `pie_faca6040…`（`sessionId` 为事项对话）出现在 `home-reports` 里，首页没有因此多一轮。
- 浏览器（CanWendeMac-mini 上的 Chromium，只带会话 cookie，不使用密码）：
  - 首页在浅色和深色、1280 和 390 宽度下都显示署名汇报，无溢出，0 个页面错误；
  - 键盘操作：聚焦「回复」后按 Enter，焦点进入输入框，输入后 Ctrl+Enter 发送，POST 返回 202，`itemId` 和引用都正确；
  - 「已回复」行出现。
- 回复闭环：这条回复（「请顺便说明 example.net 是否也一样」）进入事项对话。事项对话做了比较，又发出第二条汇报（23:12），回到首页。
- **汇报标记修正（审阅后，2026-12-21）。** 审阅时发现，事项页上本人发起的那一轮先显示回复，再在「给你的汇报」下显示完整汇报，同一结论出现了两次。按结构修正后，先后发布 dev Web `697ba47ddd780b38` 和 `2417b79a4962cbe8`。第二版修正了来源判断：主对话的简报是 `session` 来源，属于事实。在 dev 的同一事项上，浅色和深色、1600 和 390 宽度下复拍：
  - 简报那一轮折叠成「处理了 1 条进展」，其汇报 `pie_faca6040` 显示全文；
  - 本人回复那一轮的汇报 `pie_0d737dbe` 显示为标记，键盘 Enter 展开，有「在助理首页查看」链接；
  - 无横向溢出，0 个页面错误。
- 封闭 E2E 扩展：在本人回复那一轮写入一条汇报，确认它渲染为标记、不重复正文、键盘可展开，另一条没有绑定可见回复的汇报仍显示全文。
- 截图在主工作区 `.foundry/attachments/20261221/dev424/`：`hermetic/` 5 张，`dev/` 9 张（修正前），`dev-marker/` 5 张（修正后）。

## 结项必带汇报（dev424e / dev424f，2026-12-22）

- **问题。** 真实事项结项后没有任何汇报：模型把事项改成 `done`，但没有另调 `op report`。
- **修正（dev424e，Server `27ab82eb10d0`）。**
  - `update_list` 把事项改成 `status: done`，或首次改到 `plan.progress: review` 时，同一调用必须带 `item.note`（`refs` 可选），否则拒绝。拒绝文字只说明约定，不给行为建议。
  - 成功后 Foundry 把这段 note 当作事项的汇报，走原有的送达路径。
  - 不在这两种情况下的 update 带 note，会被拒绝并指向 `op report`。
  - dropped 和 reopen 仍按原来的 reason 规则。本人在 Web 上结项不受影响。
  - 工具 schema 正好 2800/2800 B。助理 skill 净减 2 B，提示词版本 `2026-12-22.1`。
- **dev 核对（e2e-alice）。** 事项 `pai_d6baed0f…`：`status_changed` 和汇报 `pie_a12d74ff…` 相隔 10 ms，送达首页。
- **首页重复（dev424f，Server `0e505cf2b2c5`，Web `cb1007910c00fbe5`）。**
  - 现象：上面这个事项是首页在同一轮里建并结项的（汇报的 `sessionId` 就是首页会话），所以首页先显示自己的回复，又显示一条署名的「来自事项」汇报，结论相同。
  - 修正：沿用事项页的规则。写汇报的那一轮在送达的对话里可见时，汇报渲染成那一轮下方的标记。
    - `home-reports` 新增 `inputId`；
    - 事项页和首页共用 `spokenTurns`、`afterTurnAt` 和同一个标记组件。首页不折叠任何轮次，标记里也不放「在助理首页查看」。
    - 未读标记和飞书推送不变。
- **检查。**
  - Web 单测 14/14，typecheck，audit:ui 17/17；
  - Go `TestClosingAnItemCarriesItsReport` 断言 `home-reports` 带出写汇报的那一轮；
  - 封闭 E2E `--only-item-reports` 新增用例：首页消息跑成一轮，在这一轮写入汇报，1280 和 390 宽度下都显示为标记，不重复正文，不指向首页，事项对话的汇报仍显示全文。
- **dev 复拍。** e2e-alice 首页，浅色和深色、1280 和 390 宽度：
  - `pie_a12d74ff` 显示为标记，紧跟在首页自己的回复下面，Enter 可展开；
  - 无溢出，0 个页面错误。
  - 截图在主工作区 `.foundry/attachments/20261222/dev424f/`：`dev/` 5 张，`hermetic/` 2 张。
- 发布后日志只有原有的飞书群 scope 99991672 和 upkeep digest 额度拒绝。

## 局限与观察

- **飞书送达真机验证（PA-38，2026-12-22，本人同意「可以啊，自聊随便搞」）。**
  - 最少侵入的做法：父会话用本人原话建了本人自己的待办「[测试] PA-38 飞书卡片送达验证」（`pai_c7744fc5…`），提醒定在 07:26:30 UTC。到点后 dev425 走真实的送达路径：
    - 写出 Foundry 汇报 `pie_11ef986f…`（`actor=foundry`，`notice=reminder`，`deliveredTo=home`）；
    - 同时发到本人飞书单聊，飞书发送接口返回消息 id `om_x100b7d962ca1ed34ddf22fac5e91942`（Server 日志 "report pie_11ef986f… posted to Feishu as om_x100b7d96…"）。
  - 卡片链接是 `FOUNDRY_WEB_ORIGIN` 下的 `/items/pai_c7744fc5…`，返回 200，能打开应用。父会话确认看到了这张卡。
  - 事项来源是 workspace 会话，不是首页。汇报到首页，是因为「Foundry 的通知不会只留在事项里」（见 DEV-425）。飞书推送不看来源。
  - 验证后事项以 dropped 关闭，原因写明测试完成。没有用 done 关闭，因为结项会带汇报，本人会再收到一张卡。
  - 情况 2（来源是飞书单聊的事项）需要以本人身份在飞书里发消息，没有做；它的送达路径（`deliveredTo=feishu`）由 Go 测试覆盖。没有改本人的登录或设置。
- **一次语言偏差。** 三轮首页回复里有一轮用了英文（助理语言设置是 zh-CN），开头还带一句叙述「Per the skill, hand execution…」。重跑一次是中文且没有叙述，判断是模型波动，没有改提示词。
- **标记不会定位到首页那条汇报。** 「在助理首页查看」打开首页，不会滚到对应汇报，因为首页的定位链接只认对话行。
- **几个上限。** 首页汇报读最近 200 条；「已回复」行从每个事项最近 200 条收件箱里推出。早于首页已加载历史的汇报，要等更早的历史加载后才显示。
- **schema 余量很小。** `update_list` 只剩 12 字节余量，以后再加字段要先压缩。
- **飞书来源但已解绑的情况。** 来源是飞书单聊、但事后解绑了飞书单聊的事项，汇报只剩事项对话里能看到。

## 验收步骤

1. 在助理首页说「把 X 记成事项并跟进，做完告诉我」。预期：消息下出现实时事项卡（状态、交付、下一步或结论），首页不会再多回一句。
2. 等事项做完。预期：首页在对应时间出现「来自事项 …」的汇报，侧栏「助理」有未读点；首页没有多出一轮回答；配了飞书单聊时还收到一张卡片。
3. 在汇报上点「回复」，写一句，Ctrl+Enter 发送。预期：汇报下出现「你已在它的对话里回复 1 次 · 打开对话」；事项对话里能看到你带引用的消息；事项继续处理，有结果时再汇报。
4. 在首页直接输入一句话。预期：它发给首页，不进事项。
5. 打开事项页。预期：
   - 简报、帮手回报等事实触发的几轮折叠成一行「处理了 N 条进展」，可以展开；这些轮的汇报显示全文「给你的汇报」。
   - 你自己发的消息的那一轮，回复照常显示，汇报只显示「已汇报给你 · 在助理首页查看」，点开才看到全文；同一结论不出现两次。
6. 在首页说「把 X 记成事项，做完就结项」，让首页在同一轮里完成。预期：首页回复下面只出现一行「已汇报给你」，点开才看到汇报全文；不会再出现一条内容相同的「来自事项」署名消息。
7. 打开「等你处理」。预期：不再出现「事项已完成」或「助理告诉你」这类新卡；以前的旧卡仍可查看和关闭。
