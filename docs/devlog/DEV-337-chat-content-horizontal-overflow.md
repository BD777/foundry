# DEV-337 “来自会话”的消息里有表格时，对话区可以左右滑

## 问题

2026-11-30 本人截图反馈：对话里一条“From session Blinklet：资产快照（净资产）”的消息，正文超出了消息框右边、被侧栏截断，整个对话区出现横向滚动条，可以左右滑。

## 调查

- 那条消息（`sess_1795100030479769617` 收到的 Blinklet 汇报）的正文里有一个 6 列的 Markdown 表格。
- 在真实 Chromium 里用同一段正文复现：来源行（`TurnSourceRow`）宽 720px，内容宽 851px；普通回答里同一张表格在表格框内横向滚动，没有溢出。
- 原因在来源行的正文容器 `SourceBody`：它是 `grid justify-items-start`，子元素按内容收缩（fit-content），宽度取 `max(min-content, …)`。表格的最小内容宽度比消息框宽，于是正文容器被撑到表格的宽度，段落按这个宽度换行，越出消息框，对话的滚动区跟着出现横向滚动。普通回答没有这层收缩，所以不受影响。

## 修复

- `components/conversation/turn-source-row.tsx`：正文容器铺满来源行，不再按内容收缩；只有“显示完整消息”按钮靠左（`justify-self-start`）。Markdown 和纯文本两种正文共用一个折叠容器。
- `components/conversation/markdown-content.tsx`：所有对话内容共用的 `MarkdownContent` 根节点加 `w-full`，宿主即使让子元素靠左收缩，它也取容器宽度，表格、代码块在自己的框里横向滚动。聊天回答、本人消息、来源行、过程详情、定时器回复、事项摘要等都经它渲染，一处生效。本人的短消息气泡仍按内容收缩（`w-fit` 不受影响，已核对）。

## 检查

- 真实浏览器（Chromium，本地临时页渲染 `ChatMessageList`，用这条消息的原文）：1100 / 700 / 600 / 390 px 下，来源行、助理回答、本人消息里的段落和列表都不超出各自的框；表格在表格框内横向滚动；展开“显示完整消息”后同样；短的本人消息气泡宽 90px，没被拉宽。修复前同一页来源行内容宽 851px > 720px。
- `pnpm typecheck`；`pnpm audit:ui`；涉及对话渲染的 10 个测试文件 60/60 通过。

## 部署

- dev Web `875e4b7d72921993`（替换 `e7295c579f9917ff`，即 DEV-336 刚部署的版本；构建源与它只差本项的两个文件，`deploy-dev.sh --replaces` 前逐文件核对过 source manifest）。线上入口 `index-CJEumRwX.js` 含新类名、不再有旧的 `justify-items-start` 容器。
- 限制：部署后没有在 dev 上用本人的对话复验（不进本人真实对话）；布局验证用的是同一份源码在本地真实 Chromium 中渲染这条消息原文。

## 验收步骤

1. 打开收到 Blinklet 那条 “Codex pinning: deployed …” 汇报的对话（`sess_1795100030479769617`），找到 “From session Blinklet：资产快照（净资产）”。
2. 预期：正文在灰色框内换行，没有被右侧截断；对话区不能左右滑；点“Show the full message”后，表格在自己的框里左右滚动，其余文字仍在框内。
3. 窄窗口（手机宽度）下重复第 2 步，结果相同。

## 时间线

- 2026-11-30 调查、修复、浏览器验证；部署 dev Web `875e4b7d72921993`；提交并推送 main。
