# DEV-341 Foundry Worker 支持 Windows

本人要求 Worker 在 Windows 上提供 shell/compute 与 Browser Use，尽量支持 Computer Use，并在 Web 的「添加设备」里提供配置指引。首版面向 Windows 11 x64。[调研与实施切片](../research/windows-worker-20261201.md)

## 问题

Worker 的安装、账号发现、进程清理和资源探测原先主要依赖 Unix 路径、权限与进程模型。Windows 上还需要验证 PowerShell 配对、用户登录后拉起服务、更新时保留旧会话，以及浏览器配置和桌面窗口权限的隔离。

## 做法

1. **CI 与测试隔离。** GitHub 托管 Windows runner 用 Node.js 22 构建 Protocol 和 Worker，测试使用临时 Windows 用户目录、状态目录和 TEMP。[Windows 工作流](../../.github/workflows/windows-worker.yml) · [测试启动器](../../packages/worker/scripts/run-worker-tests.mjs#L105)
2. **路径、ACL 和可执行文件。** 使用 Windows 原生用户目录和路径，处理 PATHEXT 与 npm 的 .cmd 启动器，用真实 NTFS ACL 验证私有文件权限。[可执行文件查找](../../packages/worker/src/platform/executable-path.ts#L10) · [权限测试](../../packages/worker/test/storage.test.mjs#L29)
3. **进程树与 compute。** 用 Windows Job Object 管理前台和后台进程树。取消、超时、租约撤销或 Worker 退出时回收子进程。保留 cmd.exe 字符串及直接 argv 两种调用方式。[Windows Job Object](../../packages/worker/src/platform/process/windows-job.ts#L122)
4. **登录自启与本地命令。** Worker 以当前用户的低权限任务在登录时启动。固定 .cmd 入口随活动版本切换，提供 status、doctor、update 和 uninstall。[Windows 任务启动](../../packages/worker/src/install/windows-service.ts#L248)
5. **执行主机与更新。** Worker、执行主机和更新助手分开运行。执行主机使用按 Windows 帐号 SID、stack 和运行时区分的命名管道。更新期间旧会话继续运行，新会话转到新主机，激活失败自动恢复保留版本。[命名管道](../../packages/worker/src/execution-host/windows-pipe.ts#L132) · [更新助手](../../packages/worker/src/install/worker-self-update.ts#L58)
6. **原生 Claude Code 和 Codex。** 识别官方 CLI 和 npm 启动器，从当前 Windows 用户读取原生配置，通过 Claude SDK 和 Codex app-server 启动会话。[原生命令启动](../../packages/worker/src/harness/native/native-invocation.ts#L13) · [原生配置目录](../../packages/worker/src/harness/native/native-runtime-paths.ts#L65)
7. **Browser Use。** 发现 Chrome、Edge 和 Playwright Chromium，每个 Foundry 会话采用独立浏览器配置目录，租约结束时回收浏览器进程。Server 和 Worker 的 Foundry 技能引用同步到修订 49。[浏览器启动与回收](../../packages/worker/src/resources/windows-browser-leases.ts#L55)
8. **Windows 打包与安装。** Web 配对命令支持通过 PowerShell 的 npx.cmd 从 Server tarball 或 npm 安装。安装前检查 Node.js、npm 和 Git，CI 使用独立临时 profile 验证两个入口。[安装入口](../../packages/worker/src/install/worker-install.ts#L601) · [打包验证](../../scripts/test-windows-worker-packages.mjs#L154)
9. **可选 Computer Use。** 固定 Cua Driver 0.69.2，校验 SHA-256、Sigstore 与 Authenticode。用户在 PC 上批准一个窗口，租约支持截图、单次左键点击、按元素输入。冷启动探测上限为 15 秒，资源探测上限为 20 秒，超时单独报错。[安装校验](../../packages/worker/src/resources/install-cua-driver-windows.ts#L17) · [桌面探测](../../packages/worker/src/resources/cua-driver-windows.ts#L226) · [窗口操作](../../packages/worker/src/resources/providers/windows-window-scope.ts#L357)
10. **Web 配置指南。** 中英文「添加设备」支持选 Windows、复制 PowerShell 配对命令、指定可选工作区，展示登录前提和本地检查命令。短命令整体换行，长路径可以折行。[Windows 前置配置](../../apps/web/src/features/devices/add-device-dialog.tsx#L272) · [配对命令](../../apps/web/src/lib/worker-commands.ts#L53)

**窗口批准（9b）。** Worker 通过 Win32 枚举桌面窗口，将窗口标题、应用名和短期选择 ID 返回给设备所有者或符合租约策略的会话。批准在当前 Windows 登录会话的置顶对话框完成，超时为一分钟。Web 和本机均可撤销。CI 脚本只在临时 runner 上通过 UI Automation 操作实际弹窗，生产 Worker 协议无自动答复字段。[EnumWindows](https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-enumwindows) · [Form.TopMost](https://learn.microsoft.com/dotnet/api/system.windows.forms.form.topmost)

## 检查

| 切片 | 结果                                                                                                                                                                                                                                                                                                                 |
| ---- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1    | Windows 首轮 6 通过；Linux 隔离探针通过，路径测试 5/5。[Windows CI](https://github.com/BD777/foundry/actions/runs/46462823942)                                                                                                                                                                                       |
| 2    | 独立 Windows 轮次 22 通过、4 失败、3 跳过。4 项失败来自临时 profile 不能加载 Get-Acl，改为用 .NET 读取真实 ACL 后 Linux 存储测试 8/8，Windows 修复由 1–4 集成轮次验证。[独立 CI](https://github.com/BD777/foundry/actions/runs/46465398089) · [修复后 CI](https://github.com/BD777/foundry/actions/runs/46468881293) |
| 3    | 独立定向检查 35 通过、5 跳过，Mac Worker 类型检查通过。Windows 进程树、撤销租约与 cmd.exe 由 1–4 集成验证。[Windows CI](https://github.com/BD777/foundry/actions/runs/46468881293)                                                                                                                                   |
| 4    | 定向 33 通过、1 跳过，Mac Worker 类型检查通过。Windows 任务注册、查询与移除由 1–4 集成验证。该集成轮次共 84 通过、19 跳过，Linux 共 94 通过、9 跳过。[Windows CI](https://github.com/BD777/foundry/actions/runs/46468881293)                                                                                         |
| 5    | Windows 88 通过、19 跳过。更新保留进行中的会话，新会话使用新主机，下一次激活失败恢复旧版本。Linux 21 通过、2 跳过。[Windows CI](https://github.com/BD777/foundry/actions/runs/46474035297)                                                                                                                           |
| 6    | Windows 43 通过、3 跳过，含 17 项原生运行时检查。Linux 25 通过、3 跳过。[Windows CI](https://github.com/BD777/foundry/actions/runs/46469802581)                                                                                                                                                                      |
| 7    | Windows 88 通过、19 跳过，含 4 项真实 Chromium 导航、点击、截图与进程清理检查。Linux 25 通过、1 跳过。[Windows CI](https://github.com/BD777/foundry/actions/runs/46469949265)                                                                                                                                        |
| 8    | Windows 111 通过、19 跳过，另有 4 项打包冒烟检查通过。Server tarball 与模拟 npm registry 都使用真实 PowerShell 安装入口。Linux 15 项定向检查和类型检查通过。[Windows CI](https://github.com/BD777/foundry/actions/runs/46477752587)                                                                                  |
| 9    | Windows 真实 Driver 验证 MCP 握手、列窗、截图和后台输入，Worker 正确识别 runner 的提升权限并拒绝。Linux 43 项定向检查通过，Server 资源测试和 Web Resources 检查通过。[Windows CI](https://github.com/BD777/foundry/actions/runs/46473565314)                                                                         |
| 10   | 初版 8 项，最后与 Resources 合跑 28 项通过，CanWendeMac-mini 的 Web 类型检查和生产构建通过。Chromium 使用模拟配对数据，检查双主题及中英文桌面和 390px 布局，核实实际等宽字体渲染。                                                                                                                                   |

- **合并前集成。** Linux Worker 类型检查通过、177 通过、15 跳过，Go 资源和技能检查 8/8，协议 91/91，连接器扩展 23/23。契约、生成契约、模块边界和格式检查通过。后续针对 MCP 说明限制的 4 项 Go 测试与探测预算和窗口操作的 12 项 Worker 测试通过。
- **最终集成。** PR #324 的 Go、Web、packages 和 Windows 检查通过。最终提交 709064ab 的两次手动 Windows 运行各 111 通过、19 跳过、0 失败，各通过 4 项打包冒烟检查。[PR 检查](https://github.com/BD777/foundry/actions/runs/46484777398) · [PR Windows CI](https://github.com/BD777/foundry/actions/runs/46484777528) · [Windows 复跑 1](https://github.com/BD777/foundry/actions/runs/46484765197) · [Windows 复跑 2](https://github.com/BD777/foundry/actions/runs/46484771472)
- **窗口批准（9b）。** 分支 `work/win-cua-approve` 的代码提交 `c78bc4a8` 通过 Windows CI，119 项通过、19 项跳过、0 项失败，另通过 4 项打包冒烟检查。真实 Windows 测试验证列窗、本机拒绝、超时、允许、对获批窗口截图、后台输入和撤销。Linux Worker 51/51、Go 9/9、Web 35/35，Worker 与 Web 类型检查、Web 生产构建、契约和模块审计通过。Chromium 使用合成设备核验键盘操作、等待与结果反馈，以及 390px 英文深色和中文浅色布局。[Windows CI](https://github.com/BD777/foundry/actions/runs/46500958625)

## 部署

- [PR #324](https://github.com/BD777/foundry/pull/324) 合入为 7ecda189。与 DEV-340 一起部署到 dev，标签 dev341。Server `176f035a0eb9`、Web `a31d53f10c86fff9`、Worker `0.5.7-dev.484.gc9835cfe`。
- Worker 包已提供下载。部署交接时 CanWendeMac-mini 与 sg-chaos 已更新，byte-dev 正在更新。
- 回滚副本为 Server 的 `foundry-server.pre-dev341`、Web 的 `releases/dev341/previous-20261130T191137Z`、Worker 的 `release.json.pre-dev341`。

## 限制

- Windows 目标为 11 x64。需 Foundry OS 沙箱的会话在 Windows 上仍会拒绝启动。CI 的 Windows Server runner 和 CLI 测试替身覆盖了安装与原生协议路径。本人 PC 的真实登录、交互桌面与浏览器仍待验收。
- Computer Use 只作用于本机批准的单个窗口，要求正常解锁的桌面、标准权限 Worker 与可操作的同级窗口。输入只在后台发送。像素点击使用当前截图，文字输入使用当前界面元素，覆盖、关闭或身份变更会阻止继续操作。
- npm 入口用打包产物和测试 registry 验证，dev 通过 Server 包提供版本。完整清除本机状态时，从原来的 npx.cmd 安装入口运行 `uninstall --purge`。本地 .cmd 会随清除删除自身。

## 验收步骤（本人 Windows 11 PC）

1. 用将运行 Worker 的标准 Windows 用户打开 PowerShell。安装 Node.js 22 x64 和 Git for Windows（`winget install --id Git.Git -e --source winget`），运行 `node --version`、`npm.cmd --version`、`git --version`。预期：三条都输出版本，Node.js 为 v22.x。
2. 安装 Claude Code（`winget install Anthropic.ClaudeCode`）与 Codex（`npm.cmd install -g @openai/codex`）。用同一 Windows 用户执行 `claude auth login`、`claude auth status`、`codex.cmd login`、`codex.cmd login status`。预期：两个 CLI 都已登录，Codex 的 auth.json 在用户 .codex 目录或 CODEX_HOME 下。如果 Codex 使用系统凭据库，在其 config.toml 顶层设 `cli_auth_credentials_store = "file"` 后重新登录。
3. 在 dev 打开 **设备 → 添加设备 → Windows**，生成配对命令，可填入带空格的测试工作区路径。复制整行到该 PC 的 PowerShell 执行。预期：设备上线，工作区可用。本机运行 `& "$env:USERPROFILE\.foundry\bin\foundry-worker.cmd" status` 和 doctor 显示 Worker 正常。
4. 关闭安装所用的 PowerShell，刷新 Web 设备页。预期：设备仍在线。随后注销 Windows 用户并重新登录，不打开 PowerShell。预期：设备自行上线。
5. 在该设备的测试工作区各启动一轮 Claude Code 与 Codex 会话，请两者各读出一个测试文件首行，并让其中一轮通过 compute 在临时目录执行 `echo dev341-compute`。预期：两轮正常完成，文件首行正确，compute 返回该文本且退出码为 0。
6. 让会话通过 Browser Use 打开 https://example.com，读出页面标题并截图。预期：标题为 Example Domain，截图可读。结束会话后该浏览器实例退出，个人浏览器窗口保持原状。
7. 可选，在设备的「资源 → 电脑操控」安装 cua-driver。打开一个可输入文本的普通权限测试窗口。在 Web 点击「选择窗口」并按应用名和标题选中该窗口，或让会话在申请租约时选择窗口。Windows 电脑上会弹出带应用名和窗口标题的置顶确认框。点击「Allow（允许）」后资源就绪，租约只列出获批窗口。选择「Deny（拒绝）」或等待一分钟，预期请求结束且无新增授权。让会话截图、单击输入框并输入测试文字。另一窗口有焦点且未遮挡测试窗口时，预期操作不抢焦点。在 Web 点击「撤销窗口访问」、本机运行 `foundry-worker computer-use deny-window` 或关闭获批窗口后，预期后续操作被拒绝。[Windows Forms 模态对话框](https://learn.microsoft.com/dotnet/api/system.windows.forms.form.showdialog)
8. 保持一轮测试会话运行，在另一个 PowerShell 窗口执行 `& "$env:USERPROFILE\.foundry\bin\foundry-worker.cmd" update`。预期：当前会话继续到结束，设备在线，有新版本时新会话使用新运行时。若 dev 已是最新版，应报告无需更新，跨版本接力等下一版再验。
9. 验收结束后执行 `& "$env:USERPROFILE\.foundry\bin\foundry-worker.cmd" uninstall`，再运行 status 并重新登录一次。预期：本机服务显示未安装，设备离线且不再登录自启。Web 中保留离线设备条目，可从设备页移除。

## 时间线（北京时间）

- 2026-12-01 凌晨：完成 Windows 调研、10 个切片与 Web 指南。在集成中解决原生分支旧基线冲突、打包安装与卸载验证、MCP 文案超限和 Windows 探测超时。
- 2026-12-01 02:45：PR #324 合入 main。
- 2026-12-01 03:11：以 dev341 部署 DEV-341 与 DEV-340，保留 Server、Web 与 Worker 回滚副本。待本人在 Windows 11 PC 上验收。
