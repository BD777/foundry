# DEV-430 运行中切换的模型 / effort / 权限被丢掉

2026-12-29，本人反馈（`sess_1798516156817559988`）：会话在跑时把模型切成 Opus 5.6 并发「好了，切成5.6了。哪些sub-agent也用5.6」，之后的请求、子代理和 06:44 的定时轮次仍是 `claude-opus-5-5`。

## 原因

- 输入框的选择随排队消息保存（`ChatQueueItem.runSettings`），但消息插进运行中的一轮时，`steerChatQueueItem` 只转交文字、附件、批注、id 和时机。选择没有到设备，也没有存到会话。
- 会话记录停在 `opus`（在 Limen 上解析为 5.5），所以不经输入框开始的轮次（原生定时、子会话汇报）继续用旧模型。只有本人在会话空闲时再发一条消息才会带上新选择。
- 进程还有后台工作或定时时，空闲后的下一条消息也不换模型，只提示「Not applied yet」（DEV-072）。

## 现在的行为

- **Server**：插话只带与会话不同的选择（`Steer.Choices`）。设备收下后在一个事务里存到会话（`SaveSessionChoices`），并告诉查看者（`sessions.Configured`）。设备拒收则不存，消息带着选择等下一轮。设备回答超时、之后才在对话里出现的消息，以及 Server 重启时正在交接的消息，也会补存。
- **换账号或运行时**的消息进不了这一轮，改为等本轮结束，用它自己的选择开始下一轮；手动「现在插入」返回 409 并说明。回答本轮提问的消息仍然进入本轮，但不带为别的账号选的模型。
- **Claude**：先切换、后送消息，读到这条消息的请求就用新选择（`setModel`、`applyFlagSettings`、`setPermissionMode`）。成功后更新进程的 key，下一轮用同样的选择时沿用同一进程。进程有后台工作时走同一个函数，能切就切，只提示切不了的。被拒的选择写明原因，消息照常送达，下一轮的新进程带上。单条消息最多等 5 秒。
- **Codex**：运行中的一轮不变，提示「Not applied to this turn: …」。模型、effort、速度用 `thread/settings/update` 交给线程，Codex 自己开始的后续轮次（goal、排队输入）也用新的；沙箱和审批从 Foundry 的下一轮起。
- **Antigravity**：从下一轮起，并提示。
- 旧 Worker 忽略新字段：选择已存在会话上，从下一轮起生效。

## 上下文窗口

用真实 Claude Code 2.1.352 + SDK 0.3.358 对本机假端点实测（不调用模型）：

| 操作                                                                              | `getContextUsage` 的窗口                                             |
| --------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| 1M 起步（`CLAUDE_CODE_MAX_CONTEXT_TOKENS=1000000`），只 `setModel` 到目录外的模型 | 仍是 1,000,000：旧上限继续生效                                       |
| 再 `applyFlagSettings({ env: { CLAUDE_CODE_MAX_CONTEXT_TOKENS: "128000" } })`     | 立即 128,000，自动压缩点 95,000                                      |
| 变量设为 `"0"`                                                                    | 按未设置处理                                                         |
| 变量从 env 里去掉                                                                 | 回到进程启动时的值；`CLAUDE_CODE_AUTO_COMPACT_WINDOW` 则保持上次的值 |

所以切模型时把新模型的窗口变量一起交给进程，不再适用的写 `"0"`；窗口没换成就把模型换回去并提示。

Codex 0.180 实测：`gpt-6-astra` → `gpt-5.5` 后，下一轮窗口从 828,400 变成 258,400，由 Codex 按自己的目录收紧。兼容端点的模型 Codex 不认识，窗口更小时不交给线程，留给 Foundry 的下一轮。

## Codex 为什么不在本轮切换

0.180 的实验 schema 里有 `turn/settings/update`，但实际调用返回 `turn settings updates require the step_model_switching feature`。该 feature 在官方源码里是 under development、默认关闭，Foundry 不替用户打开。它转正后再接。

## 测试与检查（byte-dev，Mac mini 离线）

- Server：`chat_queue_choices_test.go`（选择随插话送出并保存、未变的不送也不重复通知、拒收不保存且下一轮带上、换账号等到下一轮、回答提问仍进入本轮），以及迟到的插话补存（`device_backlog_test.go`）。`httpapi` / `sqlitestore` / `sessions` 定向测试通过，`go vet`、`go build ./...` 通过。
- Worker：`turn-choices.test.mjs`（先切换后送消息、下一轮沿用进程、窗口、被拒、窗口没换成时换回、后台工作中的进程、Codex、设备消息入口）；`execution-host.test.mjs` 覆盖经执行宿主的传递。连同相邻套件共 170 项通过。
- `claude-choices-contract.test.mjs`：用设备上安装的 Claude Code 对本机假端点跑完整的 Worker 路径，核对下一个请求的模型、effort、消息和窗口；没装 Claude Code 就跳过。
- 契约守卫、模块边界检查通过；`codex-protocol-contract.test.mjs` 在 sg-chaos 对 Codex 0.180 通过。
- 用 dev 库只读核对历史：1,094 条已发排队消息里，按「会话现在的账号」比较有 40 条不同，最近一条是 2026-11-20，之后没有。

## 部署（2026-12-29）

- Server `9dcdb6208ebd`、Web `c01e1b4a982e99cd`、Worker `0.5.7-dev.924.g1eca3b6b.local.1798533246`（label `dev430` → `dev432` → `dev431fix`；回滚：`foundry-server.pre-dev432`、`releases/dev432/previous-20261229T081202Z`、`release.json.pre-dev432`）。
- 每次替换前按 source manifest 逐个文件核对线上版本，差异只有本批改动和文档。
- 6 台在线设备（sg-chaos、macbook、byte-dev、byte-dev-sg、cottoncpp、limen-canada）都在最终 Worker 上重连；CanWendeMac-mini、lg-gram 离线，上线后再更新。
- 合并后整批检查（DEV-430～432）在 byte-dev 通过：prettier 102、web tests 91 个文件、worker tests 212、`httpapi` / `sessions` / `runtimes` 等全包、契约与 UI 审计；之后的修改各自重跑了受影响的部分。

## 真实环境验证（2026-12-29，e2e-alice，headless Chromium，Limen）

第一次部署后，真实浏览器里**没有当场生效**：Claude Code 2.1.352 拒绝 `setModel("claude-opus-5-6[1m]")`，返回「Opus with 1M context is not available for your account」（Sonnet 5.6 相同）；启动时用同一个名字则不检查。单元测试和假端点都发现不了。

- 原因：`claudeOneMillionOptIns` 里有 `claude-opus-5-6`、`claude-sonnet-5-6`、`claude-fable-5-2`，是旧版 CLI 把新模型当 200K 时的做法。官方文档：Opus 4.7、Sonnet 5 及以后的模型默认就是 1M，不需要后缀；2.1.323 起不认识的模型也按 1M。
- 修正：三个模型从名单去掉，用原名启动和切换；官方登录和连接器不再自动加后缀（4.6 在那里本来就是 200K，这段代码已无人使用）。真实 CLI 报告的 `contextWindow` 三个都是 1,000,000。
- 最终构建上复测（`sess_1798533435373670555`）：Haiku 5.5 运行中在页面切到 Opus 5.6 并发消息，08:37:34 送达，下一个请求 08:37:46 起都是 `claude-opus-5-6`，08:40 的原生定时轮次也是；没有「Not applied」提示，刷新后选择器仍是 Opus 5.6。
- 同时修掉 agy 上的误报：composer 发来的 `bypassPermissions` 与默认值相同，却提示「Not applied to this turn」。现在按这一轮实际使用的值比较。

## 验收

1. 用 Claude 开一个会跑几十秒的会话，运行中把模型换成另一个，发一条消息。预期：消息进入本轮，之后的 `Model request usage` 是新模型，没有「Not applied」提示。
2. 不再发消息，等一次定时或子会话汇报。预期：仍是新模型。
3. 换成 Codex 重复第 1 步。预期：提示哪些选择从下一轮开始，下一轮是新模型。
4. 运行中换到另一个账号再发消息。预期：消息显示等本轮结束，结束后在新账号上开始。

## 限制

- 以非 Bypass 启动的 Claude 进程不能在运行中切到 Bypass（Claude Code 拒绝），从下一轮起。
- Claude Code 对目录外的模型名会先向端点发一个很小的校验请求（`max_tokens` 1）。
- 运行中的会话经 MCP `send_message` 换模型仍被拒绝，与之前一样。
- Codex 有 goal 等自有工作时，Foundry 的下一条消息仍显示「changed settings apply once that work ends」，其实模型、effort、速度已经生效。
