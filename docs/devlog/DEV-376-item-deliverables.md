# DEV-376 · 事项交付与侧栏 v2

[方案](../design/item-sidebar-v2.md)

## 问题

2026-12-08 本人反馈事项侧栏：标签和值左右分列，标签宽度不一致，占用窄栏空间；展开后结构化内容和 Markdown 混在一个居中弹窗里；看不到「要交付的东西」。

查明：交付对应 `plan.acceptance`，为空时整行隐藏。本人 10 条进行中事项都没有结构化交付，交付物写在 `summary` 的 Markdown 里，字段也没有状态和产物链接。侧栏用的是 `dl` 两栏，没有沿用聊天侧栏的行组件。展开弹窗里，Markdown 的 `###` 比外层分区标题还大。

## 改动

- **合约与 Server**：新增 `plan.outcome` 和 `plan.deliverables[]`（id、text、必填的 doneWhen、state、note、refs、deliveredAt）。
  - 字段语义与原 `acceptance` 相同：计划里不带该字段则保留原值，空列表表示清空。
  - Foundry 补齐稳定的 id，在交付状态进入「已交付」时记录 deliveredAt，离开时清除。
  - 旧的 `acceptance` 在读取和写入时都转为 `planned` 交付。超过 200 字的旧标准，交付标题截断，完成标准保留原文。
  - 本人通过计划选择 PUT 编辑交付，校验规则与助理写入相同，写入 `edited` 时间线事件。
  - `read_list` 和事项文件 `.foundry/items/<id>.md` 带 outcome 和交付。
- **Skill**：`assistant-memory-and-list` 和 foundry Skill（Server 内置版与 Worker 源码版）说明：事项以交付为锚；要产出东西但产出不清时提出交付草案并与本人对齐；闲聊或仍在探索时可以先不写；写了就要有可检验的 doneWhen；`summary` 只写背景。是否对齐由助理判断，Foundry 只检查结构。
- **Web**：
  - 页头只放一个状态词、跟进会话和 ⋯ 菜单。标题本身就是目标，下面一行元信息。
  - 「交付」排在第一，显示「已交付 / 总数」、「完成即」，每条交付的状态同时用图标形状和文字表示。交付为空时显示「请助理补上」，点击后经「请助理继续」的同一路径发消息。
  - 「现在」只保留一个标题，「等你处理」的行为不变。会话直接列出，资料区三行分别进入阅读分栏。
  - 展开改为与聊天相同、可拖宽的详情分栏，分「交付 / 背景与原话 / 执行计划 / 操作历史」四个标签。本人可在「交付」标签增删改、排序交付。正文 14px、行高 1.75、阅读宽度不超过 640px，Markdown 标题降级。事项列表行显示「交付 n/m」。
- **e2e**：新增 `scripts/e2e/item-sidebar.mjs` 并接入 `web-e2e.mjs`；`workspace-chat-tracking` 改为点击侧栏里直接列出的会话链接。

## 检查

- Mac mini 上运行：Web 类型检查；`items-ui`、`personal-agent`、`items-model`、`pending-items`、`assistant-item-conversation` 五个测试文件；`assistant`、`sqlitestore`、`httpapi` 的事项与 MCP 定向 Go 测试；`go vet`；`generate-contracts --check`（14 个存储 schema 无破坏性变更）；生产构建。结果均通过。
- sg-chaos 上运行：15 项 UI 审计、prettier、gofmt。结果均通过。
- 隔离环境的 Chromium 套件（`web-e2e.mjs`，真实 Server、Worker 和构建后的 Web）10 个场景全部通过，包括 `item-sidebar`（交付在「现在」之前、分栏可拖宽、关闭后焦点回到原处）、`inline-item-wait`、`item-source-conversation`、`workspace-chat-tracking` 和 `unread-workspace-chats`。之后 macOS 上清理临时目录时报 `ENOTEMPTY`，属于既有的清理问题。
- Web 切片的截图（浅色 / 深色，1600 / 390）在 `.foundry/attachments/20261208/dev376/`，实测正文 14px、行高 24.5px。

## 独立补丁

本次合并工作树保留 DEV-376 的独立补丁，基线为 `aca056a0`。应用补丁后由合约重新生成输出。复核本次文件范围时，以原补丁中的 hunks 为准，共享文件还包含 DEV-375 的修改。

- 原补丁在交付主机的 `/tmp/dev376-train.patch`。
- SHA-256 为 `baad96eefcd3643734c528fd4f47f4ada77aa5095f7577cc54d2f9706142da34`。
- 生成输出包括 `apps/server/internal/store/personal_agent_gen.go`、两份 `contract-schema.json` 和 `packages/protocol/src/contract.gen.ts`。独立提交时在对应基线上应用补丁并生成输出。

<details>
<summary>补丁的 40 个源文件</summary>

- `apps/server/internal/builtinskills/foundry/SKILL.md`
- `apps/server/internal/httpapi/mcp_tools.json`
- `apps/server/internal/httpapi/personal_agent_item_decisions_test.go`
- `apps/server/internal/httpapi/personal_agent_items.go`
- `apps/server/internal/httpapi/personal_agent_items_test.go`
- `apps/server/internal/personalagent/assistant/itemfiles.go`
- `apps/server/internal/personalagent/assistant/itemfiles_test.go`
- `apps/server/internal/personalagent/assistant/list.go`
- `apps/server/internal/personalagent/assistant/planning.go`
- `apps/server/internal/personalagent/assistant/planning_test.go`
- `apps/server/internal/personalagent/prompt/skills/assistant-memory-and-list/SKILL.md`
- `apps/server/internal/sqlitestore/personal_agent_deliverables.go`
- `apps/server/internal/sqlitestore/personal_agent_deliverables_test.go`
- `apps/server/internal/sqlitestore/personal_agent_list.go`
- `apps/server/internal/store/personal_agent_list.go`
- `apps/web/src/components/conversation/chat-detail-split-pane.tsx`
- `apps/web/src/components/conversation/markdown-blocks.tsx`
- `apps/web/src/components/conversation/markdown-content.tsx`
- `apps/web/src/components/ui/dialog.tsx`
- `apps/web/src/features/pending/item-pending-cards.tsx`
- `apps/web/src/features/personal-agent/item-conversation.tsx`
- `apps/web/src/features/personal-agent/items-card.tsx`
- `apps/web/src/features/personal-agent/items-deliverables.tsx`
- `apps/web/src/features/personal-agent/items-detail-pane.tsx`
- `apps/web/src/features/personal-agent/items-detail.tsx`
- `apps/web/src/features/personal-agent/items-history.tsx`
- `apps/web/src/features/personal-agent/items-list.tsx`
- `apps/web/src/features/personal-agent/items-marks.tsx`
- `apps/web/src/features/personal-agent/items-model.ts`
- `apps/web/src/features/personal-agent/items-page.tsx`
- `apps/web/src/features/personal-agent/person-list-plan.tsx`
- `apps/web/src/i18n/locales/en/personalAgent.ts`
- `apps/web/src/i18n/locales/zh-CN/personalAgent.ts`
- `apps/web/test/items-ui.test.mjs`
- `apps/web/test/personal-agent.test.mjs`
- `contracts/models/personal_agent.yaml`
- `docs/design/item-sidebar-v2.md`
- `packages/worker/skills/foundry/SKILL.md`
- `scripts/e2e/item-sidebar.mjs`
- `scripts/e2e/web-e2e.mjs`

</details>

## 2026-12-08 · 联合发布与验证

- dev Server `8489b14a9d93` 于 UTC 05:46:01 接管，Web `f2840dc567fcea84`，联合 Worker `0.5.7-dev.662.gaca056a0.local.1796708211`。接管前抽查的三条运行中会话在接管后三分钟仍在运行。Server 日志检查持续至 UTC 05:49:10，未见崩溃、致命错误、迁移失败或 SQLite 锁错误。
- 合并版通过五个指定 Web 测试文件、Web 类型检查、15 项 UI 审计、合约生成一致性、助理与 SQLite 的事项测试及 HTTP/MCP 定向测试。完整 Chromium 共通过十个检查点，包括交付优先、详情分栏可调整宽度、关闭时恢复焦点。浏览器测试等待真实答复并按该待办的 ID 核对结果，避免其他后台回合影响全账号计数。
- e2e-alice 的 Claude 助理 `sess_1796708846361149949` 新建了合成事项 `pai_21175a0116ec4134b3e24aa037739584`，通过 `update_list` 写入 outcome 和带 `doneWhen` 的计划交付物，再通过 `read_list` 回读并报告稳定 ID `d1`。事项详情 API 返回相同的交付名称、验收条件、计划状态和 ID。合成事项留作验收证据。

## dev 验收（2026-12-08，Agent 自验）

DEV-376 负责人使用 e2e-alice 登录 dev，复验部署冒烟创建的合成事项 `pai_21175a0116ec4134b3e24aa037739584`。

- API（本人编辑路径 `PUT /api/personal-agent/items/{id}`）：`doneWhen` 为空时返回 400，报错为 `plan.deliverables[0].doneWhen must be 1 to 300 characters`。写入 outcome 和 4 条交付后返回 200，已交付那条由 Server 记下 `deliveredAt`，时间线新增 `edited` 事件「Outcome and deliverables updated」。
- 浏览器使用 Chromium，通过应用内的主题按钮切换浅色和深色，分辨率 1600×1040 和 390×844，四种组合都验证了：
  - 侧栏分区顺序为「交付 1 / 4」→「现在」→「资料」。
  - 阅读分栏正文 14px、行高 24.5px，桌面列宽 562px，手机 326px。
  - 页面无横向溢出，没有页面错误。
  - 交付的 URL 产物渲染为链接。
- 为了让背景、原话和下一步呈现真实长度，浏览器只拦截该事项的 GET 并替换这三个字段，没有写入数据。
- 另打开一条没有交付的事项：显示「还没约定交付什么」和「请助理补上」。按钮的发送路径由隔离环境的 Chromium 用例覆盖。事项列表行显示「交付 1/4」「交付 0/1」。
- 截图在 `.foundry/attachments/20261208/dev376/dev/`：`{1600,390}-{light,dark}-{sidebar,reading,deliverables}.png`，以及 `1600-light-empty.png`。

限制：

- 「请助理补上」之后助理是否真的提出交付草案、与本人对齐，取决于助理按新 Skill 的判断，要等本人在真实事项上验收。
- 本人现有事项的交付仍为空，或者来自旧的 `acceptance` 转换，要等助理下次更新事项时才会补上。

## 验收

1. 打开一条有交付的事项：「交付」在「现在」之上，每条显示状态词和备注；已交付的显示产物链接和时间。
2. 打开一条没有交付的事项：显示「还没约定交付什么」；点「请助理补上」后，事项对话里出现这条请求，助理回复交付草案，每条带完成标准。
3. 点「背景与原话」：右侧换成可拖宽的分栏，原话在上、助理笔记在下，正文不再和交付、状态混排；关闭后回到原来的行。
4. 在「交付」标签新增一条交付但不填完成标准：无法保存。填好后保存，操作历史里出现一条编辑记录。
5. 在 390px 宽度下打开详情抽屉，重复第 1、3 步，内容没有横向溢出。
