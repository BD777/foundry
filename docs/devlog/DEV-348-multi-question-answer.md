# DEV-348 等你处理：多题一起回答

## 事故与原因

2026-12-03 11:37:51，`sess_1796268235116621737` 的异步调用 `call_sjxmq2uibiftnf8zgwjlu57h` 收到一条只含索引 0 的回答。6 秒后，Claude 在会话里确认只收到「草稿给我，我自己发」，另外两题无回答。

- **Web。** DEV-347 之前，聊天栏已只把当前待办传给卡片，卡片的选项按钮直接调用 `send(label, option)`（`git show HEAD:apps/web/src/features/pending/pending-chat-bar.tsx` 第 119–122 行，`pending-item-card.tsx` 第 340–352 行）。`pendingReplyText` 只构造一个问题（同基线的 `pending-model.ts` 第 287–295 行），编码器从索引 0 开始。DEV-347 沿用了这个发送行为。
- **Server。** 原生会话事件有 `Questions[]`。`pendingItemsFromEvent` 为每题建一条待办，索引已写入去重键（原 `pending_items.go` 第 369–390 行）。原 `answersByItem` 只取回复里的调用 ID，丢掉索引（第 124–169 行）。`answeredBy` 按同一个消息 ID 匹配所有题（第 279–284 行），首题的回复因此把三个待办都标记为已回答。

## 修复

- Web 按会话和调用合并待回答的题，按原索引展示全部题。每题提供可更改的选项或自由文本，界面标明选中状态。填完全部可见待答题后，「发送回答」发送一条包含各题索引的消息。单题仍用原先的一键回答，余下单题也保留其原索引。
- Server 从现有去重键投影 `questionIndex`，无需迁移。按调用 ID 和索引结算，每题记录自己的答案。低版本客户端或其他入口发送部分回答时，被跳过的题保持打开。飞书和助理按单题生成回复时也保留索引。
- 待处理页、聊天栏、事项详情和助理首页使用同一个组件。Codex 的 `request_user_input` 支持 `questions[]`，沿用与 Claude 相同的回复信封和组题路径。

## 验收

协调部署后使用 e2e-alice 发起真实三题 AskUserQuestion。确认任意单题选择都不发送消息，最后一题完成后才可发送。回读会话事件确认一条回答包含三个索引，三条待办各保存对应的答案。检查中文、英文 × 390 px、1500 px × 深浅主题，及四个入口中的同组问题。

### 2026-12-03 预部署检查

- Web 测试 88 通过、1 跳过（Issues 功能关闭）。回归测试覆盖选中一题不发消息、修改选中项、自由文本、三题全填后只发送一次，以及余下单题一键回答仍用原索引。定向 Go 测试确认部分回复只结算指定题，各题分别保存答案。
- `pnpm typecheck`、`audit:ui`、`audit:contract`、Server 和 Web 生产构建通过。候选 Web `010080f7b3136a43`，Server SHA-256 前缀 `b5e94652b4f4`，产物 `/tmp/dev348/build/`。
- e2e-alice Chromium 载入候选前端和三题浏览器夹具。四处均显示同一张卡片及 1/3、2/3、3/3。点击首题后发送按钮仍禁用，无提交。预览见 `/tmp/dev348/{needs-you,item-details,chat-bar,assistant-home}-preview.png`。真实原生会话及主题和尺寸矩阵在协调部署后验证。

### 2026-12-03 预览反馈修正

旧候选的自由回复框已经渲染，初始高度为 56 px。它误用了聊天输入框的透明无边样式，且只有无障碍名称，因此页面上看起来是空白。多题表单改用有可见标签和边界的共享输入框，初始约两行，随内容增高。多题选项使用共享 Radix 单选组，保留键盘选择及选中标记。单题选项的一键发送继续显示箭头。

候选 Web `5e9fc2905c7f79d9` 的类型检查、UI 审计及生产构建均通过。待处理测试 54 通过、1 跳过（Issues 功能关闭）。e2e-alice Chromium 在 1500 px 浅色和 390 px 深色验证了可见标签、输入框从 52 px 增长至 104 px、键盘选择、选中和悬停颜色有区别，以及填完全部三题才启用发送。候选截图为 `/tmp/dev348/needs-you-preview-v2.png`、`needs-you-preview-390-dark-v2.png`，单选加未完成文字见同目录 `needs-you-in-progress-preview-v2.png`、`needs-you-in-progress-preview-390-dark-v2.png`。

待回答时发送按钮保持禁用，三题填写后使用主按钮样式。候选 Web `cee40e5fff36187a`，类型检查、54 项待处理测试和生产构建通过。390 px 深色 Chromium 截图见 `/tmp/dev348/needs-you-preview-390-dark-v3.png`。

### 2026-12-03 联合发布

- 12:10（UTC+8）发布 `dev348-20261203`，Server SHA-256 前缀 `a0db67c623fa`，Web `cee40e5fff36187a`。合并 Go 检查、协议构建及测试、Web 类型检查、Prettier 和审计通过。Node 26 下侧栏测试子进程收到 SIGKILL。按发布 CI 使用的 Node 22 重跑同一组 Web 测试，404 通过、3 跳过、0 失败。
- Server 平滑交接，健康检查和 Web 版本通过。发布后两分钟未见 panic 或重复闲置事实，19 条原有系统信号均保留。发布前 3 条运行中会话保留，2 条继续运行、1 条完成。构建和检查在 CanWendeMac-mini 上运行。
- e2e-alice 的 Chromium 打开新版本事项页，事项、回顾、待处理接口均返回 HTTP 200。真实三题回答并回读原生会话事件仍待验收。

### 2026-12-03 dev 原生会话复验

- 发布批次 `dev348-20261203`。已核对公网 HTML 的 Web `cee40e5fff36187a`，运行中 Server 可执行文件的 SHA-256 前缀为 `a0db67c623fa`。使用 e2e-alice 的 DEV-148 合成工作区及其配置的 Claude。待处理、队列与会话均走真实 dev。浏览器仅覆盖临时界面的语言选择。
- 三条真实 Claude 会话各发出一个三题 AskUserQuestion，Server 收到的选项数均为 2、0、2。Claude 原生工具校验拒绝了空选项的自由题，Foundry 仍记录并展示该调用，以下验证走异步回复路径。Claude 在收到回答的后续回合回显了实际收到的内容。
- 待处理页的会话 `sess_1796271298765965016`。只选第一题后，三题仍为 `open`，队列空，输入事件 ID 与选择前相同。**发送回答**后只有一条回答事件 `evt_01a23a1e-2168-72f0-858b-b9e0198fb3b2`（12:16:22 CST），其索引及答案为 `0: Send drafts to me`、`1: The weekend lead`、`2: Use staging`。三题分别保存对应答案，状态均为 `replied`。
- 聊天栏的会话 `sess_1796271314207609393` 重复该过程。首次选择没有提交，事件 `evt_01a23a1e-6a60-7172-a564-4a1535c2539c`（12:16:41 CST）一次带齐三题，三题均结算。两条会话均回复 `DEV348_RECEIVED` 并列出三份答案。
- 部分回复会话 `sess_1796271313981810989` 经真实队列 API 发送旧版形式的单索引消息。事件 `evt_01a23a1d-e3e6-7839-bd56-1e61a279cf0d`（12:16:07 CST）只带索引 0。该题进入 `replied`，另外两题保持 `open` 且无答案。
- 截图与回读证据在 `/tmp/dev348/`，包括 `needs-you-en-1500-light-live.png`、`needs-you-zh-390-dark-live.png`、`needs-you-transcript-live.png`、`chat-bar-mid-answer-live.png`、`chat-bar-transcript-live.png` 和 `*-evidence-live.json`。三条合成会话均已归档，无归档阻挡。本人已验收多题回复。

### 2026-12-03 DEV-348b

旧 Worker 在 Claude 的助手消息里看到拟议的 `AskUserQuestion` 就发布题目。Server 收到题目便登记待办并安排通知，早于原生工具对空选项的拒绝。Worker 现从原生校验通过后的 `canUseTool` 回调发布，失败调用没有待办或飞书通知。Codex 的 `request_user_input` 已从 app-server 的输入请求发布。Claude Code 2.1.295（默认与 Full access）确认无效三题报错且未回调，有效三题回调一次并收到答案。协调发布需更新提问设备上运行 Claude 的 Worker。

Worker 构建与 29 项 Claude、Codex、会话流测试在 Linux 通过，macOS 测试沙盒无法识别进程所有者。Go 待处理与会话问题定向测试通过。原生校验日志在 `/tmp/dev348b/claude-native-order*.log`。发布后用合成会话复验无效调用在待处理页和飞书均无条目，有效三题照常可答。

### 2026-12-03 DEV-348b Worker 发布

- 12:29（UTC+8）发布 `dev348b-20261203`，Worker `0.5.7-dev.504.g38d28264.local.1796272010`。Server 和 Web 延用已发布版本。Linux 构建、Prettier 和模块审计通过。合并 Worker 测试 457 通过、2 跳过、1 失败。已安装 Codex CLI 0.172.0 的归档测试在第 603 行找不到已归档的合成文件。移除本次五个改动文件的差异后，同一 runner 上重现相同 ENOENT。
- sg-chaos 和 byte-dev 通过 Worker 自更新上线。两台设备都验证到新版本的执行主机进程。sg-chaos 的旧执行主机保留正在运行的回合。更新后预先记录的三条回合仍运行，之后其中两条收到 Claude 周额度错误。
- e2e-alice 的合成会话 `sess_1796272300370078988` 使用新 Worker 启动 Claude Agent SDK，模型在发出工具调用前返回周额度错误。真实无效提问、飞书通知和有效三题回复均待复验。该会话已归档，临时 Worker 已停止。原生默认及 Full access 的有效与拒绝调用记录仍见 `/tmp/dev348b/claude-native-order*.log`。
