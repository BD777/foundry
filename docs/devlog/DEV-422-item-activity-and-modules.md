# DEV-422 事项活动状态、模块重整与切换性能（设计稿，待本人确认）

起因（2026-12-15）：两个助理事项停摆无人知晓（pai_7cecd814：holder Gemini 400 失败；pai_814489d6：
`dispatch_item` 被自己的 `update_list` 以 `intent_changed` 取消），事项列表 / Sessions 栏 / 正文三处状态打架，
事项切换远慢于 Chat。Roadmap：PA-25–PA-30、RT-5。实现在本人 Chat 中进行，不交给助理自举。

## 1. 现状问题（证据见本会话调研，行号以 2026-12-15 main 工作树为准）

- 「有没有在跑」至少 6 处各算各的：`sqlitestore/personal_agent_item_signals.go:206 idleItemSQL`、
  `httpapi/item_signals.go:324 itemIdleStateStale`、`sqlitestore/personal_agent_items.go:254 hasRunningHelper`（只看 pa_tasks）、
  `assistant/operation_owner.go:66 sessionRuns`（只看 workRefs）、web `items-model.ts:360 itemRunState`、web `item-sessions.tsx:124`。
- 服务端视图不含 holder 状态 / operation / 设备；Web 自己拼（`/operations` + 每行单独拉会话摘要）。
- 事项视图组装 4 份：`httpapi/personal_agent_items.go:779`、`assistant/list.go:903`、`itemfiles.go:233`、`item_conversation.go:148`。
- needs-you 归属 3 套：`httpapi/pending_item_links.go:184`、`assistant/list.go:1609`、web `active-view.tsx:186` + `items-page.tsx:239` 覆盖服务端值；notice 计入与否不一致。
- 领域规则落在存储层（`sameItemIntent`、`checkPAOperationIntent`、交付物状态机、claim 语义、idle SQL）与 httpapi（idle 信号、item_wait、needs-you 归属、通知策略）；assistant ↔ httpapi 通过 Ports 回调成环（`service.go:236-245`）。
- 升级/通知 5 个来源 5 套去重：supervision、sessionalerts、child reports、idle signal、operation notice；`helper_stuck` 不发卡片；失败 holder 仍算 live（`signals.go:221`）；stuck 从任务创建时计时（`supervision.go:313`）；blocked 映射成 running（`supervision.go:101`）。
- 切换性能：详情阻塞首屏 → 全量会话列表 → item 会话 id → 最近 3 个会话全量 transcript（最多 3.7 MB），四步串行；transcript 存组件 state，每次切换丢弃；`/items/{id}/seen` 触发全账号列表刷新；会话列表 `presentSessions` 逐会话查询（慢日志 2–10 s）；读连接池 4 个排队。Chat：shell 常驻、先画已有摘要、单次 200 事件窗口、`loadedSessions` 共享缓存。

## 2. 目标模块划分

### Server

| 模块                                                           | 职责（只做这些）                                                                                                                                                                                                                  | 取代                                                                                                           |
| -------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `personalagent/item`（新，纯领域、无 IO）                      | 意图身份 `SameIntent`（仅本人拥有字段：Text/When/Status/Workspace/Mode/Clarify）；交付物状态机；close/字段/依赖校验；**`DeriveActivity(Facts) Activity`**；**`Escalate(prev, next Activity, history) Action`**                    | sqlitestore 里的规则、web 的 itemRunState/itemMark 推导                                                        |
| `personalagent/item` Facts 装载（同包接口 + assistant 内实现） | 一次批量装载 N 个事项的运行时事实：holder 摘要、帮手（task + linked）与会话状态、最新 operation、按受众分的 pending（唯一归属规则）、answer marker、设备在线                                                                      | `needsYouByItem`、`unansweredItemWaits`、per-helper 摘要查询、web 拼装                                         |
| `item.View` 单一投影                                           | 一个结构体；REST / MCP read_list / ItemFile / itemFacts 只是不同格式化器                                                                                                                                                          | 4 份视图组装                                                                                                   |
| `assistant/itemwatch`（新）                                    | 唯一的事项升级器：订阅 session / operation / pending / item 变化 → 重算 Activity → `Escalate` → 动作（signal holder、按当前协调模型重启失败 holder、person notice）；统一去重键 `(item, reason, since)`；周期兜底只覆盖「静默」档 | idle 24h 信号、operation 的事项级通知、supervision 的事项级通知、httpapi/item_signals.go、Ports.SweepIdleItems |
| supervision / sessionalerts                                    | 只管**会话级**事实（静默、不可达、阻塞），计时从当前一轮开始；事项级后果交给 itemwatch                                                                                                                                            | —                                                                                                              |
| sqlitestore                                                    | 只做持久化与批量查询                                                                                                                                                                                                              | —                                                                                                              |
| httpapi                                                        | 薄处理器 + 装配；不再含事项领域逻辑                                                                                                                                                                                               | item_signals.go、pending_item_links.go、personal_agent_items.go 的视图组装                                     |

依赖方向：`httpapi → assistant(+itemwatch) → item → store(接口)`；去掉 assistant → httpapi 的 Ports 回调。

### Protocol

`PersonalAgentItem` 增加 `activity {tier: you|attention|running|quiet, reason, since, sessionId?, deviceId?}` 与
`holder {sessionId, status, model, lastTurnFailed?}`；帮手状态由服务端归一为一个枚举（含 blocked/asking）；`needsYou` 只由服务端按唯一规则给出。

### Web

| 模块                                   | 职责                                                                                                                      | 取代                                                                                          |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `personal-agent/item-activity.ts`      | `activity` → 图标/文案/排序分组的**纯呈现映射**，无推导                                                                   | itemMark、itemRunState、items-detail 状态词、item-sessions 状态映射、helperStatusLabel 等重复 |
| `live/resources/items`（单一事项存储） | 按 id 规范化；列表页与详情共享条目；详情由列表行预置                                                                      | 列表 / 详情各自缓存                                                                           |
| 事项对话                               | 复用 Chat 的 `createTranscriptLoader` / `useChatTranscript` 与共享会话详情缓存（`withSessionDetails` / `loadedSessions`） | `useAssistantConversation` 里的全量下载与组件内 state                                         |

## 3. 性能方案（复用 Chat 机制）

1. 新增 `GET …/items/{id}/thread?eventsLimit=200`：一次返回事项对话会话摘要 + 各自最近 200 事件窗口；更早用现有 `eventsBefore`。消除「会话列表 → id → 全量」三步，并修掉会话列表 80 条上限导致的老事项缺会话。
2. transcript 进共享缓存，切回已看过的事项零请求；实时流保持更新。
3. 先用列表行画出标题/状态/摘要，详情与对话并行加载；模型历史改为打开该标签时加载。
4. `seen` 只影响该事项（本地乐观更新 + 单事项变更事件）；查明 POST 6 s 的写锁等待。
5. `presentSessions` 角色/渠道来源改批量查询（Chat 列表同样受益）。

目标：切回已看过的事项 < 100 ms；未看过的首屏（标题/状态/摘要）立即出现，对话 p50 < 500 ms（dev，本人规模数据）；单次切换传输 < 300 KB。

## 4. 分批

- B0：等 pai_0499 合入 main 后，在独立 worktree 起步（携带 main 未提交的 DEV-419/420 作为基线快照）；先测基线。
- B1（服务端领域，界面不变）：`item` 包 + `SameIntent` 收窄 + `DeriveActivity`/Facts 装载 + 失败 holder 路由 + stuck 从当前一轮计时 + operation 取消写事件并唤醒发起会话；Worker RT-5。
- B3（数据层与性能）：thread 端点、共享 transcript 缓存、单一事项存储、列表行预置、seen 修正、presentSessions 批量。
- B2（界面与升级）：`activity` 进协议；Web 单一呈现映射；列表顶部「需要你」分组；Sessions 栏实时；itemwatch 接管升级并删除旧路径。
- B4：PA-29 授权随事项延续、PA-30 交付 refs 校验。

每批：Mac mini 上定向测试与 typecheck → 合入批次一次 check-changed → dev 部署 → hermetic e2e 新用例（holder 400 失败、自改文案作废派发、自述在做但无会话、三处打架截图场景、切换计时）→ 本文件记录证据。

## 5. 默认决定（本人未反对即按此）

1. 「轮到你」「需排查」聚在列表顶部一个「需要你」分组，其余按日期。
2. 看过新回复但未回 → 回到静默；真要答复由助理 `needs_you ask`。
3. 待验收交付不单独触发「轮到你」，副文案显示「待验收 N」。

## 6. 时间线

- 2026-12-15 17:2x 本人确认方案，在本 Chat 执行。B0：pai_0499 已合入 main 并部署；建 worktree `~/workspace/foundry-wt-dev422`（分支 `dev422-item-activity`），main 未提交的 108 个文件（DEV-419/420/0499 等）作为基线放在 index，未暂存 diff 即 DEV-422 自身改动。
- 基线（改动前，只读测量）：e2e-alice 小数据在服务端本机顺序走完一次切换 664–1010 ms（详情 88–103、会话列表 149–226、item 会话 id 47–67、inbox 57–64、全量会话 50–100 ms）；本人事项最近 3 会话全量 transcript 0.57–3.7 MB；慢日志（>1 s）：`GET /api/agent-sessions/ID` 77 次均 2.95 s，详情 23 次均 2.23 s，`/items/{id}/seen` 均 6.3 s，会话列表 presentSessions 2–8 s；读连接池等待 2,477 s/≈2 天。
- B1 开工：Worker RT-5 与 Server 领域收拢并行。
- B1 完成（2026-12-15 19:20 CST 部署 dev）：
  - Server：新包 `personalagent/item`（`SameIntent` 只比本人字段；`DeriveActivity` 四档 + 19 种原因，33 个用例含两个 12-15 事故）；`assistant/item_runtime.go` 一次批量装载事实，REST 列表/详情与 MCP `read_list` 共用，新增 `activity`、`holder`；`assistant/item_requests.go` 合并两套 needs-you 归属；失败 holder 不再算 live follower；stuck 从当前一轮 `StartedAt` 计时；派发取消/失败写 `dispatch_cancelled`/`dispatch_failed` 事件并通知发起会话；`dispatch_item` 结果写明「已登记、尚未启动」。
  - Worker（RT-5）：只读 Foundry MCP 调用（按 `mcp_tools.json` 的 `readOnlyHint`，经 `?surface=full` 取得）不再阻止重试；已输出后的 400 `INVALID_ARGUMENT` 重试 1 次。
  - Web：时间线给两个新事件加文案（其余 UI 不变）。
  - 检查：byte-dev 上整批 check-changed（干净 B1 树）prettier/gofmt/protocol/web tsc/126 web 测试/全部 Go（含 httpapi 310 s）/audit ui·contract·openapi·modules 通过；worker 1735 通过、2 失败（图片衍生字节预算、Codex 归档级联，均与本批无关）；`test-fdy-lock.sh`/`test-deploy-lock-args.sh` 失败，脚本本批未改。Mac mini 上 `session-steer.test.mjs` 因沙箱内 `Cannot identify runtime lease owner` 失败（环境问题，byte-dev 通过）。
  - 部署：Server `7e5531481b0c`（回滚 `foundry-server.pre-dev422-b1`），Web `55d580a5cbcf6878`（原 `631795a7c1e13c28`），Worker 包 `0.5.7-dev.868.g198a38c9.local.1797333322`；替换前核对 main 未提交改动与基线一致（仅 roadmap 格式差异）。部署后服务端日志无 panic；`read_list` 实测返回 `activity`（如 pai_3114… → quiet/waiting_external）与 `holder`。Mac mini Worker 更新中。
- B3（切换性能）实现，2026-12-15，worktree 未暂存：
  - Server：新增 `GET /api/personal-agent/items/{id}/thread`（及 `/api/assistants/{id}/items/{id}/thread`），按事项自己的记录找会话（不再经过上限 80 的会话列表），最新几个会话合用一个事件窗口（`eventsLimit` 默认 200），更早的会话只给摘要（`earlier`），更早的事件走现有 `eventsBefore`；和 `agent-session-threads` 共用 `presentedRecords`。`presentSessions` 把角色、渠道会话、渠道来源改成按集合查询。`seen` 先在读连接上判断，有未读才取写连接，并只发 `assistantItemSeen` + `itemIds`，不再让整个事项列表重读。详情只在 `?modelHistory=1` 时算模型历史。事项视图带 `assistantId`，holder/帮手带 `model`、`effort`。
  - Web：`createTranscriptLoader` / `useChatTranscript` / 历史行移到 `components/conversation`（Chat 与事项共用），加 `memory`（回到看过的对话恢复游标，不再读）和 `include`（读入更早的会话）。事项对话改走 `use-item-conversation.ts` + `item-threads.ts`（按事项持有的会话，流事件实时合并，保留 8 个事项）；删除事项对话的全量 transcript 读取、会话列表 → id 的串行读取和组件内 transcript；对话断点改为按助理缓存的 live 资源。事项页先用列表行画出标题和详情栏，详情与对话并行加载；删除 web 端 `needsYouByItem` / `withNeedsYou` 覆盖，用服务端同一规则的 `needsYou`；模型历史打开面板时才读；Sessions 栏不再每行读一次会话；看过回复时本地立即清掉未读。
  - 未做 / 偏差：Chat 的共享会话缓存是当前工作区的 shell 数据，事项会话不一定在当前工作区，所以事项用同一套 loader 与 `loadedSessions`，会话本身放在 `item-threads.ts`；助理首页对话仍走会话列表索引（另起一项）。`seen` 慢的根因是写连接被 `SaveWorkCoverage` 长事务占住，记为 CHAT-35。
- B3 部署（2026-12-15 19:52 CST）：Server `083746f04ee3`（回滚 `foundry-server.pre-dev422-b3`），Web `67996474f79deebb`（原 `55d580a5cbcf6878`），Worker 包 `0.5.7-dev.868.g198a38c9.local.1797335446`。byte-dev 整批 check-changed：web tsc、128 个 web 测试、全部 Go 单测、audit 均过；httpapi 全量仅 `TestSetupPrimesEveryProjectAFewAtATime` 失败（已知 flake DEVTOOL-14，单独 `-count=20` 全过）；worker / 锁脚本失败同 B1（与本批无关）。
  - dev 实测（e2e-alice，服务端本机 curl，gzip）：`/items/{id}/thread` 84–149 ms、5–12 KB，与详情并行；旧路径是会话列表 149–226 ms → id 47–67 ms → 全量会话串行。`activity` 在列表中正确给出（如 holder_failed、request、waiting_external、closed）。
  - dev 真实浏览器（Chromium，e2e-alice，4 个事项各切两轮）：首次访问每次 1 个 thread 请求、0 个全量会话读取、13–25 KB（首个含页面初始数据 177 KB）；切回已看过的事项 0 个 thread 请求、0–1 KB；点击到 URL 切换 71–223 ms；控制台 0 错误；Chat 页正常。
- CHAT-35（写连接被 `SaveWorkCoverage` 长事务占住，DEV-422 B3 调研发现）：根因是事务内 `sessionsShowingDeviceWorkSQL` 对设备的全部 `session_work` 行做 `json_extract`（sg-chaos 设备 2.3 万行、27 MB）；14 天日志 623 次慢事务，均 2.05 s、最长 14 s。修复：表达式索引 `session_work_device_kind(device_id, kind, thread_id, session_id)`，查询改为覆盖索引读取；dev 数据副本上单次 165–180 ms → 4.4 ms，结果一致。延迟迁移（维护时段 01:00–06:00 CST 建索引）。2026-12-15 20:14 CST 部署 Server `bd72365fd657`（回滚 `foundry-server.pre-chat35`），基于 B3 已部署树 + CHAT-35；byte-dev 上 sqlitestore 全包与 httpapi 相关用例通过。索引建成与慢日志复核已排定 12-16 06:30 CST。
- B2 实现（未部署）：
  - Server：`personalagent/assistant/itemwatch` 唯一升级器（会话生命周期、派发、事项变更、Needs you 变化、设备重连触发；3 s 合并；只重算受影响事项；5 min 兜底扫描）；纯策略 `item.Escalate`：首次进入 attention → 通知 follower（holder 失败/缺失则用当前协调模型开新事项会话）→ follower 一轮后或 10 min 仍是同一原因 → Needs you `item_attention`（键 item:reason:since，离开 attention 自动解决）；1 h 内复发直接问本人，follower 每小时最多 3 次。新表 `pa_item_escalations`。删除 httpapi 空闲检测与 `Ports.SweepIdleItems`/`ItemClaimed`（断开 assistant↔httpapi 回调环）、`idleItemSQL`、`pending_item_links.go`；supervision 只管会话级；`blocked` 成为独立状态。24 h idle 只保留给 ready 且 24 h 未动的事项。
  - Web：`features/personal-agent/item-activity.ts` 是唯一的 activity → 图标/文案/分组映射；列表顶部「需要你」分组；去掉 “nothing running”；详情、Sessions、首页卡片、对话里的事项标记统一；attention 原因给人话解释与现有动作（重试失败消息、重试派发、让助理继续）。删除 itemMark/itemRunState/itemDispatch 等重复推导及其测试。
  - 检查：byte-dev Go（personalagent/sqlitestore/store/feishu 全过，httpapi 全量仅 DEVTOOL-14 flake）；Mac mini web tsc、audit:ui 17/17、web 测试 0 失败、新 e2e `--only-item-activity` 通过（截图 pinned list / consistency / dispatch cancelled 已人工过目）。
  - 待定：`item_attention` 飞书卡片默认关闭，等本人确认样式；事项视图最后两份副本见 roadmap 新行。
- B2 补完（`item_attention` 可回复，2026-12-15，worktree 未暂存）：
  - Server：`item_attention` 走 item_wait 的同一条回答路径——`httpapi/item_waits.go` 抽出 `deliverItemAnswer`（`ItemSignalTarget` → 活着的 holder / 事项自己的对话收下本人原话；holder 失败或不在时排在事项上并经 `SendWaitingItemSignals` 当场按当前协调模型开新事项对话；时间线记 `needs_you_answered`；条目以 person_answered 关闭）；`answerItemWait` 与新的 `answerItemAttention` 都调用它；`POST /api/pending-items/{id}/answer` 与飞书卡片回复（`settleItemByReply`）都接上。无 holder/source 的事项以 Foundry 身份排队，不再报错。条目文案写明已尝试过什么（已告诉跟进会话 / 已开新事项对话 / 还没有会话能接手）。
  - 飞书卡片（仍不在 `personNotifyKinds`，默认关闭）：标题「事项需要你看一下」、正文「情况」、按钮「让助理继续」（电脑离线时不给）、「补充说明」输入框（回复同上路径）、「打开事项」直达 `/items/<id>`。
  - Web：`item_attention` 进 pending 来源（警示色、三角警示图标、「事项需要你看一下 · <原因>」、回复框同 item_wait）；事项页只在注意提示里出现一次（`ItemAttentionReply` 放进 `ItemAttention`，`ItemPendingCards` 在事项处于 attention 时不再列它），可回复、可「不需要我」。
  - 检查：byte-dev Go feishu/personalagent 全包 + httpapi 定向（含新 `TestItemAttentionReply*`、`TestItemAttentionNoticeRoute*`）通过；Mac mini web tsc、audit:ui 17/17、items-ui/pending-items/item-activity/item-dispatch-row 测试全过；e2e `--only-item-activity` 扩展为在注意提示里回复并核对条目 person_answered。
- CHAT-35 复核（2026-12-16 06:30 CST）：索引 `session_work_device_kind` 已存在（只读查询 sqlite_master），由延迟迁移在 12-15 20:37 CST 写连接空闲 23 分钟后提前建成，建索引占写连接 2.4 s。日志对比：12-15 13:00–20:37 CST 慢 `SaveWorkCoverage` 284 次（最长 14.0 s）、写等待窗口 795 个；20:37 至 12-16 06:30（约 10 h）慢数据库事务 0 次、写等待窗口 89 个，`/items/{id}/seen` 无慢请求。
- B2 部署（2026-12-16 06:50 CST）：Server `f8af87d18c54`（回滚 `foundry-server.pre-dev422-b2`），Web `6047832bd51d027d`（原 `67996474f79deebb`），Worker 包 `0.5.7-dev.868.g198a38c9.local.1797374939`。byte-dev 整批 check-changed：prettier/gofmt/protocol/web tsc/129 个 web 测试/全部 Go（含 httpapi 全量）/audit 全过；worker 测试与 `test-fdy-lock.sh` 失败同前（本批未改）。完整 hermetic web-e2e 16/16 通过（修了两处测试预期：attention 回复后通知消失而不是回到「Reply…」；未读计数含事项未读回复，DEV-419 起如此）；item-switch：标题先于对话 160 ms、2400 事件首访 116 KB、切回中位 113 ms 无 transcript 读取。
  - 部署后：服务端日志无 panic；itemwatch 首轮只升级了 2 个事项——e2e-alice 的 holder_failed 合成事项，以及本人事项 `pai_e30b40f1…`（「语文智能改卷」，自 12-03 起自述 working 但无会话在跑，claimed_working_idle），已通知其 holder；没有批量起会话或刷屏。dev 真实浏览器（e2e-alice）：点击到 URL 切换 54–109 ms（个别 305 ms），首访 1 个 thread 请求、切回 0 个，控制台 0 错误；列表显示「Waiting for you」「In review · 1 to accept」「Waiting on others」「Not started」，无 “nothing running”。
  - 飞书 `item_attention` 卡片仍关闭，等本人确认样式。
- 2026-12-16 本人委托接管并关闭 `pai_0499…`（DEV-421）与 `pai_ddd6…`（DEV-419），证据与未覆盖项记录在各自 devlog 时间线。
- B4 实现（2026-12-16，worktree `foundry-wt-b4` 未暂存，未部署）：
  - PA-29 授权随事项延续：本人原话的校验（`update_list` 的 quote、`decide`、`steer`，以及 `create_session`/`send_message`/`dispatch_item` 的 `personQuote`）从「本会话」扩到本对话的 break 链（DEV-336 的更早部分）、事项自己的各段对话，以及事项记录（事项 quote、`decided`、`needs_you_answered`，新增 `steered` 事件记下主对话转来的本人原话）——`assistant/person_words.go`。`personQuote` 的事实写明原话出自哪段会话或哪条事项事件。事项对话的 itemFacts 列出决定、本人对请求的回答、steer 转来的原话与来源/开出的事项。指令收窄（陈述事实，不加禁止句）：`assistant-handoff` 的「Recording is not permission to execute: execute only what their words authorise」改为「Their words authorise the work they name: an approval recorded on the item … or said in this conversation, its earlier parts included, stands for that work」；`assistant-memory-and-list` 的「Give an item an execute plan only when they asked you to act on it」改为「An item gets an execute plan when they asked you to act on it, in this conversation, an earlier part of it or on the item's record」；`routing.md`「Ask for missing decisions」改为「Ask only for decisions not on the item or said earlier」。prompt 版本 2026-12-16.1。
  - PA-30 交付 refs 校验：`update_list` 把交付物标为 delivered（或改了已交付的 refs）、或把事项关为 done 时，逐个检查 refs——会话存在且本人可读、PR/URL 为带 host 的 http(s)（PR 需有路径）、文件经工作区读文件通道存在（目录用列目录兜底；设备离线、路径越界、无工作区均如实拒绝）——不通过整体拒绝并列出每条事实（`assistant/deliverable_refs.go`）。`item_done` 等你处理条目带上已交付 refs，Web 卡片显示「Delivered」。
  - 事项对话开出新事项（PA-33）：`update_list add` 在事项对话里可用，quote 规则与首页相同；新事项 `origin.fromItemId`（+创建会话），父记 `spawned_item`、子记 `spawned_from`（`relatedItemId`、title），intentKey 幂等；子事项经事项信号（`created_from_item` 事实，含父 id/标题与本人原话）在当前协调模型上起自己的对话。两事项互读：`read_list` 新增 `id`（含 decisions、startedItems、fromItemId）；不互操作：既有 scope 检查继续拒绝 update/claim/decide/archive/dispatch，`send_message` 从事项对话发往另一事项的 holder 或其对话部分被拒（`assistant/item_spawn.go`、`httpapi/mcp_sessions.go`）。Web 历史显示「Started item <title>」「Started from <title>」并互链；子事项对话里的来源行显示「Started from item」。
  - 只碰了 PA-32 视图组装的最小挂钩：`item_conversation.go` itemFacts 末尾调用 `itemRecordFacts`；`itemfiles.go` 时间线行补 `relatedItemId` 与 steered 原话。
  - 检查（byte-dev）：`go build ./...`、`go vet`（assistant/httpapi/sqlitestore）；新用例 `httpapi/item_record_quotes_test.go`（跨 break 链、事项记录与 steer 原话、refs 校验与 item_done refs、开出新事项及父对话的 update/claim/decide/archive/dispatch/send_message 拒绝）通过；`./internal/httpapi` 全量、`./internal/personalagent/...`、sqlitestore/store/feishu 全过（`TestItemDeliverableTrustLifecycle` 改用可解析的 URL ref，`update_list`/`read_list` 描述压回 agy 体积预算）；contracts `--check` 无破坏；web tsc、`item-spawn-links`/`item-done-visibility`/`pending-items`/`items-ui` 等测试、audit:ui 17/17；完整 hermetic web-e2e 17/17（新 `item-spawn`：经 `/api/mcp` 以事项对话的 session token 调 `update_list add`，父子历史互链、父对话改子事项被拒）。截图未人工过目。
- 2026-12-16 17:53 CST 集成部署（标签 `int-1216`）：B4（PA-29/30）+ 事项里开新事项（PA-33）、PA-31（首页窗口化加载）、PA-32（事项视图单一组装）、CHAT-36、飞书外发邮箱审核修复、飞书回调配置指引与健康状态、DEVTOOL-4/14/18/19 测试修复。Server `5bb2c66193cb`（回滚 `foundry-server.pre-int-1216`），Web `f46273556a7d2bcb`，Worker 包 `0.5.7-dev.868.g198a38c9.local.1797411136`，三台设备 Worker 已更新。集成时修了两处只在合并后出现的编译错误（PA-32 删除的 `isAssistantWorkspace` 被 B4 使用；B4 单条读取改用 `ItemViews`）与契约守卫（回调健康 DTO 移到 store）。byte-dev 整批 check-changed 全部 PASS（含 worker 73 文件、script tests）；完整 hermetic web-e2e 18/18（item-spawn、home-switch 首访 369 ms / 110 KB、切回中位 132 ms，item-switch 切回 ~114 ms）。部署后日志无 panic。CHAT-36 复核：更新 Worker 后 100 s 采样，byte-dev / sg-chaos 各仅 1 次 sweepRevision 变化（Worker 重启那一次），修复前每 100 s 6 次。
- 2026-12-16 17:28 CST dev 真实模型冒烟（e2e-alice，合成文本标「[测试]」）：在事项 `pai_799f7d34…` 的对话里要求另开事项，约 20 s 内新事项 `pai_55c107e1…` 建成，`origin.fromItemId` 指向父事项，父事项时间线有 `spawned_item`、子事项有 `spawned_from`，子事项由自己的新会话 `sess_1797413316127357813` 接手（activity holder_running）；服务端日志无 panic。
- 2026-12-16 18:02 CST 飞书回调探测（本人反馈：配置好回调后页面提示不消失，测试卡片没有按钮可点）：测试通知改为探测卡（按钮「按钮能用」，op `notice_probe`，按下后卡片原位变绿、记录回调、不动任何待办），回调健康变化经 `notifyInstances` 实时推送到设置页（不再需要刷新），发出 2 分钟无回调时提示可能原因。byte-dev 整批 check-changed 全 PASS、web-e2e 18/18；部署 Server（回滚 `foundry-server.pre-probe-1216`）、Web `b001873ad96e12dd`，新列 `last_probe_at` 已迁移，日志无 panic。待本人发测试通知并按按钮验证。
- 2026-12-16 21:46 CST 性能修复部署（PA-34 前端首开、CHAT-37 服务端读压力）：Server `d2e36ee5f789`（回滚 `foundry-server.pre-perf-1216`）、Web `0a571d62b3aa242c`。前端：首开串行深度 2→1，item 请求 4 个 + 1 个 breaks，composer-skills 按需、operations 只读本 item、详情不再 3–4 次重读、markdown/i18n 记忆化。服务端：run control 结束即收尾、无变化不写、退避、分页；pending-items 会话读批量化；session-work 轮询只在作用域变化时下发。集成时把两个新方法移到模块接口 `store.AgentSessionBatchStore`（store.Store 保持 73）。byte-dev 整批 check-changed、web-e2e 18/18、web 全量 1105/1105 通过。部署后 511 个死 run control 在约 40 s 内收尾为 stopped（此期间写/读等待尖峰，属一次性），之后读等待回落到偶发数百级（之前每 10 s 1–2 千）。nginx 日志已加 `tcp_rtt`。
- 2026-12-16 PA-30 跟进（分支 `feat-offline`，本人：「if the person decides to let it through, it can pass」）：交付 refs 仅因电脑离线或无响应而无法核验时，拒绝照旧，同时把事实记在已保存的交付物上（`uncheckedDelivery`：refs、结论、每个文件的设备与原因、时间、会话）；事项页交付卡显示「Delivery not verified: <file> on <device> (offline)」，本人可「Accept without the check / 不核验，直接验收」（复用 `deliverables/accept`，加 `unchecked: true`，personOnly；store 层也只认本人），交付物变为已交付+已验收，记 `unchecked: device offline`，之后关事项不再复查。核对后确认缺失/错误的 ref 不记录、不可越过（UI 文案写明）。dev 只读核查：`pa_actions` 中「references must resolve」拒绝 0 次，服务端日志 0 次。检查（CanWendeMac-mini）：Go 新用例 `TestUncheckedDeliveryOnlyThePersonAccepts` 与 assistant/sqlitestore/personalagent 包通过，web tsc、`items-ui` 43/43、audit:ui 17/17，contracts 生成无陈旧。
- 2026-12-16/17 提交窗口：PR #405（DEV-419/420/421/422 及全部后续，18 个按主题的提交）合入 main `9c5a8133`；CI 发现并修复两个真问题（事项换 holder 后对话不重读；无 bubblewrap 的 Linux 电脑上答案被永久排队，改为 409 拒收并说明原因）与一个启动顺序竞态。随后 PR #407（CH-5 飞书卡片内作答）、#406（PA-30 离线未核对时本人可放行）、#408（CHAT-38 重启风暴）、#409（DEVTOOL-20/21/22）依次合入并部署：最终 main `7ce4a0d6`，Server `596e0babba28`，Worker `0.5.7-dev.896.g7ce4a0d6`（三台设备已更新）。本地 main 干净并快进到最新。
