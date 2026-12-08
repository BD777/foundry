# DEV-398 远程 runner 工具：Web 测试间歇挂起、Go 缓存增长、fetch-only 与共享租约

2026-12-08 夜间，PR CI 因 `sidebar-scope.test.mjs` 间歇挂起两次超时（#371、#373），同一晚 CanWendeMac-mini 的磁盘因 Go 构建缓存一度到 97%，`remote-build.sh --fetch-only` 在 macOS 上失败，共享租约被先结束的任务释放。对应 Roadmap 的 DEVTOOL-1 / 2 / 3。

## DEVTOOL-3：`sidebar-scope.test.mjs` 间歇挂起

**现象**：整个文件 48–95 s 后失败（单独重跑常 1–4 s 通过），失败信息只有文件级的 `test failed`。

**复现与定位**：在 CanWendeMac-mini 上连跑，修复前 4/4 次失败（63 s、78 s、70 s、70 s），都是前 9 个用例几十毫秒内通过，最后一个“narrow navigation opens the current page in a left drawer”不出结果。给该用例逐步打时间戳：步骤 1–15 在 38 ms 内完成，卡在其后的 `assert.equal(document.activeElement, trigger)`。

**原因**：两处叠加。

1. 竞态：选中抽屉里的导航项后，Radix Dialog 在卸载时用 `setTimeout(0)` 把焦点还给打开它的按钮。断言紧跟 `act(...)`，该定时器是否已经执行取决于机器负载。负载高（Mac 上多个会话共用）时断言先到，`activeElement` 还是 body。
2. 断言失败的代价：`assert.equal` 比较两个 happy-dom 元素，失败时 Node 为生成差异消息深度检查两个 DOM 对象（连带整个 window），耗时 60–80 s，之后文件才报 `test failed`。这就是“挂起”。其他测试文件里不少 `assert.equal(document.activeElement, el)` 有同样的失败代价，见 DEVTOOL-5。

**修复**：`apps/web/test/sidebar-scope.test.mjs` 在断言前 `await flushRadixTimers(window)`（`test/radix-cleanup.mjs` 已有：在 Radix 之后排队一个零延迟定时器，不用任意 sleep），并把断言改为比较布尔值，失败时立即报错。没有加超时或重试。

## DEVTOOL-1：runner 的 Go 构建缓存无界增长

**原因**：`GOCACHE` 在 runner 上被所有任务共享（`~/.foundry/compute/foundry-remote/.cache/go-build`）。Go 自己只清理 5 天没用过的条目，缓存几小时内就能涨到十几 GiB（2026-12-08 为 18.7 GiB，磁盘 97%）；同一晚也有源码包和异常结束的任务目录残留。

**修复**：每个任务在安装依赖前整理一次（`scripts/lib/remote-compute.sh` 的 `rc_trim_cache` 与 `rc_slot_acquire` 里的 housekeeping）：

- **Go 缓存**（`scripts/lib/runner-trim.mjs`，每次随任务上传到 runner）：缓存超过 `REMOTE_GO_CACHE_MAX_GIB`（默认 6）或 runner 磁盘空闲低于 `REMOTE_DISK_LOW_FREE_GIB`（默认 15）时，按 mtime 从最旧开始淘汰，直到回到上限、补足空闲空间（Go 复用条目时会刷新 mtime，所以 mtime 就是最近使用时间）。只动 `xx/<64 位十六进制>-a|-d` 条目，不碰 `README`、`trim.txt` 等。缺失的条目对 Go 只是缓存未命中。
- **不动正在构建的任务可能读的条目**：另有存活的任务槽时，只保留该任务可能还会读的条目。Go 只在条目超过 1 小时没用时才刷新 mtime，所以最早存活槽在 S 时刻启动，它依赖的条目 mtime ≥ S − 1 小时；保留 S − 1 小时 − 5 分钟之后的条目，窗口最长 `--live-floor-min`（默认 120）分钟。淘汰过程中每 500 个条目重新看一次存活槽（别的任务可能刚启动）。自己的槽不算。
- 同一时刻只有一个整理在跑（`cache/.trim-lock`，10 分钟后视为过期）。整理失败不会让任务失败。
- **源码包**（`cache/sources/<commit>.tar.gz`）：`rc_sync` 每次使用都 `touch`；一天没用过的删除，超出最近 16 个且 2 小时没用的删除，半截上传（`.…tar.gz`）同样按一天处理。
- **死任务目录**：没有存活槽指向、超过 2 小时的 `jobs/<id>` 删除（原为一天）；留给 `--fetch-only` 的成功构建（含 `build-out.tgz`）仍保留一天。

## DEVTOOL-2：`--fetch-only` 与共享租约

**fetch-only 原因**：`remote-build.sh` 在 runner 上用 `sed "s#/build-out.tgz$##"` 求任务目录。这行在双引号里，`$#` 被 shell 展开成参数个数 `0`，sed 脚本变成未闭合的 `s#/build-out.tgz0#`，BSD sed 报 “unescaped newline inside substitute pattern”（GNU sed 报另一条错）。改用 `dirname`；同时只在本 session 的任务目录（`jobs/<owner>-*`）里找，避免取回别的会话的构建。

**共享租约**：脚本原来在任何情况下结束时都释放租约，除非 `REMOTE_KEEP_LEASE=1`，所以多个任务共用调用方交来的租约时，先结束的会把租约释放掉，中断其他任务。现在只释放脚本自己申请的租约（设备别名或 `res_…`）；调用方交来的 `lease_…` 不释放（需要时 `REMOTE_RELEASE_LEASE=1`），并默认使用短等待窗口，不霸占租约上一次只能执行一个请求的通道。`REMOTE_KEEP_LEASE=1` 仍然对所有租约生效。`remote-clean.sh` 是批次结束动作，行为不变。

## 验证（CanWendeMac-mini，2026-12-08，基线 `0e963000` + 本补丁）

- **DEVTOOL-3**：修复前 `sidebar-scope.test.mjs` 在该机连跑 4/4 次失败（63、78、70、70 s）；修复后 `apps/web` 全量测试（`scripts/run-web-tests.mjs`，490 + 983 项）**连续 10 次通过**，每次 87–93 s，0 失败。
- **DEVTOOL-1**：
  - `scripts/runner-trim.test.mjs` 9 项（上限、最近最少使用顺序、不碰非条目文件、磁盘空闲不足、存活任务窗口、窗口上限、已死槽、dry-run 与并发整理、缺缓存）已加入 `scripts/run-script-tests.mjs`。
  - 真实缓存：另有两个任务在跑，`remote-build` 开头的整理为 `cacheBytesBefore 10.9 GB → 6.2 GB`，淘汰 9989 个条目、释放 4.67 GB，磁盘空闲 11.4 → 16.1 GiB，保留 16191 个存活任务可能读的条目（任务日志里的 `cache trim: {…}` 行）。
  - 合成缓存（24 个 25 MiB 条目，30 分钟到 8 小时）：上限 0.25 GiB 且无其他任务时淘汰 14 个最旧条目，留下 250 MiB 的最新 10 个；另有存活槽时按 0 GiB 清理，只淘汰窗口外的，5 个窗口内条目保留。
  - 一个首版问题：窗口定为固定 2 小时时，缓存每小时增长约 4 GB，整理一个条目也淘汰不了。改为由最早存活槽的启动时间推出窗口（S − 1 小时 − 5 分钟，最长 120 分钟）后，同一份缓存整理出了上面的 4.67 GB。
- **DEVTOOL-2**：
  - 旧命令在该机的 BSD sed 上失败（`sed "s#/build-out.tgz$##"` 退出 1），新命令输出 `jobs/<id>`。
  - 端到端：`remote-build --web` 的取回被故意打断（一份快照里的 `remote-fetch.mjs` 直接退出 1），脚本报 `fetching the artifacts failed` 并留下设备上的任务；之后在正式树里不设 `REMOTE_KEEP_LEASE`，运行 `remote-build.sh <lease> --web --fetch-only --out <空目录>`：`OK — transfer 46s`，`SHA256SUMS verified`，设备上的任务目录随即删除，输出 `build-info.txt` 记 “fetched only”。同一次运行日志 `kept lease_…: the caller handed it over and releases it`，租约仍然有效。
  - `scripts/test-remote-lease-release.sh` 5 项：自己申请的租约释放，`REMOTE_KEEP_LEASE=1` 保留，调用方交来的租约保留，`REMOTE_RELEASE_LEASE=1` 释放，保留优先于释放。已加入 `scripts/run-script-tests.mjs`。
  - `test-remote-slot-contention.sh`、`test-remote-runner-fallback.sh`、`test-remote-fetch-retry.mjs` 仍通过。
- 排查中的一次失误：运行中的脚本被我就地修改，bash 逐行读脚本导致该次运行出语法错误；之后需要改脚本时用快照副本运行。

## 验收

1. 在 CanWendeMac-mini 上连续运行 `apps/web` 全量测试，每次通过，`sidebar-scope.test.mjs` 约 1–4 s。
2. `scripts/remote-build.sh <lease> --web --out <空目录>` 传输失败后，`scripts/remote-build.sh <lease> --fetch-only --out <空目录>` 在 macOS runner 上取回并通过 SHA256SUMS 校验。
3. 用一个 lease 同时跑两个 `remote-check.sh <lease>`，先结束的不再释放该 lease（日志出现 “kept lease_…: the caller handed it over”）。
4. 任务日志出现 `cache trim: {…}`，runner 的 Go 缓存不再无限增长。

## 限制

- 有别的任务存活时，保护窗口内的条目不会被淘汰，缓存可能短时间超过上限（按增长速度，约窗口长度 × 速率）；它在下一次整理（没有那些任务时）回落。
- 上限和空闲下限是按 CanWendeMac-mini（228 GiB）定的默认值，其他 runner 用环境变量调整。
- 其他测试文件里的 `assert.equal(document.activeElement, element)` 失败时同样慢，转为 DEVTOOL-5。
