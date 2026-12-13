# DEV-418 Web 网络负载重构：一个请求目录、推送优先、列表只给摘要（CHAT-31）

- 日期：2026-12-12 至 2026-12-13
- 涉及层：Protocol / Server / Web（Worker 未改）
- 设计：[live-data-design.md](../live-data-design.md)；路线图：[CHAT-31](../roadmap.md)
- 触发：本人在弱网（代理出口）下看到大量请求、单个 50–60 s，`home-unread` 等 65 字节的请求排在 1 MB 的响应后面。本人要求：纯重构，不改产品交互；高内聚低耦合，请求不要散落各处。

## 问题与根因（2026-12-12 梳理，nginx `rt`/`urt` 对照 Server `slow request` 日志）

- Server 处理基本都在毫秒级；慢在把大响应送到弱网浏览器（`/api/` 关了 proxy_buffering，`urt` 含下载时间）。22:58（UTC+8）那一分钟发给本人浏览器 5 MB，30 个请求超过 5 s。
- 大头：归档列表每 15 s 读一次（`ws_8d046eba` 单次 983 KB gzip，Chats 页一直在读，即使没打开归档）；`/work` 每 3 s 返回全部历史工作项（最多 1,051 项，面板只用 schedule/agent）；`pending-items` 每页每 20 s 91 KB（233 项里 23 项未决）；各会话列表带完整 prompt（占 68–76%）；`agent-sessions/{id}` 不分页带全部事件却被丢弃；`operations` 带从不读的 `prompt`。
- 约 20 个功能各自 `setInterval` + 请求，频率、隐藏页、在途去重各写各的；推送只按 Workspace 路由，个人数据只能轮询；入口 JS 单块 3.67 MB（gzip 1.08 MB）。

## 做了什么

**Web：`apps/web/src/live/`（新模块）**

- `define.ts` / `live-store.ts` / `use-live.ts` / `live-environment.ts`：每个需要保持最新的服务端数据在 `live/resources/<领域>.ts` 声明一次（读哪个路径、范围、哪些推送事件改变它、兜底），引擎统一做单飞（最多排一个后续读）、事件合并、隐藏页不读并在显示时补读一次、resync 重读、推送断线才兜底轮询、多标签共享读取与 304、订阅释放、本地写入（mutate）、重试与超时。
- 目录 `live/resources/`：chats、pending、personal-agent、assistant-settings、devices、connectors、account-logins、skills、workspaces、issues。
- 审计 `audit:live-reads`（`pnpm audit:ui` 内）：`features/`、`components/` 里“定时器 + api 读取”或直接导入 live 拥有的读取都会失败；允许清单只剩 `use-chat-subagents.ts`（已在推送开着时不轮询）和 `use-chat-layout.ts`（首读有限重试），各有原因注释。

**Server**

- `eventstream.Route.Account`：按账号推送；Agent/会话令牌的流收不到账号消息。
- `account_data_changed { resources, workspaceId? }`（pendingItems、chatReadState、assistantUnread、assistantInbox、assistantOperations、assistantItems）与 `session_work_changed { workspaceId, sessionId }`；钩子在 sqlitestore 的唯一写入路径上、事务提交后发（`store.LiveChangeObserver`），1/s 节流且保留尾随消息；节流表按窗口淘汰。工作面板的设备覆盖报告、调度器过期（按设备定时器）、子会话变化都会通知。
- 不再发无 Workspace 的全员广播（原生归档结果、设备重连、外部文件开关）。
- 精简视图（老默认答案不变，MCP/CLI/设备不受影响）：`agent-sessions?view=list`（prompt 预览 2000 字 + `promptTruncated`，归档行不带 prompt）、`foundry-data?view=list`、`operations?view=list`、`/work?view=panel`、`/pending-items/counts`、`?state=open`、`?sessionId=`、`/agent-sessions/archive-count`；这些读取都有 ETag/304。

**前端按页加载**：每页 `lazy()`，空闲时逐个预取全部页面（省流模式不预取），中文语言包与入口并行下载，部署后旧标签页打开新页面时自动刷新一次；首屏 JS gzip 约 870 KB → 454 KB（中文另并行 121 KB）。

**顺带修复**：Skill library 页面报 `Cannot read properties of null (reading 'filter')`（老问题，dev 浏览器验收发现）：`withBundleDeviceNames` 用 `append(nil, …)` 复制 rollout 设备，空列表变成 `null`；改为保持空列表，store 读取时也为已存的 `null` 兜底，各有回归测试。

## 部署与版本

- dev 最终版本：Server `12a7e6fb40c9`（2026-12-12 19:59Z）、Web `a2603f04fd5c7506`（19:49Z）；三次部署都经 SIGHUP 交接，健康检查正常，设备重连正常。
- 合入：PR #401（DEV-415/416/417 已部署项 + 设计 + CI 修复）、本项 PR 见时间线。

## 验证

- 单测与审计：`pnpm verify:web`（259 个测试文件、17 项 UI 审计）通过；Go `go vet ./...`、全部包测试（httpapi 带 Worker 构建）、`sqlitestore -race`、protocol 测试通过；仓库 `prettier --check .` 通过。
- 请求预算 e2e（`scripts/e2e/web-e2e.mjs --only-request-budget`，真实 Server + Worker + 构建后的 Web + Chromium，种子数据 130 个会话/65 个归档/325 个工作项/116 个待办/40 个 operations，每页空闲 180 s，未压缩字节）：

| 页面（空闲 180 s）            | 重构前：次/分 · KB/分 | 重构后：次/分 · KB/分 |
| ----------------------------- | --------------------- | --------------------- |
| Chats（打开一个进行中的会话） | 40.3 · 3,424          | 1.7 · 36.5            |
| Needs you（待办）             | 12.0 · 888            | 2.0 · 0.1             |
| 助理首页                      | 13.7 · 1,050          | 5.7 · 90.2            |

壳的 JS（index.html 与其静态导入、modulepreload，gzip）：重构前首屏一次性加载 1,343 KB，现在 426 KB；各页面在 load 事件前实际加载的 JS 因时序波动（同一 Chats 页 470–670 KB），只打印不断言。重构前数据为同一用例在 `work/chat31` 早期基线上的测量。

- dev 真实浏览器（e2e-alice，sess_1797103292536772754）：打开会话空闲 2 分钟约 22 KB/min、无 `/work`/归档/待办列表轮询、一条事件流；切换会话、归档视图、从归档打开会话（166 ms，无“Opening…”）、全部页面中英文与深链、亮暗主题与 390 px 正常；两个上下文互推：取消归档 0.44 s 计数 / 0.66 s 列表更新。截图在 `.foundry/attachments/chat31-verify/`。

## 已知限制与后续

- 页面加载时每个 live 条目会被流的首次打开 resync 再读一次（条件请求，未变化即 304）；让首读等流打开的修法会让测试桩全部超时，已撤回 → 路线图 CHAT-33。
- 批量删除（删 Workspace、清理设备）不发通知，靠 resync/可见性补读。
- 助理首页每次重读最近 3 个会话的全部事件（首页无分页）→ CHAT-32。
- `use-chat-subagents` 可用 `useLiveEach` 迁入（不减少请求，优先级低）。
- 验收中看到但与本项无关：打开归档会话时 `PUT …/chat-read-state` 404；Connectors 页 `openlark/instances` 404。

## 第二轮评审修复（2026-12-13，未提交，worktree `work/chat31-review2`）

两份评审（Claude 三路并行 + Gemini）共 14 项，逐项对照 `4252bceb` 的旧代码确认后在根上修复，每项有测试：

- 原生 App 里归档/取消归档：Server 的 `ListChatsByID` 与 `ListChats` 一样排除已归档会话（`chats_changed` 把归档的会话作为 `removed` 推送）；同步改变 `chat_archives`/原生归档目标时，store 在 `DaemonChanges.Archives` 报告对应 Workspace，Server 发 `foundry_data_changed[chats, agentSessions]`（与 Foundry 内归档一致）；`archivedChatCount`、`sessionLink`、待办计数随之重读。
- 待办数据不再随增长中的原生会话每几秒重读：`chats_changed` 只在 `removed` 非空时读。
- 读取失败自愈：引擎新增 `fallback.failedPollMs`（只在上次读取失败时按旧轮询间隔重读）：sessionWork 3 s、归档 15 s、未读会话 20 s、sessionLink 15 s、助理 inbox 5 s。
- 回答待办后计数少一：`LiveSnapshot.reads` 记录成功读取次数，动作开始后若计数已被重读则不再叠加本地变化。
- 会话请求条/助理首页“Needs you”：会话页只在有会话存在请求时持有一份 `openPendingItems`（所有会话共用，切换会话即显示），助理页面在侧栏意图时预读。
- 新输入清除未读：`unreadWorkspaceChats` 对 created/started/resumed 在该会话在列表中（或有下一页）时重读。
- 隐藏页：视图的加速轮询在隐藏时结束会标记补读；连接器安装的跟随窗口在隐藏页不结束，显示后补读一次（目录与设备列表）。
- 设备连接器页：过期设备检查失败在之后一次设备列表读取成功后不再显示。
- 账号切换：`liveStore.clear()` 在切换账号的状态更新前同步执行，子树按账号重新挂载。
- Gemini A–E：本标签归档后在其他地方恢复会重新显示（按会话列表剪枝）；`useLiveMutation`/`useLiveRefresh` 绑定发起时的参数；流在订阅时未打开即按断线兜底；持有中的 refresh 等待其后的读取；助理会话 inbox 首次读取失败会失败并 5 s 自愈，重试也重读 inbox。
- 小项：工作区服务首读按钮显示“Refreshing…”；连接器安装失败在下一次读取后消失；保存后重读失败用 toast 提示。

## 验收步骤（本人）

1. 在弱网/代理下打开 dev Chats 页，DevTools Network 观察 2 分钟：应只有少量 `pending-items/counts`（约每分钟 1 次）和事件触发的读取，没有每 3 s 的 `/work`、每 15 s 的归档列表、每 20 s 的待办列表；单个请求不再等几十秒。
2. 切换会话、打开归档视图并从中打开会话、看侧栏待办数与未读点：表现与之前一致。
3. 在另一个标签页归档/取消归档、回复待办：原标签页 2 s 内更新，无需刷新。
4. 依次打开 Needs you、助理首页、设置各页、设备、连接器、Skill library：都能正常显示，切换无白屏。

## 时间线

- 2026-12-12 15:00Z 本人报告；梳理与设计；16:00Z 本人认可设计并授权推进到完成、部署、合入。
- 2026-12-12 19:20Z 第一次部署 dev（Server `2449d4472239` / Web `7c714b3b5458df1e`）；19:40Z 浏览器验收发现 Skill library 报错（老问题）。
- 2026-12-12 19:49Z 第二次部署（待办列表条件读取、首个 Skill library 修复）；19:59Z 第三次部署 Server（rollout 设备列表复制保持空列表）；API 复核 rollout 不再返回 `devices: null`，待办列表重复读取返回 304。
- 2026-12-12 20:12Z 请求预算 e2e 全部通过；本 PR 合入 main 见 GitHub。
