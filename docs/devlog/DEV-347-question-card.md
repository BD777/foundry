# DEV-347 等你处理的问题卡片

## 问题

原卡片先显示一段被截断的提问，再显示用户引用、来源、回答按钮和三个关闭动作。Claude 和 Codex 在记录对话时已有问题表头和选项说明，Server 生成待办时只取了问句和选项文字。

## 调研

- GitHub 把评审请求指向具体 PR，评审表单列出 Comment、Approve 和 Request changes。卡片先标明对象，选项写明决定的含义。 [请求评审](https://docs.github.com/en/pull-requests/how-tos/create-pull-requests/requesting-a-pull-request-review) · [提交评审](https://docs.github.com/en/pull-requests/how-tos/review-pull-requests/reviewing-proposed-changes-in-a-pull-request)
- Linear Inbox 把通知与原事项关联，Triage 为分流提供 Accept、Decline、Duplicate 和 Snooze。保留原事项入口，把清理待办的动作收进菜单。 [Inbox](https://linear.app/docs/inbox) · [Triage](https://linear.app/docs/triage)
- Slack Block Kit 用独立的文字区块与交互区块，Workflow 可以等待指定按钮继续。每个选项做成一行，按钮点击就发送答案。 [Block Kit](https://docs.slack.dev/block-kit/) · [Workflow Builder](https://slack.com/help/articles/17542172840595-Build-a-workflow--Create-a-workflow-in-Slack)
- Apple 通知指南设有直接可执行的通知动作。短决策可在卡片上完成。 [Actionable notifications](https://developer.apple.com/documentation/usernotifications/declaring-your-actionable-notification-types)
- Android 通知有标题、正文、展开布局和直接回复。把自由回复放在选项之后，把补充背景做成可展开的预览。 [Create a notification](https://developer.android.com/develop/ui/compose/notifications/create-notification)
- Notion Inbox 通知指向原页面，归档等操作有单独入口。保留原消息入口，时间和送达情况放在末尾。 [Notion Inbox](https://www.notion.com/help/updates-and-notifications)
- Claude Code 把交互提问表示为短标题、问句和带说明的选项，并对工具权限单独提示。保留问题字段，权限确认继续在决定前显示命令或变更。 [交互提问](https://github.com/anthropics/claude-code/blob/main/plugins/plugin-dev/skills/command-development/references/interactive-commands.md) · [权限](https://code.claude.com/docs/en/permissions)
- Codex 的终端提问先显示问句，再给选项与自由输入区。用相同顺序显示 Codex 和 Claude 问题，也支持没有选项的问句。 [Codex 终端实现](https://github.com/openai/codex/blob/main/codex-rs/tui/src/bottom_pane/request_user_input/render.rs) · [选项与自由回答](https://github.com/openai/codex/blob/main/codex-rs/app-server-test-client/src/request_user_input_tests.rs)
- Cursor 提问可在工作进行中等待用户补充，权限模式会明确哪些操作需要批准。让卡片直接提供回答入口，保留查看原会话的路径。 [交互提问](https://cursor.com/changelog/2-4) · [权限模式](https://cursor.com/docs/agent/security/run-modes)
- NN/g 的倒金字塔与眼动研究建议把重要内容放在开头，给扫描者稳定的视觉锚点。先显示主题和问句，把背景移到后面。 [倒金字塔](https://www.nngroup.com/articles/inverted-pyramid/) · [F 型扫描](https://www.nngroup.com/articles/f-shaped-pattern-reading-web-content/)
- NN/g 对卡片的研究总结指出，结构相同的内容更适合纵向列表，便于快速比较。选项用等宽纵向行，推荐用文字标记。 [Cards](https://www.nngroup.com/articles/cards-component/)

## 实现

- 卡片顺序为主题和提问者、问句、带说明的选项与「回复…」、背景、用户原话与送达信息。「完成」「放弃」「不需要我」沿用原状态操作，菜单分别说明为不回复并标为处理完毕、放弃此请求、标为由他人决定。负责事项的帮手按既有行为收到无答案及原因。
- Claude 和 Codex 都已把 `header`、问句、选项及按索引关联的 `descriptions` 传到 `AgentQuestion`。Server 现把标题、选项说明、工具补充内容写进 `PendingQuestionDetails`。原问题仍从现有 `excerpt` 读取。启动时按原事件、消息和问题索引补齐已打开的旧卡片。找不到原事件时沿用旧卡片的可用字段。
- 待处理页、事项详情、聊天待处理栏和助理首页使用 `PendingItemCard`。背景、长问句和长选项说明可展开，用户原话单独折叠。权限审批仍在回答前显示审批对象。
- 截图中的原始问句本身把背景和「Make this change?」写在一个字段里。卡片保留原文并提供「查看完整问题」。工具独立提供的背景和对话上下文显示在背景区。
- 飞书通知从同一待办生成，使用原有 `Title`、`Excerpt` 或转交说明，并提供网页链接。普通问题仍用文字回复，审批按钮仍从单独的固定选项生成。Web 新字段没有接入飞书卡片。

## 验证与验收

计划在协调部署后，以 e2e-alice 验证两种语言、两种主题、1500 px 和 390 px。检查原始长提问、短是非题、无选项的自由回复及 Codex 问题。在事项详情、助理首页和聊天待处理栏查看同一问题。展开背景和用户原话，用键盘打开菜单，分别验证选项回答、自由回复和关闭操作。截图存于 `/tmp/dev347/`。

### 2026-12-03 预部署检查

- `pnpm typecheck`、`audit:ui`、`audit:contract`、`audit:openapi` 通过。定向 Web 测试 86 通过、1 跳过（Issues 功能关闭）。定向 HTTP API 和 SQLite 测试通过，涵盖同一事件更新、按问题索引补齐两条同标题问题时的正确匹配，以及重复迁移。
- 生产构建通过，产物已校验 SHA-256。候选 Web `305da95807cec76f`，Server SHA-256 前缀 `0a16c83588ae`，产物在 `/tmp/dev347/build/`。等待协调批次部署。
- Chromium 使用 e2e-alice 独立会话，四条合成待办只在浏览器内注入。线上旧版 `bf7d885fea4116a4` 的 1500 px 英文浅色截图为 `/tmp/dev347/before.png`。候选产物在同一浏览器中预览，得到 `/tmp/dev347/after-preview.png` 、`/tmp/dev347/after-preview-zh-390-dark.png` 和 `/tmp/dev347/item-details-preview.png`。选项点击区域覆盖整行，390 px 检查无横向溢出。线上版本和完整截图矩阵在协调部署后记录。

### 2026-12-03 Web 视觉复验

- 推荐标记跟随选项文字行内排版，说明达到四行后才在溢出时展开。卡片尾部在同一元信息行显示事项链接、时间和飞书送达，去掉与标题重复的来源。
- Web 候选 `ef8838b109f13723`。类型检查、UI 审计、生产构建通过。待处理测试 52 通过，1 跳过（Issues 功能关闭）。
- Chromium 候选预览在 1500 px 英文浅色和 390 px 中文深色均通过卡片宽度与选项点击区域检查，常规选项没有展开按钮。推荐标记在宽屏上与选项同一行，在窄屏中按行内文字自然换行。截图为 `/tmp/dev347/after-preview-v2.png` 和 `/tmp/dev347/after-preview-zh-390-dark-v2.png`。等待协调部署。

### 2026-12-03 联合发布

2026-12-03 01:21（UTC+8）随 DEV-345、DEV-346 发布 dev Web `ef8838b109f13723` 与 Server `3392c12c07f0`，标签 `dev345-347-20261203`。发布入口资源通过 SHA256 验证。Web 全量 1,428 通过、4 跳过。Chromium 使用 e2e-alice 打开「等你处理」，同源待办接口返回 HTTP 200。合成问题的交互和截图矩阵仍待验收。

### 2026-12-03 dev Chromium 验证

- 发布批次 `dev345-347-20261203`。公网 HTML 与八个 Chromium 组合均确认 Web `ef8838b109f13723`，运行中的 Server 可执行文件 SHA-256 前缀为 `3392c12c07f0`。
- e2e-alice 独立 Chromium 会话用四条浏览器内合成记录查看线上构建。长题、是非题、自由回复题和 Codex 样式题在中文、英文 × 1500 px、390 px × 浅色、深色共八个组合显示。逐个检查选项点击区域和横向溢出，均通过。是非题显示两个选项，自由回复题能打开并输入文字，Codex 样式题显示选项说明和背景。视觉记录的读取由浏览器夹具提供。
- 同一长题在待处理页、事项详情和助理首页用夹具验证。聊天栏使用独立的真实 Claude 会话 `sess_1796232485975320140`，Server 记录的问句与长题原文逐字相符，同时确认了 header 和两项说明。点击聊天栏的 **Allow the assistant to close** 后，Server 记录 `evt_01a237ce-002b-78e9-bd80-fedcda3f10b2`（2026-12-03 01:29:37 CST），Claude 在同一会话回复 `DEV347_RECEIVED Allow the assistant to close`（01:29:40 CST），待办 `pnd_1356158c-c7f3-4500-8b85-fa6f71ca5c28` 进入 `replied`。问答流程使用真实 dev 请求。
- 截图在 `/tmp/dev347/`。组合为 `{en,zh-CN}-{1500,390}-{light,dark}-live.png`。另有 `background-collapsed-live.png`、`background-expanded-live.png`、`menu-open-live.png`、`full-question-and-origin-live.png`、`item-details-live.png`、`assistant-home-live.png`、`chat-bar-live.png`、`yes-no-live.png`、`free-text-live.png`、`codex-question-live.png`、`answer-transcript-live.png`。问答回执见 `answer-evidence-live.json`。
- 合成 Claude 会话已归档，DEV-148 临时 Worker 和对应执行宿主已停止。待本人验收。
