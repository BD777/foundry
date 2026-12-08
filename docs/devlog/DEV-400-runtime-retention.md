# DEV-400 Agent 运行时安装目录的保留

2026-12-08，CanWendeMac-mini 磁盘 93–95%。其中 `~/.foundry-tools/agent-runtimes` 3.9 GiB、`~/.cache/codex-runtimes` 1.7 GiB。

## 排查（只读）

- `~/.foundry-tools/agent-runtimes/claude` 有 19 个版本目录（`2.1.311-sdk-0.3.317` 起到 `2.1.332-sdk-0.3.337`），共 3.9 GiB；最早的建于 11 月 3 日。`current.json` 的 CLI 指向 `2.1.332-sdk-0.3.335`，SDK 指向 `2.1.332-sdk-0.3.337`；`previous.json` 的 CLI 同样在 `…0.3.335`，SDK 在 `…0.3.336`。当时 Mac 上没有运行中的 claude/codex 进程，`agent-runtime-locks` 无读者。
- 只升 SDK 时，更新适配器发现已安装的 CLI 版本相同就沿用它（`reused`），新目录里只有 `sdk/`。所以“保留最新两个目录”会误删仍被描述文件引用的 CLI；保留必须按描述文件里的路径。
- `packages/worker` 里没有任何地方删除这些目录：`update()` 只安装并 `activateRuntime`，`activateRuntime` 只把旧描述存为 `previous.json`；全仓库没有 prune / retention。设计文档（`agent-runtime-update-implementation.md`）写了“旧版本不在仍有工作时删除”，但从未实现。每台设备每次发布都会多一个目录（本机约 400 MiB 一个 CLI 目录）。
- `~/.cache/codex-runtimes/codex-primary-runtime` 不是 Foundry 的：Foundry 代码里没有任何引用，是 Codex 自己的运行时包（`runtime.json` 的 `bundleVersion 26.1117.12345`，Node / Python / LibreOffice 等 1.7 GiB），只有一个版本，没有被取代的内容。不处理。

## 修复

`pruneRuntimeVersions(id)`（`harness/agent-runtime/state.ts`）：删除 `agent-runtimes/<id>/` 下没有被当前或上一版描述文件（`current.json`、`previous.json`）的 `executable` / `sdkEntry` 指向的安装目录。

- 只动名字像版本的目录（`^\d[0-9A-Za-z.+_-]*$`）；`README`、`current.json`、其他文件和名字不像版本的目录不动。指向根目录之外的可执行文件（App 或系统自带）不影响其他目录的判断。
- 路径比较前先解析符号链接和别名：根目录和每个描述文件路径都做 `realpath`（文件已不存在时解析最近的存在的上级再接上剩余部分），所以 macOS 的 `/var` → `/private/var`、软链的 home 或工具目录、Windows 短名与盘符大小写不会让安装目录“看起来在根目录之外”。版本目录名按不区分大小写比较（不区分大小写的卷上，目录名可与描述文件里的写法大小写不同；两个版本不会只差大小写）。
- 当前描述文件的 `executable` 和 `sdkEntry` 都解析不到根目录内的某个安装目录时（例如当前用的是系统或 App 自带的 CLI 和 SDK），什么都不删：认不出当前安装在哪，就不对其他目录下结论。
- 读不到当前描述文件时什么都不删；描述文件损坏则抛错（控制器记录日志，不影响更新）。
- 调用时机在更新控制器里：拿到维护闸（没有任何会话持有该运行时的读者租约）且 `busy()` 为假（没有该运行时的 Agent 进程）之后。一次成功更新、激活之后立即清理；检查结果为“已是最新”时也在同一条件下清理，所以存量会在下一次 6 小时检查时回收。闸被占或有进程在跑就跳过，不改变更新状态，也不延后下次检查。清理失败只记日志。
- 适配器接口增加可选的 `prune()`，没有该方法的适配器不多拿一次维护闸。

这样“仍有会话使用的版本”不需要单独追踪：有会话在用就拿不到闸；拿到闸时除描述文件指向的目录外没有任何东西在用。

## 验证

- 新增 `test/agent-runtime-prune.test.mjs`（13 项，含 v1 评审后补的符号链接 / 别名 / 根目录外 / 大小写用例）：描述文件指向不同目录（CLI 沿用、SDK 新装）时被引用的 4 个路径保留、3 个旧目录删除，`README` 与非版本名目录不动，第二次为空操作；描述文件指向根目录外的可执行文件；没有当前描述文件、描述文件损坏、另一个运行时不存在时不删；已是最新时在闸内清理；闸被占、有进程时不清理且状态为 current；更新后在释放闸之前清理，清理失败记日志不使更新失败；没有 `prune` 的适配器不取闸。
- CanWendeMac-mini：`--worker test` 跑这 7 项加 `agent-runtime-update`、`agent-runtime-install`、`claude-sdk-runtime`，共 28 项通过；Worker `tsc` 通过（首次提交时的严格索引错误已修）。对照：把 v1 的 `state.ts`（按字符串相对路径比较）与同一份测试放在一起，在该机上有 6 项失败（别名根目录 / 别名描述文件 / 目录别名 / 大小写 / 当前在根目录外 / 链接根目录），说明新用例能抓到这个缺陷。

- CanWendeMac-mini 存量清理（补丁交出之后，用补丁里编译出的同一个 `pruneRuntimeVersions`，在 `tryMaintainRuntime("claude")` 拿到的维护闸内，`nativeWorkIsActive("claude")` 为假时执行）：19 个目录里删除 16 个（`2.1.311-sdk-0.3.317` … `2.1.332-sdk-0.3.334` 中未被引用的），只剩 `2.1.332-sdk-0.3.335`、`…-0.3.336`、`…-0.3.337`；`current.json` 与 `previous.json` 指向的 CLI 与 SDK 文件仍然存在。`agent-runtimes` 3.9 GiB → 0.55 GiB，磁盘空闲 15 → 17 GiB（92%）。

## 验收

1. 部署带本补丁的 Worker 后，设备上 `~/.foundry-tools/agent-runtimes/<id>/` 在下一次更新检查（≤ 6 小时，且无 Agent 工作）后只剩 `current.json` / `previous.json` 引用的目录，Worker 日志出现 `Removed superseded <id> runtime installs: …`。
2. 之后发布新版时，更新成功后目录数不再增长超过 3 个。

## 限制

- 设备上 Agent 工作持续不断时，清理要等到有空闲的检查，目录会暂时多留。
- 只处理 `agent-runtimes/<id>`。`~/.foundry-tools/antigravity`（0.25 GiB）和 `lib` 不在范围。
- 补丁未部署前，CanWendeMac-mini 的存量由同一函数在维护闸内清理（见下节）。
