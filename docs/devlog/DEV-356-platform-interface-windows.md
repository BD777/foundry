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
