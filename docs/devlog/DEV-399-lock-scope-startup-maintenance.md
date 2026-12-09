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

## 验收步骤（本人）

1. 在一个子会话运行时于工作面板停止它，同时打开其他会话的工作面板、发消息：其他操作不等这次停止。
2. 设一个每分钟触发的定时任务，触发时归档 / 停止另一个会话的工作：各自秒级返回。
3. 技能库“检查更新”一个较大的仓库时，同时对另一个仓库做回滚或导入：不等前者拉取完成。
4. 重启 dev Server 后 10 分钟内正常使用：不出现成批同时结束的 10 s 以上请求。

## 时间线

- 2026-12-08：CHAT-8、CHAT-9 补丁完成，CanWendeMac-mini 目标测试通过，基线逐个失败；补丁分别交给部署协调会话。
- 2026-12-09：编排会话（Agent，不是本人）决定 CHAT-13，本人可以否决（`synchronous=NORMAL` + 64 MiB `journal_size_limit`），补丁 C 完成并交部署协调会话；CHAT-14、CHAT-15 记入 Roadmap。
- 2026-12-08 22:32Z：dev Server `f58bb29f881d` 发布（PR #380 合入 main `07562474`）；启动窗口与 23:32Z 整点清理测量见上；补丁 D（清理索引）交部署协调会话排入下一班。
- 2026-12-08 23:47Z：补丁 D（清理索引）发布 dev Server `d17233ebb4f2`（PR #387）；整点清理降到 1 s 以下；首次启动建索引 15 s，记入 CHAT-16。

## 限制

- 移除设备时 `PurgeRemovedDevice` 单个事务 10–21 s（不在启动时），记入 Roadmap CHAT-14。
- 写入之前的 stale 会话 reconcile 仍可能在 `workMu` 内扇出，记入 Roadmap CHAT-15。
- 大表上的迁移步骤（如建索引）在平滑接管期间占写锁，旧进程的写会等待或 SQLITE_BUSY，记入 Roadmap CHAT-16。
- `dispatchLocks` 仍覆盖派发准备（凭据、连接器、技能解析），这是按会话的锁，只挡同一会话的并发派发。
- 手动导入 / 转 bundle 与并发检查相撞时返回 409，需要重试。
