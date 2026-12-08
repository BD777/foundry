# DEV-395 切换事项慢与 Server 常驻 CPU

## 问题

本人（2026-12-08）：“服务端慢的问题要严查，就一个读请求，性能不至于这么差，一定是写错了……切换 item 的时候，它要等很久。”

dev 主机 sg-chaos（2 核、7.7 GiB 内存）在 DEV-394 发布后：load1 11–17，swap 已用约 7 GiB；foundry-server 只有几个 dev 用户，却稳定占 50–65% 单核。

## 调查

### 基线（Server `608554e71afd`，2026-12-08 14:08–14:27Z，load1 约 11–17）

慢请求日志（`slow request`，≥1 s 才记录）按路由汇总：

| 路由                              | 慢请求数 |    p50 |   最大 |
| --------------------------------- | -------: | -----: | -----: |
| GET /api/daemon/session-work      |      236 | 3.41 s | 27.4 s |
| POST /api/daemon/session-work     |      183 | 3.27 s | 30.1 s |
| POST /api/mcp                     |      172 | 1.80 s | 34.8 s |
| GET /api/agent-sessions/{id}/work |       99 | 2.19 s | 10.9 s |
| GET /api/foundry-data             |       69 | 2.17 s |  8.7 s |
| GET /api/pending-items            |       25 | 2.75 s |  7.3 s |
| GET /api/assistants/{id}/items    |       15 | 1.50 s |  2.3 s |

### CPU 剖析（perf，不停进程）

dev 没有 pprof；在 sg-chaos 安装 `linux-perf`，对 pid 3103992 采样 60 s（199 Hz，1798 个样本）。这段时间 Server 平均占 55% 单核，load1 约 11.4。按 Foundry 帧的包含时间统计：

| 包含占比 | 路径                                                                         |
| -------: | ---------------------------------------------------------------------------- |
|      42% | `handleDeviceWork`（设备轮询 session-work）                                  |
|      35% | `writeDeviceWorkChanges` → `settleScheduledWork`                             |
|      41% | `GetAgentSessionSummary`，其中 32% 在 `attachArchiveSession` → `archiveInfo` |
|       8% | 助理 `drainRunControls` → `PersonalAgentActiveSessions`                      |
|     4.7% | `DeviceSessionTimers`                                                        |
|     4.7% | Web 轮询 `handleListSessionWork`                                             |
|     4.2% | `CompactSessionEvents`                                                       |

### 根因

1. **设备每次轮询都重新结算所有已结束的定时任务。** `DeviceSessionWorkToSettle` 对 sg-chaos 返回 962 项，其中 262 个定时任务的本次运行早已结束并记录在观察里。`settleScheduledWork` 对每一项都先 `ListWorkRuns`（最多 100 行 JSON），再 `GetAgentSessionSummary` 读执行会话，直到最后才判断“已结算，无事可做”。这些都在全局 `workMu` 下进行，所以每个设备轮询要 3–30 s。
2. **每次读会话都全表扫 `native_archive_targets`。** `archiveInfo` 用 `workspace_id=? AND (session_id=? OR (provider=? AND native_id=?))`。OR 让主键 `(provider,native_id,device_id)` 用不上，表上也没有 `session_id` 索引，EXPLAIN 为 `SCAN native_archive_targets`（dev 上 1187 行 JSON）。所有 `GetAgentSessionSummary` 都经过这里：设备轮询、Web 的工作列表（每个工作项、每个关联会话各读一次）、切换事项时读会话。
3. **一部分读走唯一的写连接**（写池 `MaxOpenConns=1`）：`s.conn()` 调用 585 处，`reader()`/快照 369 处。`archiveInfo` 里取归档人显示名用的 `GetUser` 就走写连接，长写事务期间会话读会跟着排队；日志里成批的 `get user: context deadline exceeded` 就是这个现象。

## 修复

### 补丁 1：设备轮询与会话读

- `settleScheduledWork`：按 id 读这一个运行（新增 `GetWorkRun`，走读池），不再列 100 条；已结算的定时任务在读执行会话之前就返回。语义与原先最后那条判断相同（DEV-085）。
- `DeviceSessionWorkToSettle`：在 SQL 里排除已结算的定时任务（观察里的 `endedAt` 等于该运行的 `endedAt`，且没有待执行的手动运行）。dev 只读库上 sg-chaos 的待结算项从 962 降到 700，查询本身 59 ms。
- `archiveInfo`：归档目标改为两次索引查找（新增索引 `native_archive_targets_session(workspace_id,session_id)` 加主键前缀），归档人显示名改走读池。
- 测试：
  - `TestNativeArchiveTargetsQueryUsesIndexes`：查询计划守卫，不允许 `SCAN native_archive_targets`。
  - `TestArchivedSessionReadDoesNotWaitForTheWriter`：写连接被占住时，读一个已归档会话须在 1 s 内返回。
  - `TestSettledRunLeavesTheDevicesLaterObservation` 增加断言：已结算的定时任务不再出现在设备的待结算列表里。

### 补丁 2：孤儿行清理的频率

`RunMaintenance` 的“prune orphaned rows”在 dev 3.2 GB 库上每次启动扫一遍所有归属表（1 分 32 秒，与请求争 2 个核和读池）。删除早已级联，这一步多数时候什么也找不到。现改为最多每 24 小时一次，上次完成时间记在 `maintenance_runs`。清理已移除设备和会话状态重设键仍每次启动执行。测试 `TestOrphanPruneRunsAtMostDaily`。

### 补丁 3：会话链接批量读（接手 haiku 会话的补丁）

- 新增 `GET /api/agent-sessions/links?ids=…`（最多 100 个，逐个做查看权限检查，看不到的和不存在的统一报为 missing）。
- 单个 `/link` 改为按主键读标题，不再列出整个工作区的标题。
- Web 的 `useSessionLinks` 每 15 s 刷新一次请求；原先每个关联会话各发一次，事项页上 18 个并发。
- 测试：`TestSessionLinksBatchNamesOnlyViewableSessions`、`TestGetChatTitleReadsOneKey`，以及 Web 的 `session-links-batch.test.mjs`（一次读覆盖全部 id、并发读者共用、失败后重试）。

### 补丁 4：后台轮询的两条查询

- `PersonalAgentActiveSessions`（`drainRunControls` 每 5 s 对每个助理执行一次）：改为从活跃状态的部分索引出发，不再从工作区全部顶层会话出发。dev 只读库上每个助理 27 ms → 0.3 ms；同时改走读池，不再占写连接。
- `DeviceSessionTimers`（每次设备轮询）：新增部分索引 `idx_agent_sessions_scheduled(device_id) WHERE json_extract(payload_json,'$.scheduled') IS NOT NULL`。原先为找 1 个持有定时器的会话，要读 sg-chaos 的全部 683 个 Claude 会话，每次轮询 80–110 ms。
- 测试：两条查询的计划守卫（`poll_query_plans_test.go`）。

### 未改动、已核实的部分

- Worker 的 session-work 轮询节奏为忙 3 s、闲 15 s，节奏合理；耗时来自每次轮询在 Server 上的工作量，补丁 1、4 处理。
- Web 工作面板每 3 s 轮询，同时订阅流事件。每次请求的 Server 开销主要在逐项读会话时扫归档表，补丁 1 已修；轮询节奏等发布后的数据再定。
- 事件压缩每 10 分钟一轮，每轮 23–55 s（处理 2–11 个会话），按回合分事务写，读走读池；占 CPU 约 4%，不是写连接的长持有者。

## 部署与前后对比

2026-12-08 15:45:42Z 发布：dev Server `87d296b28c97`、Web `fb6be67d56cafe96`，含补丁 1–4（同批还有 DEV-375 统计修复和 DEV-393）。补丁 2 首次运行时没有上次记录，按设计清理了一次孤儿行（1 分 51 秒）；之后 24 小时内重启都会跳过。

### Server CPU（perf，60 s，199 Hz）

|                                                 |     补丁前（14:2x Z） | 补丁后（15:57 Z，启动后 12 分钟） |
| ----------------------------------------------- | --------------------: | --------------------------------: |
| Server 占单核                                   |  55%（load1 约 11.4） |             75%（load1 7.4–10.5） |
| `handleDeviceWork` 设备轮询                     |                   42% |                              7.1% |
| `settleScheduledWork`                           |                 32.5% |                     未上榜（<1%） |
| `archiveInfo` 归档目标                          |                 32.3% |                              3.8% |
| `PersonalAgentActiveSessions`                   |                  7.5% |                            未上榜 |
| `DeviceSessionTimers`                           |                  4.7% |                            未上榜 |
| Web 工作列表 `handleListSessionWork`            |                  4.7% |                              9.7% |
| **助理项目文件 `refreshAssistantProjectFiles`** | 未上榜（日志中约 4%） |                           **40%** |

原先的热路径已消失，Server CPU 却没有降，因为出现了新的头号热点：工作区一有变化，就为每个读者的每个助理重写项目文件；每次重写又要对所有工作区做 `PromptInput` → `workspaceCandidates` → `workspacedigest.Sync` → `digestSources.Collect`（连接器、设备账号）。这个过程没有合并：每次变化各起一个 goroutine。重启后设备逐个重连，触发了 221 次（10:48 当地时间那一分钟全部 `context deadline exceeded`），稳态下仍占 40% CPU。这是下一批要修的（见待办）。

### 慢请求（≥1 s），启动后第 6–19 分钟，同长度窗口

| 路由                              | 补丁前：数量 / 总时长 / p50 / 最大 | 补丁后                       |
| --------------------------------- | ---------------------------------- | ---------------------------- |
| GET+POST /api/daemon/session-work | 360 / 1796 s / 2.6 s / 30.1 s      | 132 / 254 s / 1.7 s / 5.6 s  |
| POST /api/mcp                     | 121 / 482 s / 1.67 s / 34.8 s      | 68 / 448 s / 2.03 s / 46.6 s |
| GET /api/agent-sessions/{id}/work | 80 / 199 s / 1.92 s / 8.8 s        | 47 / 140 s / 2.30 s / 11.9 s |
| GET /api/foundry-data             | 42 / 102 s / 2.27 s / 4.2 s        | 93 / 316 s / 2.31 s / 11.7 s |
| GET /api/pending-items            | 14 / 37 s / 2.62 s / 7.3 s         | 21 / 72 s / 3.19 s / 6.7 s   |
| GET /api/model-guides/haiku       | 1 / 38 s                           | 5 / 176 s / 33.8 s / 45.1 s  |
| 全部                              | 647 / 2769 s                       | 424 / 1630 s                 |

主机负载（5 分钟观察，每 10 s 采样）：补丁前 load1 平均 14.0、swap 约 7.1 GiB；补丁后 load1 平均 10.1（最高 14.3），swap 6.9 GiB，可用内存最低 1.64 GiB。

### 切换事项（真实浏览器，e2e-alice，Chromium，HAR）

补丁后 16:05Z 起，在 3 个事项间切换 2 轮。每次切换到网络空闲 0.23–1.30 s（Playwright 的 networkidle 本身包含 500 ms 静默）。

| 请求                                       | 补丁前（haiku 会话 13:05Z 的 HAR，load 约 9） | 补丁后                  |
| ------------------------------------------ | --------------------------------------------- | ----------------------- |
| 会话链接                                   | 每 15 s 18 个并发 `/link`，44–958 ms          | 1 个 `/links`，22 ms    |
| `GET /api/personal-agent/items/{id}`       | 344–368 ms                                    | p50 104 ms，最大 181 ms |
| `GET /api/assistants/{id}/composer-skills` | 243–394 ms                                    | 159 ms                  |
| `GET /api/agent-sessions/{id}`             | 113–247 ms                                    | p50 56 ms，最大 130 ms  |
| `GET /api/agent-sessions?workspaceId=`     | 72–141 ms                                     | p50 80 ms，最大 105 ms  |
| `GET /api/pending-items`                   | 2680 ms                                       | 749 ms                  |
| `GET /api/foundry-data`（进页面时一次）    | —                                             | 1053 ms                 |

e2e-alice 数据量下，切换事项时触发的请求都已在 200 ms 以内。仍超过的是 pending-items（定时轮询）和 foundry-data（进页面）。每次切换 `items/{id}` 仍会读两次（6 次切换读了 10 次），原因见补丁 6。本人的数据量还要按本人的慢请求日志另行核对：同窗口 `GET /api/personal-agent/items` p50 7.5 s、composer-skills p50 6.3 s，都集中在启动风暴那几分钟。

稳态复核（16:05–16:32Z，启动后 20–46 分钟，load1 约 8–9）：本人的切换事项路由 `GET /api/personal-agent/items` 与 `composer-skills` 没有一次超过 1 s（慢请求日志里没有出现）。同一时段仍慢的是 `POST /api/mcp`（104 次，p50 2.4 s，最大 52.8 s）、foundry-data（45 次，最大 31 s）、设备 session-work（74 次，最大 16 s）和 `GET /api/daemon/chats/running`（42 次）。

### 合入门禁修复（2026-12-08 当晚）

Linux CI 的 contracts 任务（run 48106397243）报 `store.Store grew from 73 to 74 methods`：补丁 3 把 `GetChatTitle` 加进了 `store.Store`。按 architecture-modules §3.1 改为模块接口 `store.ChatTitleStore`（`store/chats.go`），由 httpapi 的 `Backend` 嵌入；`store.Store` 回到 73 个方法，基线未改。CanWendeMac-mini 上 `audit-module-boundaries`、`audit-contract`、`go vet ./...` 与 store/sqlitestore/SessionLink 测试通过，随当晚 PR 合入。

## 下一批补丁（main `4e699d80` 之后）

- **补丁 5：助理项目文件重写合并**（Server，Roadmap CHAT-10）：工作区变化只做标记，2 s 后由单个批次为每个受影响的助理重写一次；批次进行中的变化留给下一批。测试 `TestProjectFileWritesCoalesceBursts`（30 次标记、3 个工作区合成一次；进行中的变化恰好再来一次；之后的变化开启新批次）。
- **补丁 6：切换事项读两次**（Web）：`ItemConversation` 在会话载入最新回合 id 时又读了一次事项（6 次切换读了 10 次）。改为只在回合进行中、已知回合被新回合替换、回合结束时重读。
- **补丁 7：慢 MCP 调用记录工具名**（Server）：≥1 s 的工具调用记录 `slow mcp tool: <name> op=<op> took X (preflight Y)`；请求日志只写路由名，无法定位 `POST /api/mcp` 的慢调用。

### 补丁 5–8 发布与复测

2026-12-08 19:04:21Z 发布：dev Server `cfb88a65dc1e`（同批带 DEV-396）、Web `e865c51b7ef358d2`。补丁 8 只改测试：`TestAssistantOperationAdoptsExistingOwnerWithoutDuplicateTasks` 在 Completed 反应写任务之前就检查了任务状态，在负载下偶发失败；改为最多等 5 s，-race 下 40/40 通过。

Server CPU（perf，60 s，199 Hz）：

|                                                   | 补丁 1–4 后（15:57Z） |                          补丁 5–8 后 |
| ------------------------------------------------- | --------------------: | -----------------------------------: |
| 启动后第 1–2 分钟                                 |  67%（load1 约 10.8） |                    76%（load1 约 6） |
| 启动后第 11–12 分钟                               | 75%（load1 7.4–10.5） |                  22%（load1 约 2.3） |
| `refreshAssistantProjectFiles`，稳态              |                   40% |                        未上榜（<1%） |
| `refreshAssistantProjectFiles`，启动后第 1–2 分钟 |                     — |                                  62% |
| `handleDeviceWork` 设备轮询，稳态                 |                  7.1% | 34.7%（总量只有 22%，约合单核 7.6%） |

- 合并之后，稳态下项目文件重写不再出现。
- 启动时设备逐个重连，仍会连续跑几批重写，占 62%：每批为每个助理调用一次 `WriteProjectFiles`，而 `PromptInput` → `workspaceCandidates` → `workspacedigest.Sync` 会对该用户所有可读工作区重新 `Collect` 一遍。变化路径已经调过 `Refresh`，这里是重复计算，记入待办。
- 稳态剩下的是设备轮询，以及助理维护里的 `CheckPinned` → `workspaceAccounts` → `RecentAccountSessions`（14%）。

慢请求（≥1 s，启动后第 6–19 分钟）：0 条（补丁 1–4 后 424 条 / 1630 s，补丁前 647 条 / 2769 s）。自重启起只有 1 条慢请求：启动时的 `GET /api/agent-sessions/{id}/work`，6.2 s。

主机（每 10 s 采样，13 分钟）：load1 平均 2.0、最高 6.1，swap 约 5.8 GiB，可用内存最低 2.3 GiB。

**注意：** 这一时段（北京时间凌晨）主机上的活跃会话比之前少（只有 3 个 Claude CLI 在跑，此前常有 8 个以上），所以 load 和慢请求数量不能和前两次直接对比。可比的是 CPU 构成和每个请求的耗时。

切换事项（真实浏览器，e2e-alice，3 个事项各切换 2 轮）。按每次切换触发的那组请求从发出到全部返回计时；Playwright 的 networkidle 因轮询一直达不到，不再用它计时：

|                                              | 补丁 1–4 后                                | 补丁 5–8 后                       |
| -------------------------------------------- | ------------------------------------------ | --------------------------------- |
| 每次切换请求组完成                           | 448–1595 ms                                | 207–983 ms（6 次中 5 次 ≤390 ms） |
| `GET /api/personal-agent/items/{id}`         | 每次切换 2 次（6 次切换 10 次），18–181 ms | 每次切换 1 次（6 次），23–40 ms   |
| `GET /api/agent-sessions/{id}`               | p50 56 ms，最大 130 ms                     | p50 29 ms，最大 49 ms             |
| `GET /api/assistants/{id}/composer-skills`   | 159 ms                                     | p50 86 ms，最大 137 ms            |
| `GET /api/pending-items`（轮询）             | 749 ms                                     | p50 124 ms，最大 451 ms           |
| `GET /api/foundry-data`                      | 1053 ms                                    | p50 80 ms，最大 158 ms            |
| `GET /api/agent-sessions/links`（15 s 轮询） | 22 ms                                      | p50 5 ms，最大 14 ms              |

补丁 7 的慢 MCP 记录：自重启起没有出现 ≥1 s 的 MCP 工具调用。

### 补丁 9（CHAT-12）：项目文件重写只读已存摘要

**原因：** 每次重写都经 `PromptInput` → `workspaceCandidates` → `Digests.Sync`，对该用户所有可读工作区重新收集源数据（连接器、设备账号、会话、文件）。而触发重写的 `refreshWorkspaceDigests` 刚刚刷新过变化的那个工作区。

**修复：**

- 新增 `workspacedigest.Service.Stored`：返回该用户仍可读的工作区的已存摘要（用 `Readable` 重新核对权限），只为从未计算过的摘要收集源数据。重写改用它。
- 真实回合的 `PromptInput` 仍用 `Sync`，运行看到的提示词不变；这些回合同时也让已存摘要保持新鲜。
- 改名、改用途（`UpdateWorkspaceDetails`）现在调用 `refreshWorkspaceDigests`。`refreshWorkspaceDigests` 的注释本来就要求改名时刷新，但这条路由原先没有调用。
- 测试：新增 `TestStoredDigestsCollectOnlyWhatIsMissing`（缺失的摘要收集一次、第二次读不再收集、失去权限的工作区被去掉）；归档与改名两个测试改为走真实路径刷新。

2026-12-08 19:54:07Z 发布：dev Server `de79778c9b83`（PR #377），Web 不变（`e865c51b7ef358d2`）。

| perf，60 s                      |                          补丁 5–8 后 |                                    补丁 9 后 |
| ------------------------------- | -----------------------------------: | -------------------------------------------: |
| 启动后第 1–2 分钟 Server 占单核 |                                  76% |       50%（第 1:45–2:45 分钟，load1 7.8–12） |
| 其中项目文件重写（占样本比例）  | 62%，其中 `workspacedigest.Sync` 52% | 19.7%，`Sync`/`Collect` 不再出现在重写路径中 |
| 启动后第 11 分钟 Server 占单核  |               22%（3 个 Claude CLI） |         44%（6 个 Claude CLI，load1 约 3.9） |
| 其中项目文件重写                |                               未上榜 |                                       未上榜 |
| 其中设备轮询 `handleDeviceWork` |                                34.7% |                                        24.1% |

第 11 分钟的总 CPU 随主机上活跃会话的多少变化（这次的 Claude CLI 是上次的两倍），不能直接比；可比的是项目文件重写占比：启动时从 62% 降到约 20%，稳态不上榜。

**补丁 7 的发现：** 这次启动后第 6–13 分钟，87 条 ≥1 s 的请求里有 85 条是 `POST /api/mcp`，按工具看全是 `operate_resource`：66 条 `op=run`，其余为 `cleanup`、`put_files`、`get_file`。这些是 `remote-check` / `remote-build` 的远端计算调用；DEVTOOL 补丁后 `run` 会在设备上一直等到任务结束（最长一个等待窗口），本来就是长调用。所以 `POST /api/mcp` 的“慢请求”主要是有意的长等待，不是 Server 慢；慢请求统计应把这类调用排除在外。

## 待办

- 助理维护 `CheckPinned` → `workspaceAccounts` → `RecentAccountSessions`（稳态 14%）。
- `GET /api/model-guides/haiku` 34–54 s（DEV-375 的路由），已交给其负责人。
- `POST /api/mcp` 的慢请求：补丁 7 显示主要是 `operate_resource` 的有意长等待；慢请求日志应排除这类工具，剩下的再定位。
- `GET /api/pending-items` 每次读都在请求里做对账，当前开销小，暂不重做；终态与原因见 Roadmap CHAT-11。
- 其余走写连接的热路径读；Web 工作面板 3 s 轮询（每次请求的开销已降，节奏暂不改）。
- 主机：sg-chaos 2 核 7.7 GiB，swap 约 6–7 GiB，有 6 个两个月前起的交互式 `claude` 进程仍在运行（不归本事项处理）。
