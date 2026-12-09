# DEV-409 Antigravity 回合中途的 NOT_FOUND 404

2026-12-09 17:40（北京时间），事项 `pai_47c35c18`（Blinklet 股权激励上架 TestFlight）的对话在「Fresh context」换新持有会话 `sess_1796809222188400922`（Antigravity Local，gemini-4-neon，CanWendeMac-mini）之后，本人的消息「操作我macbook来做吧…」只读了技能和 MCP 工具 JSON 就失败。气泡里是 `⚠ NOT_FOUND (code 404): Requested entity was not found.`，事项卡在那里。

## 原因

问题出在 Google 那一侧：回合中途的一个模型请求间歇性返回 404。Foundry 并没有带过去什么找不到的实体。

- 会话沙箱主目录里的 agy 日志 `read-only-sessions/sess_1796809222188400922/scratch/.antigravity-home/.gemini/antigravity-cli/log/acp-server-20261209_174032-83132.log` 记录了：`session/new` 新建了对话 `9a5b1232…`，没有沿用上一个持有者的对话 id 或缓存；模型 `gemini-4-neon-high` 已列出并被接受；账号经 keyring 登录，token 到 18:17 才过期。第 1 次 `streamGenerateContent`（17:40:39）成功，第 2 次（17:40:43）也成功并返回了 6 个 `view_file`，之后的下一次模型请求在 17:40:50 返回 `transport error (NotFound, HTTP 404): Requested entity was not found`。
- 同一设备当天还有一次同样的失败：`sess_1796698924714973742`，14:40。它是**续用**的对话（`session/resume`），没有换上下文；同样是第一次请求成功、读了 MCP 工具 JSON，下一次请求 404。
- 当天 CanWendeMac-mini 上 43 个 gemini-4-neon 会话共 167 次模型请求，失败的只有这 2 次。30 多个其他 Assistant 会话读了同样的 `mcp/foundry/*.json` 都没出错，agy 的 AICode / CCPA 路由状态也区分不出这两次失败。所以与换上下文、附件、MCP 工具、模型 id 和账号都无关。

Worker 侧有两处缺口：`antigravity-turn.ts` 的 `terminalFailure()` 把 404 归为不可重试的「API error」；暂时性错误也只在回合「没有任何活动」时才重试（流出过文字、思考或任何工具都算有活动）。所以回合中途哪怕只是一次上游抖动，回合也会直接失败，本人看到的是原始的 `⚠ NOT_FOUND`。

## 修复

`packages/worker/src/session/runner/antigravity-turn.ts`：

- `NOT_FOUND` / 404 与 5xx、网络错误一样归为暂时性的服务错误（`Antigravity transient service error: …`）。
- 能否自动重试，改为看这个回合是否**可能已经改变了外部状态**：用 ACP 工具的 `kind` 判断，只有 `read`、`search`、`think` 算只读。其他种类的工具、没有 `kind` 的工具，以及向本人提问或权限确认，都会让本回合不再自动重试。流出的文字和思考不再阻止重试。
- 可以重试时，在原生对话上 `session/resume` 后重发同一提示（暂时性错误最多 2 次，401 最多 1 次）。重试前发一条 `Model request retry` 警告事件（与 Claude 的模型重试同一标签，等待期间会话显示为受阻）：详情写原因和次数；事件带一条 `boundary` 消息「The model request failed; retrying the turn.」，在聊天里显示为分隔线（中文为「模型请求失败，正在重试本轮」）。这样重试后重复出现的文字读得出是第二次尝试，不像出了故障。以前这类状态事件只会折进「处理了 N 步」里，看不到。新的文字是协议里的 process label `turnRetry`（`packages/protocol/src/process-labels.ts`，Go 镜像 `ProcessLabelTurnRetry`，Web 两种语言的翻译）。
- 不能重试时，错误写清楚：重试用尽时为「(still failing after 2 automatic retries)」；回合已经跑过会改变状态的工具时，说明没有自动重试的原因，并请本人再发一次消息。

### RT-5：真实 agy 带不带工具 `kind`（v2）

agy 自己的 `acp-server-*.log` 只记服务端内部，不记 ACP 消息，所以从日志 grep 不出来。于是在 CanWendeMac-mini 上用 Foundry 的 Antigravity 档案（`antigravity_local`）跑了一个最小的真实 `agy acp` 回合，提示词只让它列目录、搜索、读一个文件、`echo hi`，并录下 `tool_call` / `tool_call_update` 的字段。结果：每条都带 `kind` 和 `name`，开始和结束两条都有。`read_file`（标题 `File note.txt`）→ `kind: "read"`；`run_command`（`ls -la`、`grep -rn …`、`echo hi`）→ `kind: "execute"`。所以按 `kind` 判断就够了，不需要按工具名映射。经 shell 的搜索也算 `execute`，不会自动重试。这是有意的保守选择。录制脚本和临时目录已删除。

## 本次处理

北京时间 19:04 向持有会话 `sess_1796809222188400922` 重发了本人的原话，并注明这是 Foundry 的重试（input `cc7b4731`）。失败的那个回合只执行了只读的 `view_file`，重发不会重复任何副作用。重发后的回合正常运行（第一次模型调用之后又有 50 多个事件）。

## 验证

- `packages/worker/test/antigravity-turn.test.mjs`：假 ACP 场景新增工具调用（带或不带 `kind`）。新用例：读、搜索后 404 → 重试后成功；连续 404 → 报「still failing after 2 automatic retries」；`execute` 后 404 → 不重试并说明原因；没有 `kind` 的工具后 503 → 不重试；部分文字后 503 → 重试后成功（以前直接失败）。
- 每次重试都在聊天里留下一条分隔线：worker 测试里，每个场景的 boundary 消息数等于重试次数。`apps/web/test/transcript-pipeline.test.mjs` 新增用例：一个失败后重试的回合，在失败的尝试（含 `⚠ NOT_FOUND` 文字）和新的回答之间显示分隔线。
- byte-dev：`antigravity-turn` / `antigravity-subagents` / `antigravity-native` 全部通过（含 tsc 构建）。v2 另跑 Web 的 `transcript-pipeline` 测试、Web 类型检查、`scripts/audit-contract.mjs` 和 `go build ./internal/store/`。
- 在 CanWendeMac-mini 上，remote-check 的 worker 测试启动器里 `ps` 拿不到进程起始时间（`Cannot identify runtime lease owner`），这条测试在那里跑不起来，与本改动无关，所以改在 byte-dev 上运行。

## 验收

1. Antigravity 会话在只读了文件之后遇到上游 404 或 503 时，聊天里出现分隔线「模型请求失败，正在重试本轮」（英文界面为「The model request failed; retrying the turn」），会话事件里有 `Model request retry … Retrying the turn (1 of 2).`，回合随后正常完成，不需要本人重发。
2. 回合已经跑过命令或 MCP 写入之后再遇到同样的错误时，回合失败，错误写着「Not retried automatically: this turn had already run tools that can change things. Send the message again to continue.」

## 限制

- 分隔线的中文需要 Web 发布后才生效。Web 发布之前，分隔线照样显示，只是显示英文原句。
- MCP 工具（例如只读的 `read_list`）不是 `read` 类，跑过它们之后的失败不会自动重试。
- 404 是 Google 服务端的行为，无法从 Foundry 消除；重试用尽后照样失败。
