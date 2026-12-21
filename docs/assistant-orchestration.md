# 助理编排：聪明的助理指挥便宜的帮手

> DEV-375 · 当前助理先用 `model_options` 读取目标工作区可用账号、额度和指南，按任务选模型并说明理由。需要切换时沿用同一会话并追加观察。下文保留 DEV-375 之前的设计与行为记录。

[Personal Agent](personal-agent.md) · [Model providers](model-providers-design.md) · [文档索引](README.md)

状态：2026-11-09 设计；(c) 模型配置已实现（[DEV-150](devlog/DEV-150-assistant-helper-model.md)）；本人对 §f 的决定见 §f，按流程选模型（§g）与一条“等你处理”管道（§h）实现中（DEV-152）。

## 本人的要求（2026-11-09，原话摘要）

1. 用聪明的模型指挥没那么聪明的模型干活是个好办法：聪明的模型贵，不能什么都让它做。
2. 助理在 Model providers 里选一个配置（也可以用它所在电脑上的订阅）；派到各 Workspace 干活的会话另配一个模型。
3. 这份配置与 Chat 互不干扰：Chat 里某个 Workspace 也会用一个聪明模型指挥其他模型，助理的配置不能影响 Chat，也不沿用 Chat 里 Workspace 的默认模型。
4. 本人只和助理一个会话交互：助理接住、分发到各 Workspace、收回结果、整理出哪些需要人并通知人。由此怀疑 Chat 里用小模型识别“待处理”已不再合理，请分析并参考业界。

## a. 现状（代码，2026-11-09 `08add543`）

> 2026-11-16（DEV-239）：下面 §a 是 2026-11-09 的代码快照。现在助理与任何 orchestrator 一样用 `create_session` / `send_message` 启停帮手；`dispatch_item` 只在工作属于本人清单上的事项时使用，负责把步骤绑到事项（`pa_operations` 仍是幂等 outbox，保存 lease、intent revision 和 input id）。范围、executor 默认、report target 与 §9 计数是通用机制的参数；Foundry 不再替助理拼 brief 前导，助理自己的 prompt 就是 brief。

### 助理自己用什么模型

- 助理的对话（Web 首页、飞书单聊）都经 Server 的收件箱（`personalagent/assistant/inbox.go`）开回合：`run.Resolver.Pin(…, "coordinator", 助理 Workspace)` 固定一份运行快照，再用它建会话或续上一会话。Web 的 `assistantRuntime()`（`features/personal-agent/assistant-model.ts`）已没有调用方。
- 角色偏好（`personalagent/run_config.go` `RunPreference`）：`roleOverrides.coordinator` → `runDefault`（设置页的“共享默认”）→ 旧字段 `assistantProfileId` / `assistantModel` → `device_default`。账号只在家电脑上找：家电脑上的订阅（`claude_local`、`codex_local`）、启动环境（`limen_default`）与分配给它的服务端 API（model_service）都可选；model 与 effort 按该账号检查（`run/resolve.go`）。
- 同一个 coordinator 偏好还用于项目概括会话（`workspace_digests.go`，不设每日上限，每小时速率见 §14）；记忆维护（memory）与项目维护（governance）两个后台角色默认也继承 `runDefault`。也就是说，今天给助理选了贵模型，后台整理也用贵模型。

### 助理派出的会话用什么模型

- 助理不能自己 `create_session`：Server 拒绝并要求用 `dispatch_item`（`session_service.go` `errAssistantStartsByDispatch`）。派出都经持久的操作（`assistant/operations.go`）：`Pin(…, "executor", 目标 Workspace)`，新会话用这份快照的账号、模型、effort、预算，`ParentSessionID` 是助理会话。
- executor 偏好：`roleOverrides.executor` → `runDefault`（**即助理的选择**）→ `delegateModel = same_as_assistant` 时助理的旧字段 → `device_default`。`device_default` 在目标电脑上选：本人在该 Workspace 最近完成工作用的账号 → 第一个可用的；模型是该账号自己的默认。它**不读** Chat 的 Workspace 默认模型（`agent_defaults`），但“最近用的账号”来自 Chat 里的使用。
- 设置页（`settings-models.tsx`）是“共享默认 + 四个角色各自覆盖”的工程化表单：执行设备、账号、运行时、模型、effort、token 预算、超时、显式备用。没有“派出的工作用另一个模型”这一显式选择；`delegateModel` 在页面上已不出现。
- 选中的账号在目标电脑上不可用：操作进入 `waiting`（`execution_configuration_unavailable`），只有显式配置、限定 Workspace 的备用才会换账号；助理在派出那一刻不知道，要等它下次读清单才看到。
- 续用已有会话（`dispatch_item.sessionId`）时，若该会话的账号 / 模型 / effort 与 executor 快照不同，操作等待（`owner_configuration_differs`），直到助理用 `replaceOwner` 换一个新会话。

### 与 Chat 的接触点

| 方向                    | 现状                                                                                                                                                                                                                                                                                                                | 结论                        |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------- |
| 助理读 Chat 的默认模型  | 不读。executor 走自己的偏好，不经 `agent_defaults` 的飞书群 / 飞书 Bot / Workspace 三层。                                                                                                                                                                                                                           | 符合                        |
| 助理写 Chat 的默认模型  | 不写（`personalagent` 里没有任何 `SetAgentDefault`）。                                                                                                                                                                                                                                                              | 符合                        |
| 助理的配置影响 Chat     | **影响**：会话不指定账号时（MCP 不带 profile、飞书消息、只给运行时），`pickAccount` 的第二优先级是“本人助理的账号”（`session_accounts.go` `defaultAccountOf` → `assistant.DefaultAccount`，2026-10-15 起，见 `models-and-accounts.md`）。                                                                           | 需要去掉                    |
| Chat 的使用影响助理派出 | `device_default` 取“本人在该 Workspace 最近用的账号”。这是设备上的事实，不是 Chat 的配置。                                                                                                                                                                                                                          | 可接受                      |
| Chat 里的编排           | Chat 会话派子会话不指定模型时，运行在目标 Workspace 的 execution model 上（`run.ResolveExecutionModels`：助理覆盖 → Workspace → 全局；组则由组选成员），该默认在目标电脑跑不了时退回 Workspace 账号默认并在结果里说明；显式指定的模型/账号原样使用（`resolveNewSession` → `startOnExecutionDefault`）。与助理无关。 | 2026-11-17 起不再沿用父会话 |

## b. 业界怎么做“强编排、弱执行”

访问日期 2026-11-09；文档滚动更新，引用的是机制，不是效果宣传。

| 来源                                                                                                                                                                                                                                                             | 谁选工人的模型                                                                                                                                              | “需要人”怎么来                                                                                                                                      |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| Anthropic 多智能体研究系统（[engineering](https://www.anthropic.com/engineering/multi-agent-research-system)）                                                                                                                                                   | Opus 4 主导、Sonnet 4 子 Agent，内部评测比单 Opus 高 90.2%；总 token 约为普通对话 15 倍；子 Agent 返回浓缩结果，主导者综合、决定是否再派                    | 同步等待一批子 Agent；主导者不能中途改子 Agent                                                                                                      |
| [Building effective agents](https://www.anthropic.com/engineering/building-effective-agents)                                                                                                                                                                     | orchestrator-workers：中心模型运行时拆任务、派给工人、综合结果；另有按难度路由到 Haiku / Sonnet                                                             | 在检查点或遇阻时停下等人；设迭代上限                                                                                                                |
| Claude Code subagents（[docs](https://code.claude.com/docs/en/sub-agents)）                                                                                                                                                                                      | 顺序：本次调用的 `model` → agent frontmatter → `CLAUDE_CODE_SUBAGENT_MODEL` → 主对话的模型（`inherit`）；可强制统一；被白名单拦下时换成允许的并**提示用户** | `Notification` hook 的 `permission_prompt` / `agent_needs_input` 等结构化类型（[hooks](https://code.claude.com/docs/en/hooks)）                     |
| OpenAI Agents SDK（[multi-agent](https://openai.github.io/openai-agents-python/multi_agent/)、[models](https://openai.github.io/openai-agents-python/models/)、[HITL](https://openai.github.io/openai-agents-python/human_in_the_loop/)）                        | 每个 Agent 自己的 `model`，文档建议分诊用小模型；manager（agents-as-tools，主控保留最终答复）与 handoff（专家接管）可混用                                   | 工具 `needs_approval` → `result.interruptions`，`RunState` 可持久化后 approve / reject 再继续                                                       |
| LangGraph supervisor（[repo](https://github.com/langchain-ai/langgraph-supervisor-py)，已归档，改推荐“用工具直接实现 supervisor”）                                                                                                                               | supervisor 与每个 worker 各自 `model=`；`output_mode` 决定回传全部历史还是最后一条                                                                          | `interrupt()` 暂停图，需 checkpointer，`Command(resume=…)` 继续（[interrupts](https://docs.langchain.com/oss/python/langgraph/interrupts)）         |
| Google ADK（[multi-agents](https://google.github.io/adk-docs/agents/multi-agents/)、[LLM agents](https://adk.dev/agents/llm-agents/)）                                                                                                                           | 每个 `LlmAgent` 自己的 `model`，`set_default_model` 设全局默认、个别覆盖；`AgentTool`（委派后返回）与 `transfer_to_agent`（移交）                           | `LongRunningFunctionTool` 返回待办票据并暂停；`require_confirmation` 发结构化确认事件（[confirmation](https://adk.dev/tools-custom/confirmation/)） |
| Magentic-One / Magentic-UI（[MSR](https://www.microsoft.com/en-us/research/articles/magentic-one-a-generalist-multi-agent-system-for-solving-complex-tasks/)、[paper](https://arxiv.org/html/2507.22358)）                                                       | 默认全用 GPT-4o；试过 o1-preview 只做编排外环与 Coder；任务账本 + 进度账本，停滞 > 2 次重排计划                                                             | 高风险动作前停下问人；会话侧栏“需要输入”的状态点；只有“可能不可逆”的动作交给 LLM 判官                                                               |
| Devin（[coordinator](https://docs.devin.ai/work-with-devin/advanced-capabilities.md)、[session API](https://docs.devin.ai/api-reference/v3/sessions/get-organizations-session.md)、[Fusion](https://docs.devin.ai/cli/fusion.md)）                               | Fusion：前沿模型主导规划与审查，便宜的 sidekick 实现；coordinator 会话派子会话                                                                              | 子会话完成或需要输入时**唤醒** coordinator，不轮询；状态枚举 `waiting_for_user` / `waiting_for_approval`；Slack 私信通知                            |
| Codex subagents（[docs](https://learn.chatgpt.com/docs/agent-configuration/subagents)）                                                                                                                                                                          | 派生请求 → `[agents]` 默认 → 父会话；agent 文件优先                                                                                                         | 非活动线程的审批带来源标签浮出；非交互运行时退回父会话                                                                                              |
| Cursor Cloud Agents（[Slack](https://cursor.com/docs/integrations/slack)）、Copilot 云端 Agent（[model picker](https://github.blog/changelog/2026-02-19-model-picker-for-copilot-coding-agent-for-copilot-business-and-enterprise-users/)）、Manus Wide Research | 消息里点名或面板默认；Copilot 默认 Auto；Manus 主控派并行子 Agent，协调都经主控                                                                             | 完成通知（Slack 反应、PR 请求评审）；未查到“需要输入”的通知机制                                                                                     |
| 模型回退：Claude Code [`--fallback-model`](https://code.claude.com/docs/en/model-config)、[OpenRouter](https://openrouter.ai/docs/guides/routing/model-fallbacks)、[LiteLLM](https://docs.litellm.ai/docs/proxy/reliability)                                     | Claude Code 只在过载 / 不可用时按序回退，认证、计费、限流不回退，**切换时提示**、只管当前回合；OpenRouter 回答里写实际模型；LiteLLM 只在响应头与日志里      | —                                                                                                                                                   |

结论：

1. “强模型主导、便宜模型执行”是成熟做法；主导者负责规划、综合、审查，执行者返回浓缩结果。总 token 会明显变多，省钱来自执行部分换便宜模型。
2. 工人模型的选择普遍分三层：本次调用点名 → 按 Agent 定义 → 全局默认，最后才继承主导者。Foundry 的对应：`dispatch_item` 不让助理点名（由 Server 固定），“派出的工作”的设置就是全局默认这一层。
3. 回退要可见、有界：按序、不静默（提示或回答字段）、只管一次。与 DEV-023 的“默认不跨账号自动切换、显式备用”一致。
4. “需要人”都来自结构化状态（显式提问 / 审批 / interrupt 工具，或会话状态枚举），子会话的提问上交给主导者或带来源标签浮出。**没有查到任何产品用一个小模型读输出来决定哪些进收件箱**；LLM 分类器只用于动作风险判定（Claude Code auto mode、Magentic-UI ActionGuard）和事后抽样评审。
5. 每个会话一个清楚的注意力信号（状态点、状态标签）有效，用户还想要跨任务的汇总视图——Foundry 的「待处理」就是这个汇总。

## c. 模型配置（本次实现）

### 两个选择，一个页面节

设置“用哪个模型”一节改成两组，取代“共享默认 + 四个角色覆盖”的首屏：

1. **助理**：助理自己对话、理解、路由、核对证据用的模型。选项 = 家电脑上能用的模型来源：订阅、启动环境、分配给家电脑的服务端 API；再选模型与思考强度。没分配到家电脑的服务端 API 也列出，但不可选，写明“在 Model providers 里分配给 <家电脑>”。
2. **派出的工作**：帮手会话（在各项目里实际干活的会话）用的模型。三选一：
   - **与助理相同**（不另设）；
   - **各电脑的默认**（目标电脑上本人最近用的账号，账号自己的默认模型）；
   - **指定一个**：模型来源（按 id 合并各电脑的同一来源，例如“Claude 订阅 · 在 3/4 台电脑上可用”，服务端 API 写明分配给几台）、模型、思考强度。
   - 指定的在某台电脑上用不了时：**等待并告诉我**（默认）或 **改用那台电脑的默认并告诉我**。

两组都只做选择：来源的登录、分配、默认模型都在 Model providers 里做，选项旁给“在 Model providers 管理 →”链接。控件与 Chat 的默认模型、待处理识别同一套（`SelectMenu` + 运行时标记 + 账号模型目录 `listAgentModels`）。下方一行说明：“项目里你自己开的对话不受影响，仍用各项目自己的默认模型。”

后台维护（记忆、项目维护）的覆盖、预算、超时与显式备用移到同节“高级”折叠区，行为不变。

### 存储与解析（不新增表）

| 选择                   | 写入                                                                    | 解析                                                  |
| ---------------------- | ----------------------------------------------------------------------- | ----------------------------------------------------- |
| 助理                   | `runDefault`（旧字段 `assistantProfileId/Model` 同步写，兼容旧 Server） | coordinator，同现状                                   |
| 派出：与助理相同       | 删除 `roleOverrides.executor`，`delegateModel = same_as_assistant`      | executor 继承 `runDefault`（无则旧字段）              |
| 派出：各电脑的默认     | `roleOverrides.executor = {profileId: device_default}`                  | 目标电脑上选，同现状                                  |
| 派出：指定一个         | `roleOverrides.executor = {profileId, runtime, model, effort, …}`       | 在目标 Workspace 的电脑上找同 id 的来源               |
| 不可用时改用电脑的默认 | `roleOverrides.executor.whenUnavailable = device_default`（新字段）     | 找不到或模型不在目录：改用 `device_default`，记下原因 |

- 订阅与启动环境的 profile id 在各电脑上相同（dev 上 `claude_local`、`codex_local` 各在 12 台设备上报，`limen_default` 6 台），服务端 API 的 id 全局唯一、按设备分配；所以“指定一个”与电脑无关，到了目标电脑再解析。
- 快照（`PersonalAgentRunSnapshot.selectionReason`）记下 `configured` / `device_default` / `configured_fallback` / 新的 `unavailable_used_device_default`，会话本身记录实际运行的账号与模型。
- `dispatch_item` 的回答增加 `helper`：这一步预计用哪个来源、模型、思考强度，或为什么现在用不了（不可用的原因与该电脑上能用的来源）。助理当场知道，用人话告诉本人，不必等到下次读清单。

### 与 Chat 隔离

- 去掉 `pickAccount` 里“本人助理的账号”这一级：会话不指定账号时，只看本人在该 Workspace 最近用的账号，再到第一个可用的。助理的设置从此不进入任何非助理会话的选择。
- 助理不读、不写 `agent_defaults`；Chat 派子会话的规则不变。Chat 里要“聪明模型指挥便宜模型”，仍由 Chat 的编排会话在 `create_session` 时点名 `profileId` / `model`，与本节无关。

### 不可用时谁决定、本人是否知道

- 默认等待：派出前预检，不可用时 `dispatch_item` 立刻告诉助理原因，操作进入 `waiting`，可用后（例如本人在 Model providers 里登录或分配）自动继续。助理用一句话告诉本人缺什么和去哪里修。
- 本人选了“改用那台电脑的默认”：Server 换，不由模型换；回答与快照写明换了什么，助理汇报时说一句（“『家庭记账』那台电脑没有你选的模型，这次用了它的默认”）。
- 显式备用（高级）与 DEV-023 一致：只有本人列出的设备 + 账号 + Workspace 才会自动换。

### 粒度：要不要按项目设

不做按项目的帮手模型。理由：本人的要求是“另配一个”；同一个来源按 id 在各电脑解析，已覆盖“不同电脑”；真正需要按项目的场景（某项目必须走公司网关）已有显式备用和项目所在电脑的账号限制。等出现“同一电脑上两个项目要不同模型”的实际需求再加 `roleOverrides.executor.byWorkspace`。

## d. 编排回路

本人只对助理说话；助理接住、分发、收回、只在需要时找人。已有的部件和缺口：

| 环节           | 已有                                                                                                                                                                                                                                                                                                        | 缺口与建议                                                                                                         |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| 接住           | Web / 飞书单聊 → 持久收件箱（`pa_inbox`），Server 回执，助理忙或离线时排队                                                                                                                                                                                                                                  | —                                                                                                                  |
| 路由           | `.foundry/project-index.md` + `.foundry/projects/<slug>.md` + `cards/<id>.md`、`get_workspace`、清单项的 `plan.route`（含 `clarify`）                                                                                                                                                                       | 路由判断由助理读摘要后做，Foundry 不排序、不替它选                                                                 |
| 分发           | `dispatch_item`（事项意图、预算、幂等），工作区并行由助理根据 `list_sessions` 的活动事实协调，帮手用 executor 模型                                                                                                                                                                                          | 续用已有会话时配置不同就等待（见 §f-4）                                                                            |
| 帮手提问       | DEV-148：帮手的 `AskUserQuestion` / `ExitPlanMode` / Codex 审批以 “Foundry question:” 进助理收件箱，助理用 `send_message` 答。DEV-284：Codex 异步提问（`request_user_input_async`，子会话继续运行）同样转达；助理或创建者的 `send_message` 答复带问题信封，直接作为该问题的答案，人在子会话里先答则不再转达 | 助理能答的自己答（便宜模型问的多是实现细节）；只有本人才能决定的，转述给本人                                       |
| 收回           | 完成与失败由子会话的 turn_end 报告送回；`pa_tasks` 监督只发安静、卡住、连不上模型服务等事实，合并后作为 Foundry 通知；完成前必须读证据                                                                                                                                                                      | —                                                                                                                  |
| 判断要不要找人 | 助理（强模型）读帮手的结果后决定；规则在提示词与 Server 策略里（`needs_confirmation` 卡片只能由本人接受）                                                                                                                                                                                                   | —                                                                                                                  |
| 通知本人       | 助理回复进它的对话：飞书单聊本身就是推送；助理用原生 `AskUserQuestion` 提问时，它是本人的对话，问题卡片进「待处理」                                                                                                                                                                                         | Web 对话里的普通回复没有推送。建议：助理需要本人决定时用原生提问卡片（结构化，进「待处理」与飞书卡片），不另加工具 |
| 助理停下或离线 | 停下时不再送通知；帮手的提问照样投给助理收件箱                                                                                                                                                                                                                                                              | 当时的缺口（停下 / 离线时没人答）由 §h 解决：项直接记给本人，不再计时                                              |

## e. “待处理”识别是否被助理取代

「待处理」有两类来源：

- **结构化来源（不用模型）**：原生提问卡片与审批（DEV-148）、回合失败、需要你动手（`needs_hands`）、账号与登录过期。dev 上至今 71 项全部来自这类来源（question 29、turn_failed 33、needs_hands 9）。
- **回答识别（P2，用小模型）**：本人顶层对话每回合结束后起一个 `triage` 工具会话读回答。默认关闭；dev 上 `pending_triage_settings` 为空，没有人打开过，`answer` 来源 0 项。

助理只看得到它派出的会话：本人直接在项目里开的对话不是它的子会话，它既收不到这些对话的事件，也不该收（每回合都让强模型读一遍，比小模型贵一个数量级，而且把本人亲自在做的事变成助理的事）。所以“被取代”只对助理派出的工作成立。

| 场景                         | 谁发现“需要你”                                                           |
| ---------------------------- | ------------------------------------------------------------------------ |
| 助理派出的工作               | 助理（强模型）读帮手结果后决定；帮手的原生提问先给助理                   |
| 本人直接在项目里开的对话     | 本人就在对话里；原生提问卡片、失败、需要动手进「待处理」                 |
| 本人在 Chat 里自己的编排会话 | 同上；它派的子会话提问先给它（DEV-148）                                  |
| 助理停下或离线               | 帮手的项直接给本人（§h）                                                 |
| Issue                        | Issue 当前隐藏（DEV-148）；Issue 会话用 `ask_person`，结构化，不需要识别 |

选项：

1. **去掉回答识别（P2），保留结构化来源。**（推荐）没人用、要模型调用、与“助理是唯一入口”重叠；Chat 里的提问靠原生卡片；业界的收件箱也都来自结构化状态（§b 结论 4）。代价：Agent 用普通文字在回答结尾提问（不用卡片）时，「待处理」不会出现，要靠本人在对话里看到。
2. 保留，只用于本人直接开的对话（即现状：默认关闭、只读本人顶层对话）。代价：一个没人开的设置继续占维护成本。
3. 并入助理：助理开着时由它读本人直接开的对话。不推荐：成本高、越界。

删除要等本人决定；本次不改「待处理」。

## f. 本人的决定（2026-11-09，经编排会话）

| #   | 问题                        | 决定                                                                                                                        |
| --- | --------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| 1   | 帮手模型在某台电脑用不了时  | 按建议：默认等待并告诉本人，可改为用那台电脑的默认（DEV-150 已实现）                                                        |
| 2   | 后台工作用哪个模型          | **改为每个流程分别可配**（本人：“记忆整理这种可能需要聪明模型……我倾向贵模型”），在设置里列出全部流程、触发时机与拓扑，见 §g |
| 3   | 按项目设帮手模型            | 先不做                                                                                                                      |
| 4   | 续用已有会话但模型不同      | 是：续用时沿用那个会话自己的模型，不再等待（`owner_configuration_differs` 取消）                                            |
| 5   | 回答识别（P2）              | 是：彻底去掉，包括代码、设置界面、存储与已有的 `answer` 项（本人：“历史的 pending 我也不看了”）                             |
| 6   | 助理停下 / 离线时帮手的提问 | 不要“10 分钟后再进待处理”（两套系统并存）；改为一条管道、每项记录由谁处理，见 §h                                            |

## g. 助理的流程与各自的模型

助理用到模型的流程（代码核对，2026-11-09 `85173f04`；“角色”是 `personalagent.RunPreference` 的键）：

| 流程         | 角色           | 触发                                                                                                                                                                                                                              | 在哪里开始                                                              |
| ------------ | -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| 对话与安排   | `coordinator`  | 每条本人消息（Web 收件箱、飞书单聊），每 2 秒取一次；以及 Foundry 送进对话的通知：帮手完成 / 失败 / 提问 / 安静 / 连不上（事件 + 每 30 秒检查），电脑重新上线，到点提醒（每分钟），每日摘要（设定时间，默认关），提议被接受或拒绝 | `assistant/inbox.go`（快照）；通知经 `assistant.go` `tell` 续在原对话里 |
| 交出去的工作 | `executor`     | 助理调用 `dispatch_item`；每 2 秒投递                                                                                                                                                                                             | `assistant/operations.go`                                               |
| 项目概括     | `digest`（新） | 项目里会话结束或 Issue 变化后（30 分钟防抖、每个项目至多 6 小时一次），电脑上线时到期的，安家时全部排队                                                                                                                           | `httpapi/workspace_digests.go`，只读工具会话                            |
| 记忆整理     | `memory`       | 知识库条目变化（每 30 秒检查，约 1 分钟后开始）；也可手动重试                                                                                                                                                                     | `assistant/maintenance.go`，只读审阅会话                                |
| 项目整理     | `governance`   | 本人拥有的项目的目的或 `AGENTS.md` / `README` 变化（同上；执行者是运行时的默认助理，见下段）                                                                                                                                      | `assistant/maintenance.go`，只读审阅会话                                |

**项目维护与记忆整理的归属（DEV-256）**：项目整理（`governance`）属于项目，不属于任何助理。它的审阅与建议修改按工作区保存（`pa_maintenance` 的 `role='governance'`，`pa_context_patches` 随之），只在项目页的「项目维护」里给拥有者审阅；待确认的只计未决的修改建议（冲突也算未决，需要本人处理）。`assistant_id` 只是最近一次运行的执行者：审阅运行时解析本人当前的默认助理，不同则改绑；没有默认助理时等待并注明 `no_default_assistant`。删除助理不删除项目的审阅与建议修改。记忆整理（`memory`）仍属于它所在的助理，在助理设置的「记忆整理」里看。项目维护的状态不进入任何对话：助理需要时自己读 `.foundry/upkeep.md` 与项目文件。

拓扑：本人消息 → 对话与安排 →（`dispatch_item`）交出去的工作 →（完成 / 失败 / 提问）通知 → 对话与安排；项目里的会话结束 → 项目概括 → 项目文件变化 → 项目整理 → 采纳的补丁 → 项目概括；知识条目变化 → 记忆整理；清单的提醒、每日摘要、电脑上线、提议决定 → 对话与安排。会话标题命名是 Foundry 的通用功能（沿用会话自己的配置），不属于助理。

**设置**：“用哪个模型”一节先列出上面的拓扑（每条链一行，流程加粗，事件是普通文字），再按流程各一组，写明触发时机，每组只做选择。原计划用 Mermaid（已有的 `MarkdownContent` / Streamdown）画图，但在设置页里 Streamdown 的图一直停在加载（同一段图在对话里能渲染，原因未查清），所以用结构化列表：

- 对话与安排：家电脑上的来源、模型、强度（DEV-150）。
- 其他流程：与助理相同 / 各电脑的默认 / 指定一个（来源按 id 合并各电脑），以及用不了时等待或改用电脑的默认。默认：交出去的工作沿用 DEV-150 的设置；项目概括、记忆整理、项目整理默认与助理相同（判断性工作，本人倾向贵模型）。

**存储**：沿用 `roleOverrides`，键增加 `digest`。没有覆盖时：`coordinator` 用 `runDefault`（再旧字段）；`executor` 按 DEV-150；`memory`、`governance`、`digest` 用助理的选择（`roleOverrides.coordinator` → `runDefault` → 旧字段），去掉设备，在各自的目标项目所在电脑解析。

**续用已有会话（§f-4）**：`dispatch_item.sessionId` 续用时，会话沿用自己的账号与模型；只检查它所在的电脑可用、本人仍有权限。新开的帮手才用 executor 的选择。

**已知限制**：通知续在原对话里，用对话开始时固定的模型；助理的选择改了，下一条本人消息会开新对话，通知不会单独换模型。

## h. 一条“等你处理”管道

### 原则

- 一个存储（`pending_items`）、一个生命周期、只用结构化信号：提问 / 审批（原生卡片，DEV-148）、回合失败、需要本人动手（工具错误）、帮手卡住（连不上模型服务或超过“可能卡住”时长）。覆盖助理派出的帮手和本人直接开的对话。
- 每项记录**由谁处理**：`handler = assistant | person`。本人只看一个列表“等你处理”：「待处理」页、对话输入框上方的条、助理首页的入口读同一份数据，没有单独的“Chat 待处理”。

### 数据

`pending_items` 增加列 `handler`（默认 `person`），载荷增加 `note`（助理交给本人时写的话）、`handedAt`；来源增加 `helper_stuck`。DEV-278 再加来源 `notice`：助理主动告诉本人一件不需要决定的事（home 或消息通道会话都可发），本人关掉即可，不会回到帮手。删除来源 `answer` 及其数据、`pending_triage_settings` 表与 `triage` 会话来源。

### 谁先处理

| 来源                                          | 记录时的 `handler`                                                                |
| --------------------------------------------- | --------------------------------------------------------------------------------- |
| 本人直接开的对话（顶层 chat，含助理对话本身） | `person`                                                                          |
| 助理派出的帮手（`pa_tasks` 里有它）           | 始终 `assistant`（停下、家电脑离线也留在助理处；只有助理 `hand_over` 才转给本人） |
| Issue 的提问、账号与登录过期                  | `person`                                                                          |

帮手的子会话（孙辈）提问照 DEV-148 交给帮手自己，不记项。

**负责方（DEV-291）**：一个会话的问题、审批、失败与卡住，交给创建它的那一层，由 `personalagent/assistant/responsibility.go` 的 `ResponsibleFor` 决定，所有来源都调它。助理的帮手交给助理（助理停下时等它恢复，不交给本人）；普通编排会话的子会话交给父会话的收件箱；本人开的对话和助理自己的会话（首页、消息通道）交给本人。频道的保留与缺口条目归频道的助理，助理停下时归本人。`needs_you resolve` 对有人在等答复的条目必须给 `answer`（送达帮手，和 `send_message` 一样）或 `reason`（告诉帮手得不到答复），只有没人等的条目可以直接关闭。负责人的答复记在条目上：`answer`（答复原文，最多 1000 字）与 `answeredBy`（`assistant` 或 `person`）。

**提问（DEV-293，`needs_you op=ask`）**：助理在自己的会话（首页或消息通道）里遇到只有本人能定的事，用 `ask` 提一个问题（一句话，可选 2–4 个选项）。它记为来源 `assistant_question`、`handler=person`、`assistantId` 为该助理、`sessionId` 为发问的会话、`excerpt` 为问题本身；同一会话的同一未结问题只保留一项。`ask` 立即返回，助理不等待。

**答复（DEV-293，`POST /api/pending-items/{id}/answer`，正文 `{text}`）**：本人答复条目的唯一入口，只限本人，带幂等键（同一键的重复请求回放第一次的结果）。对 `assistant_question` 条目：答复按本人的原话交给发问的会话，框架是一条 `[Foundry]` 消息（`personalagent.AnswerFrame`：一行写明问的是哪个问题，之后是本人的答复原文）；经收件箱送达（`requestedDelivery=boundary`，`inputSource` 为 `foundry_notice` / `question_answer`），空闲时开始一轮，运行中在下一个边界送达，离线时排队。收件箱的发送方是发问的会话本身，因为收件箱只接受会话发来的消息。`PersonWords` 把这条输入的答复部分当作本人的原话（记忆的引用核对与取证都认），框架部分不算。条目随后记为 `state=done`、`outcome=person_answered`、`answer`（答复原文）、`answeredBy=person`。其他种类的条目返回 409「answer this item in its conversation」。`resolve` 只带 `itemId` 时撤回自己的未结问题（`outcome=withdrawn`，不发送任何消息）。飞书等其他渠道的答复尚未接入（DEV-294）。

### 状态转换

```
            记录(handler=assistant)                记录(handler=person)
                   │                                      │
                   ▼                                      ▼
   ┌────── open · assistant ──── hand_over(note) ───► open · person ──── 本人回复 / 完成 / 忽略 ──► replied / done / dismissed
   │               │   ▲                                   ▲
   │  助理 send_message 帮手 / 帮手有新输入 / 回合完成 / 取消     │
   │               ▼   │                                      │
   └──► resolve ───────┴─► done / replied / superseded       助理停下：项留在助理处，不转给本人
```

- **认领**：助理通过已有的通道收到它负责的项：帮手的提问经 DEV-148 的转达（“Foundry question”）进助理收件箱；完成与失败经子会话的 turn_end 报告，卡住等经 `pa_tasks` 的监督事实通知。转达和报告里写明可用 `needs_you` 处理。
- **解决**：助理用 `send_message` 回答或继续那个帮手：帮手结束在提问上时，消息作为答案（`answerWaitingQuestion` 的回复信封）送达，它的提问项自动标为已回复（`assistant_answered`）；也可以直接用 `dispatch_item` 继续同一个会话。回合完成后失败项自动作废。助理用别的办法解决（例如换账号重来、放弃）时调用 `needs_you op=resolve`。
- **没有到时判断**：Foundry 不再给助理的项设 10 分钟截止、不再自动交给本人，也不判断助手的回答“是不是提问”。项一直是助理的，直到它 `hand_over` 或 `resolve`。
- **交给本人**：助理调用 `needs_you op=hand_over`，带一句给本人的话（`note`）：项改为 `person`，本人在“等你处理”里看到助理的话和原问题，回复直接发给那个帮手（作为答案）；帮手继续后助理照常收到下一轮的 turn_end 报告。帮手只在正文里提问（没有卡片）时，助理可以按会话 id 交一项给本人。
- **告诉本人（PA-36 / DEV-424，取代 DEV-278 的 `tell`）**：事项的对话用 `update_list op=report`（`item.note` 至多 1000 字，可带 `item.refs`）告诉本人结果、需要的决定或卡住的情况。汇报记为一条 `report` 事项事件，按本人提出事项的地方送达：在助理首页提出的，出现在首页对话的时间位置并置未读；在飞书单聊提出的，以 Bot 卡片发到那里；其余只在事项自己的对话里。设置了飞书单聊时，每条汇报都发一次飞书卡片。汇报不是任何会话的输入。`needs_you op=tell` 已移除，旧的 `notice` 行仍可读、可关闭。见 [DEV-424](devlog/DEV-424-item-reports.md)。
- **助理停下**：停止开关不把项交给本人；项留在助理处，恢复后助理继续处理。停下期间帮手的提问仍记为 `assistant`，不再转达到助理收件箱（恢复后不会收到过期的问题）。**家电脑离线**：项同样留在助理处；电脑回来后监督通知告诉助理。只有助理的 `hand_over` 会把帮手的事放到本人的列表。
- **助理的 send_message**：和普通编排会话同一条通用路径；准入用的是通用 `agentScope`，对助理会话按权限包收窄，所以它只能给权限包允许（以及它自己所在）的工作区里的会话发消息，三种投递方式都可用。
- **助理能看到本人的项**：`needs_you op=list` 列出两类未结项；每轮上下文里附一行“等你处理的有 N 件”及前几件的标题，助理汇报时可以提到。
- **归属**：消息通道的 `[Message channel: …]` 通知只有 `sender is the person: yes` 的消息正文算本人的话（`personalagent.PersonWords`），其他人的正文不能成为 `update_list` 的引文或 `remember` 的来源。

### 界面

- 「待处理」页改名“等你处理”，只列本人要处理的项（含助理交来的，显示助理的话）；“助理在处理（N）”作为页尾一组，只读，可展开看。
- 计数（侧栏、对话列表筛选、输入框上方的条、助理首页卡片、事项「等你：N」、标签页标题）只算本人要处理的请求，旧的 `tell` 知会不计入，在页面上单独一组（Needs you review P1，2026-11-23）。
- 本人自己对话里的原生提问和审批（Claude、Codex）：运行时只等 `FOUNDRY_CLAUDE_QUESTION_WAIT_MS`（默认 3 分钟），过时由运行时按原生方式结束等待；条目不作废，保持 open，本人之后在 Web 或飞书卡片里的回答作为那个对话的下一条消息送达（空闲则开新回合）。本人在该对话发任何新消息即算回答（助理自己的对话除外：本人在那里接连交代不相关的事，新消息是不是回答属于语义判断，所以那里的提问只在本人用卡片回答、或助理用 `needs_you resolve` 撤回时关闭；`pending_items.go` 的 `answeredBy`）；本人停止回合时作废；对话归档或删除后由 10 分钟的清扫关闭（`session_archived` / `session_deleted`）（P3）。
- **事项在等你（`item_wait`，Needs you review 方案 A、P4、P6，2026-11-23）**：持有或负责事项的会话（助理或工作区会话）用 `update_list` 把计划写成 `progress: waiting`、`waitingOn: person`、`waitingFor`（要本人回答的一句话），Foundry 就为它开一条 `item_wait` 请求：挂在该事项上（事项「等你：N」），与其他请求同一个计数，按 P5 发 `ask` 类卡片；事项时间线记 `needs_you_opened`。Foundry 只读这三个结构化字段，不读文字。本人在 Web 或卡片里回答后，答复以 `ItemAnswerFrame`（`[Foundry]` 一行 + 本人原话，`PersonWords` 认作本人的话）送到 `ItemSignalTarget`：holder → 助理最新的对话 → 排在事项上等下一个认领者；时间线记 `needs_you_answered`（本人原话）。是否 `decide`、怎么改计划由收到答复的 Agent 决定。同一个问题答过不再问；改了 `waitingFor` 是新请求；计划不再等本人（去掉 `waitingOn` 或改 `progress`）即撤回，条目关闭、卡片原地更新。事项还有未答请求时，`update_list` 把它关成 done / dropped 会被拒（事实：有 N 个未答请求）。
- **通知**：请求类（提问、审批、交接、助理提问、连接器写入，含本人对话里的提问）只以 Foundry 飞书机器人的交互卡片通知本人；失败类（回合失败、权限拒绝、帮手卡住等）不发，在 Web 看（P5）。去处是条目所属助理的通知设置，没有就用默认助理的；没有所属助理的条目（本人对话里的提问）也用默认助理的（N4）。通知设置只能选 Foundry 机器人，连接器的纯文本消息不算通知（N3）。保存通知设置后、以及 Server 启动时，给还没有通知的 open 请求补发一次（N1）。每条 open 请求在列表里带它的通知状态或没发的原因（`notice.state` / `notice.skipped`），助理设置的通知一节汇总最近 7 天没发出的（N2）。
- 助理首页增加“等你处理 · N ›”入口，列前三项标题，打开同一页面。
- `notice` 项在“等你处理”里是一条紧凑的行：助理的话、它来自哪个会话、以及“打开会话 / 知道了”两个动作；没有回复框，也不需要任何决定。

### 为什么新增一个工具

DEV-094 撤回过“让每个会话都能往待处理里放东西”的工具，理由是它出现在每个会话的工具列表里、引导 Agent 去问人。`needs_you` 只给助理角色（`personal_agent`）：分拣“哪些要人”正是助理的职责，普通会话的工具列表不变。
