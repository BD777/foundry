# DEV-411 本人在已完成事项里继续提出新工作时，由助理恢复为未完成

## 问题

事项 `pai_47c35c18…`（Blinklet 股权激励）2026-12-09 11:46:12Z 被标为完成。本人 11:52 在它的对话里继续回复，反馈了一个新问题（股权估值的入口不对）。新的接手会话 `sess_1796817138121805743` 已经在处理，但事项一直显示「已完成」。本人原话：

> 他是不是应该把这个item恢复为未完成？

## 排查

- Foundry 不应自动恢复：回复是新工作、打回，还是一句提问或道谢，由助理判断（agent owns semantic judgement）。缺的是指引和事实。
- **工具**：`update_list op update {id, revision, status: "open", reason}` 就能恢复。只需要一句简短理由（≤ 300 字），不需要本人原话。`personal_agent_list_test.go` 已覆盖「带理由能恢复」，`personal_agent_item_settlement_test.go` 已覆盖「不带理由被拒」。
- **事实**：
  - `read_list` 返回每条事项的 `status` 和 `closedAt`。
  - 事项文件（未归档的都会写，包括已关闭的）只写了 `status`，没写关闭时间。
- **指引**：助理 Skill 讲了怎么标完成，没讲本人在已关闭的事项里继续提新工作时怎么办。

## 改动

- 助理 Skill `assistant-memory-and-list` 加一句：本人在已完成或已放弃的事项里继续提出新工作或打回时，用 `update_list status open` 加简短理由恢复，并更新 progress 和 nextAction；提问或道谢不需要恢复。
- 提示词版本 `2026-12-09.1` → `2026-12-09.2`，接在 DEV-406 之后，`prompt_test.go` 记入新的内容摘要。
- 事项文件 front matter 在有 `closedAt` 时加一行 `closed: "<RFC 3339>"`；恢复后这一行消失。
- 新增 `TestItemFileShowsWhenAClosedItemClosed`。
- 不改 Foundry 的状态逻辑。

## 检查（CanWendeMac-mini）

- `go vet ./internal/personalagent/...` 通过。
- `personalagent/prompt`（含提示词版本摘要）、`builtinskills`、`personalagent/assistant` 整包通过，包括新增的事项文件测试。
- httpapi 定向测试 `TestAssistantKeepsItemOwnerSummaryAndArchive`（带理由恢复）、`TestAssistantSettlesItemsWithoutAQuote`（不带理由被拒）、`TestItemDeliverable*` 和 `TestEveryFoundryToolFitsAgySchemaBudget` 通过。

## dev 发布与冒烟（2026-12-09，部署指挥会话自验）

- 发布：随 Server `dbdc79442222`（s24）上线，12:53:07Z 起运行。这次是带代码的 Server 重启；补丁 `DEV-411.patch`，sha256 `7ca119ef…`，在 DEV-406 v3 和它的文档补丁之后应用。
- 助理冒烟（e2e-alice，合成事项 `pai_1c2c49bb…`）：
  - 12:54:31Z 在这条已完成事项的对话里追加新工作。
  - 55 秒后（12:55:26Z）助理把它恢复为未完成，理由「本人追加新工作：把结论整理成三条要点写进进展」。
  - 同时更新 nextAction 为「等本人查看三条要点并验收」，并带 `changeReason` 修订了一条交付（DEV-406 的留痕规则同时生效）。
  - 重启后没有 panic。
- 未单独验证「只回一句谢谢时不恢复」，留给本人验收（见下方第 2 步）。

## 验收

1. 等一条事项被助理标为完成后，在它的对话里提出一个新问题或打回：助理把它恢复为「进行中」，操作历史有一条带理由的状态变化，进展和下一步随之更新。
2. 在已完成的事项里只回一句「谢谢」：事项保持完成。
