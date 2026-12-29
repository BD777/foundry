# DEV-431 Antigravity 同步到 agy 1.6.5

本人 2026-12-29 要求看各家 Agent 的更新，并让 Chat 同步它们的能力。这一项是 Antigravity（Roadmap RT-3、RT-6），上次适配停在 agy 1.5.28（DEV-416）。

## 调查（agy 1.6.5 真机实测，sg-chaos，`gemini-helium` 短提示）

**失败的一轮被记成成功。** agy 失败时仍返回 `stopReason: end_turn`，原因写在它自己的最后一条消息里（`⚠ …`）。`terminalFailure()` 只认带 `(code N)` 或网络关键字的行，而 1.6 已改成普通句子。用本地代理制造失败，得到：

| 场景                                       | agy 的最后一条消息                                                            | 改前     |
| ------------------------------------------ | ----------------------------------------------------------------------------- | -------- |
| 拒绝连接（151 秒后）、连接挂起（247 秒后） | `⚠ There was a network issue connecting to the server, please try again.`     | 记为成功 |
| 证书错误，开始前或回答写到一半             | `⚠ Unable to establish a secure connection due to a TLS certificate error. …` | 记为成功 |

判据不看措辞：每条消息带 `messageId: step-N`。模型写的消息，agy 的 `transcript.jsonl` 里有同号的 `PLANNER_RESPONSE`；agy 自己的错误没有。模型回答以 `⚠ This is only a note.` 结尾时，对应步骤是 `PLANNER_RESPONSE`。

**原生插话可用。** 轮次运行中再发一条 `session/prompt`：

| 发送时机                | 结果                                                                              |
| ----------------------- | --------------------------------------------------------------------------------- |
| 命令在跑                | 前一条立即返回 `end_turn`，命令继续跑完，下一次模型请求读到消息；整轮由后一条返回 |
| 正在输出文字            | 当前输出写完，再单独回复这条消息                                                  |
| 子代理在跑              | 子代理继续，汇报照常收到                                                          |
| 连发两条                | 同一次模型请求读到两条                                                            |
| 刚结束                  | 开始新的一轮，不丢                                                                |
| 等待审批                | agy 明确拒绝（`waiting for a permission or question answer`），原来那轮不受影响   |
| 插话后 `session/cancel` | 后一条返回 `cancelled`；还没读到的插话被丢掉                                      |

它不会打断正在跑的命令或输出，所以不能代替「立即打断」。

**fork 可用。** `session/fork` 返回新会话号，源会话正在运行时也可以；副本记得之前的内容。源不存在时返回 `Session not found`。

## 实现

- **失败识别**（`antigravity-turn.ts`）：先用上面的判据认定是谁写的。agy 自己的 `⚠` 一律算失败；断网和超时走现有的暂时性重试，额度用尽走现有的额度提示，其余（证书、账号资格、付费要求）直接失败并显示原文。没有 `messageId` 或读不到 transcript 时，沿用旧规则。
- **下一步时投递**：Server、Web、Worker 都为 Antigravity 开放。新增能力 `NativeBoundary`：到了步骤边界，Server 按「下一步」交给 Worker，不再一律按「打断」。只有选了「立即打断」才发 `session/cancel`，并把被丢掉的未读插话一起补发。agy 拒绝时消息留在队列里。回复另起一条，显示在插话下面。
- **账号错误**：`agy models` 失败时显示它自己的 `Error: …`（去掉控制字符、脱敏、最长 300 字）；超时单独说明。
- **编辑改动**：ACP 的 `diff` 转成其他运行时编辑记录的格式，工具卡片显示增删行数。只保留变化的行；仍超过 24,000 字符时只写文件名。
- **fork**：Antigravity 会话 fork 时用 agy 的副本。Worker 声明 `antigravity_fork`；旧 Worker 或源会话已不在时，改用 Foundry 保存的对话。`AgentSessionConversation` 对未答复的 fork 会带上源会话的对话，Claude 的同类回退也因此受益。删除已无用的 `CheckSubscriptionChat` 及其两个错误。

## 检查

byte-dev，2026-12-29：

- Worker 13/13（`antigravity-turn`、`antigravity-native`、`antigravity-subagents`）。
- Server 五个包通过：`runtimes`、`store`、`sqlitestore`、`httpapi`、`sessions`。
- Web 31/31（`chat-delivery-modes`、`chat-process-display`、`transcript-pipeline`），类型检查通过。
- 用构建出的 Worker 代码跑真 agy 1.6.5：新建和编辑文件都带改动；插话 17 毫秒内被接受，命令没被打断，回复 `one BANANA`；fork 答出暗号；模型写的 `⚠` 仍算成功；回答中途换成错误证书，这一轮记为失败。

## 局限

- 账号不符合资格、额度用尽、模型不可用没有真实账号可测。措辞取自 agy 二进制；前两种用假 agy 测过，模型不可用没有单独的用例。
- 旧 Worker 收到「下一步」会拒绝，消息留到这一轮结束再发。
- 停止一轮时，agy 还没读到的插话不会带进下一轮。
- 从某条消息 fork、原生标题和 auto review 说明不在这次范围内。

## 部署与验收

已随 DEV-430 / 432 部署（版本见 [DEV-430](DEV-430-steered-choices.md)）。2026-12-29 用 e2e-alice、`gemini-helium` 在 headless Chromium 验证：

- Enter 插话：20 秒的命令完整跑完，消息进入本轮，回复带上了插话要求的单词（`sess_1798532739634862999`、`sess_1798533372779600842`）。
- Ctrl+Enter：命令停下，agy 读完消息后重新执行（`sess_1798532905361425984`）。
- 编辑文件：工具卡片显示「+1 −1」。
- 验证中补修两处：等待提示原来写「正在中断 …」，实际没有中断，改为「会在下一步读取」；打开任何 Claude / Codex 会话都会触发账号检查并清掉 agy 的登录状态，几秒内 agy 显示不可用、发不出消息，现在检查期间保留上一次的可用状态。
- 整会话 fork、不合资格 / 额度类错误没有在部署后的页面上再验证。

验收，在 Antigravity 会话里：

1. 让它跑一条 10 秒的命令，期间按 Enter 发消息：命令不中断，回复出现在插话下面。
2. 同样的情况按 Ctrl+Enter：命令停止，马上处理这条消息。
3. 让它改一个文件：工具卡片显示增删行数。
4. fork 这个会话，问之前的内容：能答出来。
