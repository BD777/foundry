# DEV-396 结项时清理该事项的等你处理卡片

2026-12-08 18:15–18:17Z，本人要求结掉 project_a 的 7 个事项。各持有会话用 `update_list` 把事项结项，其中部分会话事先自己撤回了卡片，但两张卡留在等你处理里：

- `pnd_0cd855aa…`（connector_write）：事项 `pai_318a9e47…` 的帮手会话 `sess_1796714988663695679` 提出的写入，已转交本人。
- `pnd_7f5459ee…`（assistant_inbox）：事项 `pai_4ccc7dfe…` 的持有会话 `sess_1796714864157784248` 的输入投递失败卡。持有会话尝试 `needs_you resolve` 被拒绝（“only items of your own helpers”），因为该卡由本人处理，所以除本人外没有人能清掉它。

本人需要自己发现并指出。清理不该取决于每个 Agent 是否记得撤回。

## 原因

事项结项只改事项状态。`item_wait` 条目虽然由 `reconcileItemWaits` 随事项变化关闭（结果记为 `item_no_longer_waits`），但持有会话和帮手会话的其他卡（失败投递、连接器写入、问题等）没有任何随事项结项的结算规则，只能靠各 Agent 自己撤回，而 `needs_you resolve` 对本人处理的卡又不允许。

## 修复

结项后只为该事项存在的卡片由 Foundry 结算，规则只看结构（事项、会话、卡片之间的链接），不读文字：

- 触发：`SavePersonalAgentItem` 把事项从未结改成 done / dropped（或在两者之间切换）时，事项变化通知带 `Closed`（`store.PersonalAgentItemChange`）。无论谁关（持有会话、助理、本人在 Web）都走这一条保存路径。沿用原有一秒合并的 `itemChangedForWaits`，在 `reconcileItemWaits` 之前执行 `settleClosedItemCards`（`httpapi/item_close_cards.go`）。无主页（无 home workspace）的事项也会触发。
- 范围：事项的持有会话与帮手会话（`pa_tasks`），去掉同时是另一个未结事项的持有会话或帮手会话的会话（`ListClosedPersonalAgentItemSessions`）。这些会话里所有打开的卡都结算，包括已转交本人（handler=person）的卡；再加上 `WaitItemID` 指向该事项的 `item_wait` 条目。
- 结算：沿用 `ResolvePendingItems`，状态 `superseded`，结果 `item_closed`（原因 `auto_resolved`）。连接器写入先把 proposal 由 pending 改为 declined，从而永远不会执行（不经 `DecideProposal`，不给帮手会话发通知，也就不会唤醒它），再通过 `assistant.ProposalChanged` 更新已有的飞书卡片（只改已发出的卡，不新发消息）。不发飞书推送。
- 归属规则（唯一）：会话比事项活得久，持有会话常是本人自己的聊天，事项结项后还会继续产生与它无关的卡。所以只有创建时间不晚于事项 `closedAt` 的卡才算该事项的（`PersonalAgentClosedItem.ClosedAt` 与卡的 `CreatedAt` 比较）；结项后产生的卡不动。`item_wait` 条目按事项 id 关联，不受此限。不为“已转交本人的连接器写入”另设豁免。
- 存量：`StartBackground` 每次启动对最近 7 天内结项的事项跑一遍同一规则（`settleAllClosedItemCards`），因为只看结项前的卡，重复运行幂等、可以每次启动都跑。部署后上述两张卡（若仍打开且结项前产生）会被结算。已核对：帮手只靠 `pa_tasks` 关联、事项 `pai_d9f59d58…` 于 03:19:38Z 结项、其连接器写入卡 `pnd_67c1f1e3…` 于 09:03:03Z 产生，按此规则保持打开。
- 重新打开事项不恢复卡片。
- Web：`PendingOutcome` 类型增加 `item_closed`，卡片按 `superseded` 状态显示。

## 验证

- 新增 `TestClosingAnItemSettlesTheCardsThatExistOnlyForIt`（`httpapi/item_close_cards_test.go`）：丢弃一个事项、完成两个事项，检查持有会话的 assistant_inbox 卡（handler=person）、帮手会话的 connector_write 卡（proposal 变 declined，重放函数未被调用）、事项自己的 item_wait 都在一秒后变为 `superseded` / `item_closed`，同时服务另一个未结事项的会话的卡与无事项会话的卡保持打开；结项后在持有会话里新产生的卡、以及只靠任务关联的帮手在结项后提出并已转交本人的连接器写入（proposal 仍 pending），在启动结算后保持打开；再在无观察者的情况下结掉另一个事项（结项前已有卡和写入），启动结算把这些卡结算、proposal 变 declined，共享会话、无关会话与结项后的卡都仍打开。
- CanWendeMac-mini：该用例通过；`httpapi` 的 `Item|Pending|NeedsYou|Assistant|Proposal|Background` 用例组通过（102s）；`sqlitestore`、`store`、`personalagent/...` 通过。Web 只改了一个类型（`PendingOutcome`），首版时 typecheck 已通过。

## 验收

1. 部署后，等你处理页里 `pnd_7f5459ee…` 与 `pnd_0cd855aa…`（若仍打开）应已关闭：状态为已取代，结果 `item_closed`；`pnd_0cd855aa…` 对应的 proposal 为 declined，未发出写入。
2. 在 e2e-alice 里新建一个事项，让它的持有会话产生一张 assistant_inbox 失败卡和一个连接器写入请求，然后把事项设为 dropped。一两秒内两张卡都变为已关闭，事项时间线里没有新的飞书推送。另有一个同时服务另一个未结事项的会话，其卡保持打开。

## 限制

- 持有会话如果同时是本人的一般项目会话，事项结项当下已经打开的卡也会被结算（结项之后产生的卡不会）。
- 删除事项（DeletePersonalAgentItem）不走这条规则：删除时会话已与事项解除链接。

## 2026-12-09 · dev 发布核验

dev Server `cfb88a65dc1e`（2026-12-08T19:04:21Z 启动，含 DEV-395 p5–p7）。重启前后对 dev 库只读比对未结的等你处理卡片：18 → 17，只有 `pnd_7f5459ee-0879-4d1f-9bf3-52c3eda30817`（assistant_inbox，2026-12-08 08:45:41Z 创建，所属事项 18:17:13Z 关闭）变为 `superseded` / `item_closed`（Server 日志 14:04:25 本地时间同记）。`pnd_67c1f1e3-e6a7-44b4-9c6e-b30a43ccbb48` 仍为 open，对应提案 `pap_e0a34ad9…` 仍为 pending（卡片在事项关闭之后创建）。没有新出现的卡片，其余 16 张未变。
