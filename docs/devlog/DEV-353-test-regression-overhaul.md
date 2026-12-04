# DEV-353 测试与回归体系系统化提速、减重与分层重构

状态：两轮改造全部完成并经远端 `byte-dev` 实测通过（第一轮已于 PR #329 `43551129` 合入 `main`，首轮中断丢上下文 bug 已于 PR #331 `b23855e0` 合入 `main`；第二轮极限优化以单个批量 PR 提交合入）。

## 问题与基线

高速迭代（单月测试代码增长 +47%～+82%，总量达 ~26.5 万行 / 5,300+ 用例）导致测试与回归成本急剧上升，改造前实测基线：

- **Go 全量单测（`go test ./...`）**：`byte-dev` 上 **1,278s（21.3 分钟）**。全仓 2,185 个 Go 测试仅 2 处 `t.Parallel()`，`httpapi`（1,154 用例）与 `sqlitestore`（127 文件）全串行运行，且 372+ 次测试初始化从零重复跑完整 SQLite 迁移与 WAL fsync。
- **Worker 全量单测**：`byte-dev` 上 **跑满 1,800s（30 分钟）硬超时**。原因包括无 `--test-timeout`、`daemon-server-contact.test.mjs` 中 60s `setTimeout` 未 `.unref()`、`workspace-folders.test.mjs` teardown 漏断 WS/连接且未等子 daemon 退出导致 `ENOTEMPTY` 挂死，以及 18 个已关闭的 Issue/Evidence 重型集成测试默认随热路径串行执行。
- **Web 校验**：`tsc --noEmit` 61s 且 `verify:web` 内跑了两遍（`pnpm typecheck` 与 `@foundry/web build` 各跑一次）；`pnpm test` 93s（240 进程各自加载完整 `typescript` 无缓存转译 `.tsx`，129 个文件复制粘贴 `happy-dom` 初始化样板）；`audit:ui` 12s（15 个 `pnpm` 进程串行启动）。
- **CI 与中间层断层**：PR 无论改动范围均跑全部重型 job（改文档也要等 ~6 分钟）；`packages` 串行绑死 Prettier（42s）+ OpenAPI（50s）+ Worker 全量（130s）+ 重复构建导致单 job 逼近 6 分钟；`httpapi` 单 job 串行 3.5–5 分钟；CI 无 Linux 真浏览器 E2E，`cases/` 38 项中 13 项为僵尸/已下线 Issue 壳子。

## 架构改造（4 级门禁 + 高内聚共用底座）

### 第一轮（PR #329 `43551129` + PR #331 `b23855e0`）

1. **Go 测试提速与并发安全**：
   - 新增 `apps/server/internal/sqlitestore/test_template.go`（`OpenTestTemplate` 每进程只迁移一次并缓存字节，克隆即开 + `PRAGMA synchronous = OFF`）；
   - 将 `httpapi.lifecycleFor` 改为按实例隔离的 `Server.testLifecycle`；
   - 给 `sqlitestore` 与 `httpapi` 409 个测试文件开启 `t.Parallel()`，补齐 WS 读超时，修复 `mcp_outputs_test.go` 断言时序竞争，并将 `sqlitestore -race` 纳入 CI。
2. **Web 测试与审计提速 + 样板削减**：
   - `apps/web/test/bundler-resolve.mjs` 改为懒加载 `typescript` + 内容哈希磁盘缓存；
   - 新增 `apps/web/scripts/run-audits.mjs` 并行执行 15 项 UI 审计；
   - 新增 `apps/web/scripts/run-web-tests.mjs` + `apps/web/test/pure-batch.mjs`（86 个纯逻辑测试单进程运行，将 8 个已关闭的 Issue/Evidence 测试移至 `pnpm test:legacy`）；
   - 新增共用 DOM 底座 `apps/web/test/harness/dom.mjs`（首批迁移 17 个文件），删除 16 组（32 个文件）零引用历史手工视觉页夹具，`tsconfig.json` 开启 `incremental: true`。
3. **Worker 测试分层与挂起根治**：
   - `packages/worker/scripts/run-worker-tests.mjs` 增加 `--legacy`/`--all` 分层（默认剥离 18 个 Issue/Evidence 测试）、并行运行 Mode A/B、默认 `--test-timeout`（Unix 120s / Windows 240s）；
   - 修复 `daemon-server-contact.test.mjs` 与 `workspace-folders.test.mjs` 挂起与 teardown 竞态。
4. **确定性全栈 + 真浏览器 E2E（T1 黄金套件）**：
   - 抽取共用 `scripts/lib/hermetic-stack.mjs`；扩展 `scripts/ci-worker-restart.mjs` 覆盖 `multi-turn`、`cancel-continue`、`worker-restart`；新增 `scripts/e2e/web-e2e.mjs` 无头 Chromium 黄金 E2E 并接入 CI `e2e` job。
5. **回归目录与脚本纳管 + 首轮中断 Bug 修复**：
   - 新增 `scripts/run-script-tests.mjs` 纳管脚本自测；精简 `cases/`（38 → 27）；
   - PR #331 修复 `SetAgentSessionNativeSessionID` 误写 `last_input_id` 与 `completeAgentSession` 丢失 `nativeSessionID` 导致首轮中断后丢上下文的问题并补 2 条回归测试。

### 第二轮（极限提速、零 Flake 加固与 CI 全面并行分流）

1. **彻底消除 Go 并发全局状态竞态与 `main` 偶发红灯**：
   - 全量扫描 `httpapi` 与 `sqlitestore` 中在 `t.Parallel()` 下修改进程/包全局变量的测试（`log.SetOutput`、`assistant.CoalesceNotices`、`sessions.ChildReportGather`、`sessions.ControlTimeout`、`sessions.UnstartedNoticeAfter`、`sessions.RunnerSwitchNoticeAfter`、`sessions.FailedTurnRetryBase`、`sessions.SubagentEndCoalesce`、`assistant.UpkeepSweepInterval`、`assistant.OperationQueuedNoticeAfter`、`childReportHandoffWindow`），精准将这 **30 个测试**退回串行，根治 `TestOpenPrunesRowsOfDeletedWorkspacesIssuesAndSessions`（`go-race` 红灯）及 `TestHandedOffWorkReportsBackToTheAssistant` / `TestHelperNewsFollowsTheConversationThatSentItWork` 竞态；
   - 修复 `session_accounts_test.go` 中 `accountsFixture.quiet()` 未过滤后台 `digest`/`naming` 会话导致 `TestUnreachableHelperIsReported` 偶发失败的问题。
2. **扩展 Go 模板库与并发覆盖至全仓业务包**：
   - 将剩余 9 个业务包（`channels`、`externalaccounts`、`feishu`、`connectors`、`resources`、`sessions`、`personnotice`、`issues`、`personalagent/assistant`）与 `httpapi` 剩余 42 处新库初始化统一升级为 `sqlitestore.OpenTestTemplate`；
   - 为其中 77 个文件共 **324 个无状态测试**补齐 `t.Parallel()`。
3. **消除重复构建、加固脚本测试与扩展 Web DOM 底座**：
   - `apps/web/package.json` 新增 `build:bundle`（纯 `vite build`），`package.json` 的 `verify:web` 改为仅构建 `protocol` + 单次 `@foundry/web typecheck` + `build:bundle`（立省一次完整 `tsc` ~45–60s），并拆出 `verify:contracts` 供 CI 并行复用；
   - `apps/web/test/harness/dom.mjs` 新增 `installScopedDom`（自动保存/恢复 `globalThis` 与关闭 `happyDOM`），再迁移 **48 个** Web DOM 测试文件（累计 66 个文件采用统一底座），移除零引用 `test/conversation.{html,tsx}`；
   - 加固 `scripts/test-fdy-lock.sh` 用 sentinel 文件替代脆弱 `sleep 1`，消除高负载下 FIFO 排队位置竞态。
4. **CI 流水线重构（`.github/workflows/verify.yml` + `.github/actions/setup/action.yml`）**：
   - **可单测 PR 路径分流**：新增 `scripts/ci-changes.mjs`（附 `ci-changes.test.mjs`），PR 仅跑受影响 job（纯文档 ~25s，单端 PR 跳过无关重型任务；未知/共享文件 fail-safe 跑全量；`push main` 与 `workflow_dispatch` 始终全量）；
   - **Go 与 Worker 确定性双分片**：新增 `scripts/go-test-shard.mjs`（附 `go-test-shard.test.mjs`，以 `go test -list ^Test` 为权威源按轮询做数学精确划片）拆分 `go-httpapi-1` / `go-httpapi-2` 与 `go-core`；`packages/worker/scripts/run-worker-tests.mjs` 新增 `--shard i/n` 拆分 `worker-1` / `worker-2`；
   - **消除串行瓶颈与冗余安装**：独立并行 `lint`（PR 仅对改动非 Go 文件运行 Prettier，~2s）与 `contracts` job；`.github/actions/setup` 新增 `go: "false"` 让 `lint` / `web` / `worker-*` 跳过 Go 安装与缓存；`e2e` 复用一次 Server + Worker + `build:bundle` 构建同时跑 `ci-worker-restart.mjs` 与 `web-e2e.mjs`，并缓存 Playwright Chromium。

## 实测结果对比

| 项目                                                 | 改造前基线                | 第一轮后（PR #329）                     | 第二轮后实测（`byte-dev` / CI）                           | 累计提升                |
| ---------------------------------------------------- | ------------------------- | --------------------------------------- | --------------------------------------------------------- | ----------------------- |
| Go `httpapi` (1,154 用例)                            | ~1,200s+                  | 334s                                    | 双分片并行 **101.8s / 125.9s**（零 Flake）                | **~10×**                |
| Go 非 `httpapi` 42 个包（`channels`/`resources` 等） | ~95s+                     | ~95s                                    | 含 `go vet` 合计 **56s**（`resources` 21.6s→1.1s，19.6×） | **5×–20×**              |
| Go `sqlitestore -race`                               | CI 缺失                   | 201.8s（`main` 曾因全局 log 竞态红灯）  | **192.1s 全绿，零竞态**                                   | 稳定门禁                |
| Web `audit:ui`（15 项）                              | 12s                       | **1.66s**                               | **1.66s**                                                 | **7.2×**                |
| Web `verify:web`（232 文件 / 917 用例）              | 重复 `tsc` + 无缓存 ~260s | 215s–296s（CI）                         | **162s**（`byte-dev`，去重 `tsc` + 66 文件统一底座）      | 稳定省 ~50–60s/次       |
| Worker 全量活跃单测（1,711 用例）                    | **1,800s 超时**           | **24s**（CI 130s）                      | 支持 `--shard 1/2` & `2/2` 并行                           | **消除卡死，CI 再减半** |
| 确定性全栈 + 真浏览器 E2E                            | 缺失（靠手工演练）        | `ci-worker-restart` 24s + `web-e2e` 13s | 合并复用单次构建 + Playwright 缓存                        | 零模型成本进 PR CI      |
| 仓库净代码量变化                                     | —                         | 净削减 **1,538 行**                     | 累计净削减 **~2,440 行**                                  | 能力大增、代码大减      |
| PR CI 端到端等待（文档 / 单端 / 全量）               | 18–30 分钟                | ~5.5–6.8 分钟（全量固定）               | 文档 **~25s** / 单端 **~2–2.5m** / 全量 **~2.5–3.5m**     | **5×–40×**              |

## 验收方式

- 自动化门禁：PR 上观察 `.github/workflows/verify.yml` 全套并行 job（`changes`、`lint`、`contracts`、`web`、`worker-1/2`、`go-core`、`go-httpapi-1/2`、`go-race`、`e2e`、`verify`）全部变绿且总耗时显著下降。
- 本地快捷命令：单包/改动检查 `scripts/check-changed.sh`；全量检查 `pnpm verify`；历史 Issue/Evidence 套件 `pnpm test:legacy`；脚本自测 `pnpm test:scripts`。
