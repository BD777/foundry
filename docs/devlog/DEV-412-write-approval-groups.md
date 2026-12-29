# DEV-412 连接器写入审批：一句话说明与按目的合并

2026-12-09 · Server / Web / 技能 · 已实现并通过目标检查，待合入与部署

## 问题

本人在 Needs you 看到两张「Allow this write?」卡，操作行是 `PATCH /api/connectors/appstoreconnect/gateway/v1/subscriptions/6837957460` 和 `…/6837957313`，请求内容几乎相同，以为是重复。两张卡其实是对两个订阅（月付和年付）各改了一次审核备注，卡上只有 URL 里的 id 能区分它们，标题永远是同一句问话。

## 原因

- 提案只有 `Operation`（路由摘要，没有就是「METHOD 路径」）。App Store Connect 网关没有路由摘要，卡片就显示原始请求行，本人读不出它在做什么。
- 同一个会话为同一目的发出的多次写入各占一张卡、各占一条飞书通知，没有「一起处理」的办法。

## 修改

**助理提供一句话和分组键（可选，不改变发出的请求）。**

- 网关流水线（`gateway.Pipeline.Serve`，所有网关共用）读取并移除两个请求头：`X-Foundry-Write-Summary`（一句白话，≤140 字，ASCII 或百分号编码的 UTF-8，作卡片标题）和 `X-Foundry-Write-Group`（≤60 字的短键，同一目的的写入共用）。头在任何转发之前移除，两种网关的上游都收不到。
- 说明写在 Foundry 技能的 `references/device-and-accounts.md`（两份拷贝逐字节相同，技能 revision 55 → 56），不进提示词、不改工具结果。
- 提案 `spec` 增加 `purpose`、`group`；有 `purpose` 时它也是提案的 `summary`（助理收到的「本人同意了：…」也用它）。重试已批准的请求不需要这两个头（指纹不含它们）。

**事项和卡片。**

- 事项的 `connectorWrite` 增加 `purpose`、`group`、`operationNamed`。`group` 的取值：助理给的键；否则连接器自己的操作名；再否则请求行中含数字的路径段折叠为 `{id}`（同一动作改多个对象仍合并）。页面再加上会话和处理人。
- 标题：助理的一句话；没有就用连接器的操作名加目标名（如「Update a subscription · Blinklet Pro」）；都没有才是原来的问话。原始 id 仍在「Request details」里。
- 同一会话、同一处理人、同一 `group` 的待处理写入合成一张卡（`pendingCards` 把它们收进第一条的 `writeSet`，其余五处消费者不用改）。卡内每条写入各有一句话、操作/目标/账号、请求内容折叠项和自己的「Allow / Don't allow」；卡底部有「Allow all N」和「Don't allow any」，只对还没答的写入生效。各写入的请求内容完全相同时只在卡底显示一次。
- 每条写入单独调用 `POST /api/pending-items/{id}/decide`，在 Server 上各自走 `DecideProposal`：pending→accepted 的转换保证只发一次，各自重放（DEV-381），一条失败不影响另一条。「全部允许」是 Web 依次发这些请求。
- 结果记在事项上：`decide` 返回提案状态，事项关闭时 `answer` 记为 `applied`（已发出）、`failed`（附原因，`answerReason`）、`declined` 或 `accepted`（助理重试的网关）。卡上每条写入显示自己的结果，约 6 秒（有失败则 30 秒）后列表才把它们收走；已处理列表里的写入同样显示结果。

**飞书。** 每条写入仍是一张飞书卡，按钮只答这一条；卡片标题改用助理的一句话（`需要你批准：Blinklet Pro 月付：…`），同组的卡不再一模一样。合并成一张卡需要「一条通知对应多个事项」，现在通知与事项一一对应，没有在这个改动里硬做，登记为 PA-21。「全部允许」目前只在 Web。

## v2（2026-12-09 复审后）

- **已处理状态**：卡内每条写入答完后，页面给该事项记下结果（`decidedHere`），它立刻不再计入「待处理」数（侧栏与「Open · N」），下一次读取再把它从列表里拿走。全部答完：标题「3 writes decided」、徽标「Done」、图标变灰、没有过期时间；只答了一部分：仍是「Allow these 3 writes?」，徽标「1 of 3 decided」。单条写入答完后同样显示 Done 与结果。
- **结果行**：已发出（成功色对勾）「Allowed — sent」；助理重试的网关「Allowed — the assistant will resend it」；不允许（禁止图标）「Not allowed — nothing was sent」；允许但没发出用警告样式整行显示原因「Allowed, but not sent: …」。
- **每行一条静音行**：标题下是「PATCH subscriptions/6837957460 · 账号名」（去掉网关地址前缀与版本段；有连接器操作名时用操作名，有真实目标名时加上目标名）。完整请求行仍在「Request details」里。连接器标签目前只有账号名，没有「App Store Connect」这个标签。

## v5：答完的写入由 Server 跟着组走（取代 v4 的页面内保留）

- `GET /api/pending-items` 把「本人已答、而同组还有写入在等」的写入连同结果（事项的 `answer`、`answerReason`）留在列表里，`connectorWrite.groupHeld` 为真；它们是已处理行（state done），不计入 open。判定在 `heldConnectorWrites`：同一会话、助理和 `group` 里，答复时仍有一条更早创建的写入在等，则这条被留下；整组都答完后，各条再留 30 秒（有一条没发出则 5 分钟）供读结果，之后成为普通的已处理行，组随之离开 open 列表。助理代答的写入不在其内。
- 刷新页面、另一个标签页或手机读到的都是同一个「1 of 3 decided」。Web 只把被留下的行当作卡片的行（`shownList`），`decide` 先在本页即时标记再重读；v4 的 `decidedHere`、`release` 与计时器已删除。
- 飞书仍是每条写入一张卡（PA-21）。
- 测试：Go `TestAnsweredWriteStaysInTheListWithItsGroup`（三条写入，一个标签页答一条，新读列表仍是 3 行、1 条已处理且被留下、open 为 2；再答完，open 为 0、三行仍被留下；留存期过后无一被留下）和 `TestHeldConnectorWritesBelongToTheirOpenGroup`（等待中的写入之前才答的不属于该组、别的组/会话、留存期与失败的更长留存、助理代答不被留下）；Web 轮询穿插与组结束后卡片离开列表；e2e 在部分答完后刷新页面，仍是 3 行与「1 of 3 decided」。

v5 实测（Server `9d7a7731e449`（s30）、Web `33d45bfc66b826ef`，e2e-alice，第五批三条写入，不拦截轮询）：答月付一条 → 同一页刷新后仍是三行、「Allow these 3 writes?」、徽标「1 of 3 decided」、月付行「Allowed — sent」、Open · 22；另开第二个标签页读到的也是三行与「1 of 3 decided」；在第一页「Allow all 2」→ 三行「Allowed — sent」、「3 writes decided」、Done、无过期时间、Open · 20；约 50 秒后（留存 30 秒加一次轮询）该组离开 open 列表，Open 仍是 20。上游恰好收到 …live-13/14/15 各一条 201，无 page error。截图 v5-*.png。

## dev 实测（2026-12-09，Server `76d542d5acd4`（s28）、Web `dace19b7380a8850`，e2e-alice）

- 复用 e2e-alice 上已有的合成扩展实例「DEV-381 synthetic replay」（`xapp_89b13493-…`，经 DEV-148 测试设备访问 `127.0.0.1:31987` 的合成上游，用毕已停）。向 e2e-alice 的默认助理发合成收件消息，让它在自己的会话里用 curl 各发三条写入，带 `X-Foundry-Write-Summary` 与 `X-Foundry-Write-Group`。两批共六条，全部挂起为 Needs you 卡片，上游零写入。
- 事项里 `purpose`、`group`（`key:dev412-live`、`key:dev412-live-b`）都在，操作名取扩展路由「POST /fixture/write」，所以 `operationNamed` 为真。
- 第一批：一条「Allow」→ 真实重放，上游收到一条 201（`DEV381-dev412-live-1`）；另两条「不允许」，上游无写入。第二批：一张卡三行，标题是助理的一句话（Blinklet Pro monthly / yearly / lifetime: update the review note），每行一条静音行「POST /fixture/write · DEV-381 synthetic replay」；先点月付「Allow」→「Allowed — sent」，徽标「1 of 3 decided」，Open · 23 → 22；再点「Allow all 2」→ 三行都是「Allowed — sent」，标题「3 writes decided」、徽标「Done」、无过期时间，Open · 20；上游恰好收到三条各一次的 201（`…live-4/5/6`）。页面无 page error。截图见 `.foundry/attachments/dev412-live/`（1280/390，亮/暗，卡片与整页）。
- 发现：v3 里 20 秒轮询读到服务端已把答完的写入记为 done，会把该行从卡上拿掉，部分答完的卡就变成「Allow these 2 writes?」。v4（Web `ebdd0aaed5f259da`，Server 仍为 `76d542d5acd4`）在页面里保留本页答过的写入（含结果），跨轮询不丢，整张卡答完后过几秒才释放并重读。

- v4 复测（Web `ebdd0aaed5f259da`，e2e-alice，第三批三条写入，不拦截轮询）：答月付一条后等 50 秒，期间页面读了两次列表，卡仍是三行、标题「Allow these 3 writes?」、徽标「1 of 3 decided」、月付行仍是「Allowed — sent」、Open · 22；再「Allow all 2」→ 三行「Allowed — sent」、「3 writes decided」、Done、Open · 20，上游恰好收到 `…live-7/8/9` 各一条 201。无 page error。截图 `v4-*.png`。

## 验证

- Go（CanWendeMac-mini，`remote-check.sh --go`）：`gateway`（头的清理与移除）、`connectors`（提案保留 purpose/group 且 summary 取 purpose，无 purpose 时保持原文）、`httpapi`：分组键三种来源；三条同组写入分别允许（重放失败）、允许（重放成功）、拒绝，各自重放一次，事项各存各的结果（`TestGroupedConnectorWritesAreDecidedAndReplayedIndependently`）。
- Web（`pending-items.test.mjs` 全部通过）：分组规则（会话、组、状态）、一卡多写入的逐条/全部决策与各自请求、部分决策后剩余数量、失败原因显示、标题三级回退、已处理写入的结果。
- 浏览器：`scripts/e2e/connector-write-set.mjs`（新，接入 `web-e2e.mjs`，也可用 `--only-connector-write-set` 单跑）在真实 Server + 构建后的 Web + Chromium 中写入三条同组提案（真实长内容），验证一张卡三行，年付写入允许后因无连接器账号显示「Not sent: the account is gone」、终身写入不允许、月付写入允许并由助理重试，数据库里三条提案状态分别为 accepted / failed / declined；截图 1280 与 390 宽、浅色与深色。

## 验收

1. 让一个帮手会话对同一个连接器账号连发两条写入，请求头带 `X-Foundry-Write-Summary` 和同一个 `X-Foundry-Write-Group`：Needs you 里是一张「Allow these 2 writes?」卡，每行是助理的一句话，原始路径在「Request details」里。
2. 点一行的「Allow」：该行显示「Sent」（或「Not sent: 原因」），另一行仍可单独允许或拒绝；点「Allow all N」：剩下的依次发出，各显示各的结果。
3. 不带这两个头的单条写入：标题是连接器的操作名加目标名，没有就是「Allow this write?」，与以前相同。

## 限制

- 飞书仍是一条写入一张卡（见 PA-21）。
- 没有助理给的键也没有操作名时，只按「同一方法 + 含数字段折叠后的同一路径」合并，只能合并对同类对象做同一动作的写入；助理给了键就以键为准。
- 请求头方案要求助理读到技能说明后才会用；没有头时整体回退到旧行为，不会出错。
- 技能 revision 56 与其他同时发布技能的补丁会撞号，合入时由部署会话重排。

## 后续：已允许的写入偶尔从卡片上消失（2026-12-30）

PR #415 的浏览器用例在「1 of 3 decided」处超时；12-22 `main` 上的同一处也失败过一次，日志里那条写入都是 `auto_resolved`。

- **原因**：本人点「允许」后，提案先离开「待定」，然后请求才真正发出，可能要几秒。这期间任何一次读取列表都会对账，看到提案不再待定，就把条目当成「自动消失」关掉。之后记录结果时条目已经关闭，结果被丢掉：卡片少一行，没发成功也看不到原因。
- **修复**：正在执行决定的条目，对账不动它，由决定本身关闭并写下结果。网页和助理两个入口都适用；同时到达的第二个决定返回 409。
- **测试**：`TestAnsweredWriteStaysInTheListWithItsGroup` 让另一个客户端在发送途中读列表。去掉修复后失败（`done "" held=false`），加上后通过；全部 Go 包通过。
- **部署**：Server `6303cae502ed`（回滚 `foundry-server.pre-dev435b`）。没有用真实连接器写入复现，等下一次真实的分组写入确认。
