# DEV-399 全局锁收窄与启动维护争用（CHAT-8 / CHAT-9）

## 问题

DEV-394 修掉收件箱自锁死后，审计列出其余几把“持锁调用外部”的全局锁（Roadmap [CHAT-8](../roadmap.md#chats)）：

- `workMu`：`handleWorkFire` 持锁 `Send` / `Start`（含事件扇出和设备派发）；设备工作列表收尾持锁逐个 `Cancel` 子会话（每个最长 `ControlTimeout`，可达 N×38 s）；`controlWork` 与工作区服务控制持锁写审计事件（事件观察者扇出）；归档持锁做归档后的审计、布局和投影通知。
- `digestDispatch`：包级互斥锁，持锁读取项目说明文件（设备往返，每个最长 10 s）、创建并派发摘要会话；设备上线反应同步调用它。
- `repoMu`：持锁做 git / npm / 设备拉取、GitHub / PyPI 工具解析、仓库描述读取，连接器包启用还持锁给每台设备安装。
- `dispatchLocks`（按会话）：派发失败时持锁发 `Completed`，观察者的反应若再次派发同一会话会等自己。

同时（Roadmap [CHAT-9](../roadmap.md#chats)）：DEV-394 发布后的启动窗口里 `POST /api/mcp` 成批卡到 22 s、同一秒结束，伴随大量 `get user: context deadline exceeded`。

## 调查

### CHAT-8：每把锁护的是什么

| 锁                    | 不变量                                                                                                        | 原先持锁跨越的外部调用                                                           |
| --------------------- | ------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| `workMu`（fire）      | 定时运行的认领与输入/会话写入，相对停止、归档、另一次触发是原子的（已认领的触发不能在归档事务之后再建子会话） | 事件扇出（`Queued`/`Created` 观察者）、设备派发、失败时的 `FailUndelivered` 扇出 |
| `workMu`（设备轮询）  | 结算子会话与定时任务的观察记录                                                                                | 每个被停止的子会话一次设备 `Cancel`                                              |
| `workMu`（控制/归档） | 期望状态写入、归档事务                                                                                        | 审计事件的观察者扇出；归档后的通知                                               |
| `digestDispatch`      | 同一个人的首批摘要并发数（≤3）与每小时摘要数；同一摘要不重复启动                                              | 读取项目说明文件（设备）、会话派发                                               |
| `repoMu`              | 仓库记录的读-改-写（版本、技能、工具）与跨仓库的创建去重                                                      | git / npm / 设备拉取、release / PyPI 工具解析、仓库描述、连接器包的设备安装      |
| `dispatchLocks`       | 同一会话的同一次尝试只发给设备一次；失败的结算只做一次                                                        | 失败后的 `Completed` 扇出与 Issue 结算                                           |

`Checkout` 每次拉取都是独立的临时目录，没有共享的 git 缓存，所以 `repoMu` 不需要护拉取本身。

### CHAT-9：哪个共享资源

是**写连接**（`sqlitestore.go` 写池 `SetMaxOpenConns(1)`）：所有写和走 `conn()` 的读都排在持有者后面，`GetUser`（`accounts.go`）就是这样的读，所以启动窗口里成批出现 `get user: context deadline exceeded`。

- **主要持有者是资源租约清理，不是启动维护。** `Leases.Sweep` 在启动后的第一次和之后每小时调用 `DeleteEndedResourceLeases` + `DeleteResourceOperations`（`resources/lease_devices.go`）。后者是一条 `DELETE FROM resource_operations WHERE started_at < ?`，dev 上约 23.5 万行，计划是整个覆盖索引扫描，不在事务里，所以慢事务日志从不记录它。日志里每次 `DeleteEndedResourceLeases` 慢日志之后 15–31 s 就有一批 `daemon message heartbeat took 10–22s` 同秒结束（心跳要写 `SaveDeviceRuntimeState`，在等写连接）。对应时刻（EST）：02:38:33→02:38:48、06:23:04→06:23:35（22 s）、08:00:48→08:01:03、09:07:20→09:07:39（14:06Z 重启）、10:45:59→10:46:17（15:45Z）、14:04:32→14:04:48（19:04Z）。
- **其他写连接持有者**：`PurgeRemovedDevices` 的查找走写连接（14:06Z 用了 6.2 s）；`SaveWorkspaceTermSource` 是最频繁的长持有者（日志 208 次 1–6 s 的慢事务），每次重算先删光再逐条插入该来源的全部词条，设备重连后的摘要刷新会成批触发；`DeleteEndedResourceLeases` 本身约 2 千行 1–2.3 s，主要是提交（fsync、checkpoint）在过载主机上的开销。
- **不是**：孤儿清理与事件压缩读走读池、写是短批次，不持有写连接（它们与请求争 2 个核和读快照；事件压缩 41.7 s 是总耗时，其中慢事务只有 8 次约 1.2 s 的 `compactTurn`）。WAL 是次要因素：WAL 文件高水位 267 MB（`journal_size_limit=-1`），`wal_autocheckpoint=1000`、`synchronous=FULL` 使每次提交都 fsync；本补丁未改。

## 修复

### 补丁 A：CHAT-8（`apps/server/internal/httpapi`、`internal/sessions`）

原则：锁下只做认领 / 标记 / 写入，外部调用在锁外，结果在锁下结算（与 DEV-394 收件箱一致）。

1. **`handleWorkFire`**：锁下读会话、认领运行（`ClaimWorkRun`），并把释放函数通过 `sessions.WorkDispatch(ctx, release)` 交给 `Start` / `Send`。`CreateAndDispatch` 写入会话、`Send` 写入输入后立即释放，再做事件与派发；之后重新取锁记录运行结果，若运行已被完成反应结算（`EndedAt` 非空）则保留那条记录，不再覆盖为 running。会话写入仍在锁内，所以“停止 / 归档 / 另一次触发”与“认领 + 写入”之间的先后不变。写入之前的 stale 会话 reconcile 仍可能在锁内扇出，这时传给反应的 ctx 标记为“同一把锁下、不释放”，和原先行为相同，不会重入加锁。
2. **设备工作列表收尾**（全量列表与增量两条路径）：锁下只读子会话并记录观察，需要停止的子会话收集起来；释放锁后并行 `Cancel`，同一子会话已在被另一次轮询停止时跳过（`workChildStops`）；停下后在锁下重新读子会话并记录观察。
3. **`controlWork`、工作区服务控制**：期望状态写入在锁内，审计事件（观察者扇出）移到锁外。**归档**：锁只覆盖 `ArchiveChats` 事务。
4. **`digestDispatch` → 按 Server 的 `digestStarts` 预约**：小锁下检查并发与每小时上限（把其他运行正在启动的数量计入）并预约该摘要；读说明文件与派发都在锁外；同一摘要已被预约时直接跳过；启动返回（认领已写入）后取消预约。
5. **`repoMu`**：读取（`bundleTarget`、`Fetch`、`resolveBundleTools`、`VersionTools`、`WithDeclared`、`Describe`）全部移到锁外；锁内重新读仓库（`unchangedRepository`），若期间被别的操作改过（commit、暂停、模式、版本数、来源）就不应用本次读到的内容：检查静默放弃（别的操作的结果为准），手动导入 / 转 bundle 返回 409“仓库在读取时变了，请重试”。预览、列技能不再取锁（没有读-改-写）。连接器包：只在“查找或创建 bundle”时取锁（锁内再查一次），设备安装在锁外。回滚：工具解析在锁外，锁内按当前仓库应用；推出失败回滚不再在外层套锁。
6. **`dispatchLocks`**：失败结算（`SettleAgentSessionInput` / `FailAgentSession`）仍在会话派发锁内；释放锁之后才发 `Completed` 和 Issue 结算（`settleAdmissionRefusal` 拆成“结算 + tell”）。

### 补丁 B：CHAT-9（`apps/server/internal/sqlitestore`）

- 新增 `deleteInBatches`（`cleanup_batches.go`）：在读池找出要删的 rowid，每 500 行一次独立的短写并重新检查条件，等待写连接的请求可以插在两批之间；在事务内仍是一条语句；≥1 s 时记 `cleanup of <table>: N rows in Xs`。
- `DeleteResourceOperations`、`DeleteEndedResourceLeases`（租约、等待各自分批；两者不再同一事务，二者只是按同一截止时间删除过期行）、`pruneOrphanedRows` 改用它（去掉重复代码）。
- `PurgeRemovedDevices` 的查找改走读池（`PurgeRemovedDevice` 对每台设备仍会再查）。
- `SaveWorkspaceTermSource`：仍是一个事务、结果相同；先读已存词条，只删已不存在的、只 upsert 新增或变化的，每条语句 250 行。

### 补丁 C：CHAT-13（`apps/server/internal/sqlitestore/sqlitestore.go`）

由编排会话 `sess_1796492438672280674`（Agent，不是本人）于 2026-12-09 决定，依据是 SQLite 对 WAL 推荐的默认值；本人可以否决：写连接与读池的每个连接都在 DSN 里设 `synchronous=NORMAL`（WAL 下 SQLite 文档推荐值：提交不再等 WAL 的 fsync，只有检查点同步；不会损坏数据库，系统崩溃或断电最多丢最后几次提交）和 `journal_size_limit=64 MiB`。

检查点本来就在跑：只读解析 dev 的 `foundry.db-shm` 头（15:19Z）为 `mxFrame=528`（在用约 2 MB），而 `foundry.db-wal` 文件是 267 MB，即历史高水位从未截断。有了 `journal_size_limit`，下一次检查点重置 WAL 时文件截到 64 MiB 以内。

## 测试

### CHAT-8（`httpapi/lock_scope_test.go`）

每个测试把外部调用（或反应）卡住，检查锁在此期间空闲；同一份测试在基线 `a9cdf0f4`（只加测试）上逐个运行，全部失败：

| 测试                                                                                    | 场景                                                                                                                | 基线 `a9cdf0f4`                                                                   | 修复后 |
| --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- | ------ |
| `TestWorkFireReleasesWorkLockBeforeReactions`（两个子测试：继续本会话 / `new_session`） | 定时触发的输入被第一个观察者看到时 `workMu` 空闲；触发 202、运行 running 并在完成后结算                             | FAIL：`the fire held workMu while the input's reactions ran`（两个子测试）        | PASS   |
| `TestDeviceWorkListStopsChildrenOutsideWorkLock`                                        | 设备轮询停止子会话，设备收到 `cancel_session` 后暂不回答，此时 `workMu` 空闲；回答后子会话 canceled、观察为 stopped | FAIL：`the device poll held workMu while the child's device was asked to stop it` | PASS   |
| `TestDigestSummaryStartDoesNotHoldOtherRuns`                                            | 摘要启动时设备读说明文件被挂住，另一次 `runDigestSummaries` 3 s 内返回；放行后只启动一次                            | FAIL：`another run of the summaries waited for the device read …`                 | PASS   |
| `TestSkillRepositoryCheckReadsOutsideRepoLock`                                          | 检查拉取新版本时被挂住：`repoMu` 空闲、回滚 5 s 内完成；放行后检查不覆盖回滚（仍暂停在 v1.0.0）                     | FAIL：`the check held repoMu while it read the repository`                        | PASS   |
| `TestDispatchFailureTellsObserversWithoutDispatchLock`                                  | 只读事项会话派发到旧 Worker 失败，`Completed` 观察者里能拿到该会话的派发锁                                          | FAIL：`the session's observers ran under its dispatch lock`                       | PASS   |

测试辅助：`digestDaemon.holdReads()`（挂住设备读文件）。

CanWendeMac-mini（`scripts/remote-check.sh`）：`go vet ./internal/httpapi ./internal/sessions`；`go test -race ./internal/sessions/`；`go test -race ./internal/httpapi -run "Lock|SessionWork|Work|Skill|Bundle|Repositor|Rollout|Digest|ConnectorPackage|Package|Archive|Dispatch|ItemConversation|ModelAdmission|ModelSwitch|Tunnel|Service|Inbox|ChildReport|ChatQueue|Timer|Schedule|Upkeep|Assistant"`：全部通过（httpapi 890 s），唯一失败 `TestSessionWorkResidentSupervisorActuallyWakesAnIdleSession` 是远端未构建 Worker `dist`；构建 Worker 后它与两个 `workMu` 测试在 `-race` 下通过（该测试经真实 Worker supervisor 走 `work-fire`）。

### CHAT-9（`sqlitestore/cleanup_batches_test.go`）

| 测试                                              | 场景                               | 基线 `a9cdf0f4`（只加测试）                                           | 修复后 |
| ------------------------------------------------- | ---------------------------------- | --------------------------------------------------------------------- | ------ |
| `TestResourceCleanupLetsWritesInBetweenBatches`   | 等在清理后面的一次写能插在两批之间 | FAIL：`saw 0 of 10007 old rows left: it waited for the whole cleanup` | PASS   |
| `TestPurgeRemovedDevicesDoesNotWaitForTheWriter`  | 写连接被占住时查找 1 s 内返回      | FAIL：`waited 2.0s … context deadline exceeded`                       | PASS   |
| `TestWorkspaceTermRecountWritesOnlyTheDifference` | 重算不重写未变化的词条             | FAIL：`unchanged term term-0500 was rewritten (rowid 726 -> 864)`     | PASS   |
| `TestDeleteEndedResourceLeasesKeepsLiveOnes`      | 正确性：过期的删、活跃的留         | PASS                                                                  | PASS   |

CanWendeMac-mini：`go vet ./internal/sqlitestore ./internal/resources`；两个计时测试 `-race -count=10`；`go test -race ./internal/sqlitestore ./internal/resources` 全量通过。

### 启动窗口基线（发布前，pm2 日志，只记 ≥1 s 的请求）

| 重启                            | `POST /api/mcp` ≥1 s                                      | 全部路由 ≥1 s                  | `context deadline exceeded` |
| ------------------------------- | --------------------------------------------------------- | ------------------------------ | --------------------------- |
| 14:06Z（Server `608554e71afd`） | 149 次，p50 1.99 s，p99 24.35 s，最大 34.80 s，≥5 s 38 次 | 700 次，p99 30.0 s             | 245                         |
| 15:45Z（Server `87d296b28c97`） | 60 次，p50 1.91 s，最大 41.27 s，≥5 s 12 次               | 750 次，最大 52.2 s            | 258                         |
| 19:04Z（Server `cfb88a65dc1e`） | 0                                                         | 91 次，p50 3.03 s，最大 26.5 s | 1                           |

19:04Z 那次已经没有慢 MCP 调用（孤儿清理按日跳过，DEV-395 补丁 5–8 已上线），剩下的停顿就是 14:04:31–48 资源清理造成的那一批。

### CHAT-13（`sqlitestore/durability_pragmas_test.go`）

`TestDurabilityPragmasApplyToEveryConnection`：写连接、写连接丢失后重开的连接、读池 4 个连接各自是 `wal` / `synchronous=1` / `journal_size_limit=67108864`。基线 `d4e6f714`：FAIL `writer: journal_mode=wal synchronous=2 journal_size_limit=-1`；修复后 PASS（CanWendeMac-mini，`go test -race ./internal/sqlitestore` 全量）。

## 部署与线上核验

2026-12-08 由部署协调会话 `sess_1796699376756858932` 发布：dev Server `f58bb29f881d`（PR #380，补丁 A + B + C，同批带 DEV-397），22:32:28Z 重启，healthz 200。以下均只读 pm2 日志和文件大小（日志只记 ≥1 s 的请求）。

### 启动后 10 分钟（22:32:28–22:42:28Z）

|                             | 14:06Z（`608554e71afd`） | 15:45Z（`87d296b28c97`） | 19:04Z（`cfb88a65dc1e`） | 22:32Z（`f58bb29f881d`，本次）                           |
| --------------------------- | ------------------------ | ------------------------ | ------------------------ | -------------------------------------------------------- |
| `POST /api/mcp` ≥1 s        | 149，p99 24.4 s          | 60，最大 41.3 s          | 0                        | 28，p50 6.3 s，最大 31.3 s（其中 27 次是设备操作，见下） |
| 全部路由 ≥1 s               | 700，p99 30.0 s          | 750，最大 52.2 s         | 91，最大 26.5 s          | 99，最大 31.3 s                                          |
| `context deadline exceeded` | 245                      | 258                      | 1                        | 1（Skill 预热）                                          |
| 慢数据库事务                | —                        | —                        | —                        | 0                                                        |
| 资源清理后的心跳批次        | 有（10–22 s 同秒结束）   | 有                       | 有（14:04:31–48）        | 无                                                       |

- 慢 MCP 调用按工具（补丁 7 的记录）：`operate_resource get_file` 18 次（runner 产物传输，其中两次跨过重启）、`operate_resource run` 9 次、`send_message` 7.1 s / 1.1 s、`create_session` 3.1 s / 1.3 s。设备操作的耗时是设备端的工作时间，不是 Server 排队；排除后 Server 自身的慢 MCP 调用是 4 次、最长 7.1 s。
- 其余慢请求是设备重连潮中的 `foundry-data`（21 次，最长 17.9 s）、`chats/running`（23 次）、`session-work`（15 次）；≥5 s 的请求只有两处各 3 个同秒结束（22:32:39Z、22:32:47Z，重连）。主机 load1 约 5.5（2 核）。
- 启动后第一次资源清理 22:32:51Z：`cleanup of resource_operations: 0 rows in 8.977s`，在读池上，之后没有心跳批次。

### 第一次整点清理（23:32:45Z）

发布前每次整点清理（14:54、15:54、16:54 EST）之后都有 13–20 s、同秒结束的心跳批次。本次：`cleanup of resource_operations: 0 rows in 2.467s`（读池），23:32–23:35Z 没有任何 ≥1 s 的请求、没有 `context deadline exceeded`、没有慢事务；load1 0.5。

### WAL 与提交（CHAT-13）

- WAL 文件：267 MB（`267495152`）→ 重启后一分钟内 64 MiB（`67108864`），之后一直保持。
- 提交耗时没有直接读数（不能向本人数据写入测量）。替代证据：重启后到 23:36Z 慢事务 0 次（重启前 158 分钟 4 次：3 次 `SaveWorkspaceTermSource`、1 次 `DeleteEndedResourceLeases`），无心跳停顿。

### 剩余：清理在读池上全表扫

清理不再占写连接，但找过期行仍要读完 23.5 万行（只读 EXPLAIN：`SCAN resource_operations USING COVERING INDEX idx_resource_operations_resource`；负载高时 9 s，低时 2.5 s）。补丁 D（`/tmp/dev399-sweep-index.patch`）加 `idx_resource_operations_started (started_at)` 和查询计划守卫 `TestResourceOperationSweepUsesStartIndex`（去掉索引时失败为上面的 SCAN；`go test -race ./internal/sqlitestore` 全量通过），排入下一班发布；首次启动在迁移中建索引，发布后测建索引耗时与清理耗时。

### 补丁 D 发布：清理索引（Server `d17233ebb4f2`，2026-12-08 23:47:29Z）

- 线上查询计划（只读连接）：`SEARCH resource_operations USING COVERING INDEX idx_resource_operations_started (started_at<?)`。
- 清理耗时：启动后第一次与 00:47Z 整点清理都没有 `cleanup of resource_operations` 记录（该记录只在 ≥1 s 时写），此前 8.98 s（高负载）/ 2.47 s（低负载）。00:46–00:50Z 只有 1 个 ≥1 s 请求（1.1 s），无心跳批次、无慢事务、无 `context deadline exceeded`。
- 稳态一小时（23:50–00:50Z）：≥1 s 请求 58 个，p50 1.8 s、最大 7.7 s；其中 `foundry-data` 22、设备 `operate_resource` 17、设备 `session-work` 15。WAL 保持 64 MiB。
- **一次性代价：建索引在平滑接管期间占写锁。** 迁移 `setupResourceLeases` 用 15.07 s（23.5 万行建索引），新进程在 16.36 s 后才开始服务；这期间旧进程仍在服务，它的写等写锁：1 次 `database is locked (SQLITE_BUSY)`（person notices），23:47:28–39Z 约 50 个慢请求同时结束（含随后的设备重连潮）。只在首次启动发生；迁移中的长步骤与平滑接管的冲突记入 Roadmap CHAT-16。

## 第二轮：CHAT-14 / CHAT-15 / CHAT-16 与 CHAT-9 余项（2026-12-09）

编排会话 `sess_1796492438672280674` 指派；每项单独补丁，经部署协调会话 `sess_1796699376756858932` 发布到 dev。

### CHAT-16：迁移长步骤与平滑接管

- 问题：新进程迁移时旧进程仍在服务；补丁 D 在 `setupResourceLeases` 里给 23.5 万行建索引用了 15.07 s，旧进程 1 次 `SQLITE_BUSY`、约 50 个请求同秒结束。
- 修复（v1 → v2 → v3）：新增“延后迁移”（`sqlitestore/deferred_migrations.go`）：大表上的非唯一索引与可分批的回填不在 `migrate()` 里跑，而在被替换的进程退出之后、写连接安静时跑（连续 30 s 每 200 ms 采样写连接都空闲且无新的等待者，最长 30 分钟）。已存在的索引不算待办，普通重启不等待也不记日志。每步记 `deferred migration X held the writer for Y`。v3 修正 v2 的问题：`run` 不经 ctx 取消而结束时，等待安静的协程会让关闭最多卡 30 分钟。
- 限制（写入代码注释）：延后的建索引仍在整个构建期间独占写连接，本进程的写排队等待（不失败，但带截止时间的请求会超时）；SQLite 不能增量建索引。以后的大回填必须写成分批步骤，不能是一条语句。
- 测试：`TestOpenLeavesLargeTableIndexesToTheServer`（基线失败：打开存储时建了索引）；`TestOldServerWritesThroughTheNewServersMigration`（旧进程持续写，新进程带 6 s 延后步骤打开存储，旧写全部成功；对照组同一步骤直接跑时旧写失败）；`TestServerWritesQueueBehindADeferredStep`（本进程的写排队后成功，最长等待不超过步骤时长）；`TestDeferredMigrationsWaitForAQuietWriter`；`TestBuiltDeferredIndexesAreNotPending`。
- dev：v1 `2312e6cd8673`（01:09Z）、v2 `3efa865aab33`（01:29Z）发布后就绪 1.2–2.2 s，无 `slow migration step`、无 `SQLITE_BUSY`，无待办延后步骤。

### CHAT-15：`workMu` 下的观察者扇出

- 问题：定时触发在写入输入 / 会话之前 reconcile stale 会话，失败会话的 `Completed` 在 `workMu` 内告诉观察者。
- 修复：`sessions.WorkDispatch(ctx, unlock)` 返回 `(ctx, release)`；持锁期间 `Events.Changed` / `Recorded` 把要告诉的排队，`release` 解锁一次后再告诉；代持锁的嵌套工作（`underWork`）既不取锁也不释放。
- 测试：`TestWorkFireTellsReconciledSessionsAfterTheWorkLock`（基线失败：`the stale session's failure was told while the fire held workMu`）；带真实 Worker supervisor 的 `TestSessionWorkResidentSupervisorActuallyWakesAnIdleSession` 在构建 Worker 后 `-race` 通过。

### CHAT-14：移除设备的清理慢

- 调查：对清理计划的每条语句做 EXPLAIN（测试 `TestDevicePurgeReadsThroughIndexes` 列出全部全表扫）。最大的是 `resource_operations` 的两次全表扫（按 `source_id` 与 `session_id`；dev 23.5 万行），外加 20 张随会话增长的表。
- 修复：33 个非唯一索引，作为 CHAT-16 的延后迁移；只有大小随配置而非使用增长、或键是表达式的表不建索引（测试里逐个列出理由）。`TestDeferredIndexesAreBuiltAsDeclared` 发现并修正了一个与已有索引重名的情况。
- 测试：计划守卫基线失败（22 张表全表扫），修复后通过；全部移除设备相关测试与 sqlitestore 全量 `-race` 通过。

### 46 s 事件（2026-12-09 03:25:49Z，dev Server `aa2521ed7523`）

- 组合发布（CHAT-14/15/16 v3/连接池等待日志）后，33 个延后索引在等待 29 分 47 秒后找到 30 s 安静窗口开始构建：`idx_resource_operations_source` 占写连接 46.46 s，`idx_resource_operations_session` 1.02 s，其余 ≤1.12 s。期间 115 个慢请求成批结束（最多 16 个同秒，若干 30 s），2 次 `context deadline exceeded`，healthz 一直 200。编排会话当晚接受（索引已在 dev 上建好）。
- 原因（只读核实）：`source_id` 平均 40 字节、只有 8 个取值，不宽也不是高基数；两次构建的差别是第一次要把 126 MB 的 `resource_operations` 表冷读一遍（主机 swap 约 6 GB），第二次表页已在缓存里。清理移除设备时按 `source_id` 删行，需要这个索引。
- 后续两个补丁（已交部署协调会话）：
  - **审计保留期**：表大的根因不是清理失效。审计按文档保留 30 天，dev 最早一行是 29.9 天前，所以还没有可删的行。23.7 万行里 23.4 万是 compute 操作（run 11.4 万、get_file 10.3 万（每个传输分片一行）、put_files 1.3 万、cleanup 3 千），12-08 一天就有 2.1 万行。现 compute 操作审计保留 7 天，其余（屏幕操作）仍 30 天；`docs/resources.md` 同步修改。测试 `TestComputeAuditIsKeptAWeekAndTheRestAMonth`。发布后测行数。
  - **大表延后步骤不再强制**：每个待办索引先按表行数估算并记日志；≥5 万行的步骤不受 30 分钟上限强制，等写连接连续安静 5 分钟，等多久都行；小步骤不变。用实测的安静而不是固定时段（如北京 01:00–06:00），因为自托管服务器的忙闲取决于谁在用。测试 `TestLargeDeferredStepsWaitForALongQuietWriter`。

### CHAT-9 余项：读池拥堵（证据）

- 先猜 `GET /api/daemon/chats/running`：它自己的查询在 dev 只读测得约 0.1 s，改成只查 id 也不更快，放弃。
- 连接池等待日志（每 10 s，等待合计 ≥1 s 时记一行）在 `aa2521ed7523` 启动后头 40 s 显示：读池每 10 s 新增 3 千–6 千个等待者，一个窗口内合计等待 4 分 28 s，4 个连接全占；写连接 545–711 个等待者。稳态下也会反复出现（如 03:06Z 2.5 千个读等待者）。慢请求本身解释不了几千次读，说明有代码路径在发大量小读。
- 下一步：带采样（1/16，只在拥堵窗口）的调用方归因补丁 `pool-attribution-v2` 已交部署协调会话；发布后按日志里的“读池被谁占用”定位具体路径再改。

### 其他

- `TestAssistantOperationDispatchBudget/slow` 负载下偶发失败（31 s 准备期间助理自己的另一次运行先到设备）：测试改为等该操作输入的那次运行（补丁 `flakefix`，编排会话已批准）。

### 第三班发布：审计保留期、大表延后、采样归因（dev Server `255ccad89ef1`，2026-12-09 04:00:02Z）

- **审计保留期（CHAT-17）**：发布前 `resource_operations` 237,543 行。重启后第一次清理 `cleanup of resource_operations: 186413 rows in 1m17.813s, in writes of at most 500`，剩 51,130 行（最早 2026-11-10，即 30 天内的非 compute 操作与 7 天内的 compute 操作：run 27,185、get_file 16,520、put_files 4,235、cleanup 948）。每批写入的持有时间由部署协调会话监看。
- **启动窗口**：重启后 3 分钟 264 个 ≥1 s 请求（p50 2.76 s、p99 25.0 s、最大 30.9 s），1 次 `context deadline exceeded`；其间清理在跑 78 s。
- **采样归因（1/16，只在拥堵窗口）**：连接池等待日志首次给出占用者：
  - 写连接：`(*Store).PersonalAgentCreatedWorkspace <- httpapi.(*Server).defaultWorkspacesFirst` 每 10 s 采样 19–52 次（约 300–800 次调用），是只读查询却走写连接，且按“工作区 × 助理”逐个查；其次 `ClaimIssueExecution <- claimAndSend`（采样 5–27 次）。
  - 读池：`(*Store).GetProfile <- usagestats.(*Recorder).applyCost` 每 10 s 采样最多 428 次（约 6,800 次调用）；`GetAgentSessionSummary <- (*Server).sessionWorkList` 采样 50–198 次；`GetSkillRepository <- deviceSkillRefs`、`HasSecret <- overlayServerCredential` 次之。
  - 结论：读池拥堵来自逐项查询（N+1），不是单条慢查询；按以上顺序逐个修（补丁另交）。

### 第四班发布：三处 N+1 与清理节流（dev Server `6729d93cb0a4`，2026-12-09 04:38:40Z）

包含 `nplus1-workspaces`（`defaultWorkspacesFirst` 每个助理一次读池查询）、`nplus1-usagestats`（重算 / 回填每次运行每个 profile 读一次）、`nplus1-worklist`（工作列表每个会话读一次）、`sweep-pacing`（清理日志记最慢一批与让出时间；有人等写连接时每批后暂停；≥5 万行的清理等写连接安静 5 分钟）。各自的计数测试在基线上失败：`read the profile 5 times for 5 repriced turns`、`read the conversation 6 times for its 6 work items`、`asked 5 times for 1 assistants and 6 workspaces`、`0 of 300 rows left while the writer was busy`。

重启后 10 分钟的采样归因（各窗口前 5 名的 1/16 采样次数之和），与上一班 `255ccad89ef1`（04:00Z）对比：

|        | 上一班前列                                                                                                                                                          | 本班前列                                                                                                                                                                                                                      |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 写连接 | `PersonalAgentCreatedWorkspace ← defaultWorkspacesFirst` 354、`ClaimIssueExecution ← claimAndSend` 111                                                              | `ClaimIssueExecution ← claimAndSend` 46、`SavePersonalAgentRunControl ← ReconcileRunControl` 24、`DeviceRemoved ← RequireDeviceAvailable` 12                                                                                  |
| 读池   | `GetProfile ← applyCost` 844、`GetAgentSessionSummary ← sessionWorkList` 832、`GetSkillRepository ← deviceSkillRefs` 241、`HasSecret ← overlayServerCredential` 144 | `GetAgentSessionSummary ← personalAgentHelperView` 85、`HasSecret ← overlayServerCredential` 83、`GetAgentSessionSummary ← ReconcileRunControl` 57、`AssistantForWorkspace ← Conversation` 54、`ListIssues ← claimAndSend` 47 |

- 修掉的三处已不在前列。写连接等待在重启 50 s 后降到每 10 s 不足 1 s（上一班前两分钟每个窗口 1–2 分钟）；稳态下的连接池等待窗口只剩 1–3 s 量级。
- 读池在重启后约 60 s 内仍然打满（每 10 s 2.8 千–7.2 千个等待者），慢请求集中在头两分钟：10 分钟内 282 个 ≥1 s（上一班 290 个，其中 263 个在头两分钟、并与 78 s 清理重叠；本班清理没有在启动窗口运行），主要是重连潮里的 `chats/running`（54）、`composer-skills`（40）、`foundry-data`（32）。
- 下一批目标（按采样次数）：写连接 `ClaimIssueExecution ← claimAndSend`（补丁 `nplus1-issueclaim` 已就绪：先在读池判断有无可认领的 Issue，基线测试 `begin transaction: context deadline exceeded after 1.002s`）；读池 `personalAgentHelperView`、`overlayServerCredential`、`ReconcileRunControl`、`AssistantForWorkspace ← Conversation`、`ListIssues ← claimAndSend`。

### 第五班发布：认领一次读、凭据一次读、注册合并（dev Server `07ab5601cac8`（`dev399-stack17`），2026-12-09 06:40:18Z）

包含 `nplus1-issueclaim`（无可认领 Issue 时不进写连接）、`nplus1-credentials`（凭据标记一次读）、`claims-per-device`（每次认领：一次读工作区、一次读 Issue，无可认领时不尝试认领）、`reconnect-coalesce-v2`（每台设备的认领与排队发送合并：一阵注册最多跑两次；不设跨设备的共享名额，排队发送不等别的设备或等设备的工作）。v1 曾加跨设备 2 个名额，评审指出慢的设备往返会占着名额拖慢排队发送，v2 去掉。测试基线：`ClaimIssueExecution:8 GetWorkspace:8 ListIssues:8`（每次认领按工作区各读一次）、`looked up 10 credentials one by one`、`begin transaction: context deadline exceeded after 1.002s`。

重启后 10 分钟，对比 `6729d93cb0a4`（04:38Z）：

|                             | 04:38Z                            | 06:40Z                          |
| --------------------------- | --------------------------------- | ------------------------------- |
| 读池前 5 个窗口的合计等待   | 9m03s、7m08s、5m34s、4m19s、3m55s | 2m43s、2m08s、2m12s、2m12s、38s |
| 写连接前 5 个窗口的合计等待 | 2m22s、23s、21s、8s、8s           | 1m59s、22s、22s、6s、7s         |
| ≥1 s 请求 / p99 / 最大      | 282 / 30.1 s / 120 s              | 267 / 20.0 s / 20.6 s           |
| ≥5 s 请求                   | 82                                | 64                              |

- 认领相关的调用方（`claimAndSend` 的 `ClaimIssueExecution`、`ListIssues`）和 `overlayServerCredential` 已不在前列；写连接前列只剩正常写入（`RecordAgentSessionEvent`、`RegisterDaemonChanges`）。
- 读池拥堵减到约三分之一，但启动后约 70 s 内仍打满。新的前列：`HasSecret ← profileHasCredential`（72）、`AssistantForWorkspace ← Conversation`（54）、`GetWorkspace ← resolveHome`（32）、`GetAgentSessionSummary ← authorizeTarget`（27）、`AssistantForSession ← resolvePackage`（26）。慢请求仍集中在头两分钟（199 个在第一分钟），主要是 `foundry-data`、`chats/running`、`composer-skills`。

- 第一分钟排队发送的延迟：06:40:17–06:41:17Z 之间没有 `delivery_at` 落在窗口内的 `chat_queue_items`，即窗口内没有排队发送，没有可比的数字。

### 第六批：请求内的认证读与读池大小（s20–s23 发布）

`foundry-data` 在 06:40Z 重启后头两分钟有 42 次 ≥1 s 的构建，按阶段合计（同一行的阶段时间相加）：

| 阶段                                       |   合计 |   平均 | 次数 |
| ------------------------------------------ | -----: | -----: | ---: |
| `ListAgentSessionSummaries`（含逐行角色）  | 85.1 s | 3.27 s |   26 |
| `serverProfileProjections`                 | 53.5 s | 1.37 s |   39 |
| `ListWorkspaceSkillBindings`（含技能解析） | 34.7 s | 1.83 s |   19 |
| `ListChats`                                | 12.2 s | 0.87 s |   14 |

前两项都是逐行重复读：会话列表每行用 `assistant.Conversation` 读一次工作区的助手，服务端配置每个配置读一次凭据。`composer-skills` 的慢请求是重启后缓存为空时的目录构建（41 个工作区，1–4 s），不是反复失效。

本批补丁（每个都有在基线上失败的测试）：

- `nplus1-profilecreds`：服务端配置列表、会话账号一次读出全部 `agent-profile:` 凭据 id。基线 `looked up 8 credentials one by one for 8 profiles`。
- `read-memo`（v2，按编排会话评审改）：只读请求（GET/HEAD，不含长连接与 `/api/daemon/`）带一个请求内的读备忘，读池上的 `getJSON`、`listPayloads`、`HasSecret` 同一请求只读一次。写连接的任何使用（事务、事务外的单条写，如读时对账、助手准备）前后都清空备忘；只留答案与 `ErrNotFound`，取消、超时、忙等失败不留；同一请求的多个 goroutine 可并发使用（`-race` 测试）。v1 基线：`read after the request's own write = "Memo"`、取消后的读把 `context canceled` 回放给后续读。
- `memo-assistants`：助手行（`AssistantForWorkspace`、`AssistantForSession` 等）也进备忘，存原始列、每次各自解码，读者改不到彼此。基线 `second read in the request = "Renamed"; want the memo's "Home"`。
- `permission-lineage`、`authorize-target`、`running-chats` 不依赖读备忘，两种应用顺序都与测试树一致。
- `permission-lineage`：一次 `permission.Resolve` 里包、渠道、授权三处沿父链各读一遍，改为每个父会话只读一次。基线 `read parent child 3 times for one Resolve; want once`。
- `authorize-target`：设备连接上的会话消息逐条读会话核对设备，改为确认过的会话在 2 s 内不再读；外设备的会话每次都核对、每次都拒。代价：会话交给另一台设备后的 2 s 内，旧设备的消息仍可能被收下，与已在路上的消息相同。基线 `read the session 50 times for 50 events in a burst; want once`。
- `running-chats`：设备重连时问的 `chats/running` 原来读出整个工作区的聊天列表并逐条解码、查归档，改为在 SQLite 里按状态筛出 id（`RunningChatIDs`），与聊天列表的筛法逐条对照测试。

读池大小（CanWendeMac-mini 上的合成重连潮：40 个工作区、2000 个会话、32 个并发读写者，另有一个交互读者计时；非 sg-chaos）：

| 读池 | GOMAXPROCS=2 读/秒 | 交互 p99 | GOMAXPROCS=10 读/秒 | 交互 p99 |
| ---: | -----------------: | -------: | ------------------: | -------: |
|    2 |              4,002 |    38 ms |               3,957 |    39 ms |
|    4 |              4,667 |    40 ms |               6,300 |    27 ms |
|    6 |              4,934 |    32 ms |               5,539 |    63 ms |
|    8 |              4,923 |    34 ms |               6,721 |    36 ms |

两核时受 CPU 限制，读池从 4 加到 6/8 吞吐只多约 6%，交互延迟不变；十核时 4 的尾延迟最好。读池保持 4，办法是少读。限制：测试库在页缓存里，没有模拟 sg-chaos 冷启动时的磁盘读；Mac 单核比 sg-chaos 快。

### s20–s24：发布与启动窗口

每次重启后 10 分钟（部署协调会话测量，pm2 日志，只记 ≥1 s 的请求）：

| dev Server            | 时间（Z） | 含本项补丁                                                                              | ≥1 s（2 min / 10 min） | p99    | 读池打满      | 备注                                                            |
| --------------------- | --------- | --------------------------------------------------------------------------------------- | ---------------------- | ------ | ------------- | --------------------------------------------------------------- |
| `a9cffcdce3ca`（s20） | 08:40:25  | `permission-lineage`、`authorize-target`（2 s）、`running-chats`、`nplus1-profilecreds` | 538 / 845              | 31 s   | 约 6 min 断续 | 与 sg-chaos 负载 21 重叠（并行上传），不可比                    |
| `fe7995e7e590`（s22） | 09:41:13  | + `resend-unstarted` v3、`read-memo` v2、`memo-assistants` v2                           | 377 / 414              | 25.6 s | 约 65 s       | `authorizeTarget` 退出读池前列；无陈旧读，无 `unstarted resend` |
| `b46dbc4df236`（s23） | 10:48:44  | + `item-helpers`、`session-list-timer`（另含 DEV-406）                                  | 301 / 306              | 21.4 s | 约 50 s       | `personalAgentHelperView` 退出前列                              |
| `dbdc79442222`（s24） | 12:53:07  | + `projection-stats`（另含 DEV-409/411）                                                | 312 / 327              | 20.1 s | —             | 见下“重连潮的来源”                                              |

s24 时读池前列：`AssistantForWorkspace ← Conversation`（15–19）、`GetMessageChannelSession`（10–20）、`DeviceExtensionConnectors`（19）、`AssistantForSession ← permission`（12–17）、`GetWorkspace ← resolveHome`（8）。

- `authorize-target` v2（窗口 30 s）被编排会话退回：会话换设备后 30 s 内旧设备的事件仍可能落到新一轮的记录里。v3 在每次派发、新输入（`Created`/`Queued`）和结束（`Completed`）时主动清掉该会话在所有连接上的确认，测试 `TestDaemonTargetConfirmationEndsAtAHandoff`；编排会话已批准，检查中两处失败经核对是下面的测试竞争与包超时，尚未重新交付。
- `chats/running` 改成一条查询后 s20 窗口仍有 41–49 次慢：EXPLAIN 走 `idx_chats_workspace_activity`，耗时在每行约 274 KB 的 `payload_json`（见下“聊天记录拆表”），不是缺索引。

### 测试自身的数据竞争（CHAT-20）

s20 的 httpapi `-race` 分片 2 有 5 个测试失败、没有断言信息。在 s20 与发布前基线（stack17 + profilecreds）上逐个比对：同一个竞争——`message_channel_followup_test.go` 的假时钟 `now` 由测试写、由 `channels.(*Runner).pollOnce`（runner.go:319）读，与 s20 无关，未回滚。补丁 `test-race-followup` 把假时钟改为 `atomic.Int64` 后，同批 7 个测试（`TestAssistant*DispatchBudget`、`TestAssistantChannels*`、`TestMessageChannelReadEndpoints`、`TestFollowUpInTheSameThread…`、`TestAttachmentsHandFiles…`）在 `-race` 下 ×2 全过、0 个竞争。

### 重连潮的来源：projection-stats（s24）

`projection-stats` 每 10 s 记录 foundry-data 快照怎么答出、以及数据被哪些事件改动。s24 重启后：

| 时间（EST）      | 构建 | 命中缓存 | 数据改动 | 其中 `device_status_changed` |
| ---------------- | ---: | -------: | -------: | ---------------------------: |
| 07:53:29（17 s） |    7 |        0 |      135 |    106（另 `invalidate` 35） |
| 07:54:35         |   19 |        1 |       66 |                           40 |
| 07:55:42         |    — |        — |      143 |                          114 |
| 07:56:15         |    — |        — |      103 |                           96 |
| 07:57:12         |   22 |        1 |       24 |                           18 |
| 07:59:50         |    — |        — |        6 |                            0 |

原因（`httpapi/events_devices.go`）：一次设备状态变化按设备上的每个工作区各发一份 `device_status_changed`（byte-dev、Mac mini 各 11 个），每一份都抬高快照版本；1 s 的快照有效期内没有一个快照活得下来，每个标签页的读取都重建整份投影。补丁 `device-status-once`：该事件改为不动快照（`KeepsSnapshot`），发布方每次真实变化只 `Invalidate` 一次，各工作区的事件照发；测试 `TestDeviceStatusChangeOutdatesSnapshotsOnce`（3 个工作区的设备一次变化，基线 3 次、修复后 1 次）。随 s25 发布后 `device_status_changed` 不再出现在失效原因里：每窗口数据改动从 135 / 66 / 143 / 103 降到 70 / 38 / 13 / 24 / 8 / 8，剩下以无名的 `invalidate`（83、27、15…）与 `foundry_data_changed` 为主，s26 同样（前 14 s 82 次）。`invalidate` 都来自 `dataChanges.changed`（约 80 个调用点）；补丁 `invalidate-causes` 让统计按调用方记（`invalidate (*deviceEvents).reported` 等），已批准随 s28 发布，看清来源再修。

慢请求的组成也说明了这一点：s22 重启后 2 分钟 376 个慢请求中 287 个是 Web 路由，89 个是设备路由（只有 9 台设备、约 1.5 s 内全部重连）。

### Worker 发布也是重连潮

- 11:08Z 7 台设备同时更新 Worker：11:08–11:10 约 270 个慢请求（67 / 181 / 21 每分钟），`GET /api/foundry-data` 占 112，前后都安静——不需要 Server 重启，设备同时重连就会触发。
- Worker `1796817640`（`worker-host-retry` v2、`worker-stale-git-locks`、DEV-409 v2）逐台发布到 8 台设备：慢请求保持每分钟 1–11 个。部署协调会话此后逐台发布。

### 读池余项

- 请求内备忘不挂到 `POST /api/mcp`：MCP 有在请求上下文里轮询存储的循环（`preparedResource` 每 50 ms 读一次资源列表，最长 2 s），备忘会把第一次的答案一直重放。
- `assistant-cache`（编排会话批准，检查中）：助手行跨请求缓存。每个写 assistants 表的函数在写后（事务内则提交后）清空；读开始后若有写入就不留答案；60 s 有效期兜底；新进程接管（旧进程退出）后整体清空；负载下每 10 s 记命中率。源码扫描测试保证新的写入路径不会漏掉清空。sqlitestore 全量 `-race`（缓存对全部测试开启）通过；httpapi 全量 `-race` 待跑。

### 聊天记录拆表（s27 发布）

dev 上 `chats` 545 行、132 MB，最大的工作区平均每行 274 KB，其中 `$.transcript` 占 98.8%；列表、`chats/running`、摘要每次都要读完整行。拆表补丁：记录移到 `chat_transcripts`，`chats` 加 `status`、`transcript_messages`、`split_at` 列；`split_at = updated_at` 表示已拆，旧版本整行写回时照旧从整行读（平滑接管与回滚都正确）；删除聊天由触发器带走记录；迁移是延后的分批迁移（每次写不超过 50 ms）。在 dev 聊天表的副本上（只读取数）：

| 查询            |       之前 |       之后 |
| --------------- | ---------: | ---------: |
| 聊天列表        |   40–50 ms | 1.4–1.9 ms |
| `chats/running` |  81–103 ms |     0.2 ms |
| 摘要            | 120–205 ms | 2.3–2.8 ms |

行大小 139 MB → 2 MB，前后结果一致。sqlitestore 全量 `-race`、构建、模块审计已过；基线失败与 httpapi 子集检查待完成。

发布与回滚（s27，`7a0ac7706b0a`，2026-12-09 15:43:07Z，以停止 → 换二进制 → 启动的方式发布）：

- 延后迁移 `chat_transcripts_split` 在 16:13:33Z 运行：545 个聊天、65 次写、最慢一次写 167 ms、为他人暂停 2.43 s，整步 7.09 s；`chat_transcripts` 520 行；没有 “stays whole”；该窗口内 7 个慢请求，写连接在所在 10 s 窗口等待 2.53 s。它没有等到 30 s 的安静写连接，而是在 30 分钟上限时强制运行（CHAT-28）。
- 加了合回命令 `foundry-server db unsplit-chats [--force]`：把每个已拆的聊天按拆表前的编码写回整行、清掉拆表列、删掉对应的 `chat_transcripts` 行；分批（每次写 ≤50 ms 再加一个聊天、为他人让路），中断后可续、重复运行无事可做；服务在配置地址上应答时拒绝运行。在 dev 聊天表副本上 545 个聊天 4.8 s、70 次写、最慢 109 ms。
- **回滚到拆表之前**：先用当前二进制合回，再换二进制。
  1. `env -i HOME="$HOME" PATH="$PATH" pm2 stop foundry-server`
  2. `FOUNDRY_DB_PATH=/home/windeng/.foundry/server/foundry.db FOUNDRY_STATE_ROOT=/home/windeng/.foundry /home/windeng/.foundry/server/releases/dev023-candidate/foundry-server db unsplit-chats`（输出 `merged N chats back into their payloads in …; removed M stale transcripts`；出错就再跑一次，从中断处继续）
  3. 换回拆表前的二进制
  4. `env -i HOME="$HOME" PATH="$PATH" pm2 start foundry-server`，检查 healthz

  不要用 SIGHUP 平滑接管：交接时旧进程仍按拆表方式写聊天。dev 数据上合回约 5 s，停机约 10–20 s。

- Worker 补发（`chat-digest-resend`）：Worker 以前对本地记录里已上传过的聊天一律跳过（`packages/worker/src/daemon/chat-uploads.ts:184`），且每个进程只比对一次，Server 交接时 Worker 只重连不重启，丢失的记录不会补。现在每个连接比对一次：记录里内容未变、但 Server 的消息数不同的聊天，整份重发一次；缺少计数视为未知。基线两条新测试失败，修复后 15/15（含 `native-chat-sync`）。随下一个 Worker 版本逐台发布。

### 事项列表的 Needs you 卡片（CHAT-19）

s23 起事项列表有分阶段日志：本人账号上 `needsYouByItem` p50 1.1 s、最长 3.3 s，约占 60%。原因：读取时调 `reconcileItemWaits`（会写），再按卡片逐个查链接。补丁 `needsyou`：读路径（事项列表、事项详情、闲置扫描、`GET /api/pending-items`）不再对账；每次事项变化都触发对账（以前跳过没有自己归属的收件箱事项，正是读时对账补的缺口）；另有 5 分钟一次的后台补漏；卡片链接按页固定几次批量读。基线：一次读写 2 次、3 张卡 4 次读 / 10 张卡 10 次读、收件箱事项的卡片从不经事件打开；修复后各测试 ×3 通过。随 s25（`92b52153fbf3`，13:36:52Z）发布。e2e-alice（13:50Z，主机安静，各 10 次）：事项列表 p50 61 → 58 ms、详情 127 → 84 ms、`/api/pending-items` 272 → 177 ms（该账号数据很少）。本人账号：s23/s24 期间 48 条 ≥1 s 的事项列表（`needsYouByItem` p50 1.15 s、最长 6.78 s）；s25 重启潮结束后没有一条。CI 的 hermetic web e2e 原来直接往数据库插事项、靠读取时对账打开卡片；改为插入后由本人通过 API 编辑一次（真实的事项变化），再等卡片出现（7800ebfd）。

### 技能仓库的过期锁（CHAT-22）

macbook 上技能仓库检查一直失败：`.git/shallow.lock` 是 11-13 留下的（26 天），没有 git 进程在用；部署协调会话手动移除后恢复。补丁 `worker-stale-git-locks`：拉取前、以及遇到 “Unable to create '…lock': File exists” 时，删除超过 10 分钟（Worker 的每个 git 命令 5 分钟必被结束）且没有 git 进程在用（按进程目录，或 `-C`/`--git-dir`/`--work-tree` 参数；Linux 读 /proc，macOS 用 lsof 与 ps，其他平台不删）的锁，每删一个记一行。基线：`Unable to create '…/shallow.lock': File exists`；修复后 9/9 ×3。已随 Worker `1796817640` 发布。

### 事故：执行宿主确认丢失后消息卡在排队（2026-12-09，CHAT-18）

本人 07:18:44Z 发给 `sess_1796754067616501938`（cottoncpp）的消息一直显示“Waiting for cottoncpp to start this message”。编排会话起初怀疑注册合并 v2，查证不是：

- Server 日志：cottoncpp 07:12:15Z 因 ping 超时断开、约 07:12:34Z 重连，之后没有断开；07:18:44Z 的消息是普通 `run_session` 直接发出，不经过 hello 的排队发送。
- cottoncpp（负载约 50–68，4 核）`daemon.err.log`：07:19:44Z “Execution host acknowledgement timed out; outcome unknown”，07:20:06Z “acknowledgement lost; outcome unknown. Reconnect before retrying”。
- 根因：`packages/worker/src/daemon/handlers/sessions.ts` 的 `onRunSession` 对 `host.run(...)` 只 `catch` 记日志（`execution-host/client.ts` 的 `flushHeld` 同样）；Server 的 `dispatchQueuedAgentSessions` 不在同一连接上重发同一输入（`sessionDispatched`），所以输入一直排队到设备下次重连。

当场处理：执行宿主 `claims.json` 与会话 `inputs/` 都没有这条输入、也没有它的进程，重发不会重复；只重启 `foundry-worker.service`（执行宿主 `foundry-execution-*.service` 未动）。08:16:25Z 重连，08:16:26Z 会话进入运行，宿主只有一个声明、一个进程。

修复（两部分）：

- Server 补发（`resend-unstarted` v2，已批准）：活连接上发出 3 分钟仍排队、同一尝试、设备未认领的输入，经排队发送再发一次；每次记 `unstarted resend: device= session= input= age=`。测试：未到时不发、到时发一次、紧接着不再发，并断言日志行。Worker 与执行宿主按会话/输入去重（`execution-host/executions.ts` 的 `claims.claim`），重发是幂等的。
- Worker 重试（`worker-host-retry` v2，已随 Worker `1796817640` 发布）：确认丢失后刷新宿主快照，宿主已持有则停，否则按 2/5/15/30/60 s 退避重发，最长 10 分钟；任何一次得到明确拒绝立即报错；同一会话有了新的发送或取消就停止重发。测试覆盖：丢失后重发一次、宿主已持有不重发、丢失后被拒立即报错、退避中取消不再发。宿主测试套件 48/50，另两个在 main 上同样失败（CHAT-21）。

### s28–s30：重连潮余项（CHAT-28、CHAT-30）

- s28 的 projection-stats 首个 11 s：89 次数据变化，10 个快照全部重建、0 个命中；原因依次为 `invalidate device registration` 39、`invalidate (*rolloutRun).save` 24、`foundry_data_changed` 11、`invalidate (*deviceEvents).reported` 6。
- 重启后 2 分钟慢请求 s26 / s27 / s28 = 242 / 363 / 427（10 分钟 278 / 374 / 472）。按路由：`foundry-data` 31 / 58 / 83、`composer-skills` 34 / 52 / 66、`daemon/chats/digests` 0 / 56 / 45（s27 新出现）、`daemon/chats/running` 39 / 55 / 48；事项详情 12 / 9 / 15、事项列表 5 / 7 / 11。三次的数据变化量相近（68 / 106 / 89）。
- DEV-414 的 home 消息只在事项详情加一次按主键读，列表不读：事项路由的小幅上升随读池整体饱和，不是逐行读。
- `chats/digests` 是 DEV-399 自己的回归：Worker 的摘要比对（dacc3587）从每进程一次改成每连接一次，Server 重启时每个 Worker 在重连潮里为每个工作区取摘要。
- 修复：
  - 设备注册经 `eventstream.Throttle` 合并（前沿立即、1 s 窗口）：一阵注册只失效一次快照，每个设备与工作区的事件各发一次，带发出时的设备，不会盖掉更新的状态。
  - 技能包推送只在内容变化时保存和通告：设备重连触发的一轮多半原样重写（“rolling”、“offline”、末尾保存），现在什么都不写。推送进度在技能库页面显示，所以有变化时照常通告。
  - `composer-skills` 的目录按视图存进 `composer_catalog_copies`：重启后某视图首次构建完成前，存档的权限范围指纹与实时一致就作为 stale 返回并在后台重建（一次一个）；任何目录失效都删掉存档，删除落地前不读存档；平时过期照旧在请求中重建。
  - Worker 摘要比对推迟到连接后随机 1–4 分钟（之后的第一个 10 s 工作区轮次），每连接仍比对一次；没有上传记录时立即比对。新测试起初首轮同步 0 != 2：同一文件的测试共用一个 Claude 配置目录，而 Worker 把 `projects` 的列表复用 5 s（`listingReuseMs`），新测试拿到上一个测试的列表；测试改为先等过这 5 s。
- 证据（byte-dev，`-race`）：注册与推送补丁的新测试在 s28 基线上失败（一阵 5 次修订；无变化的一轮 4 次），修复后连跑 3 次通过；`composer-skills` 的重启测试在 main 上失败（`desc=miss`，应为 stale）；两补丁合在一起的 `./internal/httpapi` 全包两分片通过（1106 s、998 s）；摘要推迟：Worker 构建、模块边界审计通过，相关 26 项测试连跑 3 次通过。
- 部署：s29（`ec226addc45d`，calm-writer）17:43:22Z，pm2 配置设 `FOUNDRY_MAINTENANCE_HOURS="01:00-06:00 Asia/Shanghai"`（先备份），日志 “maintenance hours 01:00–06:00 Asia/Shanghai (FOUNDRY_MAINTENANCE_HOURS)”；只读核对 dev 库：34 个延后索引都在、545 个聊天无整行，所以没有待跑步骤。
- s30（`9d7a7731e449`，19:10:02Z，交接重启；main `d6d998b9` + DEV-412 v5 + 注册/推送合并 + composer 存档）：首个 26 s 数据变化 45 次（s28 为 89），`invalidate device registration` 16（s28 39），`(*rolloutRun).save` 消失（s28 24）；前 2 分钟慢请求 318（s28 329），`composer-skills` 51（66）、`foundry-data` 52（83），p99 25.5 s，无 panic；维护时段日志在交接后保留。`composer-skills` 首次启动 25 次 `cache=miss`、0 次 stale：存档只由装了此补丁的进程写入，s29 没有；19:20Z 只读查到 s30 已写入 4 份存档，下一次重启应出现 `cache=stale`。
- Worker 卡住（DEVTOOL-16）：对照探测在 main 上 cleanup 756 ms 后才应答（`_rmchildren` 扇出），修复后 Worker 测试 90 项通过；随 #398 合入。

## 验收步骤（本人）

1. 在一个子会话运行时于工作面板停止它，同时打开其他会话的工作面板、发消息：其他操作不等这次停止。
2. 设一个每分钟触发的定时任务，触发时归档 / 停止另一个会话的工作：各自秒级返回。
3. 技能库“检查更新”一个较大的仓库时，同时对另一个仓库做回滚或导入：不等前者拉取完成。
4. 重启 dev Server 后 10 分钟内正常使用：不出现成批同时结束的 10 s 以上请求。
5. 下一次 dev Server 重启后：首批 `composer-skills` 日志先 `cache=stale` 后 `hit`；projection-stats 首行里 `invalidate device registration` 远低于 39、没有 `(*rolloutRun).save`；摘要推迟的 Worker 发布后，前 2 分钟没有 `daemon/chats/digests` 慢请求。

## 时间线

- 2026-12-08：CHAT-8、CHAT-9 补丁完成，CanWendeMac-mini 目标测试通过，基线逐个失败；补丁分别交给部署协调会话。
- 2026-12-09：编排会话（Agent，不是本人）决定 CHAT-13，本人可以否决（`synchronous=NORMAL` + 64 MiB `journal_size_limit`），补丁 C 完成并交部署协调会话；CHAT-14、CHAT-15 记入 Roadmap。
- 2026-12-08 22:32Z：dev Server `f58bb29f881d` 发布（PR #380 合入 main `07562474`）；启动窗口与 23:32Z 整点清理测量见上；补丁 D（清理索引）交部署协调会话排入下一班。
- 2026-12-08 23:47Z：补丁 D（清理索引）发布 dev Server `d17233ebb4f2`（PR #387）；整点清理降到 1 s 以下；首次启动建索引 15 s，记入 CHAT-16。
- 2026-12-09 01:09–02:56Z：CHAT-16 v1、v2 先后上 dev；02:56Z 组合版 `aa2521ed7523`（sweep 索引、CHAT-16 v2+v3、CHAT-15、CHAT-14、连接池等待日志）。
- 2026-12-09 03:25Z：延后索引构建，`idx_resource_operations_source` 占写连接 46.46 s（见上）；审计保留期与大表延后两个补丁交部署协调会话。
- 2026-12-09 04:00Z：dev Server `255ccad89ef1`（审计保留期、大表延后、采样归因、测试修正）；清理删除 186,413 行，余 51,130 行；归因定位读池与写连接的 N+1 来源。
- 2026-12-09 04:38Z：dev Server `6729d93cb0a4`（三处 N+1、清理节流）；修掉的调用方退出前列，写连接等待在 50 s 后接近 0；读池启动 60 s 内仍打满，下一批目标见上。
- 2026-12-09 06:40Z：dev Server `07ab5601cac8`（认领一次读、凭据一次读、注册合并 v2）；读池启动拥堵降到约三分之一，p99 30.1 s → 20.0 s。
- 2026-12-09 07:00–08:10Z：第六批（请求内读备忘、助手行备忘、权限父链一次读、设备消息核对、`chats/running` 筛选、配置凭据一次读）与读池大小评估，交部署协调会话。
- 2026-12-09 08:16Z：cottoncpp 上卡住 1 小时的消息送达（只重启 Worker）；CHAT-18 的 Server 补发与 Worker 重试补丁。
- 2026-12-09 08:40Z：s20（`a9cffcdce3ca`）；窗口与 sg-chaos 负载 21 重叠。编排会话规定远端检查一次一个、发布前后冻结上传（DEV-407 脚本）。
- 2026-12-09 09:41Z：s22（`fe7995e7e590`）：读备忘 v2、助手行备忘、补发 v3。
- 2026-12-09 10:30–10:50Z：s20 `-race` 分片失败排查：测试假时钟竞争，发布前基线同样出现，未回滚（CHAT-20）。
- 2026-12-09 10:48Z：s23（`b46dbc4df236`）：事项帮手批量读、会话列表与事项列表的分阶段日志。
- 2026-12-09 11:08Z：Worker 同时更新 7 台设备，约 270 个慢请求；之后 Worker `1796817640`（宿主重试 v2、过期锁）逐台发布，每分钟 1–11 个。
- 2026-12-09 12:53Z：s24（`dbdc79442222`）：projection-stats 找到 `device_status_changed` 按工作区重复失效快照；`device-status-once` 与 `needsyou` 补丁批准，随 s25 发布。
- 2026-12-09 13:36Z：s25（`92b52153fbf3`）：`device_status_changed` 退出失效原因；本人账号事项列表不再有 ≥1 s。13:58Z s26（`7b3fa44ff496`，另含 DEV-410 v3）：重启后 2 分钟 242 个慢请求，当天最低。
- 2026-12-09 14:00Z 合入：#387（33 个 DEV-399 提交与文档）。CI 两处修复：git-locks 改用 `platform/host` 的 `listCommandProcesses`（4c3f8302），web e2e 的事项等待改为真实变化后等待（7800ebfd）。
- 2026-12-09 15:43Z：s27（`7a0ac7706b0a`，main + DEV-410 + 拆表），16:13Z 拆表迁移完成（见上）。
- 2026-12-09 17:00:24Z：s28（`76d542d5acd4`，失效原因归因）：重启 2 分钟 427 个慢请求；按路由对比与修复见上。
- 2026-12-09 17:43:22Z：s29（`ec226addc45d`，calm-writer 与维护时段配置）。
- 2026-12-09 19:10:02Z：s30（`9d7a7731e449`）：注册失效 39 → 16，推送保存失效 24 → 0；#399 合入（main `177a92fa`），composer 存档待下一次重启验证。
- 2026-12-09 19:24Z：摘要推迟验证通过，随后 Worker `0.5.7-dev.808.g177a92fa` 发布到 8 台设备；助理行缓存（CHAT-29）按本批收口暂停。
- 2026-12-09 19:33:16Z：验证重启（同一 s30 二进制，交接）：`daemon/chats/digests` 慢请求 45 → 0；`composer-skills` 6 次 `cache=stale`（目录 0.4–0.96 s，原 10 s）、12 次未存档视图 miss；前 2 分钟慢请求 253（s30 318），`composer-skills` 43（51），`foundry-data` 60（52），无 panic。由部署协调会话（Agent）测量，待本人验收。

## 限制

- 延后建索引仍会在构建期间冻结写入；大表步骤只在写连接平静（按负载判定）或维护时段运行（CHAT-28，s29 起；dev 维护时段 01:00–06:00 Asia/Shanghai）。
- 重启后读池仍打满约 70 s（s30 前 2 分钟 318 个慢请求）：跨请求的助手读（CHAT-29，暂停）；许多慢请求的时间花在进入处理函数之前（鉴权与助手查找排队），见 CHAT-30。
- `/api/pending-items` 读取时仍对收件箱、连接器写入和账号卡片对账（CHAT-11 余项）。
- `authorize-target` v3 已批准，未重新交付。
- `dispatchLocks` 仍覆盖派发准备（凭据、连接器、技能解析），这是按会话的锁，只挡同一会话的并发派发。
- 手动导入 / 转 bundle 与并发检查相撞时返回 409，需要重试。
