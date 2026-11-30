# DEV-334 已经触发过的 /loop 唤醒仍显示在“定时器”里（一个会话显示 7 个）

## 问题

2026-11-27 本人反馈：`sess_1795578401316679529`（cottoncpp，rapidmaker 实盘实验 /loop）的右侧“定时器”里有 7 条 `/loop rapidmaker 实盘实验 tick`，输入框上方显示“8 timers”。实际上 Claude 只挂着 1 个唤醒（下次 12:11 CST），另外一条是 Foundry 的 dead-man 检查。

## 调查

- 服务端 `session_work` 里这个会话有 22 条 Claude 定时器记录。每次 `ScheduleWakeup` 都会留下两条：一条是暂定 id `wakeup-<ms>`，另一条是 Claude 的真实 id。
- 显示中的 7 条 = 6 条已结束（`completed` + `endedAt`）但 `spec.recurring: true` 的真实 id 记录 + 1 条真正待触发的。Web 用 `hasFutureScheduledWork`（`recurring && enabled`）判定，所以这 6 条一直算“还会再触发”。
- 为什么唤醒会被记成 recurring：Claude 的 `CronList` 只给循环任务写 `recurring: true`，一次性任务不写这个字段（Claude Code 2.1.295 二进制：`...e.recurring?{recurring:!0}:{}`）。Worker 的 `ClaudeTimerTracker.replaceFromJobs` 用的是 `job.recurring !== false`，字段缺失就当成循环。该会话的 agent 在 03:49 调了 `CronList`，事件里同一个 id `9011d0f9` 的快照在 recurring true/false 之间来回跳。Stop hook 的 `session_crons` 一直带明确的布尔值，不受影响。
- 为什么结束后也没纠正：唤醒消失后 Worker 会上报 `spec.recurring=false`。但服务端 `mergeSavedWork` 是把已存的行解码覆盖在上报内容上，而 `recurring` 带 `omitempty`，结果是 true 写得进去、false 永远写不进去。CronDelete 删掉的循环 cron 也会因此显示 7 天。

## 修复

- Worker `session/tasks/agent-timers.ts`：列表里只有 `recurring === true` 才算循环。
- Server `sqlitestore/session_work.go`：对 agent 自己持有的 observed 原生定时器，如果设备报告它已结束（终态 + `endedAt`）且不再循环，就把存储里的 `recurring` 改成 false。某次运行结束（spec 仍是 recurring）不会改。
- 已有的错误记录：新 Worker 下一次处理该会话的定时器列表时，会重新上报这些已消失的定时器（指纹含 spec），新 Server 接受后，它们进入“已结束”。

## 检查

- Worker：`test/agent-timers.test.mjs` 新增“a wake-up CronList lists without `recurring` stays one-time”，21/21 通过。
- Server：`TestNativeTimerTheAgentDroppedIsNoLongerRecurring`（去掉修复后失败，加上后通过），`./internal/sqlitestore` 中 session work 相关测试全部通过。

## 限制

- 每个唤醒的暂定记录 `wakeup-<ms>` 在换成真实 id 后以 `stopped` 留在“已结束定时器”里，所以历史条数是实际唤醒数的两倍。本次没有改，见 Roadmap。

## 验收步骤

1. 打开 `sess_1795578401316679529`，看右侧“定时器”。
2. 预期：该会话的 Worker 更新、并跑过一轮后，`/loop` 只剩一条（带 Next 时间），外加 dead-man 检查；已触发的唤醒都在“已结束定时器”里。
3. 在任意 Claude 会话里先 `/loop`（不带间隔）跑两轮，再让 agent 调一次 `CronList`。预期：定时器数量不变，已触发的唤醒不会回到列表里。

## 时间线

- 2026-11-27 调查和修复（未提交，提交时间窗外）。
