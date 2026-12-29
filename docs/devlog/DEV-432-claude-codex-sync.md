# DEV-432 Claude 与 Codex 能力同步

本人 2026-12-29 要求：看看各家 agent 有没有更新、有没有新功能，chat 也同步它们的能力。本项负责 Claude 和 Codex（roadmap RT-7、RT-8），Antigravity 见 DEV-431。

对齐到：Claude Code 2.1.358（stable 2.1.352）/ Agent SDK 0.3.358；Codex 0.180.0。

## 做了什么

### Claude

- **切换账号后继续对话**：Claude Code 2.1.341 起，`claude -p` 可能拒绝继续另一个账号开始的会话（逐步放开）。在 Foundry 里换账号已经是本人的选择，所以所有 Claude 启动都带 `CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG=1`。
- **定时任务寿命**：2.1.330 起循环定时可以活 30 天，此前 7 天。设备记录 `CronCreate` 返回的 `maxAgeMs`（0 为永不过期），没有返回的仍按 7 天。Worker 补投、Server 会话状态、「工作」里的到期时间和 Web 用同一个值。
- **安全策略换模型时有提示**：`model_refusal_fallback` 以前被丢掉，现在显示一条提醒，写明从哪个模型换到哪个、整个对话还是只有一次子代理请求。
- **进度说明**：`tool_progress` 带上工具自己的说明；等待慢 Hook 时显示「正在运行 Hook」，不再像是在用工具。
- **上下文进度条按真实压缩点显示**：每个模型首次响应后和每轮结束后，用 SDK 的 `getContextUsage({ detail: "summary" })` 问 Claude 在多大时自动压缩（本地估算，不调用模型），记为 `compactAt`。进度条和「快满了」按它算；用到模型窗口 95% 才算「已满」。Claude 自己的压缩设置没有改。
- **转发的插话标明不是本人输入**：其他会话或 Foundry 送进一轮的消息带 `isSynthetic: true`。否则在 auto 模式下，Claude 会把它当成本人的授权。

### Codex

- **审批**：0.180 在 workspace-write + on-request 下默认由 Codex 自己的审核代替本人决定。现在「按请求」明确要求问本人（`approvalsReviewer: user`）；新增「自动审核」选项（`auto_review`）。自动审核的结果和理由显示在对话里。
- **`persistent` 与休眠**：effort 有名称；`sleep` 显示为「休眠中」和时长；休眠不再误报超时，也不计入 12 小时上限（有明确预算的一轮仍按实际时间算）；其他会话的消息可以唤醒它，不必等满 15 分钟；休眠时间不算作模型用时。
- **MCP 进度**：长调用显示最近一条进度，每秒最多一条。
- **问题回复**：问题文字和 id 里的 `$`、`@` 写成 JSON 转义，和 Codex 自己的应用一致，问题里的 `$name` 不会触发 skill；回答保持原样。TypeScript 与 Go 两处构造都改了。
- **生成的图片**：显示保存路径和提示词，不再显示原始 JSON（里面有 base64 图片数据）。
- 协议契约测试补上 `config/mcpServer/reload`、`mcpServerStatus/list`、新通知、审核者取值，以及 `sleep` / `imageGeneration` 的字段。

## 查证

- **`x-api-key`（调研结论不成立，没有做）**：调研说 2.1.353 起自定义端点不再收到 `x-api-key`。用本地假端点抓请求头，2.1.352 和 2.1.358 在 `ANTHROPIC_AUTH_TOKEN` + 自定义地址下都只发 `Authorization`；用 Foundry 的启动环境经 SDK 跑也一样。所以升级对 Foundry 没有影响。只认 `x-api-key` 的端点今天就连不上（模型列表两种头都发，所以列表能成功），这是原有缺口。
- **压缩点**：本机转录里，claude-opus-5-5 在 12-17 前约 967K 压缩（11 次），之后约 367K（13 次，另有 1 次在 826K）。经 Foundry 的连接适配器跑最小一轮，`autoCompactThreshold` 为 367,000。同样的连接在发消息前报的是 967,000，所以只在首个模型请求之后询问。
- **`isSynthetic`**：真实一轮里，带标记的插话照常送达模型，`UserPromptSubmit` Hook 也照常触发，定时识别不受影响。
- **Codex**：审批默认值见 openai/codex #68884，转义见 #68663；`persistent` 在 0.180 自带目录的 `gpt-6.3-astra` 里。

## 检查

都在 byte-dev 上跑，本机没有构建或测试：

- Worker：38 个测试文件，373 通过、0 失败、4 跳过（3 项只在 macOS 跑，1 项需要真实 Codex）；TypeScript 构建通过。
- Codex 契约测试对真实 0.180.0 二进制：2 通过、0 跳过。
- Web：类型检查通过；8 个测试文件 79 通过；17 项 UI 审计通过。
- Go：`store`、`sessions`、`sessionwork`、`sessionprogress`、`rollover` 全包，`httpapi`、`sqlitestore` 相关用例通过；`go vet` 通过。
- `audit:contract`、`audit:openapi` 通过（没有破坏性契约变更）。

## 部署与真实浏览器

已部署（版本见 [DEV-430](DEV-430-steered-choices.md)）。2026-12-29 用 e2e-alice 在 headless Chromium 验证：

- 上下文按压缩点显示：Opus 5.6 为「3.6万 / 96.7万」。Claude Code 2.1.352 对 5.6 报告的压缩点是 967K；367K 是 Opus 5.5 的。
- Codex 审批菜单有四项，「自动审核」与「按请求」分开，中文说明正确。
- **没有验证**：Codex 真实审批（按请求问本人、自动审核结果）。测试账号的 Codex 额度用完，2027-01-09 恢复；`persistent` 档位在这个账号的目录里不出现。

验收步骤：

1. 用 1M 窗口的 Claude 模型跑一轮，打开右侧会话状态。预期：上下文按「已用 / 367K」一类的压缩点显示，展开后有「自动压缩」一行写明模型窗口。
2. Codex 权限菜单。预期：审批有四项，「自动审核」与「按请求」分开，中英文都有说明。
3. Codex 选「可写工作区 + 按请求」，让它执行需要越出沙箱的命令。预期：出现审批卡片问本人。
4. 同样设置换成「自动审核」。预期：不问本人，对话里出现「自动审核中」，随后是已批准或已拒绝和理由。
5. `gpt-6.3-astra` 的 effort 菜单。预期：显示「持续」。

## 局限

- 休眠、自动审核、MCP 进度和生成图片只用协议构造的事件测过，没有跑真实 Codex 模型。
- 切换账号被拒没有在本机重现，依据是更新日志。
- 已存在的定时任务没有 `maxAgeMs`，没有进程持有时仍在 7 天后停止补投。
- 本人在「等你处理」里的回答若经 Foundry 转述送进一轮，也带 `isSynthetic`：auto 模式不会把它当成授权。
- 安全策略换模型时，已经流出的那部分被撤回的文字仍留在对话里。
- 还没更新的 Worker 收到「自动审核」会把它原样交给 Codex，Codex 会拒绝启动；设备更新后再用。

## 后续（2026-12-30）

PR #415 的 CI 发现：这次新增的 9 个状态（休眠、自动审核、生成图片、正在运行 Hook）没有飞书卡片用的中文，会显示英文。已补上。当时的整批检查没有跑到这项测试，`check-changed.sh` 现在会在状态名有改动时跑它。已随 Server `6303cae502ed` 部署。
