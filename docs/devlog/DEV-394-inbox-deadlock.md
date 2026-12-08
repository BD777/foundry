# DEV-394 Server 收件箱自锁死与模型切换准入

## 问题

2026-12-08 dev Server（pid 2653349，06:22 EST 起）卡死：会话消息不再投递、子会话汇报不到、`POST /api/mcp` 等请求变慢或超时。07:22 EST 的平滑接管等了 37 分 39 秒旧进程才退出（exit 2，SIGQUIT 取栈）。

同时有两个子会话（DEV-375 切片 4 `sess_1796701626962064240`、DEV-380 `sess_1796717414025564091`）报 `Model admission refused (subscription_threshold, account); resets at 2026-12-14T07:28:41Z`，被怀疑是改到 Limen 后准入仍查了 Codex 账号。

## 调查

### 栈证据（`/tmp/old-server-dump.txt`，`~/.pm2/logs/foundry-server-error.log` 第 91495 行起）

持锁者 goroutine 39682，阻塞 63 分钟：

```
PumpInbox → placeInboxItems        (持有全局 inbox.mu)
  → startTurnWithInboxItems → Send → DispatchOrWait
  → FailUndelivered                (DEV-375：admission Refusal 立即失败)
  → Events.Changed(Completed)
  → childReportReactions.SessionChanged → reportChildTurn
  → SettleInboxItem → inbox.mu.Lock()   ← 自己等自己
```

goroutine 86172（设备上报 `session_completed` → 汇报 → `SettleInboxItem`）及其余 placement / settle 都排在同一把锁后面，各阻塞 46–63 分钟；graceful drain 的 `WaitGroup.Wait` 等它们 37 分钟。

### 根因

`sessions.Service.inbox.mu` 是全局互斥锁，`placeInboxItems` 在持锁期间：

- 调 `Send` → 设备 `Dispatch`（非 committed 路径用 `context.WithoutCancel`，没有截止时间）、`Steer`（最长 `ControlTimeout`）；
- 触发整条 `Events.Changed` 观察者扇出与 `inboxFailed` 回调。

观察者可以回到收件箱（`SettleInboxItem` 也拿同一把锁），所以 DEV-375 新增的“准入拒绝立即 `FailUndelivered`”让这条重入路径第一次在 placement 内同步发生，于是锁死。旧的“设备没收下”失败路径（`FailUndelivered(NotConnected)`）形状一样，只是触发更少。

即使不锁死，这把全局锁也让任何一个会话的慢派发把**所有**会话的消息投递和所有 `send_message`（MCP 同步调用 `SendInboxMessage`）串行排队，这就是本人指出的“一个请求也慢”的一部分来源。

### Bug 2：模型切换准入

时间线（日志为 EST，事件为 UTC）：

| UTC               | 事件                                                                                                                                                               |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 12:26:35          | 协调器发给 DEV-380 的普通消息（无 profileId，仍在 Codex）被 Codex 订阅阈值拒绝                                                                                     |
| 12:28:37          | 同上，切片 4 被拒                                                                                                                                                  |
| 12:36:37–47       | `send_message {profileId: limen_default, model: haiku}` 切换；两个会话 `Selected profile: Limen · default` 并正常运行（DEV-380 在 12:36:57 已在 Limen 上请求模型） |
| 13:00:44–13:01:11 | 12:26/12:28 那两次失败的告警与汇报才到达协调器（`turn_end` 投递，等协调器长回合结束）                                                                              |

结论：切换本身被正确准入；拒绝发生在切换**之前**、仍在 Codex 时，迟到的汇报让它看起来像切换后失败。代码路径核对：`sendMessageForMCP` 的切换走 `Service.Send`，`SendAgentSessionInput` 在同一事务里写入新的 agent/profile 并返回新记录，`DispatchOrWait` 与 `modelAdmissionQuery` 都用这份新记录构造 `Binding`。没有发现用旧绑定的路径，所以不改准入代码，只补回归测试锁住这个行为。

## 修复

1. **收件箱：全局锁换成按会话的 placement claim（`sessions/inbox.go`）。**
   - `claimSession` 只在一把小锁 `claimsMu` 下读写 map，持这把小锁时不调用任何外部代码。
   - 没有人会等 claim：placement 发现会话已被占用时，消息保持 held，并让持有者结束后唤醒 pump（`rerun`）；`SettleInboxItem` 发现被占用时把结算交给持有者，持有者在释放前执行（`releaseInboxClaim` 循环直到没有待结算项）。
   - 结果：派发、事件扇出、回调可以任意重入收件箱，不会死锁；不同会话的投递互不阻塞；同一会话的消息仍只由一个 placement 处理，不会重复投递；结算与同会话 placement 互斥的原语义不变。
   - `SendInboxMessage` 碰到正在投递的同一会话时，回执是 held（“Foundry holds it and delivers it as soon as the session can take it”），由 pump 随后投递。
2. **`CreateAndDispatch` 的 `workMu`（`sessions/lifecycle.go`）。** 审计发现 `defer s.work.Unlock()` 写在 `if` 内，使全局 `workMu` 覆盖整个函数：事件扇出 + 无截止时间的设备派发 + 失败时的 `FailUndelivered` 扇出，所有子会话创建都在它后面排队。改为只覆盖 barrier 检查与会话写入，写入后立即释放。
3. 其余审计结果（不是自锁死，但同样是全局锁跨外部调用）记入 Roadmap [CHAT-8](../roadmap.md#chats)：`handleWorkFire` 持 `workMu` 调 `Send`；设备工作列表收尾持 `workMu` 逐个 `Cancel`；`digestDispatch`、`repoMu`；`dispatchLocks` 持锁发 Completed（风险低）。审计范围：`internal/sessions`、`internal/httpapi` 全部 `sync.Mutex/RWMutex` 与键锁；未发现第二条自重入或锁序反转。

## 测试

- `httpapi/inbox_deadlock_test.go` `TestInboxDeliveryRefusedByAdmissionDoesNotDeadlockChildReport`：真实 Server + 测试设备 websocket；运行中的父会话占满账号唯一并发槽，父会话给空闲子会话发消息 → placement 启动子回合 → 准入拒绝 → 子会话失败 → 汇报因父消息被判 superseded → `SettleInboxItem`。断言 10 s 内返回、发送方收到拒绝、子会话以 concurrency 失败、父收件箱中的汇报被结算为 superseded、`PumpInbox` 之后还能跑完。
  - 旧代码（基线 `b708265c` + 该测试）：`FAIL ... inbox delivery deadlocked`（10.15 s 超时）。
  - 新代码：0.41 s 通过。
- `httpapi/model_switch_admission_test.go` `TestModelSwitchAdmissionChecksTheRequestedAccount`：同一设备两个账号，`full` 设 `MaxConcurrency: 1` 且被占满，会话在 `full` 上空闲；切到 `free` 被准入并以 `free` 派发到设备；再切回 `full` 被拒，拒绝为 `concurrency/account`，会话以该拒绝失败且绑定为 `full`。用并发上限代替订阅窗口作为“超额账号”：两者都是按 `Binding.Domain()` 计算的准入事实，验证的是“查的是哪个账号”。
- CanWendeMac-mini：`go vet ./internal/sessions ./internal/httpapi`；`go test -race ./internal/sessions/ ./internal/modeladmission/`；`go test -race ./internal/httpapi -run "Inbox|ChildReport|ModelAdmission|ModelSwitch|ChatQueue|SessionMessage|SendReceipt|Steer|DeviceWait|Question|ItemSignal|IdleSignal|SessionAlert|SessionWork|Lineage|Delegat|Orchestr"`。唯一失败 `TestSessionWorkResidentSupervisorActuallyWakesAnIdleSession` 因远端未构建 Worker `dist`（环境前置，与本改动无关）。

## 部署与线上核验

2026-12-08 由部署协调会话 `sess_1796699376756858932` 发布：dev Server `608554e71afd`，14:06:35Z 启动（同批 Web `2d7526311a7e7a0c`，并带 DEV-381 / DEV-375 / DEV-393 的修复）。旧 pid 2822540 10 s 内退出（上次是 37 分 39 秒），healthz 200。

线上核验（e2e-alice，测试设备 VM-4-8-debian `dev_a870ddf7…`，工作区 `dev367-timing-test`，两个名为「DEV394 测试」的会话，验后已归档；临时给 `limen_default` 设了 `maxConcurrency: 1`，验后恢复为 `{}`）：

| 步骤                                                       | 结果                                                                                                             |
| ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| 两个会话在 `codex_local` 上各跑一回合                      | 均 completed（OK）                                                                                               |
| A：会话 1 用 `profileId: limen_default, model: haiku` 切换 | 200，4.2 s，在 Limen haiku 上运行并完成                                                                          |
| B：会话 2 切到 `limen_default`（唯一并发槽被会话 1 占着）  | 429 `Model admission refused (concurrency, account)`：拒绝来自新账号 Limen，不是旧的 Codex                       |
| C：连续 3 条普通消息发给已被拒的会话 2                     | 429，4.3 s / 2.0 s / 1.8 s，全部及时返回，无挂起                                                                 |
| D：会话 2 切回 `codex_local`                               | 429 `subscription_threshold`（resets 2026-12-14T07:28:41Z）：本机 Codex 订阅额度确实超阈值，拒绝来自切换后的账号 |

日志与负载观察（14:08:23–14:13:31Z，每 10 s 采样 `/proc/loadavg` 与 swap）：

- 主机（sg-chaos，2 核）load1 12–17.2，swap 已用 6.7–7.1 GiB / 15.5 GiB，可用内存最低 1.57 GiB。主机严重过载，所有请求的延迟都受影响。
- `POST /api/mcp` > 5 s：启动维护期间（`prune orphaned rows` 用时 1 分 32 秒，到 14:08:46 结束；`session event compaction` 41.7 s）有 13 条，最长 22.1 s，同一秒成批结束，同时伴随大量 `get user: context deadline exceeded`。维护结束后 51 条慢请求里 6 条 > 5 s：14:09:00 一批 5 条（10.6–13.8 s，同一秒结束），14:11:02 一条 5.1 s。之后到窗口结束没有超过 3.2 s 的。
- 成批同时结束说明请求在等同一个共享资源（数据库写连接或维护事务），不是收件箱锁：本补丁之后收件箱已没有可等待的锁。窗口内收件箱照常投递（8 条 `session message moved`）。已另立 Roadmap [CHAT-9](../roadmap.md#chats)：启动维护与请求争用。
- goroutine 快照：dev Server 没有暴露 pprof，唯一取栈方式 SIGQUIT 会杀掉进程，所以没有采快照。替代证据：`inbox.mu` 已从代码中删除，新的 claim 不会被等待；上面的拒绝路径和普通发送都在 1.8–6.3 s 内返回。

## 验收步骤（本人）

1. 让一个子会话因准入被拒（如账号额度满）时，父会话继续发消息：消息立即得到回执，父会话随后收到失败汇报，Server 不卡顿。
2. 用 `send_message {profileId, model}` 把空闲会话切到另一个可用账号：新回合在新账号上开始，不出现旧账号的额度拒绝。
3. 期望：dev 日志里不再出现长时间阻塞的 `POST /api/mcp`；Server 重启接管在秒级完成。

## 限制

- CHAT-8 中的其余全局锁尚未收窄。
- `SendInboxMessage` 与同会话的 placement 并发时，回执从“已投递”变成“held，随后投递”，最多等一个 pump 周期（被唤醒时立即）。
