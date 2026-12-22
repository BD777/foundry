# DEV-336 助理的对话在新的上下文里继续（不再一个会话用到底）

本人 2026-11-29：助理首页的回答经常断在半句，后面跟一条“补一句没说完的”；问“assistant 的上下文 clear 逻辑是怎样的？它只有一个唯一入口，一直保留上下文不合理”，要求调研业界方案并设计。方案（四项规则与 Web 展示）由本人选定：“按你的建议做就挺好，这几项都做上去看看效果”；“每次结束加个 UI，让人可以看到”。

## 问题与调查

- **截断不是页面问题。** dev 库（只读）本人助理对话 `sess_1794926293119810398`：11-29 15:50、15:52 两轮，第一段回答停在半句，紧接着的事件是 Claude Code 自己发的 Notice「Opus 5.5's safeguards stopped the response above · continuing once with that noted」，同一轮再请求一次模型，续写开头就是“上一条后半段没发完”。Foundry 只转发这条通知（`packages/worker/src/session/runner/sdk-messages.ts`）。DEV-335 前第二段会顶掉第一段，所以以前看不到半句。
- **为什么误触发（推断）。** 该会话 11-17 至今从未换过，上下文 2.1 万 → 37.4 万 tokens，窗口 100 万，Claude Code 的自动压缩一次也没触发。11-28 04:37 本人让它装同事的 `feishu-device-auth.user.js`（处理网页版飞书的设备认证），整份脚本被 `cat` 进上下文；此后 04:49 起这个会话每天被拦，之前 11 天一次没有，包括后来完全无关的对账、压测回答。分类器看整个上下文，这份内容一直留在里面。
- **现有逻辑。** 首页消息经服务端收件箱投递（`personalagent/assistant/inbox.go` `deliverInbox`）：上一会话正常结束、账号 / 模型 / 推理强度不变就一直续写。10-15 首版在 Web 有“安静 2 小时开新会话”（`continuedSession`），10-22 改为服务端投递时没有带过去，函数成了死代码。消息渠道（含飞书单聊）已有分段：默认安静 240 分钟、重置命令、“下次开新会话”按钮（`channels/dispatch.go` `DecideRollover`）。
- **业界调研**：[`docs/research/assistant-context-lifecycle-20261129.md`](../research/assistant-context-lifecycle-20261129.md)（OpenClaw、Hermes、NanoClaw、HappyClaw、ChatGPT / Claude.ai、Claude Code / Agent SDK、Codex，带源码与文档出处）。共同做法：完整记录留着、界面一条对话，只换模型看到的上下文；新上下文带精简记忆 + 最近几条原文 + 按需查旧记录，不回放；按钟点重置正在被放弃（OpenClaw PR #111140 撤掉了每天 4 点重置），改为事情结束时换 + 大小 / 时长兜底；何时“一件事结束”由 agent 判断（HappyClaw `fresh_window`）。

## 方案与实现

**一条规则，两处使用**（`apps/server/internal/personalagent/rollover`）：上一会话还在跑时不换（消息等它）；有人要求换（助理或本人）就换；上下文达到 150k tokens 就换（2026-12-22 起按模型窗口：见 [DEV-428](DEV-428-context-limit-by-window.md)；有帮手在跑也换，帮手的汇报会转到接手的会话）；安静 4 小时且没有在跑的帮手、没有等本人的事项就换。消息渠道的 `DecideRollover` 改用同一规则（`channels.SessionState` 即 `rollover.Session`），飞书单聊因此也有 150k 上限与助理主动换。

- **首页投递**（`inbox.go`）：按规则决定续写还是新建；换模型记 `model_changed`，上一段失败 / 取消记 `restarted`。每次换都记一行 `pa_conversation_breaks`（上一段会话、下一段会话、原因、安静时长、上一段大小、交接说明），在新会话派发**之前**写入，保证它的第一次运行就带上文件。
- **上下文大小**：`AgentSessionContextTokens` 读状态索引里最新的 context / context:window 记录（压缩后取 `postTokens`）。
- **带过去的**（都在助理目录里，原生读取，不注入提示词）：原有的 AGENTS.md（规则、确认过的事）、清单、在做的事照旧；新增 `.foundry/previous-conversation.md`：上一段会话 id（`read_context` 可读全部）、为什么换、助理的交接说明、上一段最后的对话原文（`AgentSessionConversationTail`，约 12000 字，只有双方说的话，不含工具调用与输出）。AGENTS.md 的 Foundry 区块在这种会话里多一行指向它。
- **助理自己换**：`assistant_settings` 新 op `new_context`（`note` 至多 4000 字），工具说明写明何时用、自动换的条件和下一段会读什么；只有本人的助理对话能调。
- **帮手的汇报跟着走**（`assistant/signals.go` `SignalTarget` → `CurrentPart`）：被后一段接手的会话不再被唤醒；帮手（含按任务、按事项、按父会话三条路）的汇报送到最新的一段，汇报里写“which an earlier part of this conversation created”。否则换会话之后，旧帮手的汇报会把上一段（连同它的大上下文）重新唤醒。
- **本人换**：`POST /api/personal-agent/new-conversation`（及 `/api/assistants/{id}/…`）；`GET …/conversation-breaks` 列出全部换点（含已要求、未生效的）。
- **Web**：
  - 每个新会话开头的分隔线从“新的对话”改为“新的上下文 · 原因 · 时间”，点开显示原因、开始时间、上一段大小、带过去了什么、完整记录在哪、什么时候会换，以及助理的交接说明（`components/conversation/context-start-divider.tsx`，与压缩分隔线同一形态；`features/personal-agent/conversation-breaks.ts` 组织文字）。DEV-336 之前的换点没有记录，只显示“开始了新的会话”。
  - 已要求、还没生效的换点显示在对话末尾：“下一条消息从新的上下文开始”。
  - 标题区新增“开新话题”按钮（已有待生效的换点或还没有对话时不可点）。
  - 首页原来只拼最近 3 个会话，现在顶部有“显示更早的对话（还有 N 段）”，每次多加载 3 段。

## 检查

- Server：`rollover` `TestDecide`（9 例）；`channels` 全包（含 `TestDecideRollover`）；`personalagent/prompt` 全包；`internal/httpapi` 定向（远程 CanWendeMac-mini）：新增 `TestAssistantHomeConversationStartsFreshAtItsBreaks`（快速追问续写；助理要求后换且新会话带文件，文件含上一段会话、原因、交接说明和最后的对话；上下文超限后换；本人开新话题后换；REST 列出三条换点及原因、大小）、`TestAssistantSettingsNewContextAsksForABreak`、`TestChildReportGoesToThePartThatTookTheConversationOver`，连同 `TestAssistantInbox*`、`TestAssistantRunsCarryItsInstructions*`、`MessageChannel*`、`TestMCPTool*`、`Hint`、`AssistantSettings*`、`Inbox` 通过。
- Web：新增 `test/assistant-conversation-breaks.test.mjs`（3 例），连同 `assistant-retired-upkeep`、`assistant-answers-across-steps` 通过；`tsc`（远程）通过；`pnpm audit:ui` 全部通过。

## 限制

- 消息渠道（飞书单聊、群）用同一规则换会话，但换点不进 `pa_conversation_breaks`、新会话没有 `previous-conversation.md`；渠道通知里本来就写着上一段会话 id。
- 4 小时、150k 是常量，不在设置里。（150k 已由 [DEV-428](DEV-428-context-limit-by-window.md) 改为按模型窗口计算。）
- 规则只在下一条消息到达时判断；一个不再说话的会话不会被主动结束。
- 分类器误拦本身改不了；这里只保证一段内容不会跟着对话无限期留下去。

## 验收步骤

1. 打开助理首页。预期：标题区有“开新话题”；对话里每个会话交界处是“新的上下文”分隔线。
2. 点“开新话题”。预期：对话末尾出现“下一条消息从新的上下文开始 · 你开了新话题”，按钮变灰；再发一条消息，分隔线变成“新的上下文 · 你开了新话题 · 时间”，点开能看到原因、带过去了什么和规则。
3. 让助理在一件事做完后自己开新上下文（例如“这件事结束了，下面换个话题”）。预期：它调用 `new_context` 并写交接说明；下一条消息后的分隔线显示“助理判断这件事告一段落”，点开能看到交接说明。
4. 隔 4 小时以上再发消息。预期：分隔线显示“安静了 X 小时”。
5. 往上翻到顶。预期：有“显示更早的对话（还有 N 段）”，点击后更早的对话出现在上方。

## 时间线

- 2026-11-29 调查、业界调研、本人选定方案、实现与自测。
- 2026-11-29 17:01Z 部署 dev：Server `7cfe49f6a537`（回滚副本 `foundry-server.pre-dev336`）、Web `e7295c579f9917ff`（前一版 `73d55b0c82ba8c63` 存于 `releases/dev336/`）。构建用临时 worktree：HEAD + 工作区全部改动，但排除另一会话正在改、未验证的 `turn-source-row.tsx`、`markdown-content.tsx`。部署守卫列出的差异逐个核对：代码文件的线上版本都等于 HEAD（只叠了本项改动），`routes.go` 线上版本等于新版本去掉本项两条路由，其余是文档，于是用 `--replaces` 替换。重启后服务在线、运行中的会话保留，`pa_conversation_breaks` 已建表。
- 2026-11-29 真实浏览器（e2e-alice，headless Chromium，dev 线上，密码只由命令从仓库外文件读入、未输出，日志已核对无残留，验后登出并删除浏览器数据）：首页标题区有“开新话题”；旧的会话交界显示“新的上下文 · 开始了新的会话”，可展开；点“开新话题”后按钮变灰、对话末尾出现“下一条消息从新的上下文开始 · 你开了新话题”（真实 POST，e2e-alice 的最新会话上留下一条待生效的换点）；顶部“显示更早的对话（还有 5 段）”点击后变为“还有 2 段”、更早的会话加载进来；在浏览器内替换 `GET …/conversation-breaks` 为两条合成记录后，分隔线显示“助理判断这件事告一段落 · 时间”“安静了 5 小时 20 分 · 时间”，展开显示原因、开始时间、上一段大小 16.2 万 tokens、带过去的、完整记录、规则和交接说明；深色模式正常；390 宽无横向溢出。据此修正：没有记录的旧交界不再写“带过去的”（当时什么都没带），Web 补发 `d865d66a587f1874`（17:18Z；这时线上 Web 已是 DEV-337 的 `875e4b7d72921993`，补发版从共享工作区构建，含 DEV-337，差异只有这处修正与文档）。
- 本人自己的助理对话目前 37.4 万 tokens：部署后本人在首页发的下一条消息会因“上一段上下文到了 37.4 万 tokens”开新会话，这是第一次线上真实换会话。
- 2026-11-30 01:25（UTC+8）提交到本地 main：`4fcc7f2c`（只含 DEV-336 的文件；`routes.go`、devlog README 只暂存本项的行，DEV-323 / DEV-334 等未提交改动留给其所有者）。待本人验收。
- 2026-11-30 03:00Z 线上首次真实换会话的复核（dev 库只读 + Mac mini 上只读文件头）：
  - 第一次：本人 17:43:53Z 在首页发消息，`sess_1794926293119810398` → `sess_1795974234656005239`，`pa_conversation_breaks` 记为 `context_full`、上一段 375,720 tokens。新会话第一次请求的上下文 24,554 tokens（原来每轮 37 万），17:45 它自己 `grep` 了 `.foundry/previous-conversation.md` 找上下文；之后到 18:52 共 7 条消息，上下文涨到 81,509，无 safeguards 截断。
  - 第二次：本人 02:05:59Z 再发消息（安静 7 小时 13 分），`sess_1795974234656005239` → `sess_1796004360249165076`，记为 `idle`（25,993 秒、81,509 tokens）。新会话首请求 24,617 tokens，02:06 读了 `previous-conversation.md`；到 02:59 共 6 条消息，上下文 77,375，无截断。
  - Mac mini 上 `.foundry/previous-conversation.md`（12,258 字节，10:06 CST 写入）开头：上一段 `sess_1795974234656005239`、开始于 2026-11-30 10:06 CST、原因“the conversation was quiet for 7h13m0s”，然后是“The last exchanges”一节；助理的 AGENTS.md 有指向它的一行。只读了文件头和小节标题，没读对话正文。
  - 帮手汇报：`sess_1795839840610064453`（换会话前由旧会话派出、挂在事项 `pai_562c8a9e…` 上）17:47–17:52 的 4 条汇报都进了新会话；两次换会话之后，旧会话都再没有新事件。
  - 还没出现过助理自己用 `new_context` 换会话（带交接说明）的情况。
