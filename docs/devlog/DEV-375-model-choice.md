# DEV-375 · 由 Agent 选择模型

[设计与实施切片](../design/model-choice.md) · [现有依赖清单](../design/model-choice-inventory.md)

## 2026-12-08 · 切片 1 部署到 dev

固定 executor 的选择规则无法表达不同设备上的可用账号和用量。切片 1 增加工作区目标目录、模型来源设置和用量事实。旧 executor、执行默认值、备用项及派工逻辑继续工作，准入和发起选择分别由切片 2、3 接入。

- `model_options` 通过延迟搜索发现。它按目标工作区列出模型、账号、可用原因和短指南，分页查询用量窗口时保留观察来源与时间。DEV-358 网关用量作为会话观察读取。
- Model providers 的 REST `/api/model-providers/{id}/facts` 和 MCP `list_model_providers` / `save_model_provider` 读写订阅阈值、非订阅来源的限额和可选价格，包含模型级覆盖。设置按来源与设备账号保存。Web 编辑界面属于后续切片。
- 切片 2 使用 `contracts/models/model_choice.yaml` 和 `store/model_choices.go` 的 `ModelProviderSettingsKey`、`ModelChoiceStore`、`ModelQuotaWindow`、`SubscriptionThreshold` 和 `CurrentNativeModelQuota`。会话观察只有来源证据，未经账号绑定验证不能作为准入事实。
- 切片 4 使用 `ModelGuide.taskNotes` 与 `ModelObservation` 的任务类型、runtime、effort、outcome、作者和输入证据字段。`SessionInput.taskType` 与 `modelChoiceReason` 已有可选字段，派工写入归切片 3。共享合约和 MCP 注册交由切片 1 所有者同步生成。

### 验证

- CanWendeMac-mini 通过合约生成一致性、存储兼容性、合约与模块审计、Web 类型检查、7 项 Worker 测试，以及 Server / SQLite 定向测试。覆盖账号代次、未知或过期窗口、网关观察权限、跨工作区目录、游标及字节上限、provider 设置的 REST/MCP 读写和旧执行默认值路径。
- Dev Server `a0e1ddaa3b67` 在 UTC 03:40:50 接管，健康检查正常。Web `1a9ccf1584587acc` 公网入口和 API 验证通过。Worker 发布 `0.5.7-dev.662.gaca056a0.local.1796700977`。CanWendeMac-mini 与 sg-chaos 均已更新并实读新执行宿主进程版本。sg-chaos 的旧宿主以 retiring 状态保留在跑回合，部署前运行中的会话在重启后仍可读取并保持运行。
- 两台设备分别调用 `model_options`，首屏各 10 条、1,693 字节，下一页各 10 条且无重复。Codex 原生额度各返回一条 `codex:primary` 账号窗口，含已用百分比、观察时间和重置时间，周期 10,080 分钟。两台设备的 `get_execution_default` 均继续返回结果。

### 本人验收步骤

1. 对可达的工作区调用 `model_options`。应显示目标设备能用的来源，以及缺少登录或未分配等不可用原因。用 `nextCursor` 继续看下一页。
2. 对已登录的 Codex 来源传 `profileId: "codex_local"` 读取额度详情。已知窗口应带观察来源、周期和重置时间，未知值应保持缺失。
3. 用旧的执行默认值派工路径做一次原有任务。切片 1 发布后该路径仍按旧配置解析，模型选择切换留到切片 3。

## 2026-12-08 · Slice 4 模型指南

- `model_guides` 的 `list` 和 `resolve` 接收任务类型，返回最多 160 字的摘要和两条任务提示。每条提示最多 200 字。`get` 返回完整章节、统计、版本和按 `offset` / `limit` 分页的观察。旧章节、历史版本和无标签的观察保留。
- 指南和别名用事务内版本检查。创建传 `expectedRevision: 0`。冲突时 MCP 返回 `revision_conflict` 和当前资源，HTTP 对应返回 409。本人可经 `PUT /api/model-guides/{id}` 编辑。
- Agent 写入时逐条检查证据会话和输入归属，要求已派工或存在持久事项跟进关系。观察追加时保留本人、作者会话、输入及已知 runtime/effort。禁止自评和伪造证据，Issue、verifier 和 utility 会话无写权限。
- 统计按指南、runtime、任务类型汇总。当前版本仅在用量记录与 `SessionInput` 精确匹配时归因，缺失的用量保留在覆盖率计数中。切片 3 将接入历史输入、重试与切换记录。切片 4 单独部署时，未标注任务的历史数据没有任务统计。

### 验收步骤

1. 用 `list` 查看从任务笔记和观察汇总的标签。用 `list` 或 `resolve` 传任务类型，检查返回摘要和对应提示。用 `get` 的 `limit` / `offset` 核对完整内容与观察分页。
2. 本人保存指南后，以旧 `expectedRevision` 再保存，检查 409 中的当前版本与指南内容。
3. 从已派工会话记录一条观察，并核对返回的作者、会话和输入 ID。引用本会话或无派工、无跟进关系的会话时应被拒绝。

### 切片 4 验证

- CanWendeMac-mini 通过 SQLite 和 HTTP/MCP 定向测试，覆盖并发保存、陈旧版本、证据输入伪造和自评、持久事项跟进、字数上限、历史观察、别名与用量重试去重，以及摘要和分页详情。模块边界审计与协议 TypeScript 构建通过。
- 切片增量基线 `df7eae8b6e91b1c166b5f561a25bb5da8f79c36a`。由切片 1 统一集成与部署，收到部署版本后用 e2e-alice 验证。

## Slice 2 · 准入与运行生命周期

会话在 Server 向 Worker 发送新一轮输入前统一准入。普通聊天、助理、计划运行、消息通道、Issue 与命名任务共用同一检查。离线排队不占名额，重连后按最新额度和配置逐个准入。SQLite 在同一写事务里检查 session/dispatch、来源及模型上限和用量，并登记名额。重复派工复用同一记录，结算、取消、失败与重启协调释放或重建名额。

订阅来源使用实际设备账号代次的额度事实。已知超限窗口在到达重置时间前继续生效，返回具体窗口与重置时间。API 来源分别检查来源和模型配置、UTC 月预算及滚动一分钟的已观测请求与 token。计费优先用报告金额，再用明确价格和精确模型目录价。缺失的结算计量或价格返回 `budget_unmeasurable`。QPM/TPM 覆盖运行时实际报告的请求。没有请求级遥测的运行时只保有整轮用量，已准入的直接 CLI 调用可能在报告之间超出预算。

按已绑定账号重放 402/429 健康记录，保留冷却、单探针和配置并发上限。只有本人明确选择且 runtime、model、effort 一致的旧组可以在账号之间续跑，每次派工重新准入。保留已有新会话的选择规则，模型选择切换由切片 3 接入。

### 验证

- 基线 `fe76c6ddbfc1b45a05b48f919ee167663a23cfc2`。在 CanWendeMac-mini 通过定向 Go 检查与模块审计，覆盖 SQLite 跨连接并发、重复占用、重启和终止释放、离线重验、QPM/TPM 95% 边界、计量缺口、月界和配置优先级、订阅观察代次及重置、402/429、同模型账号等价条件。SQLite 竞争测试在 `-race` 下通过。
- Worker restart 全栈检查与合并部署后的 e2e-alice 实测记录于后续验证结果。发布由切片 1 会话统一执行。

## 2026-12-08 · 切片 1、2、4 合并发布

- Server `0c4fef8cbfe9` 于 UTC 04:12:58 接管，Web `9dd869d59e145015`。合并版通过 Server / SQLite / modelpool 定向测试、合约校验、模块审计和 Web 类型检查。重启前在运行的三条受检会话在重启后仍在运行。旧 `get_execution_default` 和新 `model_options` 均返回结果。
- 切片 2 的 e2e-alice 合成设备实测通过。同账号并发上限为 1 时，首个回合持续运行，第二个请求返回 HTTP 429 与 `concurrency`、`limit: 1`、`used: 1`。首个回合结束后新请求完成。预算用量缺失时返回 HTTP 402 与 `budget_unmeasurable` 和下月重置时间。测试设备已删除。
- 切片 2 的 Mac 隔离测试两次均通过多轮、取消后恢复和 Worker 重启期间宿主存活。脚本最后因 macOS 清理竞态报告 `ENOTEMPTY`，执行宿主已停止，测试目录已单独清理。
- 切片 4 的 e2e-alice 公网只读检查通过。当时的 MCP 指南列表及模型解析与预期一致。该账号没有指南，完整详情和观察分页由定向测试覆盖。验证未写入持久数据。
- Worker `0.5.7-dev.662.gaca056a0.local.1796703390` 已发布，CanWendeMac-mini 与 sg-chaos 已实读加载的新执行宿主。旧宿主继续处理正在运行的回合。16 项 CLI 与命令表测试通过，验证 `foundry model options`、指南证据参数和创建时的 `--expected-revision 0`。

## 2026-12-08 · 切片 3 模型选择与持续派工

- `create_session` 和 `dispatch_item` 都能采用 agent 指定的账号、模型和力度。未指定账号时，仅在发起会话的绑定可用于目标设备时沿用；其余情况返回 `model_selection_required` 和带游标的可选项。追踪 Chat 可以显式选模型，省略时采用工作区的普通 Chat 选择。
- 派工在接受时保存绑定，重放同一 `stepKey` 读取原回执。实际交付重新检查配置和准入，并在拒绝时保存原因。已入队的旧派工保留兼容读取，已有助理协调模型从旧字段迁移，旧字段仍可读。
- 同会话可在回合结束或取消后切换账号或模型。事项详情的 `modelHistory` 按帮手会话返回当前绑定和分页切换记录。持久记录同时给指南统计提供历史任务类型、实际尝试及切换归因。助手与工作区普通 Chat 可沿用自己的配置。
- 新增账号级 `GET /api/workspaces/{id}/model-options`，按 `profileId` 和可选的 `model` 查询，支持 `nextCursor`。`GET/PUT /api/model-preference` 保存本人简短模型偏好，agent 从候选工具读取。
- CanWendeMac-mini 通过定向 HTTP/MCP、SQLite、协议构建和 Web 类型检查（`/tmp/remote-check-20261208T125315-1505250.log`）。覆盖 DEV-269 继承、拒绝和分叉，同会话换运行时后导入对话，离线派工重放，旧派工排空，追踪 Chat 显式选择，历史尝试与切换归因，以及浏览器候选分页。合约核对与生成一致性通过。发布脚本的 Linux 检查通过 31 项和部署锁检查。Mac 运行同一脚本时缺少 `flock`，还有一个 Unix socket 路径长度超限。

## 2026-12-08 · 切片 5a 模型供应商与指南界面

- Model providers 显示订阅窗口和账号阈值，支持 API 与环境来源的限额、每模型覆盖和可留空的单价。指南按任务类型查看，可保存笔记和处理版本冲突，保留冲突时的编辑稿。Chat 模型选择器按账号分页读取服务端准入原因及重置时间。
- CanWendeMac-mini 通过 Web 类型检查、15 项 UI 审计及 46 项定向用例（`/tmp/remote-check-20261208T123732-1453601.log`）。合并版再跑 Web 类型检查。合并发布后的真实浏览器复验见下节。

## 2026-12-08 · 切片 3 和 5a 合并发布

- CanWendeMac-mini 预构建后，dev Server `63f4b541a7ff` 于 UTC 04:58:57 接管，Web `7363a74bb5f3c7de`，Worker `0.5.7-dev.662.gaca056a0.local.1796705597`。通过原版本 ID 完成替换，合并交付包含切片 1、2、4。CanWendeMac-mini 与 sg-chaos 通过 `update_worker` 更新，实读新版执行宿主 PID `5928` 和 `1529639`，旧宿主可继续处理已在运行的回合。
- 接管后至 UTC 05:01:19 检查 Server 日志，未见进程崩溃、迁移失败或 SQLite 锁错误。接管前抽查的两条运行中会话仍在运行。
- e2e-alice 的 Claude 助理 `sess_1796705988788700502` 读取候选，为一行只读任务选择 `limen_default` / `haiku`，力度采用模型默认值，并记录了理由。派工 `paop_21c9be87b899e48b55335379c25f9a72` 启动帮手 `sess_1796706098433919971`，帮手完成并返回 `DEV375-CHOICE-17`。事项 `pai_a33770a6d0c742f59d749bf10ff0af87` 的详情返回同一个绑定。同会话跨运行时切换、对话连续性与历史记录由定向测试覆盖。
- e2e-alice 读到 `antigravity_local` / `gemini-4-neon` 的可用候选。指南的 Web 和通用 MCP 读操作一致。完整指南编辑与观察分页由定向测试验证。同版复跑合成准入，首个会话继续运行时第二个收到 429，释放后新会话完成。无计量的 100 USD micros 月限额返回 402 与重置时间，合成设备已删除。
- 验收时，可在 Model providers 打开订阅账号看每个用量窗口与阈值，在 API 或环境来源设置供应商及模型限额，并核对 Chat 选择器的禁用原因。已有事项详情可通过 `modelHistory` 读取帮手绑定。

- 切片 5a 的浏览器复验由该切片负责人完成。e2e-alice 对真实 DEV-148 工作区请求候选接口，返回 HTTP 200 和一条可用的 Codex 候选。Chromium 在 1440 × 1000 和 390 × 844、浅色和深色下覆盖指南列表与详情、订阅窗口、API 设置，以及 Chat 选择器的超阈值原因和重置时间。390 px 同时验证了键盘打开选择器和 Antigravity 用量不受支持的说明。长内容与超阈值场景使用只读 GET 样本，合成账号触发原生目录刷新提示。设置未保存，浏览器已登出。
- 已核对 20 张 PNG 的尺寸和文件完整性。截图索引在工作区附件 `.foundry/attachments/dev375-s5a/README.md`。确认 DEV-148 无活跃回合后，已停止本次启动的隔离 Worker。

## 2026-12-08 · 切片 5a 复审修正

- 指南列表先显示摘要，再显示左对齐的任务类型要点。供应商的模型 ID 使用带边框的输入框。设备与账号缺失时显示本地化说明，并在可用时提供重试。
- 合并工作树通过 Web 类型检查、15 项 UI 审计和 39 项供应商与指南测试（`/tmp/remote-check-20261208T131126-1567754.log`）。dev Web `5de5a000393782bf` 于 UTC 05:13 发布，已从公网核对 build ID、入口资源和 API 健康。

- 切片负责人已用 e2e-alice 在公网 build 上复验。12 张替换截图覆盖 1440 × 1000 和 390 × 844、浅色与深色，确认摘要顺序与对齐、并排的模型 ID 输入框，以及本地化的缺失设备和账号原因与重试入口。样本通过只读请求提供，未保存设置。已核对截图尺寸与完整性，索引在工作区附件 `.foundry/attachments/dev375-s5a-review/README.md`。

## 2026-12-08 · 切片 5b 助理与技能切换

- 助理「模型」保留协调者、项目摘要、记忆与治理选项，新增本人共享的 500 字模型偏好。移除工作区派工覆盖及全局派工和模型组编辑，保留聊天与通道默认账号。旧入口转到模型供应商。旧写入返回 `legacy_model_selection_retired`，历史读取继续可用。
- 事项详情按帮手会话展示当前模型、账号、力度和可分页的更换记录。每条记录显示时间、变更前后及限长理由，可打开有权限的来源会话。
- 助理和 Foundry 原生技能先读目标工作区的选项、额度和短指南，再按任务派工。绑定失败后重新选型，有会话时在同一会话切换，并依据本人派出或跟进的会话提交观察。提示词版本 `2026-12-08.1`，Foundry 技能版本 51，编排技能版本 10。
- 基线 `682cca1e5638afde7317351256e186053bfffd8f`。CanWendeMac-mini 上 Web 类型检查、15 项 UI 审计、69 项定向 Web 测试及 Assistant 设置、退休写入、模型指南、原生提示词和内置技能定向 Go 检查通过。切片合并发布和实机证据另记。

## 2026-12-08 · 切片 5b 与 DEV-376 联合发布

- dev Server `8489b14a9d93` 于 UTC 05:46:01 接管，Web `f2840dc567fcea84`，Worker `0.5.7-dev.662.gaca056a0.local.1796708211`。sg-chaos 已通过 `update_worker` 更新，并核对新执行宿主 PID `1701897`。当时 CanWendeMac-mini 仅剩 1.4 GiB，先延后了该设备的安装。
- 最终 5b 补丁的 SHA-256 为 `18694201bf82bf22e6a8bd9cb08cde3fc2aadee92bdca6e327cd002cd7e0e4e6`。合并后将模型历史放在新版事项侧栏的会话区，登记联合技能摘要与助理提示摘要。共享模型偏好的助理提案采用服务端记录的原值，避免覆盖本人之后保存的设置。
- 联合版通过 Web 类型检查、15 项 UI 审计、七个 Web 定向测试文件、合约、HTTP/MCP、提示及内置技能检查和 16 项 Worker 测试。完整 Chromium 通过十个检查点。模型切换专项验证了旧链接跳转、偏好保存、限额编辑、指南冲突及历史分页。浏览器原生目录测试的额外 mock 修正随工作树保留。
- Server 接管后连续检查日志至 UTC 05:49:10，三条抽查会话仍在运行，未见崩溃、迁移失败或 SQLite 锁错误。DEV-376 的真实助理回合及细节见[交付记录](DEV-376-item-deliverables.md)。

- 同日 UTC 05:55:46，CanWendeMac-mini 完成 `update_worker` 更新（`wupd_4616a42f-31ef-4f66-9e00-f2a95e82fcee`）。设备重新在线，运行中的执行宿主 PID `7859` 加载 `0.5.7-dev.662.gaca056a0.local.1796708211`。旧宿主 PID `64194` 仍处于排空状态。更新后实测磁盘可用 20.2 GiB。共享 Go 缓存已占到 18.7 GiB，自动限额或修剪已记入[开发工具路线图](../roadmap.md#开发工具)。
- e2e-alice 的两种原生协调器均通过 DEV-148 实机验证。两者先读取 `model_options`，遇到 `limen_default` / `claude-haiku-5-5` 的 `monthly_budget` 限制后各自选择 `antigravity_local` / `claude-sonnet-5-5`，均在一行说明模型、账号、默认力度和理由。两位帮手均返回了指定标记。
  - Claude 协调器 `sess_1796708945926129718`，帮手 `sess_1796709010031714773`，指南观察 `mobs_a1bd7ed7-fc94-4e9b-8bfa-c1b0b240ca45`。
  - Antigravity 协调器 `sess_1796709124257408925`，帮手 `sess_1796709225859703187`，指南观察 `mobs_9502c056-1e74-4ee0-81f1-d723d9c3b360`。
- 帮手完成后，同一协调器依据会话和输入证据追加观察。初次按请求名称写观察时被拒绝，因为原生计量记录使用 `claude-sonnet-5-5-high`。Claude 协调器凭该证据和 `expectedRevision` 补齐别名，两位协调器随后均保存成功。临时限额与权限已恢复，DEV-148 无未结会话，临时 Worker 已停止。证据在 `/tmp/dev375-s5b-live-evidence.jsonl`。
- 模型设置与事项历史分别使用 1440 px 和 390 px 的明暗主题复验，共八张截图，位于 `.foundry/attachments/dev375-s5b/`。长偏好和切换历史使用仅浏览器可见的只读样例。

## 2026-12-08 · 模型限额与界面复审修复

- 模型级并发、QPM、TPM 和月预算会合并同一模型在供应商目录、同账号计量和同供应商同运行时指南中的别名。若同一限额配置在多个别名上，取其中最小的正值。测试覆盖短名与完整名双向命中、其他模型隔离。
- 助理「模型」页整理了协调器设置与偏好编辑区。事项侧栏明确显示当前模型、账号和力度，切换记录可展开查看完整理由并分页。合并时保留了 DEV-376 的「现在」和会话分区，补测偏好输入边界及切换理由的展开收起。
- 合并树在 byte-dev 通过定向 Go 检查、Web 类型检查、15 项 UI 审计和隔离 Chromium 模型切换场景。合约生成核对和改动文件格式检查通过。预构建文件与现有版本的源码清单逐项核对后发布。
- dev Server `0e44be3b1af6` 于 UTC 06:13:42 接管，公网 Web `986e7289ced8ad27`。Worker 仍为 `0.5.7-dev.662.gaca056a0.local.1796708211`。本轮随后在 DEV-373 联合版本复验。
- 接管后日志检查持续到 UTC 06:15:52，未见崩溃、致命错误、SQLite 锁或迁移异常。接管前抽查的六条运行中会话在接管后均继续运行，复查时五条仍在运行，一条已完成。
- Server `222ab73a2ffb` 的 DEV-148 实测中，按 `haiku` 配限额后以 `claude-haiku-5-5` 启动，以及反向配置和启动，均返回 HTTP 402、模型级 `monthly_budget`、限额 1 美元微单位、已用 6806 美元微单位。`opus` 仍可用，临时限额已恢复。随 DEV-373 修复发布的 Web `3d4ae2aac5243238` 移除了仅有模型历史时的空「现在」标题，已有待处理内容仍可见。
- Web `87fcf29f14143cc5` 保留当前模型名的宽度，让长账号名使用剩余空间。校验预构建文件和 Web 源码清单后发布，公网入口返回更新后的资源。最终事项历史在 1440 px 和 390 px 的明暗主题均显示完整的 `gpt-5.4`，截断的长账号名可通过提示查看全称，空「现在」标题不再出现。模型设置在 Web `986e7289ced8ad27` 的四张截图显示 `Limen · default`，偏好输入框有清晰边界且无重叠。八张截图位于 `.foundry/attachments/dev375-review-fixes/`。复验后已关闭浏览器和临时 Worker。

## 任务标签简化（2026-12-08）

- `taskType` 由派工方自由命名。创建会话、事项派工、观察与指南笔记统一去除首尾空白、转为小写，将连续空白改为连字符，结果最多 40 个字。统计按每次尝试绑定的标签聚合，旧的无标签记录仍为未知。
- SQLite 启动迁移删除原词表，保留指南、笔记、观察和历史派工。MCP `model_guides list` 与 Web 筛选共用从任务笔记和观察派生的标签。指南的版本检查和证据权限仍适用。
- 定向 Go 检查覆盖迁移、归一化、事项派工重放、指南版本冲突和证据权限。Web 的 28 项定向测试、类型检查与 15 项 UI 审计通过。Worker TypeScript 构建、11 项 CLI 测试及内置技能校验通过。
- 验收时用一个新标签派工，完成后引用该会话的输入追加观察。检查 `list` 与 Web 任务筛选会显示规范化标签，指南统计能看到该次尝试。

## 切片 6 · 模型指南数据清理受证据权限限制

- 实读本人模型指南和任务词表。词表为空（版本 0）。以版本 0 提交八项任务类型，引用 DEV-381 排查与修复会话。服务端拒绝该引用：它由父编排会话派出，本执行会话无直接派工或持久事项跟进关系。当前会话没有直接子会话。未改用其他身份或扩大证据授权。
- 未写入词表、指南或观察。GPT-6.2 Sol 与 GPT-6.1 Sol 的旧摘要仍有“无会话证据”的过时标注，Haiku 仍显示被截断的旧分组摘要。当前 Opus 修订 3 的避用段只写了机械小改动，没有看到点名另一模型的条目。历史观察保留原样。
- 对 Assistant 和 Foundry 两个工作区 分页实读 `model_options`。两边均可见 GPT-6.2 Sol、Gemini 4 Neon 和 Limen Haiku/Opus。Sol、Haiku、Opus 返回原指南的单行摘要，Neon 无指南提示。新任务提示待具备相应证据关联的会话写入后复验。

## 2026-12-08 · 联合发布验收

- 核对集成树与运行中的 Server、Web、Worker 源码清单。全量检查发现两处 MCP 描述超过 Antigravity 限制。缩短 `list_sessions` 和 `update_list` 的定义，保留会话筛选、交付验证与审批约束。`update_list` 的 Antigravity 序列化大小为 2,766 字节。其余修正更新测试对普通提问回复、跨设备显式账号和收起的工具的预期，修正了 Go 1.24 测试兼容性及 Mac 假 runner 校验进程身份的测试环境。
- CanWendeMac-mini 构建并发布 Server `bad5ea80eb58`。UTC 11:21:56 开始服务，观测至 11:24:49。抽查接管前七条运行中会话，六条继续运行，一条完成。未见 panic、fatal、迁移失败、SQLite 锁或回退。Web `2479cf1da4d4b4a1`、Worker `.1796716085` 的运行源码清单匹配。
- 同一集成树的 Mac Go 全量通过 2,737 个测试，跳过 25 个，`go vet` 通过。Web 全量通过 1,456 个测试，跳过 4 个，类型检查、生产构建及 15 项 UI 审计通过。Protocol 通过 94 个测试。完整 Chromium 套件连续三次通过，Worker 重启套件三个场景通过。验收未放宽 Chromium 测试等待条件或增加重试。
- dev e2e-alice 的 Claude 助理读 `model_options` 后因 `monthly_budget` 放弃临时受限的 Haiku，实际派 Sonnet 完成只读标记任务。恢复限额后同一会话切至 Haiku，并复述上一轮的标记。事项显示模型、账号、切换时间和原因。另实测两项并行写入、单字批准转达、Antigravity 原会话收到问题答复、交付写入读回及已加载技能修订 54 / 12。截图和日志见 `.foundry/attachments/dev375-unified/`。
- Mac Worker 全套复跑为 1,603 个通过、91 个失败、54 个跳过。主要报错为 Mac 沙箱内无法读取运行时进程身份。清理假 runner 的操作提前登记后，涉及进程身份的三个定向文件 40 项全部通过。未修改的 `aca056a0` 在同一设备上仍能复现执行宿主清理、技能快照清理和会话沙箱夹具的五项失败。Mac Worker 全套仍有待处理项。

## 2026-12-08 · 自由标签与额度倒计时联合发布

- DEV-375 自由标签与 DEV-380b 倒计时发布到 Server `2e2dfc67acf7`（UTC 12:22:52）、Web `b754c971b7495535`、Worker `.1796731267`。集成树与发布制品的 3,210 个运行源码、Protocol 和契约清单项一致。CanWendeMac-mini 通过自更新加载执行宿主 PID 18131。DEV-148 的隔离安装通过新进程加载执行宿主 PID 2835717，三个 CLI 的 Foundry 技能投影均为 55。
- CanWendeMac-mini 的最终 Web 全量 1,463 通过、4 跳过，类型检查、生产构建及 15 项 UI 审计通过。完整 Chromium 套件连续三次通过，每次 10 个场景。跟进对话测试先等待确切线程与工作区的消息窗口响应，再判断定位文案。模型历史测试从侧栏详情进入执行方案后以历史区域定位。保留原有等待上限。
- e2e-alice 可读取派生标签字段、候选模型和真实指南详情。两种屏宽的截图与原始检查结果存于 `.foundry/attachments/dev375-unified/`。旧 Server 超过协议退出期限仍未结束，新进程可响应 HTTP，后台恢复仍在等待交接。新的合成标签派工已收到收件回执，端到端观察与统计仍待该回合完成。

## 2026-12-08 · 模型指南身份与统计修正、测试数据清理

问题：用请求别名（如 `haiku`）派发的会话，用量记录的是上报模型 ID（`claude-haiku-5-5`）。指南只按精确模型字符串匹配，所以观察写入被拒（"cited input's model does not resolve to this guide"），统计显示「No activity」。

修复：`ResolveModelGuide` 与指南统计都沿用准入身份已有的请求↔上报关联（同一 owner、runtime、profile），精确别名匹配优先。新增测试 `TestModelGuideResolveLinksRequestedAndReportedModel`、`TestModelGuideTaskStatsFollowsReportedModelIdentity`。身份修复随 dev Server `608554e71afd` 发布，统计修复随下一次 Server 发布。

测试数据清理：切片 4 会话的首轮线上检查把一条探针观察（`mobs_4bcf54e1…`，标签 `free-label-e2e-20261208`）和一行探针输入（`session_model_inputs`，会话 `sess_1796734742006881930`）写进了本人的指南存储。产品没有删除观察的路径，执行会话称本人授权直接改库，在一个事务里删除了这两行，备份在 `~/dev375-probe-backup-20261208/probe-rows.json`，探针会话已归档。随后按本人要求，在另一个事务里删除了该探针的用量与准入账本行（`usage_turns` 1、`usage_requests` 1、`model_admission_attempts` 1、`model_admission_meters` 2），备份在 `~/dev375-probe-backup-20261208/probe-ledger-rows.json`，删除后各表该会话行数均为 0。此后线上测试数据只写 e2e-alice。

## 2026-12-08 · 自由标签统计 e2e-alice 验收证据

环境：dev Server `87d296b28c97`，Web `fb6be67d56cafe96`，账号 e2e-alice，工作区 `dev367-timing-test`。

- 派发：会话 `sess_1796739225561271176`，自由标签 `Free Label Alice 20261208`，规范化为 `free-label-alice-20261208`，模型 `limen_default` / `haiku`，结果 `OK`。
- 观察：`mobs_af81c78b-e30a-4a37-a032-42c658068568`，写入 e2e-alice 自己的指南 `haiku`（测试指南，仅本账号可见）。
- 指南页筛选：1280px 与 390px 下，「任务类型」下拉列出 `free-label-alice-20261208`，选中后列表只剩 Claude Haiku（Limen）。
- 统计：1280px 与 390px 下，Claude Haiku 详情的「任务统计」列出 `free-label-alice-20261208 · Claude`（1 会话、1 次尝试、1 完成、0 失败），与派发一致。
- 截图：`/tmp/dev375-e2e-alice/guide-stats-1280.png`、`guide-stats-390.png`、`guides-filter-390.png`；1280px 筛选截图 `guides-1280-filter.png`。

限制：本次验收只覆盖上述两个宽度，浅色模式；未做深色模式截图。人在自己的指南存储中的探针数据已按上文清理。

## 2026-12-08 · 模型指南详情耗时复测（e2e-alice）

环境：dev Server `520324e3209b`（16:27:11Z 启动），Web `fb6be67d56cafe96`，账号 e2e-alice，指南 `haiku`（本账号测试指南）。

- 三次 `GET /api/model-guides/haiku`：第 1 次 686 ms，第 2 次 809 ms，第 3 次 944 ms，均为 200，响应 2047 字节。
- 第一次调用是本进程内的冷调用；未重启 Server，所以没有单独的「索引建成后、进程冷启动」样本。

限制：e2e-alice 的 `haiku` 只有 1 条测试观察，没有用量行，用量查询几乎不扫描。它不代表事故中的数据量（本人账号约 15 万条用量请求）。慢路径只能在本人账号上复测，而本次无法以本人身份登录。因此「详情 < 200 ms」目标在本人数据量上仍未验证。

本人数据量复核（2026-12-08，dev Server `520324e3209b`）：对 dev 库只读打开，按 `ModelUsage` 同一查询统计本人（155,879 条 usage_requests）30 天内 `haiku` 与 `claude-haiku-5-5` 的用量（命中 15,110 条）。查询计划走新索引 `idx_usage_requests_user_model_at`（MULTI-INDEX OR，两路 SEARCH）。首次 5.3 s（冷页缓存，sg-chaos 负载约 10），随后 150 ms、93 ms；修复前同一查询 20.5 s。冷读仍慢，热读达到 200 ms 目标。

## 2026-12-08 · 用量索引修复的本人账号耗时与统计源清理

- 耗时：本人通过自己的 MCP 会话读 `model_guides get haiku`，服务端记录约 1.3 s（宿主负载约 11），此前为 34–54 s。`idx_usage_requests_user_model_at` 生效。
- 统计源清理：本人指南「Claude Haiku」的统计仍列出 `free-label-e2e-20261208`（1 会话，1 完成）。统计除输入与尝试外还读 `agent_sessions` 载荷中的 `input.taskType`，以及 `agent_session_events` 中的 429 信号。按本人要求，在一个事务里处理探针相关行：
  - `usage_daily`（日汇总，桶 `2026-12-08 / chat_child / dev_cd7e… / ws_8d046… / claude / limen_default / claude-haiku-5-5`）减去探针那一轮的贡献：turn_count −1、completed_count −1、duration_ms −9649、model_ms −3240、ttft_ms −3386、input_tokens −41325、cache_read −14266、cache_write −27057、output_tokens −4、model_requests −1、cost_usd −0.00555626。
  - `agent_session_events` 删除 18 行、`agent_sessions` 删除会话 `sess_1796734742006881930` 的 1 行。
  - 备份：`~/dev375-probe-backup-20261208/probe-stats-sources.json`（含删除前会话行、事件行与桶的删除前值）。
- 复读：本人 `haiku` 统计查询结果为空（只读复算，同一别名映射）；数据库中不再有探针的输入行、尝试、用量行、观察。仍有一条会话 `sess_1796701626962064240`（切片 4 编排会话）的正文提到该标签，它不是统计来源。
