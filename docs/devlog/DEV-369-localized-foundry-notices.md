# DEV-369 · 助理和事项对话中的 Foundry 通知

2026-12-07。事项空闲等通知把供助理读取的英文事实、会话 ID 和回合 ID 显示在对话卡片里。DEV-365 已把关联对话通知改为本地化内容。DEV-369 将同一方法用于其余通知。

## 通知盘点

| Server 来源                                                                                 | 通知或事件                                                         | 原 Web 表现                                                                 | 本次显示                                                             |
| ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ | --------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| `httpapi/item_signals.go`、`assistant/signals.go`                                           | 事项暂无帮手、等待接手者领取的信号                                 | `turn-source` 直接展示英文事实及交接附注                                    | 本地化状态，事项标题链接到事项，等候交接的信号保留自身类型           |
| `assistant/item_conversation.go`                                                            | 转交另一段对话跟进                                                 | 通用通知卡片及中文事实正文                                                  | 转交状态及事项链接                                                   |
| `httpapi/session_item_tracking.go`                                                          | 关联已有对话、已关联对话结束一轮                                   | DEV-365 在事项投影中查找标题，状态从旧事实读取                              | 新记录保存标题和状态，事项页保留原位打开                             |
| `assistant/supervision.go`                                                                  | 帮手安静、阻塞、模型不可达                                         | 通用卡片，包含助理账户语言的事实与部分 ID                                   | 当前 UI 语言的状态和帮手对话链接                                     |
| `assistant/device_back.go`、`assistant/turn_lost.go`                                        | 设备重新上线、帮手曾等待或可开始、离线期间失败或写入被拒、对话中断 | 通用卡片里显示整批事实                                                      | 设备恢复状态，逐条显示帮手状态和来源链接，或显示中断的对话           |
| `assistant/operations.go`                                                                   | 派发排队、排队后启动                                               | 通用卡片和队列事实，包含阻塞会话 ID                                         | 排队或已派发状态，以及可用的事项或对话链接                           |
| `assistant/needs_you.go`、`httpapi/session_questions.go`                                    | 帮手问答或审批、渠道待处理项、转发帮手问答或审批                   | 通用卡片或会话来源消息，有些旧转发在助理投影中省略                          | 本地化请求状态，链接到答复所在对话或待处理项                         |
| `assistant/assistant.go`                                                                    | 提案批准、拒绝、获批操作完成或失败                                 | 通用卡片与审批事实、执行结果细节                                            | 本地化审批结果及提案摘要                                             |
| `httpapi/session_alerts.go`、`sessionalerts/service.go`                                     | 帮手失败或取消、阻塞、等执行名额、设备离线、模型额度耗尽           | 旧 `Foundry alert:` 正文进入普通会话来源卡片或被助理投影略过                | 本地化状态及新记录中的来源对话链接                                   |
| `httpapi/child_reports.go`、`sessions/inbox.go`                                             | 帮手回报、旧报告释放、失败后的报告释放、合并投递                   | 单条结构化报告已显示状态和回复；无回复时及合并投递时会回落到原始正文        | 保留结构化回复，无回复时仅显示报告标题和状态，合并输入逐条显示元数据 |
| `httpapi/assistant_questions.go`、`httpapi/item_waits.go`、`httpapi/person_notice_items.go` | 本人答复、本人补充说明                                             | 已按元数据显示本人原话                                                      | 保留原话，批次内也显示原话                                           |
| `assistant/list.go`                                                                         | 到点提醒、每日摘要                                                 | 现行路径写入「等你处理」，无对应的对话输入；曾登记的通知类型渲染为通用卡片  | 若旧对话含对应类型，显示本地化短句                                   |
| `assistant/inbox.go`、`httpapi/pending_inbox.go`、`assistant/run_control.go`                | 助理收件失败、普通运行控制                                         | 收件结果在「等你处理」和会话状态显示；运行控制没有额外时间或 token 预算通知 | 模型额度事件走会话警报，收件与运行状态保持原有投影                   |
| `sqlitestore/retired_upkeep_notices.go`、`assistant-model`                                  | 已退役的 upkeep、定时和后台继续、消息渠道输入                      | upkeep 在助理端隐藏；定时、后台、渠道已有专用来源                           | 沿用原有来源                                                         |

上线前对 dev 数据库执行只读分类聚合。会话收件记录中有 151 条事项空闲、2 条事项转交、237 条旧警报、36 条旧转发问题，另有 1,069 条结构化帮手回报。事项信号中有 157 条事项空闲、12 条帮手回报、1 条关联对话和 1 条本人答复。计数涵盖收件状态，部分记录尚未进入对话。

## 实现

`AgentSessionInputSource.notices` 随原记录保存事件类型和可显示的标题、来源标识。Server 的原有事实字符串、拼接顺序、批次包装、投递和提示词保持原样。Web 使用 `turn-source` 和 `turn-source-row`，按当前界面语言显示状态，来源 ID 只用于链接目标。历史记录缺少可显示标题时，卡片仍显示本地化状态。旧合并载荷中无法独立还原的内容显示为「收到多条更新」。

## 验收

打开事项对话的系统通知。确认卡片根据界面语言切换，事项标题打开对应事项，帮手对话标题在事项页原位打开，Esc 恢复链接焦点。助理首页的会话链接使用应用内对话路由。零正文的系统通知不应显示英文事实或内部 ID。合并批次应保留每条结构化通知和帮手回复。

## 发布与检查

- dev Server `6aea66a3a701` 接管后报告 `status: ok`，启动时间为 2026-12-06 21:51:41 UTC。公开 Web 版本为 `092df3b84d09d19f`，部署脚本确认入口资源和 API 可访问。
- DEV-365 第二批先部署到 dev。发布树从其实际线上版本 `56f35292` 叠加本项，源清单核对了 4,032 个保持一致的文件。关联对话使用线上共享的 `personalagent.TrackedChatSignal` 并保存显示字段。PR #357 独立基于 `main`。
- 42 项通知及对话范围测试、53 项补充对话和投影测试、15 项 UI 审计、Web 类型检查和生产构建、合同生成检查及定向 Go 测试通过。合并发布树再次通过 Web 类型检查、Server/Web 构建和关联对话 Go 测试。PR 代码提交 `a9c992bd` 的 Verify 工作流通过。Windows Worker 浏览器作业首次因 Chromium 的 `DevToolsActivePort` 文件短暂被锁失败，重跑时另一个 Windows 测试在清理 Antigravity 临时目录时同样报告 `EBUSY`。

## 浏览器证据

以 `e2e-alice` 登录已发布的 dev Web。由于部分线上读取曾超时，浏览器在当前标签页替换会话读取结果，用合成发布验收场景复现每类通知。使用真实 Chromium、dev 页面和导航，未向 dev 写入测试事项、消息或通知。

| 画面                         | 1600px 浅色                     | 390px 深色                    |
| ---------------------------- | ------------------------------- | ----------------------------- |
| 事项、派发、提醒和摘要       | `desktop-light-items.png`       | `mobile-dark-items.png`       |
| 帮手监督和中断               | `desktop-light-supervision.png` | `mobile-dark-supervision.png` |
| 设备上线批次                 | `desktop-light-reconnect.png`   | `mobile-dark-reconnect.png`   |
| 会话警报和模型额度           | `desktop-light-alerts.png`      | `mobile-dark-alerts.png`      |
| 问答、审批请求和消息渠道     | `desktop-light-requests.png`    | `mobile-dark-requests.png`    |
| 提案结果                     | `desktop-light-approvals.png`   | `mobile-dark-approvals.png`   |
| 助理首页的合并通知和帮手回复 | `desktop-light-home.png`        | `mobile-dark-home.png`        |

截图保存在主工作区的 `.foundry/attachments/20261207/dev369/`。点帮手标题后可在同一事项 URL 下看到来源对话，Esc 关闭浮层后焦点返回原链接。桌面和手机宽度都通过，见 `desktop-light-in-place.png` 和 `mobile-dark-in-place.png`。浏览器断言两种尺寸的页面宽度和事实正文隐藏，双语标签与链接目标由 Web 测试覆盖。
