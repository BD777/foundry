# DEV-414 事项与它来自的助理首页消息互相链接

## 问题

2026-12-09 15:00Z 本人在助理首页发了一条带 `@blinklet` 的消息。几分钟后助理据此建了事项 `pai_cb79d79e…`。在那几分钟里，首页没有显示这条消息（原因和修复见同日的两个补丁：消息在会话列表拿到新会话之前一直显示；首页的读取不再互相取消）。排查中发现另一个缺口：事项和它来自的首页消息之间没有互相指向，本人在事项里看不到「这件事是我在首页说的」，在首页也看不到「这条消息变成了哪个事项」。

## 设计

只展示 Foundry 记录里已有的事实，不加任何路由判断：

- 事项记录了来源：`pa_items.source_inbox_id`、`source_session_id`、`source_input_id`。
- **Server**：
  - `GET /api/personal-agent/items/{id}` 新增 `homeMessage {sessionId, inputId, sentAt}`。条件是来源消息是首页 Web 消息（inbox `channel=web` 且没有 `item_id`）并且已进入某个会话；其他事项没有这个字段。
  - 事项视图新增 `sourceSessionId` / `sourceInputId`。Go 结构体原本就带这两个字段，但契约没有声明。
- **事项对话**：第一行是分隔行「You sent this from the Assistant home · 时间 — open there」（中文：这件事来自你在助理首页发的消息 · 时间 — 去那里查看）。链接是 `/assistants/{id}?message=<session>:<input>`。
- **首页**：
  - 读取 `?message=`。所在的那一段对话还没显示时，依次展开更早的部分；对话停止变化约 600 ms 后滚动并高亮这条消息。首页没有这条消息时清掉参数。
  - 每条开启过事项的本人消息下方加一行「Tracked as item 标题 →」，链接到 `/items/{id}`。复用回合交接行的样式（`TurnHandoffRows` 新增 `tracked_item` 类型）。
  - v2（本人侧审阅截图后要求）：标题由模型写成，可能很长。每个标题只占一行，超出用省略号截断，完整标题放在 tooltip（`title`）里。一条消息开启了 3 个及以上事项时，折叠成一行「Tracked as N items」，点开（原生 `<details>`）后逐条列出。

## 改动

- 契约：`contracts/models/personal_agent.yaml`，新增 `PersonalAgentItemHomeMessage`，`PersonalAgentItem` 加上来源字段；生成文件已重新生成。
- Server：`httpapi/personal_agent_items.go` 中的 `itemHomeMessage`；新增测试 `personal_agent_item_home_message_test.go`。
- Web：
  - `assistant-conversation.tsx`：`homeSourceRow`、`trackedItemsByMessage`
  - `use-home-message-focus.ts`（新增）
  - `assistant-home.tsx`、`item-conversation.tsx`、`items-page.tsx`
  - `turn-handoffs.ts` / `turn-handoff-rows.tsx`
  - `in-app-navigation.ts`：`assistantMessageHref`
  - 中英文案
  - `use-assistant-conversation.ts` 暴露 `shownSessionIds`
- 新增测试 `apps/web/test/assistant-item-source-links.test.mjs`。

## 检查（byte-dev；CanWendeMac-mini 当时被另一租约占用）

- `generate-contracts.mjs --check` 通过：生成文件是最新的，14 个 x-stored schema 没有破坏性变更。
- Go：`gofmt`、`go vet ./internal/httpapi` 通过；`TestItemDetailNamesTheHomeMessageItCameFrom` 及 `TestItemConversation*` / `TestPersonalAgentItem*` / `TestAssistantOneWay*` 通过。
- Web：
  - 新测试和 turn-handoffs、assistant-item-conversation、assistant-conversation-order/recovery、assistant-one-way-items、assistant-unread 共 28 项全部通过。
  - `tsc` 通过，16 项 UI 审计通过，Prettier 无问题。
- 真浏览器截图（e2e-alice）：用本分支构建的 Web 加载 dev，只在浏览器内给两个已有事项注入长标题和来源字段（Server 改动还没部署），1280 / 390 × 浅色 / 深色共 8 张，存放在仓库外的 `/tmp/dev414-shots/`（sg-chaos）。
  - 事项页顶部显示来源行。
  - 点「open there」后首页定位到 `ASSTMSG-1509` 那条消息，消息下方显示两个事项行，长标题换行完整显示。
  - 首版在 `?message=` 刚找到消息时就滚动，后续部分读入后消息被推出视野，因此加了 600 ms 的稳定等待。

v2 检查（CanWendeMac-mini）：

- Prettier 通过。
- 新测试（单行截断 + tooltip；两个事项保持两行，三个及以上折叠）连同 turn-handoffs、assistant-item-conversation 共 20 项通过。
- `tsc` 通过，16 项 UI 审计通过。
- 首页截图重拍：
  - 两个事项：`home-message-*`
  - 三个事项折叠：`home-message-3items-*`
  - 三个事项展开：`home-message-3items-open-*`
  - 每组都是 1280 / 390 × 浅 / 深。
- 截图发现展开后的标题撑出气泡：原生 `<details>` 在默认 grid 布局下，按单行标题的完整宽度计算最小尺寸。改为 block 加纵向 flex 列表后修复。

## 限制

- 首页只对它已加载的事项（未完成的和今天更新过的）显示「Tracked as item」；更早关闭的事项不显示。已登记为 roadmap [PA-22](../roadmap.md#personal-agent)。
- 来自消息通道或事项对话的事项没有来源行（按设计）。
- 定位依赖本条消息仍在助理的首页会话里；首页没有这条消息时，链接只打开首页。

## 验收步骤

1. 在助理首页发一条会让助理建事项的消息，等事项出现。
   预期：这条消息下方出现「Tracked as item <事项标题> →」，点开进入该事项。
2. 在事项页滚到对话最上方。
   预期：显示「你在助理首页发的消息 · 时间 — 去那里查看」。点链接回到首页，那条消息居中并短暂高亮。
3. 打开一个来自消息通道（飞书）或事项对话的事项。
   预期：没有来源行。

## 2026-12-09 · dev 部署与线上核验

- dev Server `76d542d5acd4`（s28，17:00:24Z 起）、Web `dace19b7380a8850`。
- e2e-alice 真实数据（测试助理「DEV373 R2 · 帮手验收」）：17:02:07Z 从首页发一条要求拆成三件事的消息，助理建了 3 个事项。事项详情的 `homeMessage` 指向该消息；事项页首行「You sent this from the Assistant home · … — open there」点开后落在首页这条消息上并清掉 `?message`；首页消息下折叠为「Tracked as 3 items」，展开为三条单行链接；同一条较早消息建的两个事项显示为两行。无来源消息的事项没有 `homeMessage` 和来源行。
- 已知：刚建、还没有对话的事项，空状态提示在顶部、来源行在底部，读起来不相关；修复（来源行并入空状态提示）作为后续补丁。
