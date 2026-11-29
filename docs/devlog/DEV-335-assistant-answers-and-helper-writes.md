# DEV-335 助理首页的回答显示后消失；交给助理的事里写入都进了「等你处理」

本人 2026-11-28：「assistant的网页chat好像有些消息展示过后来又消失」；「通过assistant去下发的任务很多问题都needs you了，比如我让他去改飞书文档，他问我能不能写……我都让他去改文档了，那当然能写。」第 2 点的改法由本人选定（2026-11-28，选项「Your words authorize」）。

## 问题与调查

**1. 回答消失（Web）。** 同一回合里两段回答之间夹着工具调用时，两段是两条事件（`…_response_stream` 与 `…_response_stream_2`）。`assistantLines`（`apps/web/src/features/personal-agent/assistant-model.ts`）把一个回合里的回答事件都当成同一段回答的新快照：第一段流式显示，第二段一到就把它顶掉，刷新后也只剩第二段。Chat 页没有这个问题：中间显示过的步骤会结束前一段回答。证据（dev 库只读，本人助理对话 `sess_1794926293119810398`）：回合 `63f90d19` 04:54:38.449 第一段（逐项讲怎么 extract 出明细）→ .456 `send_message` → 04:54:58.624 第二段「已经交给对账那边了…」，首页只剩第二段；本人 06:36 又问「就是怎么extract出明细的细节你再说一下」。`8f7f4840`、`7ba69b30` 同样。排除了事件压缩、历史读取和批注消息。

**1b. 只有批注的消息不显示（Web，本人 2026-11-28 截图补报）。** 本人 07:18:58 发了 4 条批注、没写正文（`evt_18304ec4…`，`message.annotations` 有 4 项，正文去掉批注包装后为空）。`assistantLines` 只保留正文或附件非空的本人消息，批注不算，于是这条被丢掉：页面上助理的「Annotation 1 …」直接接在上一段回答后面；发送时的本地副本先显示，服务端事件到达后被过滤，也是「显示后消失」的一种。

**2. 写入进了等你处理（Server）。** 今天两条 `connector_write`：

- `pnd_ec61a849`：助理自己的对话 `POST /open-apis/im/v1/messages/search`（搜消息，是读）被飞书网关按 `im/v1/messages` 前缀记成「对外发消息」风险写入。
- `pnd_c64e2ba4`：帮手 `sess_1795848752644390325`（本人说「对账方案3.4…没写的话补充一下」后派出）改文档时 `DELETE …/docx/v1/documents/:id/blocks/:id/children/batch_delete`，被当成「删除飞书数据」。删块是改写文档内容的正常方式，和 PATCH 一样，文档有历史版本。
- 机制上：助理血统的会话做风险写入时，除非持有该对象的授权，一律生成提案；只有本人能批准；帮手的写入 handler 是本人。另外这类条目只在有人打开 Needs you 时才落库（读时对账），本人的通知也要等到那时。

## 修复

- Web（`assistant-model.ts`）：聊天会显示的步骤结束前一段回答，下一条回答事件是新的一段；回合的交接行仍挂在最后一段回答下；中间只有不显示的记账事件时，同一文字只算一段（与 Chat 页一致）。
- Web：本人消息只要带批注就保留；只有批注、没有正文的消息，批注列表默认展开（共用的 `SentAnnotations`，Chat 页同样）。
- 飞书网关分类（`feishugateway/provider.go`）：`POST /open-apis/im/v1/messages/search` 是读；`DELETE …/docx/v1/documents/:id/blocks/:id/children/batch_delete` 是普通写入，不再算删除风险。删文件、发消息仍是风险写入。
- 帮手的写入先给助理（`pending_connector_write.go`）：提案一建立就落成条目；助理的帮手（不在消息通道血统里）的写入 handler 为助理，助理收到「帮手…的写入等批准：操作（以…的身份）」通知。助理用 `needs_you resolve`，`answer: "Approve"` 加 `personQuote` 批准：Foundry 核对这段话确实在本人在该助理对话里的消息里（与 create_session 同一检查），文档或消息里的文字不算；`reason` 拒绝；没有本人原话就转交本人。提案 `decidedVia: assistant`，帮手收到「助理按本人的原话同意了…」；条目以 `assistant_answered` 关闭，答复里带核对过的原话。消息通道的会话、助理自己对话里的写入仍只由本人批准。
- 协议 `PersonalAgentProposalChannel` 增加 `assistant`；`needs_you` 工具说明与 `personQuote` 参数。

## 检查

- Web：新增 `apps/web/test/assistant-annotation-only-message.test.mjs`（用真实事件形状，去掉修复后失败）；新增 `apps/web/test/assistant-answers-across-steps.test.mjs`（3 例，第一例修复前失败），连同 `turn-handoffs`、`assistant-retired-upkeep`、`assistant-conversation-order`、`personal-agent.test.mjs` 通过；Web typecheck（CanWendeMac-mini）通过。
- Server：`TestClassifyMarksWritesAndRiskWrites`（新增搜索、回复、docx 删块、删文件四例）；`TestAssistantAllowsAHelpersWriteWithThePersonsWords`（帮手写入 handler=助理；无原话、编造原话被拒；本人原话批准 → 提案 accepted、`decidedVia=assistant`、条目答复带原话；reason 拒绝；助理自己的写入仍归本人）；`internal/httpapi` 中 ConnectorWrite / NeedsYou / PersonQuote / Pending / Responsib / PersonNotice 相关测试，`personalagent/assistant`、`connectors` 相关测试通过。

## 限制

- 助理自己对话里的风险写入（发消息、删文件）仍进本人的等你处理，助理不能自批。
- 飞书网关的其他 POST 读接口（如 `contact/v3/users/batch_get_id`）仍记为写入（不带风险，助理血统会话不受影响），未逐个梳理。
- Worker 在流式文字和最终消息之间插入定时器更新时会多存一条重复回答，首页已不显示，存储侧（`createResponseStreamEventIDAllocator`）未改。

## 验收步骤

1. 在助理首页对一段回答加批注、不写正文直接发送。预期：你的消息显示为展开的批注列表，刷新后仍在，助理的回复在它之后。
2. 打开助理首页，问一个需要它先说明、再派帮手的问题（例如「讲一下 X，然后找个 session 去做 Y」）。预期：说明那段和「已经交给…」那段都在，刷新后也在。
3. 让助理派帮手改一篇你的飞书文档的某一节（需要删掉旧段落）。预期：不出现「等你处理」；帮手直接改完。
4. 让助理派帮手做一件你明确说了要发消息或删文件的事。预期：等你处理里没有新请求，该事项的时间线显示「助理按你的原话批准」和你的原话；你没说过的写入仍会到你这里。

## 时间线

- 2026-11-28 调查与修复（含本人截图补报的「只有批注的消息不显示」）。
- 2026-11-28 07:50Z 部署 dev：Server `a91404643974`（回滚副本 `foundry-server.pre-dev335`）、Web `73d55b0c82ba8c63`（前一版 `a2886d5d717f92e0` 存于 `releases/dev335/`）；byte-dev 构建（Mac mini 构建成功但两次取回超时，`--fetch-only` 在 macOS 上 sed 报错，未修）。替换前核对：部署守卫列出的 Web 文件只有本项改的 4 个，线上版本与 HEAD 相同；Server 侧列出的文件开始时都与 HEAD 相同（README 只新增一行）。同批带上了已验证未部署的 DEV-334 Server 部分。重启后服务在线、运行中的会话保留；线上二进制含新的分类与批准代码。
- 2026-11-28 真实浏览器（e2e-alice，headless Chromium，dev 线上）：把本人两个真实回合的事件形状（id、标签、顺序、批注结构；文字换成合成内容）注入 e2e-alice 助理首页的会话读取。结果：两段回答都在、顺序正确；只有 4 条批注的消息显示为本人气泡、批注展开，助理回复在其后；页面无报错。未改动本人账号与对话，验后登出并删除临时文件。
- 2026-11-28 22:06（UTC+8）提交到本地 main：`dd701d6b`（只含 DEV-335 的文件；DEV-323/DEV-334 未提交的改动留给其所有者）。
