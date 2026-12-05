# DEV-356 Platform 维度正交封装与 Windows 能力齐平

- 日期：2026-12-05
- 状态：已自验并部署 dev（PR 过真实 Windows CI 合入 `main`）
- 影响范围：Worker（`platform/host` / `platform/keyring` / `install/service` / `execution-host/backends` / `harness/native` / `skills` / `resources` / `device`）、CI（`windows-worker.yml`）、边界审计（`scripts/audit-module-boundaries.mjs`）

## 1. 背景与设计原则

完成 Agent Runtime 维度收口（DEV-354）后，全仓审计发现 **Platform（OS）维度** 在 `packages/worker/src/platform/` 之外仍有 65+ 个文件直接分支 `process.platform ===`，同时 DEV-341 之后新增的 Antigravity、Provider Proxy、Subagents 与 Codex Skills 等能力在 Windows 上存在缺口或真实缺陷。

本次重构遵循两条红线：

1. **与 Agent 维度正交**：按职责拆分为薄 L0/L1 平台适配注册表（`darwin` / `linux` / `win32`），上层查能力（`capabilities`）不查 OS 名称。
2. **Native-First 且保留 Foundry 产品能力**：通过 Agent 官方入口做作用域投影（Skill Scope、`--gemini-dir`、`CLAUDE_CONFIG_DIR`、`CODEX_HOME`、代理与 MCP 环境变量），绝不 Hook Agent 内部行为、绝不代管/读取系统钥匙串里的 token、在 Windows 上绝不覆写 `USERPROFILE` / `APPDATA` / `LOCALAPPDATA`。

## 2. 落地内容

### Platform 抽象与边界守卫

- **L0 `PlatformHost`**（[platform/host/](../../packages/worker/src/platform/host/index.ts)）：封装 `capabilities`（`caseInsensitiveEnv`、`caseInsensitivePaths`、`hasNativeSandbox`、`supportsManagedCliInstall`、`dirLinkKind`、`ipcKind`、`hidesChildWindow`、`pathDelimiter`）与纯 OS 原语（`getEnv`、`userHome`、`resolveExecutable`、`createLink`、`sameLinkTarget`、`removeTree` 带 Windows `EBUSY` 退避重试、`spawnProcessGroup`、`signalProcessTree`、`listMarkedProcesses`、`osDescriptor`）。
- **L0 `PlatformKeyring`（克制被动版）**（[platform/keyring/](../../packages/worker/src/platform/keyring/index.ts)）：仅做只读诊断、Linux 无桌面 keyring 初始化与 OS 沙箱放行声明；macOS Keychain 软链与 Linux D-Bus 探测从 `antigravity.ts` / `antigravity-keyring.ts` 收口至此；Windows 走原生 Credential Manager/DPAPI，保持零介入 no-op。
- **`PlatformServiceManager`**（[install/service/](../../packages/worker/src/install/service/index.ts)）：将 `install/service.ts` 的 20 处 `process.platform` 分支拆为 `darwin.ts`（`launchd`）、`linux.ts`（`systemd`）、`win32.ts`（Task Scheduler），并在 `passthroughKeys` 补齐 `FOUNDRY_ANTIGRAVITY_BIN`。
- **`ExecutionServiceBackend`**（[execution-host/backends/](../../packages/worker/src/execution-host/backends/index.ts)）：将 `execution-host/service.ts` 的三端启停逻辑拆为 `darwin/linux/win32` 后端，并为 Windows 执行主机透传 `USERPROFILE`/`LOCALAPPDATA`/`APPDATA`/`FOUNDRY_ANTIGRAVITY_BIN`。
- **`Resource` 与 `Device` 对齐**：[device.ts](../../packages/worker/src/device/device.ts) 切到 `currentPlatformHost.osDescriptor()`；[resource-pool.ts](../../packages/worker/src/resources/resource-pool.ts) 移除重复的 `/proc` 与 `/bin/ps` 扫描，切到 `currentPlatformHost.listMarkedProcesses()`。
- **永久平台边界守卫**（[audit-module-boundaries.mjs](../../scripts/audit-module-boundaries.mjs)、[module-boundaries-baseline.json](../../scripts/module-boundaries-baseline.json)）：新增 `auditWorkerPlatformBoundaries()` 与 `platformLeaks` 只减不增基线（已从 67+ 缩减至 57），阻止后续迭代在平台适配文件之外新增 `process.platform` 分支。

### Windows 能力齐平与真实 Bug 修复

- **Antigravity (`agy.exe`) 支持 Windows**（[antigravity.ts](../../packages/worker/src/harness/native/antigravity.ts)、[native-cli.ts](../../packages/worker/src/harness/native/native-cli.ts)、[native-cli-install.ts](../../packages/worker/src/harness/native/native-cli-install.ts)、[acp-client.ts](../../packages/worker/src/harness/agent-runtime/acp-client.ts)、[antigravity-inspection.ts](../../packages/worker/src/harness/native/antigravity-inspection.ts)）：
  - 支持按 `FOUNDRY_ANTIGRAVITY_BIN` → Foundry tools `agy.exe` → `%LOCALAPPDATA%\agy\bin\agy.exe` → `PATH` 查找；
  - Windows 官方安装命令为 `irm https://antigravity.google/cli/install.ps1 | iex`，且 `native-cli-install.ts` 不再在 Windows 上误调 `bash`；
  - Windows 上保留原生 `USERPROFILE`/`APPDATA`/`LOCALAPPDATA`，仅用 `--gemini-dir` / `--app-data-dir` 隔离 profile 与 Workspace Skill Scope；
  - `AcpClient` 与 `readAntigravityQuota` 经 `nativeCliInvocation` + `windowsHide: true` 启动，兼容 `.exe` 与 `.cmd`。
- **修复 Codex Skills Windows `EPERM`**（[codex-native-skills.ts](../../packages/worker/src/skills/codex-native-skills.ts)）：改走 `currentPlatformHost.createLink(..., "dir")`（Windows 自动用 `junction`，普通权限用户立即可用）；同时在 `win32.ts` 对无符号链接权限的普通用户文件链接安全回退复制。
- **修复 Windows CI 历史偶发 `EBUSY`**（[windows-execution-host.test.mjs](../../packages/worker/test/windows-execution-host.test.mjs)）：清理目录改用 `currentPlatformHost.removeTree(tmp)` 退避重试。
- **扩充真实 Windows CI 回归面**（[windows-worker.yml](../../.github/workflows/windows-worker.yml)）：新增 `platform-host.test.mjs`、`antigravity-subagents.test.mjs`、`provider-proxy.test.mjs`、`native-quota.test.mjs`。

## 3. 验证记录

- 本地 Worker 构建、类型检查与 56 项专项测试（52 pass / 0 fail / 4 Windows-only skip）：覆盖 `platform-host`、`module-folders`（含新增平台边界守卫单测）、`antigravity-native`、`antigravity-subagents`、`antigravity-keyring`、`antigravity-turn`、`runtime-isolation`、`windows-native-cli`、`service-stack`、`provider-proxy`、`native-quota`。
- 边界与契约审计：`pnpm audit:modules`（0 violations、57 platform leaks 基线）、`pnpm audit:contract` 全绿。
- GitHub PR CI（含 `Verify/*` 与真实 `windows-latest` 跑通扩充后的 `Windows Worker` 套件）：见对应 PR 记录。

## 4. 已知边界与待本人验收步骤

- **已知边界**：Windows OS 沙箱（`readonly_agent` / `writable_tree`）作为独立二期，保持 fail-closed；普通 Chat、Antigravity、Codex、Claude、Compute、Browser Use、Computer Use 在 Windows 均可用。
- **Windows 真机验收步骤**：
  1. PowerShell 安装 `agy.exe`（`irm https://antigravity.google/cli/install.ps1 | iex`）并完成 Google 登录。
  2. 在已配对 Windows 设备上检查 Antigravity 识别与版本、发起对话并触发原生 `invoke_subagent` 与工作区 Skill 挂载，确认不破坏本机 `git`/`ssh` 与 Windows Credential Manager 登录态。
  3. 在同一 Windows 设备用 Codex 发起带工作区 Skill 的会话，确认 `.agents/skills` 通过 junction 正常挂载且无 `EPERM`。

## 5. 补充迭代：Windows 一键接入脚本与双击 `.cmd` 安装器

- **问题**：此前在 Web 端「添加设备 → Windows」仅提供 `npx.cmd` 命令，要求用户手动提前安装 Node.js 20+、Git for Windows 并粘贴命令，需要 4 步才能把一台新 Windows PC 接入 Foundry。
- **实现**：
  - **Server 公开引导脚本**（[worker_install_ps1.go](../../apps/server/internal/httpapi/worker_install_ps1.go)、[routes.go](../../apps/server/internal/httpapi/routes.go)、[auth.go](../../apps/server/internal/httpapi/auth.go)）：暴露公开路由 `GET /api/worker/install.ps1`（PowerShell 5.1+ 兼容，显式 TLS 1.2），自动拦截管理员权限运行并给出清晰提示，检测缺失时经 `winget` 安装 Node.js LTS 与 Git for Windows 并原地刷新会话 `PATH`，实时拉取本机 `/api/worker/release`（优先使用版本化包 URL）完成 `foundry-worker install`，最后自动执行 `status` + `doctor`。
  - **Web 一键下载 `.cmd` 与单行 PowerShell**（[worker-commands.ts](../../apps/web/src/lib/worker-commands.ts)、[add-device-dialog.tsx](../../apps/web/src/features/devices/add-device-dialog.tsx)、中英文 `devices.ts`）：在 Windows 配对弹窗提供主按钮 **下载一键安装脚本 (.cmd)**（生成带一次性配对令牌的 `foundry-setup-windows.cmd`，经环境变量安全传参、启用 UTF-8 `chcp 65001`、显式 TLS 1.2 并在末尾 `pause` 保留日志），同时保留一行 PowerShell 命令供习惯终端的用户直接复制。
- **验证与部署证据**：
  - Web 单测（[worker-commands.test.mjs](../../apps/web/test/worker-commands.test.mjs)）：9/9 通过；`pnpm typecheck` 与全部 15 项 `pnpm audit:ui` 通过。
  - Go 接口测试（[worker_packages_test.go](../../apps/server/internal/httpapi/worker_packages_test.go) `TestWindowsInstallScriptPublicRoute` 等）：远程 `byte-dev` 全绿。
  - 已部署至 `dev`（Server `e5fa559ace66`、Web `b3ffaeeeb3f1b9a0`），公网 `https://dev.foundryapp.app/api/worker/install.ps1` 实测 HTTP/2 200（5,283 bytes，`text/plain; charset=utf-8`）。

## 6. 补充迭代：Windows 产品内一键安装 Agent CLI 闭环

- **问题**：此前 `PlatformHost.win32` 将 `supportsManagedCliInstall` 置为 `false`，导致在 Foundry 的 Devices / Readiness 页面点击安装 Claude Code / Codex / Antigravity 时被拦截并要求手动去终端安装；同时 `worker_install_ps1.go` 结尾残留了手动装 Agent CLI 的命令行提示。
- **实现**：
  - 清理 [worker_install_ps1.go](../../apps/server/internal/httpapi/worker_install_ps1.go) 结尾文案，只专注注册 Device，引导用户在 Foundry Devices 页面直接安装与管理 Agent CLI。
  - 将 `PlatformCapabilities` 拆清为 `supportsManagedCliInstall`（三端均为 `true`）与 `supportsManagedSkillTools`（`win32` 为 `false`，保持 Skill 工具二进制安装 fail-closed）。
  - 打通 Windows 产品内 Agent CLI 安装与校验链路：
    - [native-invocation.ts](../../packages/worker/src/harness/native/native-invocation.ts)：支持本地 `npm --prefix` 生成的 `node_modules/.bin/{claude,codex}.cmd` 直接直连 `claude.exe` / `cli.js` / `bin/codex.js`，避免经过 `cmd.exe`；
    - [adapters.ts](../../packages/worker/src/harness/agent-runtime/adapters.ts) 与 [codex-compatibility.ts](../../packages/worker/src/session/runner/codex-compatibility.ts)：`npm`、`--version`、`resolvedPath`、`.bin/<id>.cmd`、隔离校验环境（保留 `SystemRoot`/`COMSPEC`/`PATHEXT`/`CLAUDE_CODE_GIT_BASH_PATH` 且隔离 `USERPROFILE`/`APPDATA`/`LOCALAPPDATA`）、Claude SDK 校验注入 `nativeClaudeSpawn`、`currentPlatformHost.removeTree` 全链路兼容 Windows；
    - [native-cli-install.ts](../../packages/worker/src/harness/native/native-cli-install.ts)：`npmAvailable` 经 `nativeCliInvocation`、`officialInstall` 在 Windows 走 PowerShell 5.1+（显式 TLS 1.2，支持 Antigravity `install.ps1` 等官方安装器），且 `FOUNDRY_NATIVE_CLI_INSTALL_COMMAND` 三端一致。
- **验证**：本地 Worker 35 项测试（31 pass / 0 fail / 4 Windows-only skip）、`pnpm audit:modules`（0 violations、57 platform leaks）、`pnpm audit:contract` 全部通过；已将 `runtime-install-missing.test.mjs` 纳入 `.github/workflows/windows-worker.yml` 在真实 `windows-latest` 上验证。

## 7. 补充迭代：install.ps1 遇到已下线的淘宝 npm 镜像

- **问题**（2026-12-05 本人 Windows 实机）：一键安装在 `npx foundry-worker install` 阶段失败，`npm error CERT_HAS_EXPIRED … https://registry.npm.taobao.org/ajv`。根因是本机 npm 用户配置的 `registry` 仍指向淘宝旧镜像：该域名 2022 年停用，证书已于 2024 年过期，任何 npm 下载都会失败。Foundry 包本身由 Server 提供，但依赖仍从用户配置的 registry 拉取。
- **修复**（[worker_install_ps1.go](../../apps/server/internal/httpapi/worker_install_ps1.go)）：新增 `Repair-RetiredNpmRegistry`，只在 `npm config get registry` 为 `npm.taobao.org` / `registry.npm.taobao.org` 时，把用户 npm 配置改为官方后继 `https://registry.npmmirror.com/` 并提示，同时设置本次会话 `npm_config_registry`（覆盖来自环境变量的配置）。改写用户配置是为了让 Worker 之后在 Devices 页安装 Agent CLI 时同样可用。其他 registry 不动。
- **验证与部署**：`TestWindowsInstallScriptPublicRoute` 通过；dev Server `898a79c5bc18`（回滚副本 `foundry-server.pre-npmreg`），公网 `install.ps1` 已含新函数，`/healthz` 200；`registry.npmmirror.com/ajv` 200，`registry.npm.taobao.org` TLS 校验失败（与报错一致）。本机无 PowerShell，脚本未在 Windows 上执行。
- **验收**：在同一台 Windows 上重跑原一行命令，应先看到黄色 `npm registry … is retired … switching` 提示，然后完成安装配对，设备在 Foundry 显示 Online；`npm config get registry` 显示 `https://registry.npmmirror.com/`。

## 8. 补充迭代：新配对 Windows 设备上远程命令找不到系统程序、Agent 列不出设备

- **问题**（2026-12-06 本人新配对 LG-GRAM，Windows 10 19045）：(1) 会话租用这台设备的 compute 后，`cmd.exe`、`hostname` 都报 `command_not_found`；子进程 PATH 只剩 `C:\Users\wind-\.foundry-tools\bin`。(2) 设备上还没有 workspace 时，`list_resources` 不列这台设备，但 `acquire_resource` 用资源 ID 可以租到。
- **根因**：(1) `daemon/handlers/resources.ts` 把 `process.env` 复制成普通对象，Windows 上的键是 `Path`，代码读 `env.PATH` 得到 undefined，又新写一个 `PATH`=工具目录；`compute.ts` 把键名转成大写合并时，后写的 `PATH` 覆盖了完整的 `Path`。会话环境（`session-ambient.ts`）早就处理过这个问题，compute 这条路径漏了。(2) `listResourcesForMCP` 按「能看到的 workspace 所在设备」过滤，租用（`resourceHolder`）按「本人拥有的设备」放行，两边规则不一致。
- **修复**：compute 环境在 Windows 上按不区分大小写读写 PATH（导出 `withWindowsEnv`）；`withManagedTools` / `toolEnvironment` 按平台切分 PATH；`list_resources` 对会话也列出本人拥有的设备。
- **验证与部署**：Worker 测试（`run-worker-tests.mjs`：windows-exec、managed-tools、compute）26 通过 / 1 Windows-only 跳过；Go `TestListResources*` 等远程 Mac mini 通过，新测试 `TestListResourcesShowsOwnedDeviceWithoutWorkspace` 去掉修复后失败。dev Server `e0c47c61f3ad`、Worker `0.5.7-dev.535.g4b09ca55.local.1796490862`；LG-GRAM 已经 `update_worker` 更新成功；`list_resources` 能列出 LG-GRAM；在 LG-GRAM 上直接执行 `cmd.exe /c hostname && node --version && git --version` 成功，PATH 完整。
- **已知边界**：Windows 设备上报的登录服务状态固定是 `manager: none`（`service-health.ts` 只实现了 systemd/launchd）；本人已用 `schtasks` 确认两个计划任务存在，所以只是显示问题，没有修。

## 9. 补充迭代：设备页「需要设置」直接给出安装清单

- **问题**（2026-12-06 本人）：LG-GRAM 在设备列表显示「需要设置」，打开设备页没有任何指引。原因：「需要设置」表示一个智能体 CLI 都没装，可设备详情页只在「模型与账号」里写「未登录」，安装按钮只在「模型服务」页和配对弹窗里。
- **修复**：`DeviceReadiness` 增加 `runtimeSummary`（只看智能体，不含登录服务）；设备在线、属于本人、且 `runtimeSummary` 为 `needs_setup` / `installing` 时，设备详情页顶部显示配对弹窗用的同一个 `DeviceReadinessPanel`（全部安装、逐个安装、失败重试），说明装好后到「模型服务」登录；清单里已经列出的「退出登录后仍运行」和 OOM 不再重复弹提示。
- **验证**：`pnpm typecheck`、`audit:ui`（15 项）、`device-readiness` / `device-recovery` 测试（新增 `runtimeSummary` 断言）通过；dev Web `4194303836a32b77`；用 e2e-alice 登录 dev，在浏览器里改写 `GET /api/foundry-data`，模拟一台在线、三个智能体都没装的 Windows 设备：1280 浅色和 390 深色都显示清单和 4 个安装按钮，无横向溢出、无页面错误。没有点安装（模拟设备不是真设备）。
- **后续**（本人要求，未做）：设备级的安装/初始化统一放到设备页，包括 Windows 窗口控制的 cua-driver 安装与授权（现在在「资源」页）。

## 10. 补充迭代：设备级安装与设置统一放到设备页

- **问题**（2026-12-06 本人）：「设备页应该也要支持device维度的一些东西的install/initialize/setup」。cua-driver 安装/修复、macOS 授权、Windows 窗口访问、允许远程命令、共享租约数、可租用的工作区，之前只在「资源」页。
- **改动**（子会话 `sess_1796493132458762968`，本会话审查）：这些控件移到 `apps/web/src/components/resources/`，资源页和设备页「资源」标签共用同一份；设备页「资源」标签逐项显示需要设置的资源和计算资源设置。顺带修了两个原有问题：未就绪时显示本地化的缺项（「未就绪：未安装 cua-driver」），不再出现「已安装」和英文原因；只有驱动已安装时才显示「撤销窗口访问」。
- **验证**：24 个定向 Web 测试、`audit:ui` 15 项、`typecheck`、Prettier 通过；Chromium 模拟一台 Windows 设备（缺智能体 CLI、缺 cua-driver），1280 浅色 / 390 深色，键盘焦点、安装确认、忙碌、失败、重试状态都检查过；截图在 `.foundry/attachments/device-setup/v2/`。安装用拦截响应模拟，没有改真实设备。

## 11. 补充迭代：Windows Worker 更新卡在设置私有权限

- **问题**（2026-12-06 DEV-359 部署时发现）：LG-GRAM 两次 `update_worker` 都在 `installing` 步骤失败，`spawnSync …\powershell.exe ETIMEDOUT`，设备留在旧版 dev.535。
- **排查**：更新日志和 `self-update-status.json` 显示，npm 装完后，新运行时目录已经移进 `runtime\`（两个 539 目录都在），失败在写 `runtime\active.json`。私有写入默认会给父目录 `runtime\` 设置受保护、可继承的 ACL；Windows 每次设置都会改写所有子项的继承项。`runtime\` 下保留了 5 份运行时，共 52,731 项，在设备上实测设置一次要 17.2 s，超过 15 s 的超时。权限缓存只在进程内有效，所以每次更新、每次 Worker 连接（`daemon-connection.ts` 对整个 `.foundry`）都会重新设置一遍，文件越多越慢。PowerShell 本身（约 0.3–0.5 s）、计划任务的 stop/status 都不慢，已逐项实测排除。
- **修复**：`windowsPrivateAclInvocation` 的脚本先读当前 ACL，已经是本人独占的受保护 ACL 就直接退出，不再调用 `SetAccessControl`；只有不符合时才设置并复核。
- **验证**：在 LG-GRAM 上直接执行新脚本：`runtime\` 297 ms（原来 17.2 s），`.foundry` 296 ms；新建目录和文件仍被设为受保护的本人独占 ACL（`D:PAI(A;OICI;FA;;;<SID>)` / `D:PAI(A;;FA;;;<SID>)`）。`storage.test.mjs`、`windows-exec.test.mjs` 11 通过 / 1 Windows-only 跳过。
- **未做**：Windows 上旧运行时不会被清理（`pruneRuntimes` 只在 macOS/Linux 调用），每次更新都多留一份。修复后不再导致超时，但会占磁盘（LG-GRAM 只剩约 10 GiB）。

## 12. 补充迭代：Windows 更新后清理旧运行时

- **问题**：Windows 上每次更新都多留一份 `runtime\<version>+<uuid>`（每份约 1 万项），失败的激活也会留下；macOS/Linux 的 `pruneRuntimes` 在 Windows 分支没有调用，而且它的路径比较不适用于 Windows。
- **改动**（子会话 `sess_1796495733478506574`，本会话审查）：`pruneWindowsRuntimes` 在新 Worker 上线、执行宿主就绪后，并且 `active.json` 的当前版本仍是这次激活的版本时运行：保留当前版本、上一个版本，以及仍有执行宿主在用的版本；路径比较不区分大小写和斜杠方向，读不到进程时按「在用」保留；删除失败记日志后跳过，不让更新失败。新测试 `windows-runtime-prune.test.mjs` 已加入真实 Windows CI。
- **生效时机**：Windows 上的更新由已安装的版本执行，所以从带有这个改动的版本发起的下一次更新起才会清理。
- **真机验证**（LG-GRAM，2026-12-06）：dev 连续部署两个包含本改动的 Worker（A `0.5.7-dev.541.gc503fcb9.local.1796496028`、B `…1796496101`）。539→A 由旧版更新程序执行（不清理），之后 `runtime\` 有 529/535/539/A 四份；A→B 由 A 的更新程序执行，结束后只剩 B（current）和 A（previous），日志没有跳过记录；两次更新各约 1 分钟，远程命令正常，C: 剩余 10.51 GiB。其他设备不受影响（清理和 ACL 只在 Windows 上运行），仍在 DEV-359 的 539 上。
