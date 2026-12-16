# DEV-421 dispatch_item 归属冲突静默卡住与 Item 页派发状态

事项 `pai_0499eb8408da462b9990ed1bfcda8fd6`。实现会话 `sess_1797319993904083127`（会话内曾误称 DEV-420；DEV-420 是 Source 目录树下载），独立只读复核 `sess_1797324172372725715`（passed）。2026-12-16 本人把事项交给 DEV-422 所在 Chat 接管并收尾。

## 问题

2026-12-15 15:02–15:14 CST，事项 `pai_7cecd814…` 两次派发（`paop_472f5392…` 卡 15m07s、`paop_41b81f49…` 卡 11m48s）都静默卡住：Item 页显示「进行中」，侧栏为空，发起会话没有收到任何消息。

## 根因

1. 旧执行会话 `sess_1797241027935928502` 12-14 已 completed，却一直挂在事项 `Plan.WorkRefs` 里作为 executing。
2. 新 helper 只被记为 observing，`linkOperation` 跳过已有引用。
3. `DispatchItem` 入队时不检查显式 sessionId 冲突；`DeliverOperation` 遇到另一个 executing 会话时不看它是否还在运行，写入 waiting + 10 s 租约无限循环，无日志、无通知，并挡住该事项后续所有派发。
4. 前端只看 `plan.progress`，不展示待处理 operation。

## 修复

- `assistant/operation_owner.go`：`resolveOwner` 区分已结束的旧执行者（合法接管）与仍在运行的冲突执行者；`DispatchItem` 遇运行中冲突同步拒绝并给出 `conflictSessionId`。
- `DeliverOperation`：退避 10→20→40→60 s，持久化 `conflictSessionId/waitingSince/attempts`，15 分钟上限转 failed；目标缺失或不可控立即失败；投递后目标升为 executing、已结束旧执行者降为 observing。等待原因切换不重置 `waitingSince`。
- 等待 2 分钟与失败各通知一次（去重键 `stalled:<reason>` / `failed:<reason>`），离线时排在事项上。
- MCP `dispatch_item` 返回 `deliveryState/sessionStarted/deliveryNote`；新增 `POST …/operations/{id}/retry`（仅本人、校验归属/revision/intentRevision、幂等）。
- Web：Item 页显示未发送/等待/失败的派发、原因、等待时长、尝试次数、冲突会话链接与取消/重试；取消失败时刷新最新 revision。

## 与 DEV-422 的关系

DEV-422 B1/B2 在此基础上继续：派发取消/失败写事项事件并由 itemwatch 升级；Web 的 `itemRunState/itemDispatch` 被统一的 `item-activity.ts` 取代，派发行只在 activity 与派发有关时出现，取消/重试入口保留。验收以 DEV-422 B2 部署后的界面为准。

## 检查与部署

- 2026-12-15 在合入 DEV-419 的主工作树上：Go httpapi / personalagent / sqlitestore / store 全包通过，派发相关 `-race` 通过；Web tsc、566 + 1090 个 Web 测试 0 失败；audit:ui 17/17；web-e2e 14 个场景全过（含新 `item-dispatch`）。
- 部署：Server `f4bf77225f80`、Web `631795a7c1e13c28`（2026-12-15 约 17:05 CST），之后随 DEV-422 各批次部署延续至今。
- 未覆盖：未在本人事项上实测（不使用本人登录）；未跑真实模型的助理回合。

## 验收步骤

1. 让助理对某事项派发一个步骤，同时目标会话仍在运行：派发被立即拒绝，并说明冲突会话。
2. 目标会话已结束的旧执行者：派发正常投递，旧会话降为 observing。
3. 派发等待超过 2 分钟：发起会话收到一次「仍在等待」通知；超过 15 分钟转失败并再通知一次；事项进入「需要你」分组（DEV-422）。
4. Item 页：失败的派发显示原因与「重试」，等待中的派发可「取消」。

## 时间线

- 2026-12-15 15:00–17:10 CST 调查、实现、复核、合入主工作树并部署 dev。
- 2026-12-16 本人委托 DEV-422 Chat 接管收尾与验收。
- 2026-12-16 验收由本人委托 Agent 完成（来源同 DEV-419 时间线），按已验证范围关闭事项 `pai_0499…`。证据：2026-12-16 06:59 CST byte-dev 上对 dev 部署同一份代码（Server `f8af87d18c54` / Web `6047832bd51d027d`，含 DEV-419/420/421/422 与 CHAT-35）跑完整 hermetic web-e2e，16 个场景全过，其中 `item-dispatch`（等待原因、等待时长、取消）与 `item-activity`（取消的派发进入「需要你」并可回复）覆盖本项；Go 侧派发冲突/超时/重试用例在 DEV-422 各批次检查中持续通过。仍未覆盖：未在本人事项上实测；步骤 1–3 的真实助理回合未跑真实模型。
