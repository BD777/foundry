# DEV-349 Antigravity 的 Linux 钥匙串检查和安装

2026-12-03，`sg-chaos` 的 Worker 有正常的用户 D-Bus，系统没有提供 `org.freedesktop.secrets` 的软件包。Antigravity 尚未生成 Google 授权链接就退出，Foundry 却把 Worker 的报错显示成「连接中断」。

- Worker 读取 Secret Service 的默认集合和锁定状态，只读取 D-Bus 元数据。设备注册会上报缺少服务、默认集合未解锁或无法访问。
- 在 Antigravity 订阅行点击「安装 Linux 钥匙串」后，Worker 使用系统包管理器安装 GNOME Keyring 和 D-Bus 命令行工具，并在同一个用户 D-Bus 上复查。支持 apt、dnf 和 pacman。Worker 不是 root 时需要非交互式 sudo 授权。首次安装 Antigravity CLI 时也会检查并安装缺少的依赖。
- 没有默认集合或集合锁定时，设备用户需要创建或解锁钥匙串。点击「重新检查」后，页面读取新的设备状态。登录启动前再次检查依赖，失败时返回可重试的登录失败状态。

## 验证

- byte-dev Linux 上 Worker 构建通过，Antigravity 的两个定向测试文件共三例通过，覆盖缺少服务、锁定状态、复查终态和解锁后的授权入口。
- Web 类型检查通过。Server 的 `TestNativeCliInstall|TestNativeSignIn|TestSignInSubscription` 定向测试通过。
- Chromium 使用合成设备验证「安装 Linux 钥匙串 → 钥匙串未解锁 → 重新检查 → 登录」。确认安装、检查和登录三个请求都打到同一设备的 Antigravity 路由。390 px 中文深色页面无横向溢出。
- dev Server `bd50125dc535`、Web `d61e03296ec7dbdf`、Worker `0.5.7-dev.504.g38d28264.local.1796282582` 已发布。Server 健康检查通过，sg-chaos 的新版执行宿主已启动，已有回合随原宿主继续运行。通过 dev API 确认该设备在线且报告缺少钥匙串。实测发起登录返回 `failed` 和安装提示。
- sg-chaos 的非交互式 apt 安装模拟通过。15:37 通过 Foundry 触发真实安装，调用网关在 20 秒后返回 504，设备上的安装继续完成。Debian 确认 GNOME Keyring 已安装，Worker 已上报默认集合未创建。用同版本 GNOME Keyring 在隔离的 HOME 和 D-Bus 中复现，服务被 D-Bus 激活后，用 `gnome-keyring-daemon --daemonize --replace --unlock --components=secrets` 从标准输入读取密码，成功创建并解锁默认集合。本人设备上的首次解锁和 Google 授权留待本人操作。
- 16:09，确认 sg-chaos 没有现有默认钥匙串或会话密钥后，直接初始化该机的钥匙串。随机密码用 `systemd-creds` 的主机密钥加密落盘，由该机的用户服务解锁。已验证服务重启后 `Locked=false`，dev 检查默认订阅返回 `not_signed_in`。这项自动解锁配置只在 sg-chaos 生效。
- 同一设备只有一个生效的 agy 登录。订阅页移除新增档案入口，首次登录使用默认档案，已有档案仍可从原行登录。Chromium 合成测试覆盖已有档案和首次登录，两个入口均直接打开授权弹窗。Web 类型检查通过，dev Web `b529c495c68f109a` 已发布。

## 本人验收

在 dev 的「模型提供方 → 订阅 → Antigravity」查看 sg-chaos。点原有档案右侧的「重新检查」，预期显示「登录」。点击后应打开 Google 授权流程。

## 账号检查

订阅页第二次检查时带上了上次返回的配置路径和当前档案 ID。Server 要求两种选择方式只能用其中一种，因此拒绝请求。修复后，有档案 ID 的检查只按档案选择。Antigravity 的按钮改为「检查当前登录账号」。

Worker 从 agy 官方状态栏读取账号邮箱和可选套餐。在临时工作目录启动空闲 CLI，使用一次性 CLI 设置，只保留身份字段。sg-chaos 的 agy 实测能返回登录邮箱，未发起模型请求。Chromium 验证邮箱渲染和重复检查都沿用同一档案 ID。

Web 类型检查和账号检查的 7 项定向测试通过。dev Web `b24d3b472c9aed2d` 和 Worker `0.5.7-dev.504.g38d28264.local.1796289090` 已发布。该次 Web 构建的源清单包含随验证结束删除的临时浏览器测试页面，发布产物中没有该页面及其脚本。

17:14 核验 sg-chaos 已加载新版执行宿主，Foundry 实际账号检查返回邮箱和 Google AI Ultra 套餐。此检查只读取身份和模型目录。
