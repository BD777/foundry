# Foundry Roadmap

- DEV-375 · 模型从目标工作区的可用账号和指南选择。助理模型偏好、帮手历史和旧路由切换见 [DEV-375](devlog/DEV-375-model-choice.md)。

[项目主页](../README.md) · [文档索引](README.md) · [Devlog](devlog/README.md)

本页是**唯一的 Roadmap 与待办清单**，按[架构图](#架构)的层组织，2026-10-26 校准到 main。每个模块写四件事：
它负责什么、现在能做什么、接下来做什么（带完成标准）、详细设计在哪里。

- **一项待办只在这里出现一次。** 模块文档保留设计与[实现边界](README.md#modules)（以代码与验证为准的现状），
  不再各自维护待办清单；Devlog 记录已启动事项的执行过程与证据（部署、自验、验收），用 `DEV-NNN` 编号，
  在这里的“详情”列链接过去。一项待办的分步细节（例如 WF-1–WF-5）写在设计文档里，这里只链接。
- **状态**：`进行中`（已有负责会话或分支）· `待验收`（已交付到 dev 或 main，等真实账号或本人确认）·
  `下一步`（已确定要做，未开工）· `待定范围`（要做，但范围或方案要先定）· `探索`（未排期）· `暂停` · `等外部`。
- **编号**一经使用不再复用；事项移到别的模块时保留原编号（例如 EK-2 现在在“信任”下）。
  新增模块要同时更新架构图（`assets/architecture.mjs`）、本页与[文档索引](README.md#modules)。

## 架构

<p align="center">
  <img src="assets/architecture.svg" alt="Foundry 架构：入口、Personal Agent、工作流建立在基础能力之上，全部围绕 Workspace 演进" width="900" />
</p>

Foundry 的核心是**基础能力**；**工作流**是基础能力的组合（Chats 是最直接的一条路径，Issues 加上隔离、验证与接受，自定义工作流是规划中的插件）；
所有工作都围绕 **Workspace** 演进。图由 [architecture.mjs](assets/architecture.mjs) 生成。层规则与代码模块见[模块架构](architecture-modules.md)。

| 层                                    | 模块                                                                                                                  |
| ------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| [入口](#入口)                         | Web · 外部 Agent（经 [Foundry MCP / CLI](#foundry-mcp--cli)）· 渠道入口（经[渠道](#渠道)）                            |
| [Personal Agent](#助理personal-agent) | [Personal Agent](#personal-agent)                                                                                     |
| [工作流](#工作流)                     | [Chats](#chats) · [Issues](#issues) · [自定义工作流](#自定义工作流)                                                   |
| [基础能力](#基础能力)                 | 执行：[原生 Agent 会话](#原生-agent-会话) · [设备与 Daemon](#设备与-daemon) · [Foundry MCP / CLI](#foundry-mcp--cli)  |
|                                       | 隔离与合入：[候选与 Sandbox](#候选与-sandbox) · [合入队列与冲突解决](#合入队列与冲突解决)                             |
|                                       | 验证：[证据与判定](#证据与判定)                                                                                       |
|                                       | 能力供给：[Resources](#resources) · [Skills](#skills) · [模型与账号](#模型与账号) · [连接器](#连接器) · [渠道](#渠道) |
|                                       | 信任：[身份与共享](#身份与共享)                                                                                       |
| [Workspace](#workspace唯一真相源)     | [Workspace](#workspace)                                                                                               |
| 跨模块                                | [文档](#文档)                                                                                                         |

## 入口

人和外部 Agent 从哪里进来。入口本身没有单列待办：Web 的结构见 [Web 架构](../apps/web/src/ARCHITECTURE.md)；外部 Agent 经 [Foundry MCP / CLI](#foundry-mcp--cli)；飞书 Bot 是[渠道](#渠道)能力的入口用法。

## 助理（Personal Agent）

跨 Workspace 的一层：判断落到哪里、按需新建或调整 Workspace，再派出并监督会话。它本身也是一个 Workspace。

### Personal Agent

**负责**：人只说想要什么，由它判断落到哪个 Workspace、按需新建或调整，再派出并监督会话。**设计**：[personal-agent.md](personal-agent.md)。

**现在**：测试中（2026-10-15 起本人在 dev 试用）。设计中的全部工作包已实现并集成；验收 A1–A11 中 A3（排序 top-1 ≥ 90%）与 A4（两个候选接近时只问一句）未达标；端到端路由约 80%（[实现边界](personal-agent.md#实现边界)）。交付记录：[DEV-023](devlog/DEV-023-implementation.md)。

| ID    | 事项                                                                                                                                                                                                                                                                                                                                                                                                                                                     | 状态     | 依赖                                    | 完成标准                                                                             | 详情                                                                                   |
| ----- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- | --------------------------------------- | ------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------- |
| PA-1  | 路由准确率                                                                                                                                                                                                                                                                                                                                                                                                                                               | 下一步   | —                                       | 评测集上 A3、A4 达标（[§13](personal-agent.md#13-评测)），留出集上同样提升           | DEV-011                                                                                |
| PA-2  | 试用收尾：账号选择、监督行为、完整评测                                                                                                                                                                                                                                                                                                                                                                                                                   | 下一步   | —                                       | 按 [§13](personal-agent.md#13-评测) 跑完整评测并复核验收清单                         | DEV-011                                                                                |
| PA-3  | 没有自己电脑的人：在共享执行端安放助理                                                                                                                                                                                                                                                                                                                                                                                                                   | 探索     | [EK-2](#身份与共享)（非所有者会话隔离） | 非所有者的会话在 Sandbox 中运行后再立项                                              | [personal-agent · 后续](personal-agent.md#后续)                                        |
| PA-4  | 语音入口；按评测结果放宽默认策略                                                                                                                                                                                                                                                                                                                                                                                                                         | 探索     | PA-1                                    | —                                                                                    | 同上                                                                                   |
| PA-5  | 事项与助理侧栏按本人 2026-12-06 反馈重做：分区卡片、结构化锚点（要干嘛 / 交付什么 / 属于哪个项目）、长内容与操作历史进宽浮窗、完成/不做收进 ⋯、Plan 表单重拆；助理首页侧栏的等你处理改为可读入口 + 弹窗。2026-12-08 本人复审仍不满意，v2 提案（交付优先、与聊天侧栏同构、展开复用详情分栏）见 [item-sidebar-v2](design/item-sidebar-v2.md)，本人 2026-12-08 确认，DEV-376 已上线 dev，待本人验收；v3 提案见 [DEV-391](devlog/DEV-391-item-sidebar-v3.md) | 待验收   | DEV-363、DEV-370、DEV-376、DEV-391      | 本人原始 7 点逐条落地；用本人两个真实事项与 11 条夹具做前后对比，本人确认            | DEV-370、[DEV-376](devlog/DEV-376-item-deliverables.md)                                |
| PA-6  | 助理 Skill 目录加载慢（`composer-skills` 1–37 秒）                                                                                                                                                                                                                                                                                                                                                                                                       | 待验收   | DEV-364                                 | 打开 `/`、`@` 菜单时有缓存即时出结果，冷加载 p50 < 500 ms；加载中不显示“没有匹配”    | DEV-371                                                                                |
| PA-7  | 每轮“来自 Foundry 的上下文”注入迁为原生文件                                                                                                                                                                                                                                                                                                                                                                                                              | 待定范围 | 本人决定                                | 每轮追加的 TurnContext 改由助理按需读取的文件提供，行为不退化；盘点见 DEV-366 devlog | DEV-366                                                                                |
| PA-8  | 助理派工继续提速：助理说明准备、会话准入锁与数据库等待、目标侧草稿 Skill 扫描                                                                                                                                                                                                                                                                                                                                                                            | 待定范围 | DEV-367 计时                            | 以 DEV-367 时间线逐段量化后按收益排序；真实账号清楚请求 p50 < 30 s                   | DEV-366、DEV-366c                                                                      |
| PA-9  | 减少经飞书与「等你处理」发给本人的低价值打扰：抽样找出助理本可自行判断的请求                                                                                                                                                                                                                                                                                                                                                                             | 待定范围 | —                                       | 抽样复核后低价值打扰显著下降，判断仍由助理作出                                       | 审计 DEV-372 F03                                                                       |
| PA-10 | 「等你处理」回复支持附件：助理提问、事项等待逐类补齐                                                                                                                                                                                                                                                                                                                                                                                                     | 下一步   | DEV-373                                 | 各类可回复请求都能带附件，答复正确送达                                               | 审计 DEV-372 F10                                                                       |
| PA-11 | 上下文换段启动失败后原消息可恢复且只执行一次                                                                                                                                                                                                                                                                                                                                                                                                             | 待定范围 | —                                       | 复测新会话启动失败：原输入恢复，且只执行一次                                         | 审计 DEV-372 F24                                                                       |
| PA-12 | 助理跨设备能力判断：真实跨设备场景覆盖                                                                                                                                                                                                                                                                                                                                                                                                                   | 待定范围 | PA-1                                    | 真实请求同口径复测，跨设备误派率达标                                                 | 审计 DEV-372 F21                                                                       |
| PA-13 | 等你处理与对话共用问题表单：结构化推荐、多题一次提交；助理可提问、代答或交接 helper 的问题                                                                                                                                                                                                                                                                                                                                                               | 待验收   | DEV-363、DEV-370                        | 设计见 `docs/design/needs-you-questions.md`；dev 上按 DEV-373 验收步骤通过           | DEV-373                                                                                |
| PA-14 | 飞书通知卡片里直接回答问题：每题一组按钮加补充输入                                                                                                                                                                                                                                                                                                                                                                                                       | 下一步   | PA-13                                   | 飞书里点选并提交的答案与 Web 端同样送达                                              | DEV-373 后续                                                                           |
| PA-15 | Issue 的 `ask_person` 对齐统一问题结构                                                                                                                                                                                                                                                                                                                                                                                                                   | 待定范围 | PA-13                                   | Issue 提问可多题、带选项说明与推荐，答案送回同一候选                                 | DEV-373 后续                                                                           |
| PA-16 | 事项交付从清单升级为可信交付：交付契约（草案 / 已确认 / 修订需理由）、按交付的证据与独立核验、本人逐条验收与打回、结项时未交付项需理由、交付变动进时间线；与 Issue 的条件 / 证据 / 判断 / 接受统一数据形状。设计见 [item-deliverables-contract](design/item-deliverables-contract.md)                                                                                                                                                                    | 进行中   | DEV-376、DEV-390                        | 本人确认四个决定点后实施；用本人真实事项核对旧数据清理与 agent 维护效果              | —                                                                                      |
| PA-17 | 模型选择验收遗留：事项模型记录在 Agent 已选定模型时仍显示「Runtime default」，且「Completion evidence」条目为空；新任务类型出现在指南统计但不出现在筛选里；一次计划模式回合的用量记为 `claude-sonnet-5-5` 而非所派的 haiku                                                                                                                                                                                                                               | 下一步   | DEV-375                                 | 三处各自修正并补回归测试                                                             | 2026-12-08 e2e-alice 联合验收（Web `fb6be67d56cafe96`），`/tmp/acceptance-fb6be67d.md` |
| PA-18 | 等你处理卡片页头的「From … · 11 hours ago」仍是长格式时间，未用 DEV-380 紧凑写法                                                                                                                                                                                                                                                                                                                                                                         | 下一步   | DEV-380                                 | 卡片页头改用紧凑相对时间                                                             | 2026-12-08 e2e-alice 联合验收                                                          |

## 工作流

工作流是基础能力的组合，决定什么时候隔离、要什么证据、在哪里由人决定。

### Chats

**负责**：在所选 Workspace 中直接与原生 Claude Code / Codex 对话，一个 Foundry 会话就是一个原生会话。这是让 Workspace 演进的最直接路径：改动直接写入 Workspace，隔离与验证由人自己把关。**设计**：[chat-experience.md](chat-experience.md)，相关的[会话模型](session-model.md)、[会话列表](chat-list-design.md)、[对话管线](chat-transcript-design.md)、[轮次导航](chat-turn-navigator-design.md)。

**现在**：附件、Server 侧排队、steer、中断恢复、会话产出与 diff、后台任务与定时器、分组与检索、Session 间协作。交付记录：[DEV-036 发送恢复](devlog/DEV-036-workspace-registry-recovery.md)（已合入，待本人收发验收）、[DEV-022 原生持续工作面板](devlog/DEV-022-native-work.md)、[DEV-039 错误诊断展示](devlog/DEV-039-worker-failure.md)（已合入，待验收）。

| ID      | 事项                                                                                                                                                                                                                                                                                                                   | 状态     | 依赖                    | 完成标准                                                                                             | 详情                                                                                                                                                                            |
| ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- | ----------------------- | ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| CHAT-1  | 跟随原生 Agent 演进（持续）                                                                                                                                                                                                                                                                                            | 进行中   | —                       | 每个新 stable 版本：transcript 不丢、不重复、未知事件可读降级；新能力按接入顺序登记到本行            | [跟随原生 Agent 演进](chat-experience.md#跟随原生-agent-演进)                                                                                                                   |
| CHAT-2  | 输入框文本动作：翻译、润色、选词释义                                                                                                                                                                                                                                                                                   | 待定范围 | —                       | 三个内置预设；结果以 diff 或浮层呈现，用户点击接受才写回草稿；推理只走 Agent SDK                     | [插件体系调研](research/plugin-system.md)、DEV-010                                                                                                                              |
| CHAT-3  | 实机回归补齐：Worker 重启用例 C10、C20 自动化，C19 进 CI                                                                                                                                                                                                                                                               | 已完成   | —                       | 三个用例无需手工步骤即可运行并有最近一次通过记录                                                     | [实机回归 §3](live-regression.md#3-覆盖缺口待补)、[DEV-310](devlog/DEV-310-live-regression-recovery.md)                                                                         |
| CHAT-4  | Issue 对话的排队消息移到 Server（与 Chat 一致）                                                                                                                                                                                                                                                                        | 下一步   | —                       | 关闭所有标签页后 Issue 的排队消息仍恰好发送一次                                                      | [chat-experience · 实现边界](chat-experience.md#实现边界)                                                                                                                       |
| CHAT-5  | 隔离模式的 Chat：在候选中工作，接受后经合入队列                                                                                                                                                                                                                                                                        | 探索     | [WF-3](#候选与-sandbox) | 普通 Chat 行为不变；隔离模式的改动未经接受不进入 Workspace                                           | [工作流与基础能力](workflow-platform.md)                                                                                                                                        |
| CHAT-6  | 原生会话换掉后，它观察到的后台任务条目永远停在 unknown                                                                                                                                                                                                                                                                 | 已完成   | —                       | 旧原生会话的 unknown 任务在读工作列表时收尾为 stopped，不再算 open                                   | [DEV-324](devlog/DEV-324-item-ledger.md)（E5 试点事项 `pai_8739…`）                                                                                                             |
| CHAT-7  | 定时器面板：唤醒的暂定记录 `wakeup-<ms>` 换成真实 id 后不再作为一条已结束定时器留下                                                                                                                                                                                                                                    | 下一步   | —                       | 每个 `/loop` 唤醒在“已结束定时器”里只出现一次，刚安排的唤醒仍立即显示                                | [DEV-334](devlog/DEV-334-loop-wakeups-shown-as-live-timers.md)                                                                                                                  |
| CHAT-8  | 其余“持锁调用外部”的全局锁收窄：`workMu` 在 `handleWorkFire`（持锁 Send）与设备工作列表收尾（逐个 Cancel，可达 N×38 s）、`digestDispatch` 持锁派发、`repoMu` 持锁 git/设备拉取、`dispatchLocks` 持锁发 Completed                                                                                                       | 下一步   | —                       | 这些锁只覆盖状态检查与写入；派发、设备往返与事件扇出在锁外；各有回归测试                             | [DEV-394](devlog/DEV-394-inbox-deadlock.md)                                                                                                                                     |
| CHAT-9  | 启动维护与请求争用：DEV-394 发布后 `prune orphaned rows` 用 1 分 32 秒、事件压缩 41.7 s，期间 `POST /api/mcp` 成批卡到 22 s、读用户超时；14:09:00 又有一批 10–14 s 同时结束。查清是哪个共享资源（写连接、长事务、WAL checkpoint），维护改为分批短事务或在请求空闲时让出；sg-chaos 本身 load 12–17、swap 7 GiB 也要处理 | 进行中   | —                       | 重启后 10 分钟内 `POST /api/mcp` 的 p99 < 2 s，无 `context deadline exceeded`；维护每个事务 < 200 ms | [DEV-395](devlog/DEV-395-item-switch-latency.md)：孤儿清理已改为每日一次（补丁 2，已合入）；事件压缩分事务、读走读池，不是写连接的长持有者；`POST /api/mcp` 慢调用待补丁 7 定位 |
| CHAT-10 | 助理项目文件重写合并：每次工作区变化为每个读者的每个助理重写项目文件，且每次重算全部工作区的 PromptInput，无合并；重启后 1 分钟 221 次全部超时                                                                                                                                                                         | 已完成   | DEV-395                 | 按助理记脏、去抖，一批只重写一次                                                                     | [DEV-395](devlog/DEV-395-item-switch-latency.md) 补丁 5（dev Server `cfb88a65dc1e`）：稳态不再上榜，Server CPU 75% → 22%                                                        |
| CHAT-12 | 项目文件重写重复收集摘要：`PromptInput` 经 `workspacedigest.Sync` 对每个可读工作区重新 `Collect`，而变化路径已 `Refresh` 过；重启后设备重连时占 Server CPU 62%                                                                                                                                                         | 下一步   | DEV-395                 | 重写读已存摘要、只补缺失；启动后 2 分钟内项目文件重写 < 10% CPU                                      | [DEV-395](devlog/DEV-395-item-switch-latency.md)                                                                                                                                |
| CHAT-11 | 其余慢路径：`POST /api/mcp` p50 2.4 s、最长 52.8 s（日志不记工具名，需先按工具计时）；`foundry-data` 约 1 MB、最长 31 s，发布后重连风暴；daemon session-work 最长 16 s；`GET /api/daemon/chats/running` 慢调用 42 次；`/api/pending-items` 每次读取都做对账，热请求约 1 s                                              | 下一步   | DEV-395                 | 按工具记录 MCP 耗时；数据增量与重连退避；对账移出读路径；各路径目标 200 ms                           | 2026-12-08 DEV-395 复测（16:05–16:32Z，load 8–9）                                                                                                                               |

### Issues

**负责**：内置的可信交付工作流：人提出目标与准出条件，Agent 在候选中实现并拿出证据，人基于证据接受后合入。它组合了隔离与合入、验证两组基础能力。**设计**：[issue-workflow.md](issue-workflow.md)，相关的 [Issue 对话与状态](issue-conversation-design.md)、[Evidence & Verify v1](evidence-and-verify-v1.md)、[多仓执行](issue-workspace-execution.md)、[准出标准](foundry-conversation-release-gate.md)。

**现在**：澄清 → 确认契约 → 候选中执行（可派协作会话、`ask_person`）→ 证据采集、程序检查与独立 Agent 判定 → 人接受 → 对齐并逐仓合入；Claude 与 Codex、macOS 与 Linux 都跑通过真实闭环。**新功能暂停**，等真实使用反馈（DEV-018）。

| ID    | 事项                                | 状态   | 依赖                    | 完成标准                                                                                           | 详情                                                     |
| ----- | ----------------------------------- | ------ | ----------------------- | -------------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| ISU-1 | 2026-10-04 之后改动的端到端回归     | 下一步 | —                       | 按[准出标准](foundry-conversation-release-gate.md) G1–G5 在真实浏览器重跑一次 Claude 与 Codex 闭环 | [issue-workflow · 验证情况](issue-workflow.md#实现边界)  |
| ISU-4 | CI 结果作为反馈来源                 | 探索   | —                       | 候选在 CI 上的结果带来源记录回到 Issue                                                             | [issue-workflow · 后续](issue-workflow.md#后续)          |
| ISU-5 | 同一 Issue 的不同步骤交给不同 Agent | 探索   | [WF-3](#候选与-sandbox) | 对用户仍是一段对话；每一步可选 Harness 与模型                                                      | [Issue Multi-Agent](issue-workflow.md#issue-multi-agent) |
| ISU-6 | Issue 成为内置工作流                | 探索   | [WF-4](#自定义工作流)   | 见[自定义工作流](#自定义工作流)                                                                    | [工作流与基础能力](workflow-platform.md)                 |

Evidence v1 收口（ISU-2）与工具类证据（ISU-3）属于[证据与判定](#证据与判定)。

### 自定义工作流

**负责**（规划）：让用户用基础能力组合自己的工作流，Issue 成为第一个按同一接口注册的内置工作流。**设计**：[workflow-platform.md](workflow-platform.md)（提案，未实现）。

**现在**：未实现。工作流的路由、MCP 工具、页面与渠道命令都直接写在 Issue 模块中。

| ID   | 事项                                              | 状态 | 依赖 | 完成标准                                            | 详情                                      |
| ---- | ------------------------------------------------- | ---- | ---- | --------------------------------------------------- | ----------------------------------------- |
| WF-4 | 工作流宿主：Issue 经注册接入路由、MCP、导航、渠道 | 探索 | WF-3 | 去掉 Issue 模块其余产品仍能编译运行；Issue 行为不变 | 同上                                      |
| WF-5 | 声明式或第三方工作流                              | 探索 | WF-4 | 第二个内置工作流上线并有真实需求后再立项            | [插件体系调研](research/plugin-system.md) |

## 基础能力

Foundry 的核心。工作流只组合它们；保证 Workspace 安全演进的规则（只有被接受的候选才合入、Agent 不能批准自己的工作）由基础能力自己执行，任何工作流都不能绕过。

### 执行

#### 原生 Agent 会话

**负责**：以统一方式启动设备上的原生 Claude Code / Codex 会话（Session Runtime），负责事件流、steer、取消、存活判断与重启后的恢复。**设计**：[execution-kernel.md](execution-kernel.md#session-runtime)，相关的[会话模型](session-model.md)、[会话隔离与 Skill 草稿](session-isolation-design.md)、[Daemon 生命周期](daemon-lifecycle.md)。

**现在**：一个会话就是一个原生会话；Claude 经 Agent SDK、Codex 经 app-server；Worker 跟随官方 stable 自动更新。交付记录：[DEV-038 启动准备复用](devlog/DEV-038-skill-preparation.md)、[DEV-039 Worker 错误诊断](devlog/DEV-039-worker-failure.md)（已合入，待验收）。

跟随原生能力演进见 [CHAT-1](#chats)。

| ID   | 事项                                                                                    | 状态     | 依赖                 | 完成标准                                                                                                                                                                         | 详情                                             |
| ---- | --------------------------------------------------------------------------------------- | -------- | -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------ |
| RT-1 | 第三个原生运行时 Antigravity（官方 `agy acp`，个人订阅登录）                            | 进行中   | —                    | 在 Web 登录订阅后，用 antigravity 档案开 Chat：流式输出、图片输入、工具审批、Foundry MCP、取消、恢复、Worker 重启后续接都能用；薄客户端边界 B1–B5 有测试守住；dev 真实浏览器验收 | [DEV-328](devlog/DEV-328-antigravity-runtime.md) |
| RT-2 | 失联子代理仍留在活动列表：原生进程已退出但结束事件缺失时如何收尾                        | 待定范围 | —                    | 区分任务终止与暂时失联；复测后不再残留问号条目                                                                                                                                   | 审计 DEV-372 F13                                 |
| RT-3 | Antigravity「下一步时投递」与账号状态呈现剩余缺口                                       | 探索     | 上游 ACP             | ACP 提供安全工具边界后开放；地区拒绝等状态清楚呈现                                                                                                                               | 审计 DEV-372 F34/F39                             |
| RT-4 | 原生异步提问接入「等你处理」：Claude `defer` 挂起恢复、Codex `request_user_input_async` | 探索     | DEV-373 统一问题结构 | 确认两家原生异步提问在当前版本可用；事项会话用原生提问时，问题进入「等你处理」，回答经原生信封恢复同一会话                                                                       | 业界调研 2026-12-07                              |

#### 设备与 Daemon

**负责**：Daemon 连接、配对与更新，多设备、多 Workspace 登记，跨设备启动会话，部署形态。**设计**：[devices-and-workspaces.md](devices-and-workspaces.md)，相关的 [Daemon 生命周期](daemon-lifecycle.md)、[并行开发栈](dev-stacks.md)、[Docker 部署](../deploy/README.md)。

**现在**：Daemon 主动连接 Server；配对、登录时启动、由 Server 下发 Worker 更新；跨设备启动会话；Workspace 本地 Web 服务经账号鉴权的隧道访问。交付记录：[DEV-032 设备生命周期](devlog/DEV-032-device-lifecycle.md)、[DEV-034 服务隧道](devlog/DEV-034-authenticated-service-tunnels.md)（同站加固已上线，公网未准出）。

| ID   | 事项                                                                                                                                             | 状态     | 依赖     | 完成标准                                                                                                                                              | 详情                                                                                                           |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------ | -------- | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| WS-1 | Workspace 服务隧道公网准出                                                                                                                       | 待验收   | —        | 公网访问按 Workspace 三级归属鉴权，真实浏览器验收                                                                                                     | DEV-034                                                                                                        |
| WS-2 | 工作区目录无响应时会话快速失败并说明原因                                                                                                         | 下一步   | —        | 工作区在网络盘等位置且 git/文件访问卡住时，会话启动的 git 探测有超时，失败原因写明"工作区目录无响应（路径）"而不是"Claude Code did not start"；有测试 | 2026-11-22 blinklet 在 NAS 的 SMB 共享上，git repack 卡在不可中断 I/O，此后该工作区所有会话启动挂 3 分钟后失败 |
| WS-5 | Platform 封装后续：配对与 CLI 的路径输入、对话文件链接、Server 端远程路径、Windows 服务健康（Task Scheduler）、逐批消化 57 处 `process.platform` | 待定范围 | DEV-362  | 按 [platform-interface 设计](design/platform-interface.md) 的后续表逐项落地；`audit:modules` 平台泄漏计数持续下降                                     | DEV-362                                                                                                        |
| WS-6 | Windows CI 偶发 `EBUSY`：`antigravity-subagents.test.mjs` 收尾删目录时仍有进程占用                                                               | 探索     | —        | 查清是否有 agy 或 MCP bridge 子进程未退出；真实 Windows 会话结束后无残留进程                                                                          | PR #357 CI                                                                                                     |
| WS-7 | 本人设备磁盘偏紧：cottoncpp 10 GiB、lg-gram 7 GiB                                                                                                | 等外部   | 本人决定 | 本人同意后按可删缓存清理到 ≥ 20 GiB                                                                                                                   | —                                                                                                              |
| WS-8 | Windows 窗口控制：按应用、可撤销、跨重启的持续授权，减少重复确认                                                                                 | 待定范围 | —        | 本人授权一次后同应用重启仍有效，可随时撤销                                                                                                            | 审计 DEV-372 F54                                                                                               |
| WS-9 | 跨设备电脑操作慢：分段测量目标设备本地与跨机延迟                                                                                                 | 探索     | DEV-367  | 定位耗时所在环节并给出修复                                                                                                                            | 审计 DEV-372 F26                                                                                               |

#### Foundry MCP / CLI

**负责**：Agent 调用 Foundry 的唯一接口（Foundry MCP 与 `foundry` CLI），工具只在 Server 实现一次。**设计**：[session-orchestration-design.md](session-orchestration-design.md)。

**现在**：Claude 与 Codex 会话注入同一套 MCP：派出、观察、steer、交接会话，读其他会话及其产出，租用资源，使用连接器，查看模型服务（`list_profiles` / `list_models`）。交付记录：[DEV-027 子会话与原生委派的边界](devlog/DEV-027-delegation-policy.md)、[DEV-040](devlog/DEV-040-provider-endpoint.md)（已合入，待验收）。

| ID    | 事项                                                       | 状态   | 依赖 | 完成标准                                                                                                                                                                                                                                                                                          | 详情                                                                                                                    |
| ----- | ---------------------------------------------------------- | ------ | ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| MCP-1 | `foundry` CLI 在真实的外部 Agent 中验证                    | 已达成 | —    | 一个 Foundry 之外的 Agent 经 CLI 完成派出、观察与读取产出                                                                                                                                                                                                                                         | [实现边界](session-orchestration-design.md#实现边界)；[DEV-302](devlog/DEV-302-cli-external-agent.md)                   |
| MCP-2 | HTTP MCP 的 OAuth 2.1                                      | 探索   | —    | 出现 Foundry 之外的远程 Agent 时再立项                                                                                                                                                                                                                                                            | 同上                                                                                                                    |
| MCP-3 | Workspace 的添加与重定位（Locate folder）提供 MCP 等价操作 | 下一步 | —    | Agent 在会话内为设备上的文件夹新建 Workspace、把丢失路径的 Workspace 重定位到新文件夹，权限与 Web 相同（owner），不再借人的浏览器会话                                                                                                                                                             | 2026-11-28 Mac mini 断开 NAS 后，Agent 只能经 CUA 在本人 Chrome 里点 Locate folder 完成                                 |
| CUA-1 | MacBook 上的远程屏幕控制和 compute 中继又慢又容易超时      | 下一步 | —    | MacBook 上 operate_resource 的截图/较大响应稳定在 20 秒内返回，不再出现「No response headers within 20s」和 device_error；小响应（list_windows）已正常；compute get_file 每 512 KB 约 1.5 分钟、出现 device_error 和 TLS 断开（2026-12-01 export.zip 12 MB 用了约 35 分钟），要提速到接近直连带宽 | 2026-12-01 Blinklet CloudKit 部署：远程会话每步截图超时，本机会话直连 cua-driver CLI 才完成（sess_1796108875010019311） |

### 隔离与合入

#### 候选与 Sandbox

**负责**：每项任务一份候选 Workspace（Git worktree，不做整份复制），以及按隔离 profile 施加写边界、隐藏 Foundry 治理状态的 Sandbox。**设计**：[execution-kernel.md](execution-kernel.md#sandbox)、[多仓执行](issue-workspace-execution.md)、[工作流与基础能力](workflow-platform.md)。

**现在**：Sandbox 在 macOS（Seatbelt）与 Linux（bubblewrap）实现同一接口，其他系统 fail closed。候选已可用，但实现在 Issue 内部、以 Issue 命名（`IssueEnvironment`）；Chats 不经候选与 Sandbox 是设计。

| ID   | 事项                                  | 状态   | 依赖 | 完成标准                                                                    | 详情                                                |
| ---- | ------------------------------------- | ------ | ---- | --------------------------------------------------------------------------- | --------------------------------------------------- |
| WF-1 | 共享底层去掉 Issue 命名，审计锁住边界 | 探索   | —    | 新审计规则通过；Issue 测试不改断言全部通过；两个平台各跑一次真实 Issue 闭环 | [迁移步骤](workflow-platform.md#迁移步骤)、DEV-021  |
| WF-3 | 候选成为平台 API，第二个使用方落地    | 探索   | WF-2 | Issue 与第二个使用方（例如 CHAT-5）都只经平台接口；旧 Worker 仍能执行 Issue | 同上                                                |
| EK-1 | Docker 容器隔离后端                   | 下一步 | —    | 作为第三种 `SandboxBackend` 按 Workspace 选择；容器内 Worker 能执行 Issue   | [execution-kernel · 后续](execution-kernel.md#后续) |

#### 合入队列与冲突解决

**负责**：被接受的候选逐个合入 Workspace；Workspace 已前进时在候选中对齐，冲突交给 Agent 解决并重新验证；部分合入可检测并恢复。**设计**：[Issue · 合入约束](issue-workflow.md#合入约束)、[工作流平台 · 合入队列](workflow-platform.md#合入队列)。

**现在**：已在 Issues 中实现：锁内核对、逐仓 fast-forward、journal 与恢复、对齐与“让 Agent 解决冲突”。“队列”只是 Worker 上每个 Workspace 一把锁，Server 上没有可见的队列对象。

| ID   | 事项                                      | 状态 | 依赖 | 完成标准                                                              | 详情 |
| ---- | ----------------------------------------- | ---- | ---- | --------------------------------------------------------------------- | ---- |
| WF-2 | 合入队列放到 Server，可见、可取消、可恢复 | 探索 | WF-1 | 两个已接受的 Issue 按顺序排队、依次合入；重启后队列与部分集成都能恢复 | 同上 |

### 验证

#### 证据与判定

**负责**：对候选实际运行命令、请求与检查并保存原始材料，由程序或独立的只读 Agent 逐条判断，结论绑定具体候选版本；人基于证据接受。**设计**：[Evidence & Verify v1](evidence-and-verify-v1.md) 与[字段表](evidence-and-verify-v1-fields.md)、[Issue · Evidence and Verify](issue-workflow.md#evidence-and-verify)。

**现在**：采集器（命令、项目命令、受控本地 HTTP、上传、候选导出）、封存的候选快照、独立判定会话、绑定审阅快照的人工接受；目前只由 Issues 使用。

| ID    | 事项                                                         | 状态 | 依赖                | 完成标准                                                       | 详情                                                    |
| ----- | ------------------------------------------------------------ | ---- | ------------------- | -------------------------------------------------------------- | ------------------------------------------------------- |
| ISU-2 | Evidence v1 收口：通用输入绑定与 Accept 前复核、完整中途恢复 | 暂停 | —                   | [v1 §9](evidence-and-verify-v1.md#9-尚需收口的实施项) 各项关闭 | DEV-018                                                 |
| ISU-3 | 浏览器、桌面、模拟器类证据                                   | 暂停 | [RES-2](#resources) | 至少一条真实工具证据链贯通，过期与失败不显示为通过             | [Tool Use 与证据契约](resources.md#tool-use-与证据契约) |

#### 开发工具

| ID        | 事项                                                                                                                                                                                 | 状态   | 依赖 | 完成标准                                                                                                                                                                                                                                                                            | 详情                                                                                                                                                                                          |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------ | ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| DEVTOOL-1 | `remote-check` / `remote-build` 的 Go 构建缓存会持续增长                                                                                                                             | 下一步 | —    | 在 runner 上自动限制或修剪 Go 构建缓存，避免耗尽磁盘并保留并发构建所需的缓存                                                                                                                                                                                                        | 2026-12-08，CanWendeMac-mini 的缓存增长至 18.7 GiB；磁盘一度 97%（0.5 GiB 空闲），缓存条目全部不足 6 小时，按 24 小时修剪无效，需按大小或更短 mtime 修剪                                      |
| DEVTOOL-2 | `remote-build.sh --fetch-only` 在 macOS runner 上失败，且共享租约会被先结束的任务释放                                                                                                | 下一步 | —    | `--fetch-only` 中的 sed 替换在 BSD sed 下报 "unescaped newline inside substitute pattern"，构建产物传输超时后无法单独取回，只能整次重建；多个 `remote-check` 共用一个租约时，未设 `REMOTE_KEEP_LEASE=1` 的任务结束即释放租约并中断其他任务。修复 sed 并让并发任务默认不释放共享租约 | 2026-12-08，DEV-395 Server 产物取回超时后 `--fetch-only` 失败；同晚一次检查结束释放租约，打断了构建与三项对照检查                                                                             |
| DEVTOOL-3 | `apps/web/test/sidebar-scope.test.mjs` 间歇挂起：整个文件 48–95 s 后失败，单独重跑常在 1–4 s 通过                                                                                    | 下一步 | —    | 找出挂起的用例与等待点并修复，全量 Web 测试连续 10 次通过                                                                                                                                                                                                                           | 2026-12-08 CanWendeMac-mini：干净 `aca056a0` 3 次失败 1 次，集成树 3 次失败 2 次；全量运行中多次超时；GitHub CI 的 web 作业在 #371、#373 各被这次挂起拖到 25 分钟超时取消，重跑才通过，优先修 |
| DEVTOOL-4 | CanWendeMac-mini 的 Worker 全量测试在计算沙箱内失败或挂起（runtime lease owner）：集成树 88 项失败，多为 `Cannot identify runtime lease owner`；干净 `aca056a0` 两次超过 40 分钟挂起 | 下一步 | —    | 修好 runner 沙箱中的进程身份读取与挂起，使 Mac 能作为对照基线                                                                                                                                                                                                                       | 2026-12-08：同一树在 Linux CI（run 48106397243）Worker 两个分片 855 + 811 项 0 失败，判定为 runner 环境问题                                                                                   |

### 能力供给

会话需要的外部能力，按 Workspace 选用，凭据不跟着会话走。

#### Resources

**负责**：设备上的资源被发现、登记、租用与回收，可跨设备使用。**设计**：[resources.md](resources.md)。

**现在**：Computer Use（macOS）与远程命令经 Server 由会话独占租用、排队与回收；浏览器由会话在本机按需启动。交付记录：[DEV-028 Mac 指定 App 操作](https://dev.foundryapp.app/chats/sess_1792510285202880973)（随 #142 合入，正向实机待基线窗口）。

| ID    | 事项                                   | 状态   | 依赖 | 完成标准                                                     | 详情                                                    |
| ----- | -------------------------------------- | ------ | ---- | ------------------------------------------------------------ | ------------------------------------------------------- |
| RES-1 | 模拟器、真机接入同一生命周期           | 下一步 | —    | 申请 → 使用 → 释放 → 清理，沿用 fencing 与重置确认           | [resources · 后续](resources.md#后续)、DEV-015          |
| RES-2 | 资源操作接上证据契约                   | 下一步 | —    | 选定场景的操作结果能对应到任务、候选与环境，供证据与判定引用 | [Tool Use 与证据契约](resources.md#tool-use-与证据契约) |
| RES-3 | 多台机器共享执行与验证资源（异地验证） | 探索   | —    | 在一台机器构建、另一台验证，材料可追溯                       | [resources · 后续](resources.md#后续)                   |

#### Skills

**负责**：Skill 库、Workspace 选用与固定版本、设备物化与所需程序。**设计**：[skills.md](skills.md)，相关的[会话隔离与 Skill 草稿](session-isolation-design.md)。

**现在**：设备扫描与 git 跟随入库；Workspace 选用并可固定版本；个人默认 Skill；Workspace 草稿可试用；启动时复用已校验内容。交付记录：[DEV-006/007](devlog/DEV-006-007-isolation-drafts.md)、[DEV-038](devlog/DEV-038-skill-preparation.md)。

| ID   | 事项                                        | 状态   | 依赖 | 完成标准                                                 | 详情                                             |
| ---- | ------------------------------------------- | ------ | ---- | -------------------------------------------------------- | ------------------------------------------------ |
| SK-1 | 从 Foundry 安装 Skill 缺失的程序            | 下一步 | —    | 沿用 bundle 工具的安装路径：按设备、人点击、https 与校验 | [skills · 后续](skills.md#后续)、DEV-013         |
| SK-2 | Server 直接读取私有来源                     | 下一步 | —    | 不依赖设备在线；凭据按 sealed secret 规则保存            | 同上、DEV-014                                    |
| SK-3 | 原生子 Agent 的 Skill 隔离验证              | 下一步 | —    | 有独立验证后，Skill 试验可改用原生子 Agent               | [skills · 后续](skills.md#后续)                  |
| SK-4 | 自动提炼与推荐 Skill                        | 探索   | —    | 产物仍经人发布进库                                       | 同上                                             |
| SK-5 | 会话只认 Foundry 的 Skill；草稿优先并可发布 | 待验收 | —    | DEV-331 验收步骤 1–5 在 dev 通过                         | [DEV-331](devlog/DEV-331-foundry-only-skills.md) |

#### 模型与账号

**负责**：设备自己的 Claude Code / Codex 登录与安装、模型服务（API 或网关）、模型目录。**设计**：[models-and-accounts.md](models-and-accounts.md)。

**现在**：使用设备原生登录，缺失时按官方方式安装；模型服务保存时纠正常见的 Base URL 错误；模型目录经原生 SDK 读取并缓存。交付记录：[DEV-040](devlog/DEV-040-provider-endpoint.md)（已合入并部署，待验收）、[DEV-031 订阅额度侧栏](https://dev.foundryapp.app/chats/sess_1792568479405969993)。

| ID    | 事项                              | 状态     | 依赖                  | 完成标准                                       | 详情                                                      |
| ----- | --------------------------------- | -------- | --------------------- | ---------------------------------------------- | --------------------------------------------------------- |
| MOD-1 | Claude 登录的在线有效性           | 等外部   | 官方 SDK 提供读取方式 | 在此之前保持“本地登录，在线有效性未验证”的表述 | [models-and-accounts · 后续](models-and-accounts.md#后续) |
| MOD-2 | mac-laptop 真实 Keychain 登录验收 | 待定范围 | —                     | 核对旧补丁状态，在真实账号上验证登录与检查     | DEV-016                                                   |

#### 连接器

**负责**：Agent 在会话里以某个人的身份使用的外部服务。**设计**：[connectors.md](connectors.md)，统一抽象见[连接器抽象](connectors.md#连接器抽象)：连接器类型 → 持有方式（Server 持有 / 设备持有）→ 身份 → Profile（同一账号下的多个身份或范围）→ 附加授权组（同一账号下子系统的另一份授权）→ Workspace 绑定 → 会话使用。

**现在**：Server 持有型飞书、Cloudflare；设备持有型 bytedcli、AWS CLI、GitHub CLI、腾讯云 CLI、阿里云 CLI；附加授权组框架（bytedcli 的 Meego 网页会话）；Cloudflare 的 zone 范围。交付记录：[DEV-029](devlog/DEV-029-connector-authorization.md)、[DEV-035](devlog/DEV-035-cloudflare-connector.md)、[DEV-037](devlog/DEV-037-aws-cli-connector.md)、[DEV-132](devlog/DEV-132-tencent-cloud-connector.md)、[DEV-133](devlog/DEV-133-alibaba-cloud-connector.md)。

| ID    | 事项                                                                                                                                     | 状态   | 依赖                | 完成标准                                                                                                                                           | 详情                                                                                                |
| ----- | ---------------------------------------------------------------------------------------------------------------------------------------- | ------ | ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| CON-1 | 真实账号验收：Meego 附加授权、Cloudflare 批准与资源读取、AWS / 腾讯云 / 阿里云 STS 身份                                                  | 待验收 | 本人操作            | 每种连接器有一次本人账号的真实完成记录；只读范围内的调用成功                                                                                       | DEV-029、DEV-035、DEV-037、DEV-132、DEV-133                                                         |
| CON-2 | Profile 成为一级对象：同一账号下的多个 profile 或范围可分别绑定                                                                          | 下一步 | —                   | AWS 命名 profile、bytedcli 站点可分别显示状态并绑定到 Workspace；会话只拿到所绑 profile；未绑的被隔离变量覆盖                                      | [连接器抽象](connectors.md#连接器抽象)                                                              |
| CON-3 | 附加授权组推广到 Server 持有型                                                                                                           | 下一步 | —                   | 飞书需审批的 scope、Cloudflare 写权限按授权组单独申请、显示与撤销，不扩大基础登录                                                                  | 同上                                                                                                |
| CON-4 | 连接器的运维面：设备绑定审计、后台到期检查并经渠道提醒、Web 上查看网关审计                                                               | 下一步 | —                   | 三项各有入口与测试                                                                                                                                 | [connectors · 实现边界](connectors.md#实现边界)                                                     |
| CON-5 | 把自己的连接授权给协作者的会话使用                                                                                                       | 下一步 | [ID-1](#身份与共享) | 协作者执行记录可追溯到凭证来源；未授权的连接不可用                                                                                                 | [账号与权限 §3.1](accounts-permissions-design.md#31-协作者的执行用谁的凭证p3)                       |
| CON-6 | 常驻 Agent 进程的后续轮次也能用 secretFiles                                                                                              | 下一步 | —                   | 同一 Claude 进程跨多轮（含定时唤醒）调用 `connector_instances`/`edge_access` 的 secretFiles 都被 Worker 接受，而不只在进程启动的那一轮；有跨轮测试 | 2026-11-19 ASC 录入时发现：每轮新令牌更新 ambient，进程仍用启动时的令牌（`sessionAmbientForToken`） |
| CON-7 | 内置连接器的设备工具（`cf` 等 npm 工具）可经 MCP 安装                                                                                    | 下一步 | —                   | Agent 能为本人的设备安装/升级内置连接器工具（与 Web `POST /api/devices/{id}/tools/install` 同语义），无需本人点击；有测试                          | 2026-11-22 blinklet 在 CanWendeMac-mini 上缺 `cf`，会话只能退回 curl                                |
| CON-8 | ASC 网关补齐：已绑定 App 的 App ID 能力（`bundleIds`/`bundleIdCapabilities`，如 App Attest）与 App 级销售范围（`/v2/appAvailabilities`） | 下一步 | —                   | 会话可为已绑定 App 的 Bundle ID 开关能力、设置 App 的销售地区；其他 Bundle ID 与 App 被拒；有测试                                                  | 2026-11-22 blinklet：App Attest 能力和"取消中国大陆"只能留给本人点                                  |

新连接器不需要新的待办类型：Server 持有型按 `externalaccounts.Provider` 接入，设备持有型加一条 `catalog.json` 数据和一个 Worker 适配器。

#### 渠道

**负责**：Foundry 与 IM 之间的收发：既是入口（飞书 Bot），也是工作流可用的能力（通知人、等人回复）。飞书连接器提供的其他能力（文档、日历等）属于[连接器](#连接器)。**设计**：[channels.md](channels.md)。

**现在**：飞书 Bot 把群或单聊配对到 Workspace，话题对应会话，回复以流式卡片更新，图片和文件作为会话附件；群以生成配对码的账号身份和权限执行；单聊默认交给 Personal Agent。飞书话题中的 Issue 已实现，只用模拟事件测试过。

| ID   | 事项                          | 状态   | 依赖                | 完成标准                                                                                                   | 详情                                                                                |
| ---- | ----------------------------- | ------ | ------------------- | ---------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| CH-1 | 飞书话题中的 Issue 真实群验收 | 待验收 | —                   | 真实群中走完发起、澄清、`/confirm`、执行者提问与回答、等待验收、Web 接受，每个阶段都回到话题               | [channels · 后续](channels.md#后续)、DEV-012                                        |
| CH-2 | 按发送者本人授权              | 下一步 | [ID-1](#身份与共享) | 未绑定 Foundry 账号的飞书用户不能触发执行；群成员身份本身不授予 Workspace 或 Accept 权限；解绑后旧映射失效 | [账号与权限 §8](accounts-permissions-design.md#8-飞书bot-沿用配对人的权限)、DEV-012 |
| CH-3 | 通用 IM Adapter               | 探索   | —                   | 入站事件与出站动作有平台无关的契约；接入第二个 IM 不改任务逻辑                                             | DEV-020                                                                             |

### 信任

#### 身份与共享

**负责**：账号、设备凭证、资源归属、Workspace 四角色共享，以及凭据与外部副作用的边界。**设计**：[accounts-permissions-design.md](accounts-permissions-design.md)，安全规则见[安全边界](security.md)。

**现在**：P1 身份与隔离、P2 共享已实现：所有接口要求登录，按 Viewer / Member / Maintainer / Owner 共享，撤销立即生效。

| ID   | 事项                                                                     | 状态     | 依赖 | 完成标准                                                                                           | 详情                                                                                                    |
| ---- | ------------------------------------------------------------------------ | -------- | ---- | -------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| ID-1 | P3 凭证与生态：个人连接 + Workspace 授权、执行凭证解析顺序、飞书身份绑定 | 下一步   | —    | 协作者执行记录可追溯到凭证来源；未授权连接不可用；未绑定飞书用户不能触发执行                       | [§9 分期](accounts-permissions-design.md#9-分期)                                                        |
| ID-2 | P4 治理：审计视图（含接受操作）、所有权转移、Admin 处置被禁用账号的资源  | 探索     | ID-1 | —                                                                                                  | 同上                                                                                                    |
| ID-3 | 设备密钥对认证                                                           | 探索     | —    | 设备凭证不再是可被未沙箱会话读取的共享秘密                                                         | [§4.1](accounts-permissions-design.md#41-设备身份与凭证)                                                |
| EK-2 | 未沙箱会话读不到设备凭据；凭据不以明文交给 Agent                         | 待定范围 | —    | 选定方向（所有会话加 OS 隔离，或把凭据移出 Agent 可读范围）；未沙箱会话读不到 `daemon-config.json` | [安全边界 · Known risk](security.md#known-risk-the-device-credential-is-readable-by-unsandboxed-agents) |
| EK-3 | 部署、发消息等外部副作用按次授权                                         | 下一步   | —    | 副作用在执行当时单独授权；之后的 Accept 不能追认                                                   | [execution-kernel · 后续](execution-kernel.md#后续)                                                     |

## Workspace（唯一真相源）

### Workspace

**负责**：项目已接受状态的唯一真相源，也是 Agent 的上下文：代码、文档、数据、研究或小说，以及 Skill、工具与规则。版本与候选基于 Git（worktree 不做整份复制）。**设计**：[总纲](workspace-sandbox-overview.md)、[理念](philosophy.md)、[设备与 Workspace](devices-and-workspaces.md)。

**现在**：Workspace 是设备上的一个目录，可以包含任意深度的多个 Git 仓库；登记与 Chat 不改动目录；没有 Git 的目录在创建第一个 Issue 时经本人确认初始化（[多仓执行](issue-workspace-execution.md)）。

| ID   | 事项                                                    | 状态     | 依赖 | 完成标准                                                                                                                                     | 详情                                                                 |
| ---- | ------------------------------------------------------- | -------- | ---- | -------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| WS-2 | 云端 Workspace                                          | 探索     | —    | 更换或断开执行端不丢已接受状态；本地与远程遵守相同的候选、验证与接受语义                                                                     | [云端 Workspace](devices-and-workspaces.md#cloud-workspace)、DEV-019 |
| WS-3 | 非代码项目：在 Git 之上用好文稿、研究、小说类 Workspace | 待定范围 | —    | 候选审阅可预览 Markdown、图片、PDF 等原文件而不只看文本 diff；二进制文件冲突在候选中有明确的取舍方式；大文件（LFS 或忽略规则）不拖慢候选创建 | [候选文件系统调研](research/workspace-candidate-filesystem.md)       |

## 文档

| ID    | 事项                             | 状态   | 依赖 | 完成标准                                                                                                                                                      | 详情    |
| ----- | -------------------------------- | ------ | ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| DOC-1 | 模块文档实现边界的日期与代码校准 | 进行中 | —    | 本次已校准 Roadmap、连接器与 Chats；其余模块文档的“截至”日期早于 2026-10-15 的，逐个对照 main 更新（例如执行内核仍写 Codex SDK，main 上 Codex 走 app-server） | DEV-017 |

## 已迁入的历史清单

2026-10-18 盘点的待启动事项（[Devlog](devlog/README.md#待启动暂停及历史待核实事项)）已全部并入上表：

| Devlog  | 本页                          | Devlog  | 本页                       |
| ------- | ----------------------------- | ------- | -------------------------- |
| DEV-010 | [CHAT-2](#chats)              | DEV-016 | [MOD-2](#模型与账号)       |
| DEV-011 | [PA-1、PA-2](#personal-agent) | DEV-017 | [DOC-1](#文档)             |
| DEV-012 | [CH-1、CH-2](#渠道)           | DEV-018 | [Issues](#issues) 暂停说明 |
| DEV-013 | [SK-1](#skills)               | DEV-019 | [WS-2](#workspace)         |
| DEV-014 | [SK-2](#skills)               | DEV-020 | [CH-3](#渠道)              |
| DEV-015 | [RES-1](#resources)           | DEV-021 | [WF-1–WF-5](#自定义工作流) |
