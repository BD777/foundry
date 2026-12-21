# 助理派出事项后为什么不再说话，以及该怎么设计（2026-12-21）

[Personal Agent](../personal-agent.md) · [DEV-357](../devlog/DEV-357-assistant-one-way-items.md) · [Roadmap PA-36](../roadmap.md)

本人 2026-12-21：助理处理完消息、回一条初步信息、派发事项之后，就不再更新自己了；不要把「事项 → 助理」的通道加回来，而要合理地设计助理本身。事项能把事做完，是不是因为它允许「对话 → 事项」？在事项里也许可以（也会冲散本人的上下文），在助理里不行。

## 现状（代码事实）

- `personalagent/assistant/signals.go`：`liveItemFollower` 永不接受首页对话（DEV-357）。挂在事项上的帮手回报、闲置事实（DEV-346）和被跟进工作区对话的回合事实（DEV-365）只送事项自己的对话；不挂事项的帮手仍经 `task.ConversationSessionID` 回报首页。
- 提示词自相矛盾：`prompt/system.md` Step 2 要首页「Follow it: when it reports, read the evidence … and tell them」；`skills/assistant-memory-and-list` 要「helper reports and follow-up stay in that item」。首页被要求汇报，却按设计收不到回报。
- 首页对话里能看到的后续，只有消息下方一行事项状态词和结项后的一句结论（`trackedItemsByMessage`，`turn-handoff-rows.tsx`），且只对首页已加载的事项显示（PA-22）。真正的「做完了」是「等你处理」里的 `item_done` 卡。本人发起请求的那条对话就此断掉。
- 事项能做完，是因为它处在工作回路里：帮手回报、关联对话的回合事实、闲置事实都会唤醒它。代价是这些唤醒回合和本人的对话交错显示在同一个事项对话里。

## 业界做法（2026-12-21 调研，来源见各条）

1. **任务拥有自己的线程，没有另一个协调者被唤醒**：结果与提问作为新消息回到发起的地方，人的回复续同一个任务。ChatGPT Deep Research / Agent / Tasks（[Tasks](https://help.openai.com/en/articles/10291617-scheduled-tasks-in-chatgpt)、[Agent](https://openai.com/index/introducing-chatgpt-agent/)）、Claude Tag（[how it works](https://claude.com/docs/claude-tag/concepts/how-it-works.md)）、Devin（[Slack](https://docs.devin.ai/integrations/slack)）、Cursor（[multiplayer Slack](https://cursor.com/changelog/multiplayer-slack)，「Agents only wake on relevant messages」）、Linear Agents（[agent interaction](https://linear.app/developers/agent-interaction)）。
2. **原位更新的确定性状态 + 结束时一条新消息**：Slack `chat.update` 的计划块再 `chat.postMessage` 结果（[AI apps best practices](https://docs.slack.dev/ai/ai-apps-best-practices)）；Claude Tag 原位编辑任务清单，并注明「编辑不会触发通知，线程会看起来卡住」，所以结果必须是新消息；Linear 的 ephemeral activity 与 Plan 整体替换、状态由最后一条 activity 推导；Copilot 的 👀、草稿 PR 与描述更新。
3. **用自动通知回合唤醒委派方**：Claude Code 的 task-notification（[sub-agents](https://code.claude.com/docs/en/sub-agents)），文档自己提示回报会大量占用主上下文；公开 issue 有丢通知、误报完成、重复唤醒。开发者框架（Agents SDK agents-as-tools、Magentic-One、Anthropic Research）干脆同步执行子代理来回避。
4. **独立收件箱 / 列表 + 推送，人自己拉**：ChatGPT Scheduled、Gemini 定时动作（未读标记）、LangChain Agent Inbox（[ambient agents](https://www.langchain.com/blog/introducing-ambient-agents)）、Copilot agents 面板。
5. **等人的暂停是一等状态**：既更新状态展示，也发通知（Linear elicitation、Slack suspended、LangChain interrupt）。

没有找到权威文章直接对比「每个事件唤醒协调者」和「瘦协调者 + 状态投影」；上述是分散证据。

## 判断

问题不在少一条通道，而在一个原生会话同时承担了两种角色：**工作回路**（要被事件唤醒：读回报、核证据、再派、结项）和**对本人的叙述**（只放说给本人的话）。

- 首页：DEV-357 把工作回路整个拿走是对的（多事项事件涌入主对话、唤醒旧会话、每个事件一回合强模型）。但叙述也跟着一起断了。
- 事项：工作回路和叙述混在一起，本人看到的是被事实回合冲散的对话。

业界的共同解是模式 1 + 2：**结果是做事的那个 Agent 的输出，送回发起的地方；不是送进协调者的输入。**

## 提议

本人 2026-12-21 确认大体方案，并决定：纯告知直接在助理对话里给人看，不再包成「等你处理」；「等你处理」脱离聊天上下文，会造成理解困难。因此带待办的汇报也以对话里的消息为主体，「等你处理」只是指回该消息的入口。设计不得过度注入 prompt，坚持 native first。

1. **事项向发起处回话，而不唤醒首页。** 基础载体是「汇报」：事项 Agent 在它判断值得告诉本人时，用一个明确的工具写一条给本人的话（结果小结、阶段报告、卡住或失败）。Foundry 只负责投递：送到事项的来源处（首页对话里以「『事项名』」署名的一条助理消息；来源是飞书单聊则发回单聊），计入首页未读，按本人的通知设置推送。不开首页回合。说什么、要不要说，由事项 Agent 决定。
   - 「等你处理」不是载体，而是汇报上可选附带的待办：带提问（`needs_you ask`）、审批或验收的汇报才进「等你处理」，回答后自动结束；只是小结的汇报不进「等你处理」，读过即可。
   - 现在的 `needs_you tell` 和结项时的 `item_done` 通知把纯告知也放进了「等你处理」，与上条冲突：`tell` 并入汇报，`item_done` 不再单独生成，结项的小结就是一条汇报。
2. **首页原位显示事项卡。** 现在那一行状态词升级为原位更新的卡：活动状态（PA-25 `item.activity`）、事项 Agent 写的进展、交付物与待回答数。按消息读取，不受首页加载范围限制（修 PA-22）。纯结构化投影，不调用模型。
3. **回复走向事项。** 对第 1 条那条消息「回复」，本人的话进该事项的对话（同 Slack thread、Linear `prompted`）。在首页直接打字仍进首页；首页按需用 `read_list` 和自己工作区里 Foundry 维护的事项文件了解近况，不注入上下文。
4. **首页的职责写清。** 首页负责理解、路由、建事项并写好简报；跟进、判断和汇报属于事项。只回答当前这个问题的取数（「我看看他回了没有」）仍用不挂事项的帮手，回报回首页。改 `system.md` Step 2 与 `assistant-memory-and-list`，消除矛盾。
5. **事项对话内部同样分开。** 原生会话保持一个（不拆成前台加工作者，避免同一事项两个决策者）。界面上由事实输入（帮手回报、关联对话事实、闲置事实）触发、且没有向本人汇报的回合，折叠为一条「工作记录」；本人发起的回合和第 1 条的汇报照常显示。判断依据是输入来源与工具调用这两个结构化字段，Foundry 不做语义判断。

## Native first 自查

- 汇报：一个原生 MCP 工具，契约写在工具描述里，用法只在助理 Skill 里写一次；Foundry 不判断该不该说、说什么。
- 汇报的内容在事项 Agent 自己的原生记录里（它调用了工具），本人回复进事项对话时不需要另附上下文；回复作为本人的普通消息送达，引用的原文是本人这条消息的一部分。
- 首页不接收汇报，也不在每轮输入里附「事项近况」；需要时它自己用 `read_list` 读。
- 首页卡片、事项对话折叠只是界面对结构化字段（事项状态、输入来源、工具调用）的投影，不给任何 Agent 加输入。
- 提示词只删改矛盾句（`system.md` Step 2 的 Follow it、技能里的跟进归属），总量不增加。
- 现有事项闲置事实（`itemIdleFact`）只有事实没有行为指引，保持不动。

不采用的方案：恢复事项唤醒首页（模式 3，即 DEV-357 之前的事故形态）；首页只靠「等你处理」推送（对话仍然断掉）；把事项拆成前台和后台两个会话（同一件事两个写者，[Cognition](https://cognition.com/blog/dont-build-multi-agents)）。
