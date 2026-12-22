# DEV-428 · 换上下文按模型窗口算，事项对话不因安静换（PA-45）

2026-12-22。本人原话：「为什么这个会切context？太浪费了吧，这东西是1m的context window吧」；随后：「新session居然只有我发的那句最新消息，而不带其他上下文。」

## 问题

- `rollover.MaxContextTokens = 150_000`（DEV-336）不看模型窗口。本人的助理跑 `claude-opus-5-6`，运行时报告的窗口是 1,000,000（Gemini 4 Neon 报 1,048,576）。150K 只用了窗口的 15%。
- 本人助理上 `context_full` 换了 110 次。每段结束前，本人消息中位数只有 3 条；45 段不超过 2 条。
- 例：事项 `pai_f5425e24…` 的对话 `sess_1797930269820081898` 2 条消息、15 分钟后在 173,397 处换掉。接手的 `sess_1797931143369386515` 第一轮就从 44K 涨到 172,587，下一条消息又会换。
- 换的原因里，事项对话有 48 次是安静 4 小时（事项对话共换 149 次：context_full 86、idle 48、restarted 12、model_changed 3）。DEV-336 设 4 小时，是为了不让首页把几天里不相干的事带进每一轮；事项对话只有一件事，这条理由不成立。

## 做了什么

- **上限按窗口算**（`rollover.ContextLimit`，首页、事项和消息渠道共用一个纯函数）。
  - 窗口 ≥ 512K：一半；窗口 < 512K：四分之三；窗口未知：按 200K 算，即 150K，和以前一样。分界取自 Hermes（`docs/research/assistant-context-lifecycle-20261129.md` 第 95 行）。
  - 结果：1M → 500K，1,048,576 → 524,288，200K → 150K。
- **窗口取会话自己运行时报告的值**（`store.SessionContextSize`，读取在 `sqlitestore.AgentSessionContextSize`）：
  - 大小取最新一条上下文报告；
  - 最新一条报告常常不带窗口（只有带窗口的报告记为 `context:window`），所以窗口取最新一条带窗口的报告，但必须是同一个模型的；
  - 都没有时用 Foundry 配置的窗口（`configuredWindow`）；再没有就算未知。
- **事项对话不因安静换**（`rollover.IdleMinutes(item)`：事项 0，首页 240）。事项对话只在这些情况下换：达到窗口上限、上一段停止或失败、有人要求、运行时接不上（换模型 / 账号，规则不变）。首页保留 4 小时。
- 运行时自己的压缩不受影响；开新话题、助理 `new_context`、`model_changed` 规则不变。
- 文案：首页 / 事项的「新的上下文」说明（en、zh-CN）不再写「150k / 15 万」，改为写规则本身，并注明事项不因安静换。`docs/personal-agent.md` §7 同步；DEV-336 加了指向本文的说明。`docs/channels.md` 没有写这个数字，未改。

## 验证

### 自动检查（CanWendeMac-mini）

- **`rollover_test`：**
  - 1M / 200K / 未知窗口，各在上限两侧；
  - `ContextLimit` 各窗口的取值；
  - 事项安静 5 小时不换，首页安静 5 小时换，事项到上限照换。
- **`sqlitestore` `TestAgentSessionContextSizeReadsTheWindowOfItsModel`：**
  - 只有配置窗口时用配置窗口；
  - 最新报告不带窗口时，取前一条带窗口的报告；
  - 压缩之后，大小取压缩后的报告，窗口不变；
  - 另一个模型的窗口不算。
- **`httpapi` `TestAssistantHomeConversationStartsFreshAtItsBreaks`：** 1M 窗口下 173,397 时，下一条消息仍在同一会话；500K 时换，并记录 `context_full`。
- **全量：** Go `go vet ./internal/...` 通过；rollover、store、sqlitestore、channels、personalagent/...、builtinskills、httpapi 全包通过（httpapi 263 s）。Web typecheck 通过，audit:ui 17/17，全量单测 1127 通过、0 失败。

### 发布与线上核对

- dev428：Server `981043713a8d`（09:53:30Z 起，回滚副本 `foundry-server.pre-dev428`），Web `6475f40625824b0b`。Web 构建带上了主工作区另一会话未提交、已在线上的 model-context / limen 改动。
- 构建树是 PA-41 树之上的本补丁：暂存区与 `pa41-report-sender` 逐文件一致，`SignalViaSender`、`noticeToPerson`、`FoundrySpeaks`、`reportDelivery`、DEV-426 的 Web 文件都在。
- 部署守卫比对的源清单差异共 15 个文件，逐一对应：
  - 12 个是本补丁；
  - 3 个是 dev427 之后在 PA-41 树改的文档：DEV-427 的真实闭环与插话限制、devlog README、roadmap 的 PA-41 / PA-44。
- 健康检查通过。2 分钟日志里只有已知的 `invalid maintenance retry`，此前已出现 2144 次。
- 按线上规则核对 `sess_1797931143369386515`（只读 DB）：现在 236,641 tokens，窗口 1,000,000，上限 500,000，下一条消息会继续在这个会话里。未给本人的助理发消息。
- **回归（e2e-alice，真实模型，09:54–09:57Z）：**
  - 首页建事项、开挂事项的帮手和一个不挂事项的帮手。标题显示「在跟进 1 件」，运行行「正在运行：DEV-428 回归检查报时 · 1 分 16 秒」。截图见 `.foundry/attachments/20261222/dev428/`。
  - 两个帮手的汇报都作为 `child_report` 回到首页（09:55:35、09:56:11）。挂事项的那个没有转给事项、也没有起事项对话（PA-41）。
  - 首页把结果交付后，事项汇报 deliveredTo home。
  - 测试事项已关闭，e2e-alice 已登出。

## 限制

- 未知窗口仍按 150K。运行时第一次报告窗口之前，只能用配置窗口。
- 一段新对话为什么一开始就很大（第一次请求约 44K，一轮里又涨了约 128K，主要是读工具结果）没有在这里处理，见 PA-46。
- 本人后续提出的另外三项暂缓，等本人整体审视助理 / 事项设计后再定（没有写任何代码）：
  - 同一运行时、同一账号换模型时续用原会话；
  - 交接带上更早几段对话；
  - 分隔线展开显示实际带过去的文字。

## 验收步骤

1. 在事项对话里来回聊几轮，让上下文超过 150K（例如让它读几个大文件）。
   - 预期：1M 窗口的模型下，下一条消息仍在同一会话，不出现「新的上下文」分隔线；到约 500K 才换。
2. 事项对话安静超过 4 小时后再发一条。
   - 预期：仍在同一会话。首页安静 4 小时后发消息，照旧开新的上下文。
3. 展开任一「新的上下文」分隔线。
   - 预期：说明里不再出现「15 万」，写的是按模型窗口的规则。
