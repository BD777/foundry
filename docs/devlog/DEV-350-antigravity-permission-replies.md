# DEV-350 Antigravity 权限模式与卡片回复

## 问题

Antigravity 的权限菜单没有接入聊天和订阅默认值。Worker 的 ACP 回合已经能接收权限回复，但 Server 拒绝向 Antigravity 当前回合发送队列消息，导致 Allow 或 Deny 被留到下一轮，当前工具调用一直等待。

## 修复

- 订阅默认值和聊天权限菜单支持 Bypass permissions，以及 agy 在 ACP 中实际提供的 Default、Accept edits、Auto 和 Plan。未配置时使用 Bypass permissions，调用 agy 的官方 ACP 参数。切换模式在该聊天下一次运行时生效。
- Antigravity 的卡片答案直接发给当前回合，共用网页和通知的答复路径。Worker 写入回复事件后再把选项交给 ACP。已结束的权限请求拒绝迟到的回复，避免其成为下一轮输入。

## 验证

- 用已安装的 agy 打开空闲 ACP 会话，逐个验证四个原生模式的切换返回值。未发起模型请求。
- Chromium 深色 390px 验证默认 Bypass permissions、切换 Accept edits、点击 Allow 和生成正确的回复载荷。真实 Server 和 Worker 路径由针对性测试覆盖。
- Server 的 `TestAntigravityPermissionReplyStaysInItsTurn` 和 `TestChatQueueSteerAndRequireIdle` 通过。Worker 的 `antigravity-turn.test.mjs` 验证 ACP 审批、回复事件和续接同一会话。Web 类型检查和三端构建通过。
- 2026-12-03 17:46（UTC+8）发布 dev Server `4fb67f4c4f4a`、Web `e81450454c7de809`、Worker `0.5.7-dev.504.g38d28264.local.1796290317`。Server 热交接后 `/healthz` 返回正常。e2e-alice 的 Chromium 加载了新版 Web，已登录的同源数据请求返回 200。
- 17:47，`sg-chaos` 的 Worker 完成更新并重连。systemd 确认新版执行宿主已运行。原执行宿主继续承载更新前的回合。权限卡片的验证使用合成对话，未使用本人订阅发起模型请求。

## 本人验收

打开 Antigravity Chat，确认权限菜单默认显示 Bypass permissions。选 Default 后发一条会触发权限询问的输入。点 Allow 或 Deny，应在当前回合继续处理，发送框不再出现答复文本。普通聊天消息仍可以等下一轮发送。
