# DEV-353 测试与回归体系系统化提速、减重与分层重构

状态：核心重构与远端实测已完成（位于独立 worktree 分支 `feat/test-system-overhaul`，待并发会话 `sess_1796289418613642504` 完成 PR #328–330 合入 `origin/main` 后 rebase 并合入主分支）。

## 问题与基线

高速迭代（单月测试代码增长 +47%～+82%，总量达 ~26.5 万行 / 5,300+ 用例）导致测试与回归成本急剧上升，实测 `byte-dev` 基线：

- **Go 全量单测（`go test ./...`）**：**1,278s（21.3 分钟）**。全仓 2,185 个 Go 测试仅 2 处 `t.Parallel()`，`httpapi`（1,154 用例）与 `sqlitestore`（127 文件）全串行运行，且 372+ 次测试初始化从零重复跑完整 SQLite 迁移与 WAL fsync。
- **Worker 全量单测**：**跑满 1,800s（30 分钟）硬超时**。原因包括无 `--test-timeout`、`daemon-server-contact.test.mjs` 中 60s `setTimeout` 未 `.unref()`、`workspace-folders.test.mjs` teardown 漏断 WS/连接且未等子 daemon 退出导致 `ENOTEMPTY` 挂死，以及 18 个已关闭的 Issue/Evidence 重型集成测试默认随热路径串行执行。
- **Web 校验**：`tsc --noEmit` 61s（无增量缓存，且含 5,553 行历史手工视觉页夹具）；`pnpm test` 93s（240 进程各自加载完整 `typescript` 无缓存转译 `.tsx`，129 个文件复制粘贴 `happy-dom` 初始化样板）；`audit:ui` 12s（15 个 `pnpm` 进程串行启动）。
- **中间层断层与回归漂移**：CI 无 Linux 真浏览器 E2E，导致每次迭代依赖 Agent 即兴手工演练 `e2e-alice` / 临时 Worker；`cases/` 38 项中 22 项为僵尸/未自动化项；`docs/live-regression.md` C1–C25 距上次全量通过已逾 2 个月；11 个 `scripts/` 自测未纳入 CI；CI `verify:go` 未开 `-race`。

## 架构改造（4 级门禁 + 高内聚共用底座）

1. **Go 测试提速与并发安全**：
   - 新增 `apps/server/internal/sqlitestore/test_template.go`（`OpenTestTemplate` 每进程只迁移一次并缓存字节，克隆即开 + `PRAGMA synchronous = OFF`）；
   - 将 `httpapi.lifecycleFor` 改为按实例隔离的 `Server.testLifecycle`，消除全局状态竞争；
   - 给 `sqlitestore` 与 `httpapi` 共 409 个无共享状态测试文件的 **1,438 个顶层测试**开启 `t.Parallel()`；
   - 给 `readWSEnvelopeForTest`、`answerNativeHistoryForTest` 增加 15s 读超时；
   - CI `verify.yml` 的 `go` job 新增 `go test -race ./internal/sqlitestore`。
2. **Web 测试与审计提速 + 样板削减**：
   - `apps/web/test/bundler-resolve.mjs` 改为懒加载 `typescript` + 内容哈希磁盘缓存；
   - 新增 `apps/web/scripts/run-audits.mjs` 并行执行 15 项 UI 审计；
   - 新增 `apps/web/scripts/run-web-tests.mjs` + `apps/web/test/pure-batch.mjs`（86 个纯逻辑测试单进程运行，将 8 个已关闭的 Issue/Evidence 测试移至 `--legacy` 显式路径）；
   - 新增共用 DOM 底座 `apps/web/test/harness/dom.mjs`，首批迁移 17 个非冲突测试文件（净减 608 行）；
   - 删除 16 组（32 个文件）全仓零引用的历史手工视觉页 `.html`/`.tsx` 夹具，`tsconfig.json` 开启 `incremental: true`。
3. **Worker 测试分层与挂起根治**：
   - `packages/worker/scripts/run-worker-tests.mjs` 增加 `--legacy`/`--all` 分层（默认剥离 18 个已关闭的 Issue/Evidence 测试至 `pnpm test:legacy`）、并行运行 Mode A/B、增加 `--test-timeout=120000`，并将 `codex-app-server.test.mjs` 纳入 `MAC_SERVICE_TESTS`；
   - 修复 `daemon-server-contact.test.mjs` 未 `.unref()` 的 60s 定时器和 `workspace-folders.test.mjs` teardown 竞态/未关连接问题。
4. **确定性全栈 + 真浏览器 E2E 底座（T1 黄金套件）**：
   - 抽取共用 `scripts/lib/hermetic-stack.mjs`（真实 `foundry-server` + `FOUNDRY_WEB_DIST` + 真实 `foundry-worker` + `fake-claude-code.cjs` + 进程树/execution-host 彻底清理）；
   - 重构 `scripts/ci-worker-restart.mjs` 复用 `HermeticStack`，扩展覆盖 `multi-turn`、`cancel-continue`、`worker-restart`（C19）；
   - 新增 `scripts/e2e/web-e2e.mjs`（真实 headless Chromium 验证鉴权边界、5 主路由桌面亮色/移动暗色 0 横向溢出与 0 报错、两轮真实聊天续聊），接入 `.github/workflows/verify.yml` 的 `e2e` job。
5. **回归目录与工具链收口**：
   - 新增 `scripts/run-script-tests.mjs` 纳管 11 个脚本自测并接入 `verify:packages` 与 `check-changed.sh`；
   - 精简 `cases/`（38 → 27，清理 13 个僵尸/已下线 Issue 壳子，新增 2 个自动化 E2E case）；
   - 更新 `docs/where-things-live.md`、`docs/live-regression.md`、`AGENTS.md`、`apps/web/AGENTS.md` 固化 4 级门禁（T0/T1/T2/T3）。

## 实测结果对比（`byte-dev`）

| 项目                                     | 改造前基线                | 改造后实测                                 | 提升                            |
| ---------------------------------------- | ------------------------- | ------------------------------------------ | ------------------------------- |
| Go `sqlitestore` + `httpapi` (430 文件)  | ~1,200s+（全仓 1,278s）   | **334s**（`sqlitestore` 21.5s，全仓 438s） | **~3.0–3.6×**                   |
| Go `sqlitestore -race`                   | CI 缺失                   | **201.8s 全绿，零竞争**                    | 补齐竞态门禁                    |
| Web `audit:ui`（15 项）                  | 12s                       | **1.66s**                                  | **7.2×**                        |
| Web 活跃单测（232 文件）                 | 93s                       | **79.3s**（86 个纯逻辑单进程 9.2s）        | 省去 100+ 进程启动与无缓存转译  |
| Worker 全量活跃单测（1,711 用例）        | **1,800s（30 分钟）超时** | **24s**（Mode A 7.4s + Mode B 23.6s 并行） | **消除卡死，75×**               |
| 确定性全栈生命周期 (`ci-worker-restart`) | 仅 C19 单场景             | **24s 全绿（3 场景）**                     | 覆盖度 3×                       |
| 真浏览器 Playwright E2E (`web-e2e`)      | 缺失（靠手工演练）        | **13s 全绿**                               | 零模型成本进 PR CI              |
| 仓库净代码量变化                         | —                         | **净削减 ~1,594 行**                       | 在新增完整 E2E 底座下实现负增长 |

## 后续待办（主线合入后）

- **Bug 修复（已精确定位）**：首轮点击中断后下一轮丢失第一条消息上下文——根因在于 `antigravity-turn.ts` 在 `session/prompt` 之前调用 `report(nativeId)`，触发 `sqlitestore/agent_sessions.go:SetAgentSessionNativeSessionID` 提前把 `agent_session_native_ids.last_input_id` 设为当前输入 ID，导致取消首轮后 `resumeNativeSession` 误判原生会话已见过首轮而跳过 `ImportedContext`。待主线重构合入后单独修复并补入回归测试。
- **后续可继续迁移**：将 `apps/web/test/` 中剩余未冲突 DOM 测试逐步迁移到 `apps/web/test/harness/dom.mjs`（可继续削减 2,000+ 行样板）。
