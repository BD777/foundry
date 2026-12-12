# DEV-417 Antigravity 原生 Subagent 归因与状态观测收敛到 Agent Interface

- 日期：2026-12-11
- 涉及层：Protocol / Server / Worker / Web
- 触发案例：`sess_1796902745099500246`（运行在 `byte-dev` 的 Antigravity 会话并发派出 5 个原生 subagent，右侧 `Agents` 栏全部误显示为 `Claude · native` 且状态为 `? / unknown`，点开详情页也看不到状态）

## 问题与根因

1. **归因硬编码为 `claude`**：
   - Server `apps/server/internal/sessionwork/projection.go`（`FromEvents` / `Timer`）把 `Starting subtask`（`taskType: "local_agent"`）投影为 `SessionWork` 时硬编码 `source = "claude"`，没有按 `session.Provider` 推导；同时 `sqlitestore/session_work.go` 多处判断只写了 `item.Source == "claude"`。
   - Protocol `packages/protocol/src/session-work.ts` 中 `NativeWorkInfo.runtime` 和 `SessionWork.source` 停留在 `"claude" | "codex"`，未复用 `NativeRuntimeId`。
   - Worker `WorkSupervisor`（`packages/worker/src/session-work/supervisor.ts`）和 `packages/worker/src/daemon/session-work-runtime.ts` 存在 `if (source === "codex") ... else claude` 分支，没有走 `SessionRuntimeRunner` 运行时接口。
   - Web `apps/web/src/features/chat/context/chat-context-work.tsx` 依赖 `work.source.*` 静态 i18n 表而不是 `runtime-registry`，且 `chat-detail-panel.tsx` 的 `SubagentDetail` 未展示 `transcript.status`。
2. **Worker `WorkSupervisor` 把运行中的 agy subagent 覆盖为 `unknown`**：
   - `session-work-runtime.ts` 的 `inspect()` 只查 `activeClaudeRuntimes` 与 `codex` controller，对 Antigravity 直接返回 `"unknown"`，导致服务端原本 `running` 的状态被覆写为 `unknown`（侧栏图标显示 `?`）。
3. **跨进程内存态导致 agy subagent 在列表/transcript 接口被误判为 `failed`**：
   - `antigravity-subagents.ts` 仅用进程内 `activeAntigravitySubagents` `Set` 判断运行中；但 `antigravity-turn.ts` 跑在 execution-host（或沙箱 `host-child`）进程，而 `onListSubagents` / `onReadSubagentTranscript` 跑在 daemon 进程，两进程不共享内存 `Set`，运行中的 agy subagent 因此被误判为 `"failed"`。

## 设计与修复（收敛到既有 Agent Runtime Interface）

- **Protocol**（`packages/protocol/src/session-work.ts`）：
  - `NativeWorkInfo.runtime` 改为 `NativeRuntimeId`；新增 `SessionWorkSource = "foundry" | NativeRuntimeId | "crontab" | "systemd" | "launchd" | "process"`。
- **Server**：
  - `apps/server/internal/sessionwork/projection.go` 新增 `nativeSource(session)`，通过 `runtimes.IsKnown(session.Provider)` 推导 source（旧空 provider 回落 `"claude"`）。
  - `apps/server/internal/sqlitestore/session_work.go` 泛化 `runtimes.IsKnown(item.Source)`，并在 `SaveSessionWork` 写入修正后的非 Claude native work 时，原子清理同 `(sessionId, sourceId)` 下旧投影遗留的 `source="claude"` 且 `native.runtime == item.Source` 误归因行，避免历史会话产生重复条目。
- **Worker**：
  - 在 `SessionRuntimeRunner` 接口（`packages/worker/src/session/runner/runtime-registry.ts`）新增 `readonly nativeWork?: RuntimeNativeWorkAdapter`（`inspect` / `canStop` / `stop`），`claude`、`codex`、`antigravity` 各自实现自己的 adapter；`packages/worker/src/daemon/session-work-runtime.ts` 移除所有硬编码 runtime 分支，统一经 `getSessionRuntimeRunner(source).nativeWork` 分发。
  - 新增 `packages/worker/src/native-work/antigravity.ts`，`antigravity-turn.ts` 在回合期间注册 `NativeWorkController` 并通过 `recordNativeWork` 实时上报运行/完成/失败状态。
  - `packages/worker/src/session/tasks/antigravity-subagents.ts` 在持久化 manifest（`antigravity-subagents.json`）中记录 `status: "running"`、`ownerPid`、`sandboxed` 与周期性 `heartbeatAt`，通过 `isAntigravitySubagentLive`（同进程快速路径 + 跨进程 `process.kill(pid, 0)` + 沙箱心跳兜底）与 `inspectAntigravitySubagentWork` 统一支撑 daemon 列表/transcript 与 execution-host `WorkSupervisor` 巡检。
- **Web**：
  - `apps/web/src/features/chat/context/chat-context-work.tsx` 通过 `isNativeRuntime` / `runtimeDescriptor` 渲染所有原生运行时名称（如 `Antigravity · native`），并对展开区的 `Open task output` 按钮对齐缩进。
  - `apps/web/src/features/chat/detail/chat-detail-panel.tsx` 在 `SubagentDetail` 顶部始终展示带语义色（`info` / `success` / `error`）的实时状态与用量条（包括尚无消息的新建运行态）。

## 验证与部署证据

- **单元测试与检查**：
  - 本地 Web 单测：`node apps/web/scripts/run-web-tests.mjs test/session-work.test.mjs` — **23/23 PASS**（含新增 Antigravity `runtime-registry` 展示与 `SubagentDetail` 运行态用例）。
  - 本地 Web UI 审计：`cd apps/web && node scripts/run-audits.mjs` — **16/16 PASS**。
  - 远端 `CanWendeMac-mini`：`scripts/remote-check.sh --web typecheck` — **PASS**。
  - 远端 `byte-dev`（Linux）：Protocol + Worker 构建 + Worker 测试（`antigravity-subagents.test.mjs`、`session-work.test.mjs`、`session-work-sync.test.mjs`、`native-agent-work.test.mjs`）**56/56 PASS**（含新增跨进程 manifest liveness 与 `SessionRuntimeRunner.nativeWork` 用例）；Server Go 测试（`./internal/sessionwork/...`、`./internal/sqlitestore`、`./internal/httpapi -run 'TestSessionWork|TestSubagent'`）**ALL PASS**（含新增 `TestSubagentsInheritSessionRuntimeSource` 与 `TestSavingNonClaudeNativeWorkCleansUpMisattributedClaudeRow`）。
- **Dev 部署与版本**：
  - Server：`0fc67e878ad8`（`2026-12-11T06:18:02Z` 平滑重启，旧 pid 353ms 退出，零中断）
  - Web：`806649bbbea9e406`（`https://dev.foundryapp.app`）
  - Worker 包：`0.5.7-dev.811.gdff78a08.local.1796969760`
  - 设备升级：`byte-dev`、`CanWendeMac-mini` 已升级并重连到 `0.5.7-dev.811.gdff78a08.local.1796969760`；`sg-chaos` 已触发升级（当前活跃回合留旧宿主，回合结束后切入新宿主）。
- **线上实测核验（`sess_1796902745099500246`）**：
  - 部署前：`list_session_work` 返回 5 条旧 ID、全部 `source="claude"`、状态 `unknown`。
  - 部署后首次读取：`list_session_work` 自动清理 5 条旧误归因行，保留 5 条新 `antigravity` 行（零重复），全部显示 `status: "completed"`。

## 验收步骤与预期结果

1. 打开 `https://dev.foundryapp.app` 进入 `sess_1796902745099500246`（或新建任意 Antigravity 对话并触发 `invoke_subagent`）：
   - 预期：右侧 `Agents` 栏中每个原生 subagent 显示 **`Antigravity · native`**（中文 `Antigravity · 原生`），不再出现 `Claude · native`。
   - 预期：运行中图标为蓝色运行点（不再是 `?`），展开详情 `Actual state` 为 `Running`（中文 `运行中`），`Native runtime` 显示 `Antigravity`；结束后归入历史并显示 `Completed` / `Failed`。
2. 点开运行中或已结束的 Antigravity subagent 的 `Open task output`：
   - 预期：右侧详情面板顶部清晰展示当前状态（`Running` / `Completed` / `Failed`）与 token/tool 用量，不再把运行中的 subagent 误报为 `Failed`。

## 已知限制

- 本次未对 Dev 页面做新的真实 Chromium 截图回归（Web 逻辑已由 `session-work.test.mjs` 23 项 + 16 项 UI audits + `tsc` + 真实 dev API 读回核验）；待本人实测验收。
