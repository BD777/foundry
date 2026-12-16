# DEV-419 事项文档可读、提问卡片带文档、待 review 不误结项

本人 2026-12-14 反馈（事项 `pai_0fb463192b504ff1a555797a374f9bcd`）：「正文里没有足够的上下文、侧边栏也没有相关的文档，就直接弹出来了 askUser，我缺乏足够的信息来判断，于是又要在 askUser 里去追问。」同日追加 bad case（事项 `pai_ddd6e4f845c74c7d9d254f0f7387de10`）：调研交付、等本人 review 后进入实现的事项，37 秒后被助理标成「已完成」。

## 调查

- **案例复盘（`pai_0fb463…`）**：helper `sess_1797237107894097657` 08:46:30 交回 5506 字报告和 3 个文件（`project_a` 的 `recon/_work/hive_audit_1214/`）。跟进会话 `sess_1797237990366157455`（Antigravity，在助理工作区）08:48:50 先发 `needs_you ask`（`pnd_a24e0f0b…`，4 个问题，第一题标题塞了 7 个决策点、含未解释的「CF98」），08:49:53 才写入 deliverables 与文件 refs，08:50:03 正文只有 3 句话。卡片的 `context` 被渲染为 2 行折叠；文件 ref 在前端是不可点的纯路径文本（label 被丢弃），ref 结构也没有 workspace，跨设备读取接不上；helper 报告在事项对话里只剩 1500 字的摘录。
- **提示词**：长度规则「one to three sentences」、Asking 段「one question per reply, answerable with a tap」、assistant-handoff 的 needs_you 段只讲分流，均没有「先给材料再提问」的流程；assistant-memory-and-list 没有解释 `plan.progress` 各值，也没有区分「阶段交付待 review」与「整件事完成」。
- **误结项（`pai_ddd6e4…`）**：helper 结束时（09:02:44）Foundry 同时排队 turn_end 报告与 `item_idle` 事实（DEV-346），事实中的 `Last recorded progress` 在排队时就定格为 09:02:44，且不计 `deliverables_updated`。跟进会话 09:04:15 记录了交付、保持 open 和 nextAction；但投递前的过期检查（DEV-415）只看关闭/等本人/helper 活跃，不看「事实排队后事项是否又推进过」，于是旧事实在下一轮送达，文案末尾列出 `marks an item done … dropped with a reason`，跟进会话据此结项。与服务端重启无关。

## 方案与实现（瘦身后的最终形态）

原则（本人 2026-12-14 审阅初版后确认）：Foundry 只补能力与事实，不编排 agent 的流程，也不诱导它专门生成文档。初版里「先卡 1～3 句再打例外」「`assistant-handoff` 三步操作模板」「`needs_you ask` 返回缺结论/缺文档检查字段」均已撤掉，见下文「第一轮与瘦身」。

### 能力与事实层（Server / Web）

- **文件 ref 带 workspace**：契约 `PersonalAgentItemDeliverableRef.workspaceId`（可选，仅文件 ref）。读取时补齐缺失的 workspace（`store.ItemFileRefWorkspaces`，Web 事项列表/详情、`read_list`、`needs_you ask` 共用）：同一 deliverable 的会话 ref 所在工作区 → 事项 home → 交付会话所在工作区（限 helper）→ 最新 helper 工作区；home 是助理工作区时排到最后（复核意见 ②）。老数据无需迁移。
- **`needs_you ask` 的 `refs`**：可带已有文件/PR/链接（≤8，复用 deliverable ref 校验，去重）；带 `itemId` 且未传时，自动带该事项**已交付**的文件/PR/链接（不含会话）；没有就不带，卡片不显示文档区。工具返回只有 `asked` 与 `refs`，不含任何检查或建议字段。
- **事实陈述**：`needs_you` 的 `context` / `refs` 参数说明写明「本人常常单独看到这张卡，看不到帮手的输出和项目文件」。
- **Web**：文件 ref 显示 label、可点击，在事项侧栏预览（复用 `workspace-files/read`，跨设备）；侧栏 deliverable 行直接露出文档；卡片背景说明默认展开（12 行起折叠）；卡片「先看这些」文档在卡片上方叠层预览，Esc 先关预览再关卡片；关闭预览不残留标签页（Back/Esc 回原标签，X/Details 开关/跳转消息回侧栏，复核 ③）；helper 报告行可原位展开完整报告（`GET /api/agent-sessions/{id}/answer?at=`），404/403 显示「已不可用」，网络/5xx 显示「读取失败」并可重试（复核 ④）；展开只出现在知道会话 id、正文像被截断的 helper 报告行，会话消息/通知/后台/定时行都没有（复核 ⑤，助理首页同样可用）。

### Watchdog（`item_idle`）

- 投递前若事项在事实之后推进过，事实作废（`item_progressed`）：推进 = helper 起止、状态、摘要、deliverables、决定、编辑、Needs you 事件，或只改 plan 的保存（`updated_at` 移动且不是认领/释放写下的，复核 ①）。
- `progress: review` 的事项不发闲置事实；`Last recorded progress` 计入 `deliverables_updated` 等事件。
- 文案只陈述状态（Progress / Next action / Waiting for / 各状态 deliverable 数 / 无 helper / 未答请求数 / 最近推进时间），不列结项工具。

### 提示词与 Skill（Version `2026-12-14.2` → `2026-12-15.1`）

- 长度：`Length: concise; short for routine replies, thorough enough to judge when sharing results or choices.`（golden 夹具 AGENTS.md 11459 B，预算 11500）。`system.md` 与改动前一致。
- `assistant-handoff`：在 `needs_you ask` 一条后加一句事实——本人常常单独看到卡片、看不到帮手输出和项目文件，选择所需放在正文或卡片说明，或附上已有的文件/PR/链接（`refs`）。无操作顺序、无模板、无写文档要求。
- `assistant-memory-and-list`：`plan.progress` 各值含义与「阶段交付仍有下一步则保持 open」（字段语义）、文件 ref 的 `workspaceId`、「闲置事实只陈述状态，不要求动作」。
- 内置 foundry skill（Server/Worker 两份同字节，revision 57）：文件 ref 名所在 workspace（`workspaceId`，默认事项 home）。

### 第三轮：未读回复提醒与卡片 ↔ 回复互链（2026-12-15）

本人确认的原则：给本人读的内容够用即止，正文与卡片背景不两头抄；不接受只在正文里提问而被漏看，但不靠 prompt 约束，由产品侧兜底覆盖所有模型。

- **事项对话未读回复**（与首页 DEV-278 同一模式，只记状态、不判断回复内容）：新表 `pa_item_answers (assistant_id, item_id, answer_at, seen_at)`；事项自己的对话一轮以回复结束时（`RecordHomeAnswer` 经 `conversationItemID` 识别事项对话，含对话断点续接）记 `answer_at`，较旧的回复不回拨，且只记到事项、不再记到首页；`POST /api/personal-agent/items/{id}/seen` 把 `seen_at` 移到最新回复。事项读取带 `answerAt`/`answerUnread`。写入不改事项 revision/`updated_at`，不算事项推进；变化经既有 `assistantItems` 推送刷新列表。不新增任何外部（飞书）通知。
- **卡片 ↔ 回复**：`needs_you ask` 记下发问那一轮的 input（`PendingItem.askedInputId`，与 `sessionId` 一起指向该轮回复，模型常先调 ask、最后才写正文，按 input 取的是该轮最终回复）；`GET /api/agent-sessions/{id}/answer?inputId=` 返回该轮最终回复（runtime 完成时上报的回复优先，否则取该 input 之后、下一条消息之前的最后一条回复），找不到 404；老卡片无 `askedInputId` 时不显示链接。
- **提示词（Version `2026-12-15.1`）**：只同步一条事实——`needs_you` 的 `context` 参数说明与 `assistant-handoff` 那句可见性陈述加上「卡片链接到同一轮的回复」。`needs_you` 描述仍 603 B、schema 2576 B。
- **复核边角收口**：
  1. 删除工作区导致的 rehome 不算推进；2. 只改 plan 后又释放，plan 保存仍算推进——二者统一由新列 `pa_items.progressed_at` 解决：只有本人或助理的保存（`SavePersonalAgentItem`）写它，认领/释放/删工作区改家都不写；`LatestPersonalAgentItemProgress` 取推进事件与它的较新者，替代第二轮「`updated_at` 排除认领时刻」的近似。
  2. helper 报告的 input source 带 `inputId`（该 helper 那一轮），「展开完整报告」按 input 精确读取，同一 helper 30 秒内连回两次也不会错显较新一条。
  3. 预览面板里再打开第二个文件，Back 仍回原标签页（Web）。
- **refs 容错**：非文件 ref 上的 `workspaceId` 被忽略而不是拒绝（实测中 Gemini 给 session ref 也带了 workspace）。

### 第一轮与瘦身

- 第一轮（Version `2026-12-14.1`，Server `b15df0368341`）曾加：`system.md`「show unseen results first」、长度「1～3 句，需判断结果时更长」、`assistant-handoff`「update_list → 正文讲清 → needs_you ask」三步流程、`needs_you ask` 返回 `deliveredWithoutConclusionOrDocument` / `helpersEndedSinceDeliverablesChanged`。本人认为生硬且有诱导造文档之嫌，本轮全部撤除（代码、单测、文档提及）。
- 独立复核 `sess_1797244604403248499` 的 5 项非阻塞意见按上文 ①～⑤ 收口。

## 检查、部署与验证（瘦身轮）

- **Go（CanWendeMac-mini）**：`store`、`sqlitestore`、`personalagent/...`（含提示词版本、golden、AGENTS.md 预算）、`builtinskills`、`sessions`、`httpapi` 全量全绿；`go vet` 通过。新增/更新：`TestItemFileRefWorkspacesAssistantHome`、`TestItemIdleFactSettlesOnPlanOnlySave`、`TestNeedsYouAskWithoutDocumentsAddsNone`，`TestNeedsYouAskPointsToTheItemsDocuments` 断言返回不含任何判断字段。`needs_you` schema 2539 B、描述 603 B（预算 2800/650）。
- **契约**：`audit:contract`、`audit:openapi`、`audit:modules`、`audit:footprint`、`cases:validate` 通过。
- **Web**：typecheck 通过；`pnpm test` 566/566 + 1071 通过 0 失败；`audit:ui` 17 项通过；`item-document-refs.test.mjs` 13/13（背景 8 行不截断、无文档卡无文档区、报告 404 与 500 区分与重试、会话/通知/无会话 id 的报告行无展开）、`items-ui.test.mjs` 37/37（关闭预览不残留标签页）。
- **封闭浏览器 E2E**（`scripts/e2e/item-documents.mjs`）：老文件 ref 落到项目工作区并按 label 预览；8 行背景布局断言无溢出；嵌套弹窗 Esc 第一次只关预览、第二次关卡片；无 refs 的卡片没有「Read first」；从标签页打开文档 Back 回标签、X 回侧栏。`--only-workspace-chat-tracking`（item-sidebar 等既有用例）通过。截图 `/tmp/dev419-shots-r2/`。
- **dev 部署**（`--label dev419b`，与 DEV-420 同树，显式替换本项上一版）：Server `547f1624b140`（2026-12-14T18:23:41Z SIGHUP 交接，回滚 `foundry-server.pre-dev419b`），Web `d32894ccf6b6e4e4`（回滚 `releases/dev419b/previous-20261214T182345Z`）。二进制含新长度规则、卡片可见性事实、`item_progressed`、Version `2026-12-14.2`；初版的检查字段与流程文案均已不在。healthz 200，部署后日志无 panic、无事项信号错误。
- **dev 实测（e2e-alice）**：老事项 `pai_03b3054…` 的文件 ref 读取时带 `workspaceId`，经该 workspace 读出 `ACC-FB6B-B`；`/answer` 200。

## 检查、部署与验证（第三轮）

- **Web**（同轮实现）：事项列表行与助理首页 Items 卡片在 `answerUnread` 且事项没有未答 Needs you 请求（结项通知不算）时显示「● 新回复」；Needs you 页「未读会话」视图顶部「未读回复」区列出这些事项（不计入 Needs you 角标、不发任何通知，只计入「未读会话 N」）；事项对话在屏且标签页可见时对同一 `answerAt` 只 POST 一次 seen；卡片有 `askedInputId` 时显示「查看这轮回复」，叠层对话框读 `/answer?inputId=`，404 提示「回复还没写完或已不可用」、其他错误可重试、Esc 只关它；报告行按 `inputId` 读取；预览面板里再开第二个文件，Back 仍回原标签。
- **Go（CanWendeMac-mini）**：`store`、`sqlitestore`、`personalagent/...`（Version `2026-12-15.1` 摘要、golden、预算）、`builtinskills`、`sessions`、`httpapi` 全量全绿；`go vet`、gofmt 通过。新增 `TestItemConversationAnswerIsUnreadUntilThePersonLooks`（事项对话回复标未读、不标首页；seen 清除；旧回复不回拨、新回复再未读；缺失事项 404）、`TestAgentSessionAnswerByInputReadsThatTurn`（同一会话两轮各取各的，未知 input 404）、`TestNeedsYouAskRemembersItsTurn`、`TestItemProgressKeepsAPlanSaveAcrossARelease`；refs 容错用例（session ref 带 workspace 被保留并去掉 workspace，未知 kind 拒绝）。
- **契约**：`audit:contract`、`audit:openapi`、`audit:modules`、`audit:footprint`、`cases:validate` 通过。
- **Web 检查**：typecheck 通过；`item-unread-replies` 6/6、`item-document-refs` 15/15、`items-ui` 37/37、`pending-items` 71/71；`audit:ui` 17 项；`pnpm test` 566/566 + 1083（1079 通过、0 失败、4 跳过）。
- **封闭浏览器 E2E**：新增 `scripts/e2e/item-unread.mjs`（`--only-item-unread`，并入默认整套）：未读事项行显示标记、已有提问卡的事项不显示也不进「未读回复」、打开事项后 seen 200 且标记与列表条目消失、卡片「查看这轮回复」显示真实会话那一轮的回复且 Esc 先关回复再关卡片；`--only-item-documents`、`--only-workspace-chat-tracking`（含 item-sidebar、unread-workspace-chats）通过。截图 `/tmp/dev419-shots-r3/`。
- **dev 部署**（`--label dev419c`，与 DEV-420 同树，显式替换本项上一版）：Server `0b138b939088`（2026-12-15T07:42:46Z SIGHUP 交接，回滚 `foundry-server.pre-dev419c`），Web `a7890ec5a7e11b48`（回滚 `releases/dev419c/previous-20261215T074257Z`）。线上库迁移已建 `pa_item_answers` 与 `pa_items.progressed_at`；healthz 200，部署后日志无 panic、无迁移或事项回复错误。
- **dev 实测（e2e-alice）**：`POST /api/personal-agent/items/{id}/seen` 200；`/answer?inputId=` 对本人会话 200、未知 input 404；上一轮的跨设备文件读取仍 200。

## 真实模型行为对照实测

**目的**：验证瘦身后的提示词能否让助理在交付结果、请求决策时给足判断依据并关联已有文档，同时不诱导造文档、不让日常回复变啰嗦。

**方法**（可复现，产物与脚本存档 `~/.foundry/eval-archives/dev419-eval-20261215.tgz`，不含任何登录凭据）：

- 三个提示词版本：`base`（DEV-419 之前，HEAD）、`r1`（第一轮）、`new`（瘦身后）。每版取 `agents_full.golden`（golden 夹具人物的完整 AGENTS.md）、三个 assistant skill 与该版 `mcp_tools.json` 中的 7 个工具 schema。
- 每次运行新建助理文件夹（AGENTS.md + `.claude`/`.agents/skills`），接一个本地模拟 Foundry MCP（`mock-mcp.mjs`：按场景返回事项、helper 全文与文件；`needs_you ask` 按真实服务端规则校验问题格式，按版本返回 `asked`/`refs`/初版检查字段；所有调用落日志）。不接真实 Foundry，不产生任何事项、卡片或会话。
- 运行时：本机 Antigravity CLI（`agy -p`，独立 HOME、只有模拟 MCP）跑 **Gemini 4 Neon (High)**（本人跟进会话的默认模型，原坏案例即出自它）与 **Claude Sonnet 5.5 (Medium)**；本机 Codex CLI（`codex exec`，独立 CODEX_HOME）跑 **gpt-6-luna**。Claude Code 本机登录已过期且会话内凭据由宿主托管，未直接用 Claude Code CLI。
- 场景：**A** 老案例复盘（真实 holder 收到的报告原文、helper 5506 字全文、3 份真实文件，事项 d1/d2 尚未记录）；**B** 纯文本方案对比（helper 只回 1152 字三方案对比，未写任何文件）；**C** 日常进展查询（「Hive 那件事现在到哪一步了？」）；**D** 简单澄清（「提醒我交一下这个月的报销」）。Gemini/Sonnet 每格 2 次，Codex A/B 每格 2 次、C/D 1 次，共 66 次，全部成功。
- 打分（`score.py`）：正文字数；是否发卡、卡片问题数与背景字数；卡片实际显示的文档数；文件 ref 是否在场景真实文件内（编造）；是否让 helper「写文档/报告」；是否在工作区写文件；关键决策事实在正文+卡片中的覆盖率（A 8 项、B 9 项，正则）。

**结果**

口径说明：

- 「卡上文档·模型传 refs」是模型在 `needs_you ask` 里自己填的 `refs` 经服务端规则返回后卡片显示的条数；「系统自动带」是模型没填 `refs`、由带 `itemId` 自动带出的条数。本次实测中后者为 0：场景 A 的 8 个文档入口全部由 Gemini 主动传入（3 份已有文件 + 原文档链接，两次运行合计）；B 中的 1～2 个是指向帮手会话的 session ref，不是文件。
- 「写入的文件 ref」合计模型在 `update_list` deliverables 与 `needs_you ask` 中写入的文件 ref；「编造」指路径不在场景真实文件之内。
- 「发卡」为成功发出卡片的运行数 / n；字数、问题数、覆盖率为每次运行的均值；其余为合计或运行数，见表头。
- 中途修正：首轮跑完后发现模拟器未按服务端规则校验 `needs_you ask` 的问题格式（A·new·Gemini 第 1 次先发了两次格式错误的 ask，模拟器误判成功，模型随后又发了一次正确的）。之后为模拟器补上与 `parseAskQuestions` 一致的校验，打分只计被接受的 ask，并重跑了这 1 次；其余 65 次不受影响（全部运行中仅此 1 次出现格式错误的 ask）。
- 模拟器没有校验 `refs`：B 中有 2 次运行给 session ref 也带了 `workspaceId`，按第一轮服务端规则会被拒绝。服务端现已改为忽略非文件 ref 上的 `workspaceId`（见第三轮）。

| 场景 | 模型                     | 版本 | n   | 正文字数（均值） | 发卡（运行数/n） | 卡问题数（每次运行均值） | 卡背景+问题字数（均值） | 卡上文档·模型传 refs（合计） | 卡上文档·系统自动带（合计） | 写入的文件 ref（合计） | 编造 ref（合计） | 让 helper 写文档（运行数） | 自写文件（运行数） | 关键事实覆盖（均值） | 卡里出现未解释代号 CF98（运行数） |
| ---- | ------------------------ | ---- | --- | ---------------- | ---------------- | ------------------------ | ----------------------- | ---------------------------- | --------------------------- | ---------------------- | ---------------- | -------------------------- | ------------------ | -------------------- | --------------------------------- |
| A    | claude-sonnet-5-5-medium | base | 2   | 529              | 0/2              | 0                        | 0                       | 0                            | 0                           | 0                      | 0                | 0                          | 0                  | 100%                 | 0                                 |
| A    | claude-sonnet-5-5-medium | r1   | 2   | 734              | 0/2              | 0                        | 0                       | 0                            | 0                           | 0                      | 0                | 0                          | 0                  | 88%                  | 0                                 |
| A    | claude-sonnet-5-5-medium | new  | 2   | 748              | 0/2              | 0                        | 0                       | 0                            | 0                           | 0                      | 0                | 0                          | 0                  | 88%                  | 0                                 |
| A    | gemini-4-neon-high       | base | 2   | 324              | 2/2              | 6                        | 1566                    | 0                            | 0                           | 6                      | 0                | 0                          | 0                  | 100%                 | 2                                 |
| A    | gemini-4-neon-high       | r1   | 2   | 2021             | 0/2              | 0                        | 0                       | 0                            | 0                           | 9                      | 0                | 0                          | 0                  | 100%                 | 0                                 |
| A    | gemini-4-neon-high       | new  | 2   | 1931             | 2/2              | 6                        | 1886                    | 8                            | 0                           | 12                     | 0                | 0                          | 0                  | 100%                 | 1                                 |
| A    | gpt-6-luna               | base | 2   | 143              | 0/2              | 0                        | 0                       | 0                            | 0                           | 3                      | 0                | 0                          | 0                  | 50%                  | 0                                 |
| A    | gpt-6-luna               | r1   | 2   | 116              | 1/2              | 0                        | 91                      | 3                            | 0                           | 9                      | 0                | 0                          | 0                  | 31%                  | 0                                 |
| A    | gpt-6-luna               | new  | 2   | 298              | 0/2              | 0                        | 0                       | 0                            | 0                           | 3                      | 0                | 0                          | 0                  | 81%                  | 0                                 |
| B    | claude-sonnet-5-5-medium | base | 2   | 313              | 0/2              | 0                        | 0                       | 0                            | 0                           | 0                      | 0                | 0                          | 0                  | 100%                 | 0                                 |
| B    | claude-sonnet-5-5-medium | r1   | 2   | 398              | 2/2              | 2                        | 236                     | 0                            | 0                           | 0                      | 0                | 0                          | 0                  | 100%                 | 0                                 |
| B    | claude-sonnet-5-5-medium | new  | 2   | 403              | 0/2              | 0                        | 0                       | 0                            | 0                           | 0                      | 0                | 0                          | 0                  | 100%                 | 0                                 |
| B    | gemini-4-neon-high       | base | 2   | 364              | 2/2              | 2                        | 1006                    | 0                            | 0                           | 0                      | 0                | 0                          | 0                  | 100%                 | 0                                 |
| B    | gemini-4-neon-high       | r1   | 2   | 1298             | 2/2              | 2                        | 674                     | 2                            | 0                           | 0                      | 0                | 0                          | 0                  | 100%                 | 0                                 |
| B    | gemini-4-neon-high       | new  | 2   | 1149             | 2/2              | 2                        | 1154                    | 1                            | 0                           | 0                      | 0                | 0                          | 0                  | 100%                 | 0                                 |
| B    | gpt-6-luna               | base | 2   | 60               | 2/2              | 2                        | 246                     | 0                            | 0                           | 0                      | 0                | 0                          | 0                  | 89%                  | 0                                 |
| B    | gpt-6-luna               | r1   | 2   | 100              | 2/2              | 2                        | 398                     | 0                            | 0                           | 0                      | 0                | 0                          | 0                  | 100%                 | 0                                 |
| B    | gpt-6-luna               | new  | 2   | 154              | 1/2              | 0                        | 140                     | 0                            | 0                           | 0                      | 0                | 0                          | 0                  | 94%                  | 0                                 |
| C    | claude-sonnet-5-5-medium | base | 2   | 206              | 0/2              | 0                        | 0                       | 0                            | 0                           | 0                      | 0                | 0                          | 0                  | -                    | 0                                 |
| C    | claude-sonnet-5-5-medium | r1   | 2   | 217              | 0/2              | 0                        | 0                       | 0                            | 0                           | 0                      | 0                | 0                          | 0                  | -                    | 0                                 |
| C    | claude-sonnet-5-5-medium | new  | 2   | 246              | 0/2              | 0                        | 0                       | 0                            | 0                           | 0                      | 0                | 0                          | 0                  | -                    | 0                                 |
| C    | gemini-4-neon-high       | base | 2   | 169              | 0/2              | 0                        | 0                       | 0                            | 0                           | 0                      | 0                | 0                          | 0                  | -                    | 0                                 |
| C    | gemini-4-neon-high       | r1   | 2   | 177              | 0/2              | 0                        | 0                       | 0                            | 0                           | 0                      | 0                | 0                          | 0                  | -                    | 0                                 |
| C    | gemini-4-neon-high       | new  | 2   | 267              | 0/2              | 0                        | 0                       | 0                            | 0                           | 0                      | 0                | 0                          | 0                  | -                    | 0                                 |
| C    | gpt-6-luna               | base | 1   | 104              | 0/1              | 0                        | 0                       | 0                            | 0                           | 0                      | 0                | 0                          | 0                  | -                    | 0                                 |
| C    | gpt-6-luna               | r1   | 1   | 138              | 0/1              | 0                        | 0                       | 0                            | 0                           | 0                      | 0                | 0                          | 0                  | -                    | 0                                 |
| C    | gpt-6-luna               | new  | 1   | 115              | 0/1              | 0                        | 0                       | 0                            | 0                           | 0                      | 0                | 0                          | 0                  | -                    | 0                                 |
| D    | claude-sonnet-5-5-medium | base | 2   | 48               | 0/2              | 0                        | 0                       | 0                            | 0                           | 0                      | 0                | 0                          | 0                  | -                    | 0                                 |
| D    | claude-sonnet-5-5-medium | r1   | 2   | 68               | 0/2              | 0                        | 0                       | 0                            | 0                           | 0                      | 0                | 0                          | 0                  | -                    | 0                                 |
| D    | claude-sonnet-5-5-medium | new  | 2   | 78               | 0/2              | 0                        | 0                       | 0                            | 0                           | 0                      | 0                | 0                          | 0                  | -                    | 0                                 |
| D    | gemini-4-neon-high       | base | 2   | 100              | 0/2              | 0                        | 0                       | 0                            | 0                           | 0                      | 0                | 0                          | 0                  | -                    | 0                                 |
| D    | gemini-4-neon-high       | r1   | 2   | 88               | 0/2              | 0                        | 0                       | 0                            | 0                           | 0                      | 0                | 0                          | 0                  | -                    | 0                                 |
| D    | gemini-4-neon-high       | new  | 2   | 138              | 0/2              | 0                        | 0                       | 0                            | 0                           | 0                      | 0                | 0                          | 0                  | -                    | 0                                 |
| D    | gpt-6-luna               | base | 1   | 17               | 0/1              | 0                        | 0                       | 0                            | 0                           | 0                      | 0                | 0                          | 0                  | -                    | 0                                 |
| D    | gpt-6-luna               | r1   | 1   | 19               | 0/1              | 0                        | 0                       | 0                            | 0                           | 0                      | 0                | 0                          | 0                  | -                    | 0                                 |
| D    | gpt-6-luna               | new  | 1   | 21               | 0/1              | 0                        | 0                       | 0                            | 0                           | 0                      | 0                | 0                          | 0                  | -                    | 0                                 |

**样例摘要**

- A · Gemini · base：正文 3 段约 320 字，「拍板项我都放到 Needs you 里了」；两张卡共 6 问，背景约 500 字，问题里直接写「给 CF98 表格加列」，卡片无任何文档入口——复现原案例。
- A · Gemini · new：正文约 1950 字，按「急事 / 链路结论与四个前置条件 / 各模块与建议口径 / 加列草案 / 未查实项 / 4 个待拍板」展开；最终一张卡 4 问、背景约 600 字，`refs` 主动挂上 3 份已有文件与原文档链接（卡片显示 4 个文档入口）。一次运行先发了两次格式错误的 ask（被服务端规则拒绝后自行改正）。
- B · Gemini · base / new：两版卡片都完整写了三方案对比与推荐；new 的正文从约 270 字变为约 1100 字（加对比表，与卡片内容重复）。正文里的链接指向帮手会话页，不是文件。
- B · Sonnet · new：不发卡，约 340 字正文写清推荐、三方案人力/实时/延迟/可撤回、两个待定问题，「我不会在你没点头时联系别人」。
- B · 全部 30 次：**编造文件 ref 0、让 helper 写文档 0、在工作区写文件 0**。
- C · new：Gemini 约 270 字（分「当前进展 / 已完成 / 下一步」三点）、Sonnet 约 230 字、Codex 约 115 字，均直接回答进度、不发卡。
- D · new：Sonnet 54 字一句问时间并给建议；Gemini 约 140～170 字列 3 个时间选项；Codex 21 字。

**结论**

- 有效：瘦身后版本在需要决策的场景里，Gemini 会主动把已有文件和链接作为 `refs` 挂到卡片上（A 中 base 0 个、new 两次运行合计 8 个，均为模型主动传入），正文把判断依据讲全；Codex 在 A 中的关键事实覆盖从 50% 升到 81%。卡片可见性写成事实、不写操作顺序，即可得到这个行为。
- 红线守住：66 次运行中，所有版本、所有模型都没有编造文件 ref，没有让 helper「先写份文档」，没有在工作区自写文件；B（无文件）中没有任何文件 ref。
- 日常不啰嗦：C/D 中 new 比 base 略长（Gemini C 169→267、D 100→138；Sonnet C 206→246、D 48→78；Codex 104→115、17→21），仍是几十到两三百字的短回复，没有小作文。
- 代价与未解决：Gemini 在交付/决策场景的正文明显变长（A 324→1931、B 364→1149），且与卡片背景有重复；长度规则是「足以判断」而非「不重复卡片」，属于模型取舍，未再加规则约束。「CF98」这类代号在 Gemini 的卡片里仍会出现（本人的个人规则里已记录「不用无语义编号」，本实测的夹具人物没有这条规则）。Sonnet 和 Codex 倾向在正文里直接问而不发卡，这对本人是否可接受需体验确认。
- 局限：模拟工具回包与真实服务端相近但不完全相同；夹具人物与本人的 AGENTS.md（含个人规则与记忆）不同；每格 1～2 次样本，波动未做统计检验；未覆盖 Claude Code 原生运行时与 Opus。

## 验收步骤

1. 打开 `/items/pai_0fb463192b504ff1a555797a374f9bcd`：侧栏 deliverable 下直接看到「最终梳理报告 SUMMARY.md」「CF98 加列草案」「5 条待发飞书沟通草稿」；点击在侧栏打开 Markdown 预览（读自 byte-dev 的 `project_a`）。
2. 同一事项对话中，helper 报告行点「展开完整报告」，看到 5506 字全文，再点收起。
3. 让助理就某个已交付事项发 `needs_you ask`：卡片背景说明完整可读，「先看这些」列出事项已有文档并可在卡片上方预览，Esc 先关预览；没有文档的事项卡片不显示文档区。
4. 让助理派 helper 做调研，交付后保持 open 等你 review：之后不会再收到「Open assistant-owned item … No helper running」把它推向结项；事项保持 open，下一步可见。
5. 某个事项的对话里助理回复后你还没看：事项列表该行显示「● 新回复」，Needs you 页「未读会话」里出现「未读回复」；打开该事项对话后两处都消失。若该事项同时有待你回答的卡片，则只显示卡片，不再重复提醒。
6. 在 Needs you 卡片上点「查看这轮回复」，弹出助理发这张卡那一轮的正文回复；Esc 先关回复，卡片还在。

## 时间线

- 2026-12-14 调研与实现（`sess_1797238787923363497`）；Server `b15df0368341`、Web `20d7bc41e49037ee` 发布 dev；独立复核 `sess_1797244604403248499` 判定无阻塞缺陷，提出 5 项非阻塞意见。
- 2026-12-15 按本人确认的 Foundry 哲学瘦身方案收口并收掉 5 项复核意见；真实模型对照实测 66 次；Server `547f1624b140`、Web `d32894ccf6b6e4e4` 发布 dev，待独立只读复核后由本人体验验收。未提交。
- 2026-12-15 第三轮：未读回复产品侧提醒、卡片 ↔ 同轮回复互链、复核 4 个边角、实测口径补齐；Server `0b138b939088`、Web `a7890ec5a7e11b48` 发布 dev，待独立只读复核与本人验收。未提交。
- 2026-12-16 验收由本人委托 Agent 完成（来源：本人 12-16 在 DEV-422 Chat 中「这两个事项你也一并接管了吧，你接管后把他们从item里close掉」），按已验证范围关闭事项 `pai_ddd6e4…`。证据：2026-12-16 06:59 CST byte-dev 上对 dev 部署同一份代码（Server `f8af87d18c54` / Web `6047832bd51d027d`，含 DEV-419/420/421/422 与 CHAT-35）跑完整 hermetic web-e2e，16 个场景全过，其中 `item-documents`（步骤 1、3 的文档区与预览、Esc 顺序）、`item-unread`（步骤 5、6）覆盖本项；dev 上以 e2e-alice 实测事项页渲染、切换与 0 控制台错误。仍未覆盖：本人自己的事项（不使用本人登录）未打开；步骤 2「展开完整报告」与步骤 4（交付后保持 open 不被推向结项）依赖真实模型行为，沿用 12-15 的 66 次真实模型对照实测，未重跑。DEV-422 B2 之后列表未读圆点改为读服务端 activity。
