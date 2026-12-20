# DEV-423 隐私模式 Chat：workspace 只读 + 手动 Done 后彻底删除

状态：已部署 dev（Server `03fadf44e9a1`、Web `53637142f37c831c`、Worker `.1797684405`）；PR [#412](https://github.com/BD777/foundry/pull/412) 待合入；待本人验收。

起因（2026-12-19，事项 `pai_337047add7f34dd382d0e9627fd5c69d`）：本人问 chat session 有没有 complete delete；若做隐私模式
chat，workspace 对它只读，手动「Done」后彻底删除。阶段一调研、阶段二实现，五项取舍由编排会话按推荐拍板。

## 现状（d1 调研结论）

- 删除只有软删：`POST /api/chat-layout/delete-group` → `softDeleteChat` 写 `chat_deletions` 标记；单个 chat 只能归档。
  硬删只存在于删 workspace（`deleteWorkspaceRows`）与移除设备（`PurgeRemovedDevice`）。
- 普通 chat 的原生 transcript 经软链落到共享 `~/.claude/projects`、`~/.codex/sessions`，会被原生会话同步扫描。
- 已有 `workspaceAccess:"read"` 沙箱（`read-only-workspace-session.ts`）：HOME / CLAUDE_CONFIG_DIR / CODEX_HOME / TMPDIR /
  Antigravity home 都在会话私有 scratch 下，三种 runtime 共用 OS 沙箱。缺口：MCP 写工具不过滤、connector 网关不复核、
  digest / 索引 / 助理 / 通知 / SSE / read_context 没有按会话排除。

## 方案与实现

- 契约：`AgentSession.private`；`ChatDoneResult {sessionId, devicePending}`、`SessionPurgeSummary {pending}`；
  daemon 消息 `session_purge` / `session_purge_result`。
- Server：
  - 只有登录的本人能建（`POST /api/agent-sessions` `private:true`），强制 `workspaceAccess=read`，设备须声明
    `private_sessions`；与 parent / Issue / fork / chatId / verifier / channel / tracked item 组合一律拒绝。
  - 可见性：`notPrivateAgentSessionSQL` / `privateAgentSessionVisibleSQL`（`sqlitestore/chat_deletions.go`）进列表 SQL；
    `httpapi/private_sessions.go` 让按 id 的路由、附件 / frames 读取只对创建者、会话自身 token、所在设备可见；
    实时事件只发本人的浏览器流（`sessions/private.go`）；digest、术语索引、助理收件箱 / 运行列表、Needs you / 飞书通知、
    跟踪 / 子会话报告、会话告警、自动命名一律不观察私密会话；拒绝归档、fork / handoff、事项跟踪。
  - 私密会话自己的 MCP 只剩只读工具（再减去 verifier 禁用项和事项工具），connector 写在网关拒绝。
  - `PurgeAgentSession`（`sqlitestore/session_purge.go`，通用能力）：一个事务删会话及子会话、`ownerSession` 级联表、
    chats / transcripts / 标题 / 队列 / layout 位置 / 术语索引 / 归档键，置空不级联表中的引用（usage 保留匿名成本）；
    写入 `chat_deletions` `id:` 标记防设备回传；`secure_delete` 只对该事务打开，提交后 `wal_checkpoint(TRUNCATE)`；
    清内存（图片缓存、事件回放环、subagent 缓存、私密注册表）。schema 守卫测试：新表出现会话 id 列未归类即失败。
  - `session_purges` 队列：`POST /api/chats/{id}/done`（本人专用，不进 MCP）先取消运行并等待 ≤15 s，再硬删并入队，
    向在线设备下发 `session_purge`（≤25 s）；设备离线或未确认则 `devicePending=true`，30 s / 2 min / 10 min 和每次重连
    重发，仅 `purged:true` 出队。`GET /api/workspaces/{id}/session-purges` 只给计数。
- Worker：
  - `private_sessions` 能力仅在只读沙箱就绪且非 Windows 时声明；私密会话固定走只读沙箱，本人文件 `readable`，从不降级。
  - 私密附件：上传时 Server 还不知道会话，Worker 在该会话每轮开始 / steer 时把共享 `.foundry/attachments` 下的文件移入
    私有目录并删共享副本；frames 写私有目录。
  - `session_purge` 处理：先停运行中的输入（≤20 s，否则 `purged:false` 待重试），再幂等删除私有目录、
    `.foundry/sessions/<sid>`、frames、session-scratch 与其 /tmp 目录、`.foundry-tools/.sessions/<sid>`、session-bin、
    定时器 / 会话工作 / chat-uploads / native-log-headers 条目；不跟随软链，错误不含路径。
- Web：新建 chat 的「Private / 隐私模式」开关（设备无能力时禁用并说明原因）、头部「Private chat」与列表锁标、
  头部「Done」与行菜单「Done and delete…」（替代 Archive）、确认对话框、删除后离开到新 chat 并清缓存与草稿、
  `devicePending` 提示、列表区「等待设备清理」一行。

## 前查结论

- Codex：私密会话的 `CODEX_HOME`、`sqlite_home`、`sessions` / `archived_sessions` 都在会话 scratch 内，不写 `~/.codex`；
  Claude `projects` 在 scratch；Antigravity home 为 `scratch/.antigravity-home`；原生会话扫描器只看 `~/.claude`、`~/.codex`
  等真实目录，看不到私密会话（Worker 单测断言）。
- macOS Seatbelt（Mac mini 实测）：`readable` 允许读 workspace / 家目录，拒绝写 workspace、家目录、`~/.claude`、`~/.codex`、
  `/tmp`，拒绝读 `~/.foundry` 与其他私密会话目录；`hidden` 默认拒读，仅放行系统根、runtime 与读写根。
- Server 日志：无打印 prompt / 标题 / 预览的日志行；wire 录制已去内容；purge 日志只含 id。

## 验证（2026-12-19，worktree `feat/private-chat`，基于 `b0a8203b`）

- 批量检查 `scripts/remote-check.sh <lease> --tree <wt>`（byte-dev）：16 项全过——prettier、gofmt、protocol、
  Web tsc + 89 个测试文件、Worker build + 204 个测试文件、Go（eventstream / gateway / httpapi / sessions / store /
  sqlitestore / workspacedigest / personalagent）、audit:ui / contract / openapi / modules、script tests。
- 新增 Go 测试：`TestPurgeAgentSessionCascade`（含幂等记录 `agent-sessions/create`、`chat-queue/enqueue:`、
  `track-chat:`）、`TestSessionPurgeSchemaGuard`、`TestSessionPurgeQueue`、`TestWriterRunsWithFastSecureDelete`、
  `TestPrivateChatIsItsPersonsAlone`、`TestPrivateChatStartsOnlyForAPersonOnAReadyDevice`、
  `TestPrivateChatDoneDeletesItAndQueuesTheDevice`、`TestPrivateSessionPurgeReachesTheDevice`、
  `TestAPrivateChatOnlyReadsThroughItsConnectors`。
- Worker：`private-session.test.mjs` 15/15；真实沙箱 `private-session-sandbox.test.mjs` 在 Linux bwrap（byte-dev）与
  macOS Seatbelt（Mac mini）都通过。
- Hermetic：`node scripts/ci-worker-restart.mjs`（byte-dev，bwrap）4/4，含新用例 `private-offline-purge`：写 workspace
  被拒（WRITE_DENIED）、私有目录外无 transcript；Worker 离线时 Done → `devicePending:true`、API 404、待清理 1；
  重启 Worker 后待清理归 0、私有目录删除，整个 stack（含 DB 与 WAL）不再含会话原文。
- `node scripts/e2e/web-e2e.mjs`（byte-dev，真实 Chromium）全套通过，含新用例 `private-chat`：开关 → 只读（WRITE_DENIED）
  → 锁标 / 「Read-only」权限标签 → Done 对话框 → 跳离、API 404、列表无、设备目录删除、无任何残留。
- 验证中发现并修复：① Web 创建带 `Idempotency-Key`，`evidence_requests` 记录的创建应答含 prompt，purge 未覆盖 →
  补删三类幂等记录；② 删除前多次更新留在页内空闲区的旧内容 → 写连接 `secure_delete=FAST`（不增 I/O），purge 事务仍为 ON；
  ③ 私密会话输入框仍显示红色「Full access」→ 改为「Read-only」只读标签。
- 截图：dev checkout `.foundry/attachments/dev423/private-chat.png`、`private-chat-done.png`。

## 部署与 dev 实测（2026-12-19）

- 已部署 dev（未提交，main 工作区含同一补丁）：Server `f004703c0936`（11:35:25Z 起，回滚件 `foundry-server.pre-DEV-423`）、
  Web `9754356a8e1b9634`（上一版在 `releases/DEV-423/previous-20261219T113609Z`）、Worker 包
  `0.5.7-dev.901.gb0a8203b.local.1797680020`（替换 `.896.g7ce4a0d6`，回滚件 `release.json.pre-DEV-423`）。迁移只加表
  `session_purges` 与索引。healthz 200；重启后错误日志只有既有的飞书 `99991672`（每次启动两条，上一份日志同样有）与设备重连。
- 合成助理轮（e2e-alice 默认助理收件 → `sess_1797680423029480874`）：`resolved` / `completed`，回复 `PONG`。
- 三种 runtime 真实沙箱冒烟（e2e-alice，DEV-148 合成设备 `dev_a870ddf7-…` 更新到上面的 Worker 包，设备声明
  `private_sessions`；合成工作区 `ws_68dbe9ca-…`；只在开始标记之后的文件里 grep 会话暗号，范围为 `~/.claude/projects`、
  `~/.codex`、`~/.gemini`、设备状态目录）：
  - Claude（`limen_default`）：`private=true access=read`，回复 WRITE_DENIED，文件未写入；私有目录外 0 处残留；
    Done 200 `devicePending:false`，GET 404，私有目录删除，Done 后 0 处残留。
  - Antigravity（`antigravity_local`）：同上，全部符合。
  - Codex（`codex_local`）：账号额度用尽（至 2027-01-09），模型轮失败，没测到写入被拒这一步；其余（私有目录、Done、404、
    目录删除、0 残留）符合。Codex 只读沙箱由 Worker 测试与前查（`CODEX_HOME` / `sqlite_home` 在 scratch）覆盖。

## 独立复核修复（2026-12-19 晚）

独立只读复核会话 `sess_1797680746670332986` 提出 4 项阻断与若干加固项，逐项核实后全部成立并修复：

- B1 私密会话下建子会话：store `validateParentSession` 与 `resolveNewSession` 拒绝私密父会话（对外答 parent not found，
  私密会话自身 token 答 403）；MCP `messageTarget` 父会话捷径补 `privateHiddenFrom`；`StartGroupName` 跳过私密会话。
- B2 私密会话入组：`SaveChatLayout` 拒绝把私密会话放进 / 换到分组（移出与原样保留旧位置仍可保存）；
  `DeleteChatGroup` 把私密成员留下并移出分组、不软删；归档分组跳过私密会话。Web 行菜单「移入分组」禁用并说明，拖拽不能落进分组。
- B3 未进入轮次的附件：purge 事务内从会话输入、消息、收件与 chat 队列收集位于共享 `.foundry/attachments` 的路径，
  相对路径存进 `session_purges.attachments_json` 并随 `session_purge` 下发；Worker 只删根目录内、不跟随软链的文件，
  拒绝绝对路径、`..`、反斜杠与目录。
- B4 补删挂起：Worker 一律声明新能力 `session_purge`（与沙箱就绪的 `private_sessions` 解耦）；Server 对 `purged:false`
  或超时按 30 s 起倍增、10 min 封顶持续重试，不再放弃；设备重新注册获得能力时立即对账。
- S1 Done 与队列竞态：先标记 purging（第二次 Done 409）、等进行中的队列发送 / 派发结束，再取消、硬删；purging 期间
  Send / 队列派发 / 队列改动 / 下发运行一律拒绝；队列条目在 purge 事务内删除（同时收集附件路径）。Worker 记住 12 h 内
  已 purge 的会话，拒绝迟到的 `run_session` / steer，并丢弃升级期间暂存的该会话运行。
- S2 助理 workspace 内不能建私密会话（Web 也隐藏开关）。S3 `session_work_changed` 与 chat 列表 `Removed` 只发给本人。
- S4 fail-closed：启动读私密会话表失败重试 3 次后拒绝启动；MCP 读会话失败按只读工具集处理。S5 附件 / 帧路径先规范化。
- S8 待清理计数只数本人的（`session_purges.created_by_user_id`），Viewer 也是 200。
- S9 Done 返回 404 按已删除处理；New chat 关掉隐私开关；设备离线禁用开关；不可用原因区分「Worker 需更新 /
  Windows 不支持 / 沙箱未就绪 / 设备离线」。S10 图片预览缓存按真实路径清理。
- 迁移：`session_purges` 增加 `created_by_user_id`、`attachments_json` 两列（additive）。

验证：

- `scripts/remote-check.sh`（byte-dev）16/16 PASS（第一轮 httpapi 有一项失败：新测试
  `TestSessionPurgeIsAskedAgainWithBackoffUntilPurged` 偶发把 hello 自带的对账当成过早重试，测试改为容忍这一次重复，
  `-count=15 -cpu 2,8,32` 共 45 次全过后重跑整批通过）。
- `ci-worker-restart` 4/4（含 `private-offline-purge`），`web-e2e` 全套通过（含 `private-chat`）。
- 部署 dev：Server `67a0ef4e3b45`（12:55:50Z 起，回滚件 `foundry-server.pre-DEV-423-review`）、Web `af8018c90bccf3e9`
  （上一版在 `releases/DEV-423-review/previous-20261219T125604Z`）、Worker `0.5.7-dev.901.gb0a8203b.local.1797684405`
  （回滚件 `release.json.pre-DEV-423-review`）；healthz 200，重启后错误日志只有既有飞书 `99991672`。
- e2e-alice 复测（DEV-148 合成设备更新到 `.1797684405`，声明 `private_sessions` 与 `session_purge`）：Claude（`limen_default`）
  与 Antigravity（`antigravity_local`）均 WRITE_DENIED、私有目录外 0 残留、Done 200 `devicePending:false`、GET 404、目录删除、
  Done 后 0 残留；Codex 账号额度用尽，Server 在创建时即答 429 `subscription_threshold`。合成助理轮回复 `PONG`。

## 实测跟进修复（2026-12-20）

- 隐私对话失败泄露进 `/pending` 与助理可见列表：`session_retries.go` 终态失败直接调 `pendingReactions.recordTurnFailure`
  绕过了 `sessions.Events`，`pendingKept`/`pendingChat` 与 `sqlitestore.ListVisiblePendingItems` 未排除 `session.Private`。
  改为三层防护：`pendingKept`/`pendingChat` 拒绝私密会话、`maintainPendingTurnFailures` 自动收敛历史私密失败项、
  `ListVisiblePendingItems` 加 `notPrivateAgentSessionSQL`。
- 打开隐私对话触发 `PUT /api/agent-sessions/<id>/chat-read-state` 404：Web `visibleWorkspaceChat` 与 `use-chat-list-items`
  排除私密会话，与服务端 `ownWorkspaceChat` 一致。
- 验证：`remote-check.sh --files`（10/10 PASS，含 `httpapi` 29 tests、`sqlitestore` 7 tests、Web `tsc` + 77 files + `audit:ui`）；
  已部署 dev（Server `03fadf44e9a1`、Web `53637142f37c831c`）并用 `e2e-alice` 实测确认零泄露、零 404。
- PR #412 CI 修复（`8a536835`）：① `docs/roadmap.md` Prettier 格式化（`lint`）；② `private-session.test.mjs` 环境变量断言正则
  加 `$` 锚点，避免在 GitHub Actions Ubuntu 误匹配 `HOMEBREW_CLEANUP_PERIODIC_FULL_DAYS`（`worker-1`）；③ `hermetic-stack.mjs`
  把 fake `claude` 从 `<root>/bin/claude` 移到 `<root>/cli/bin/claude`，避免 `executableReadRoots` 取 `bin` 父目录 `<root>`
  与 `FOUNDRY_STATE_ROOT`（`<root>/state`）重叠而被 bwrap 过滤（`e2e`）。三项仅涉测试/脚本/格式，未改运行时代码，不需重部署。

## 已知限制

- 无法控制：模型厂商 / 网关日志、SQLite 历史备份与快照、磁盘 / SSD 残留与文件系统日志、内存换页、Time Machine、
  会话期间经网络发出的内容。沙箱不拦网络。
- 成员视图的分组计数与归档计数仍把私密会话算进数字；chat layout 位置可能暴露私密会话 id（无内容）。
- 通用 `PurgeAgentSession` 用于普通会话时（本阶段未开放入口）不清理为它命名的命名会话与已生成的 digest 文本；
  私密会话从不进入这两处。
- 附件按会话输入里的路径匹配归属；经软链取到的路径不在匹配范围内。只上传、从未随消息发出的附件 Server 不知道归属，不会被清理。
- Worker 侧：purge 开始的瞬间正发往执行宿主、尚未出现在宿主快照里的运行仍可能漏网（毫秒级窗口）。
- `readable` 模式下家目录可读：会话能读到本机 CLI 凭证（如 `~/.config/gh`、`~/.aws`），沙箱只挡写入与 `~/.foundry` 等私有目录，
  不挡这些读取，也不挡网络。
- connector 写入判定依赖扩展路由的 `Access` 标签：扩展把写路由标成读，网关就按读放行。
- Codex 的 dev 真实模型冒烟因测试账号额度用尽未完成写入一步（见上）。
- macOS `readable` 模式下位于 `~/.foundry` 内的 workspace 无法读取（verifier 同样，既有问题，见 Roadmap）。

## 验收步骤

1. 在 Linux（bwrap）或 macOS 设备的 workspace 新建 chat，打开「隐私模式」，发一句让 agent 在 workspace 写文件的请求：
   预期写入被拒，头部显示「Private chat」，列表行带锁，行菜单只有「Done and delete…」。
2. 在其他会话用 `list_sessions` / `read_context` 查该会话：预期查不到（404）。
3. 点「Done」→ 确认：预期跳到新 chat，提示已删除；`GET /api/agent-sessions/<id>` 404；设备上
   `~/.foundry/.../read-only-sessions/<id>` 消失；`~/.claude/projects`、`~/.codex/sessions`、Antigravity brain 无该会话内容。
4. 设备离线时点「Done」：预期提示设备重连后清理，列表区出现「等待设备清理」；设备上线后该行消失、目录被删。
