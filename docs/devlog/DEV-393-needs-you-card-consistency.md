# DEV-393 等你处理卡片统一

2026-12-08 本人反馈，提问卡的排版已经改善，权限和失败卡需要一并调整。权限卡把原始目标 URL 和重复的助理信息放进正文与元数据，失败卡用带 Markdown 符号的消息原文充当标题。

写入、失败、通知、权限和帮手等待沿用问题卡外框。标题区包含简短标题、状态和来源，正文及可折叠详情在操作前，时间、有效期和飞书送达在操作后。写入卡用操作、目标与账号说明请求，支持从简短目标文本打开记录中的 URL。失败卡用已保存的原文构成 Markdown 引用，技术信息默认折叠。分组已说明的来源沿用原本的去重规则。

## 验收

1. 在等你处理页比较写入、失败、权限、通知、转交和帮手等待卡。核对标题、来源、正文、操作和时间的位置。
2. 在写入卡展开请求详情。确认目标提示中的地址完整，失败卡的详情默认折叠，消息引用显示 Markdown 样式。
3. 在事项的待处理列表和助理首页打开写入与失败详情，在桌面和 390px 屏幕的深浅两种模式检查长中文标题和内容。

## 验证

- 合并树的 `pending-items`、`items-ui`、`assistant-side-card` 共 101 项通过、1 个隐藏 Issue 用例跳过。Web typecheck 与 UI audit 的 15 项检查均通过。
- 与等你处理慢刷新修复一同部署，Web build `9017d7dae6cbfe15`。Server healthz 返回 `ok`，启动时刻为 `2026-12-08T11:21:56Z`。
- e2e-alice 在 dev 使用只读 GET fixture，截图 24 张，覆盖 1440px、390px 与浅色、深色。[截图目录](../../.foundry/attachments/20261208/dev393/)：`needs-you-all-*` 展示六类长中文卡片同页效果；`item-review-list-*` 展示事项的待处理列表；`item-*` 与 `assistant-*` 展示写入和失败的详情弹窗。通知只在全局页展示，详情弹窗一次展示一张卡。
- 390px 英文失败标题可使状态章换行。收紧标题行的单行补丁随后上线（Web `2d7526311a7e7a0c`），在 390px 页面复核状态章保持同一行。

## 复审跟进（2026-12-08）

本人复审指出四点：权限卡仍是问题表单样式；单问题也显示“1 question”；等待卡正文重复；状态章在 390px 换行。

- 所有权限（approval）卡改用操作行：同意为主按钮，随后是拒绝与“拒绝并说明”，后者在原处展开原因输入，答案编码不变，无单选与发送按钮（`pending-approval-actions.tsx`）。
- 问题数量只在两个及以上时显示（等你处理页摘要与事项弹窗）。
- 等待卡的摘录已被引言或交接说明完整包含时不再重复（`textCovers`）。
- 状态章换行由上一补丁修复。
- 验证：CanWendeMac-mini 上 Web typecheck 通过，`pending-items`、`items-ui`、`assistant-side-card` 104 项通过，UI audit 15 项通过；`pending-item-card.tsx` 为 992 行，低于 1000 行上限。部署后为 Web `6a7f75481c2c1c89`（Server `608554e71afd`），e2e-alice 在 dev 用只读 GET fixture 重拍 24 张，覆盖 1440px、390px 与浅色、深色：[截图目录](../../.foundry/attachments/20261208/dev393-6a7f/)。核对结果：权限卡为 Allow 式操作行，两处“1 question”消失，等待卡正文只出现一次，390px 状态章与标题同行。

## 批准按钮统一（2026-12-08）

本人指出“Allow this write?”（连接器写入）是描边的 Allow，而“Review this permission”（原生权限）是实心的 Approve，两者动词与样式不一致。

- 连接器写入卡与原生权限卡都使用同一个 `PendingApprovalActions` 操作行：一个实心主按钮“允许 / Allow”，其后是同样措辞的“不允许 / Don't allow”；原生权限的答案编码仍为 Approve / Deny。只有答案可附原因的原生权限才有“拒绝并说明要改什么”，连接器写入没有。
- 验证：CanWendeMac-mini 上 Web typecheck 通过，`pending-items`、`items-ui`、`assistant-side-card` 104 项通过（新增断言：两处 Allow 均为主按钮样式），UI audit 15 项通过。部署后为 Web `fb6be67d56cafe96`（Server `87d296b28c97`），e2e-alice 在 dev 用只读 GET fixture 重拍等你处理页：[截图目录](../../.foundry/attachments/20261208/dev393-fb6b/)（`needs-you-all-*`，1440px 与 390px、浅色与深色）。核对结果：两张批准卡的 Allow 同为实心主按钮，Don't allow 同为安静按钮，仅原生权限多一个“Deny and say what to change”。

## 带原生问题的批准卡（2026-12-08 夜，验收门禁修复）

验收发现计划批准卡（Server 以 `approval`、`options` 加一条 `questions` 发出）仍显示 Approve / Deny / “Deny and say what to change” 单选加 Send，原因是批准操作行的条件要求没有 `questions`。

- 现在任何批准项（至多一条原生问题）都用 Allow / Don't allow 操作行（`isApprovalCard`），只有真正的多问题集才用问题表单。带 `questions` 的批准按问题表单的编码回答：`answers` 为 [Approve|Deny]，`questionSelections` 为所选序号；“拒绝并说明”在原处展开输入，答案为输入文字。标题为“Review this permission”。
- 验证：CanWendeMac-mini 上 Web typecheck 通过，`pending-items`、`items-ui`、`assistant-side-card` 105 项通过（新增：带 `questions` 的批准无单选与 Send、Allow 为主按钮、点击 Allow 后回复解析为 call_plan 序号 0 的 Approve），UI audit 15 项通过。部署后为 Web `46cc33af21b373c1`（Server `520324e3209b`），e2e-alice 在 dev 用只读 GET fixture（计划批准项带 `questions` 与 `messageId`）重拍等你处理页：[截图目录](../../.foundry/attachments/20261208/dev393-46cc/)（`needs-you-all-*`，1440px 与 390px、浅色与深色）。计划批准卡无单选、无 Send，显示主按钮 Allow、Don't allow 与 Deny and say what to change。
- 限制：fixture 的计划批准项来自本人聊天内的原生问题，来源行按既有规则由分组标题承担，所以卡片副标题显示时间而没有事项链接。
