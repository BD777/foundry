# DEV-358 会话观测的订阅用量（Limen 等非本机登录的 Claude 会话）

- 日期：2026-12-05
- 状态：已自验并部署 dev，已合入 `main`（PR #338，merge `35dd7724`）；待本人实机验收
- 影响范围：Contract、Worker（Claude runner）、Server（会话事件状态键与压缩）、Web（对话侧栏用量卡片）
- 实现会话：`sess_1796461922804558158`（Codex gpt-6.2-sol）；编排、部署、验证：`sess_1796456097953807462`

## 1. 问题

对话侧栏的「Usage · 账号额度」只对本机登录（`local_login`）的订阅显示（`chat-account-usage-model.ts`、`device_accounts.go` 的守卫）。`Limen · default` 这类连接器提供的启动环境完全没有用量。

原生读取走 SDK `usage_EXPERIMENTAL…` → claude.ai `/api/oauth/usage`，经 Limen 不可用：Limen 把网关 key 作为 `CLAUDE_CODE_OAUTH_TOKEN` 交给 Claude Code，scope 只有 `user:inference`，SDK 回 `rate_limits_available: false`；网关号池账号是 setup-token，服务端同样读不到。

但 Claude Code 在响应的 `anthropic-ratelimit-unified-*` 头变化时会发出官方 SDK 消息 `rate_limit_event`，Limen 原样转发这些头。sg-chaos 近 7 天的会话里有 479 条（allowed / allowed_warning / rejected），Foundry 只写进 `claude-sdk.messages.jsonl`，没有消费。

## 2. 方案（本人批准范围：只改 Foundry，不改 Limen 及其扩展）

- Contract：会话事件 metadata 新增 `accountUsage: ObservedAccountUsage`（`observedAt`、`status?`、`windows: NativeAccountUsage[]`）。
- Worker：`native-quota.ts` 的 `claudeRateLimitUsage()` 把 `rate_limit_info`（`unifiedWindows` + 顶层窗口回退）映射为已有窗口 id 与时长（不按名字猜时长）；used fraction 可超过 1，封顶 100%。`claude-messages.ts` 每次观测变化时发一条只有 metadata 的事件；不按 profile 类型分支，本机登录会话同样产出。其他 `rate_limit_info` 字段（overage 原因等）不转发。
- Server：状态键 `account:usage` 只保留最新；会话压缩时删除被取代的观测（与后台任务快照共用 `compactSessionSnapshots`）。
- Web：没有本机实时读取目标时，侧栏从当前会话已加载事件里取最新观测，复用同一张用量卡片；文案写明来自本会话最近一次模型响应，经网关时是当前会话所用账号、号池其他账号可能不同。重置时间已过的窗口显示「报告后已重置」，`rejected` 显示「已达额度上限」。

## 3. 验证

- Worker：`claude-account-usage.test.mjs`（映射、超额封顶、事件去重）通过；worker `tsc` 通过。
- Server：`go test -run 'Compact|SessionState' ./internal/sqlitestore/ ./internal/store/` 通过。
- Web：`chat-account-usage.test.mjs` 6/6；`audit-contract`、`audit-module-boundaries`、`generate-contracts --check`、Prettier 通过。实现会话另跑了 15 项 UI 审计，并用合成数据在 Chromium 1280 亮色 / 390 暗色中文截图（`.foundry/attachments/dev358/`）。
- 审阅时补一处：上游 used fraction 可超过 1（超额），原实现会丢弃该窗口，改为封顶 100%，测试改用 1.2 覆盖。

## 4. 部署（2026-12-05）

- 构建：`scripts/remote-build.sh`（CanWendeMac-mini，SHA256SUMS 校验通过），源为 `main` `2cf2ecc6` + 工作树（含已上线未提交的 DEV-356 Windows 补充，与线上 Worker `…1796456808` 一致，未回退他人改动）。
- `scripts/deploy-dev.sh --label dev358`：
  - Server `46be122f6328`（SIGHUP 交接 994ms，回滚副本 `foundry-server.pre-dev358`）；`--replaces` 前核对：清单中"缺失的线上源文件"全部是本补丁改动的文件。
  - Web `26359ea2d79c6f6b`（上一版 `da080ce0b3ffaefc` 保存在 `releases/dev358/previous-20261205T092939Z`）。
  - Worker `0.5.7-dev.529.g2cf2ecc6.local.1796462820`（回滚：`cp worker-packages/release.json.pre-dev358 worker-packages/release.json`）。7 台在线设备全部更新成功并在线：sg-chaos、byte-dev、CanWendeMac-mini、macbook、limen-canada、byte-dev-sg、cottoncpp。

## 5. 真实链路验证

- Worker → Server：在 sg-chaos 新开 `Limen · default` / haiku 会话 `sess_1796463057720290414`（只回 "OK"）。服务端库只读查询得到一条 `state_key = account:usage` 的事件：`{"status":"allowed","windows":[{"id":"seven_day","usedPercent":6,"windowMinutes":10080,"resetsAt":1797015600}]}`。该会话也没有多出可见的转录行。
- Web（真实 dev 部署 + 无头 Chromium，`e2e-alice`，密码只从文件读取，验后登出）：e2e-alice 没有 Limen 会话，所以只拦截 `GET /api/agent-session-threads/…` 的响应，把上面这条真实观测注入一个既有会话，并在输入框把 Agent 切到该账号的 `Limen · default`（只改浏览器状态，不写库）。侧栏显示「Usage · 账号额度 · 7 天窗口 · 已用 6% · 12月11日 重置」，下面是两行说明文案。1280 与 390 宽度都没有横向溢出，也没有页面错误。截图在 `.foundry/attachments/dev358/dev-live-1280.png`、`dev-live-390.png`。实现会话另有合成数据的多窗口 / 已超额 / 已过重置时间 / 暗色截图。

## 5b. DEV-358b 说明文字收进提示（2026-12-05）

- 本人反馈：卡片下的两行说明字太多、不雅，改成感叹号，悬停时在弹层里显示。
- 实现：`HelpHint` 加 `icon="notice"`（`CircleAlert`），用法和交互不变（悬停、键盘聚焦、点按都能打开）；观测卡片的说明从正文移到标题行右侧的提示里，`AccountUsageSection` 删去 `note`。新增文案 `quota.observationHint`（「用量来源说明」）。
- 检查：`chat-account-usage.test.mjs` 6/6（改为断言正文不含说明、点提示后出现）、web `tsc`、Prettier、15 项 UI 审计通过。
- 部署：Web `ce729e13a1ab70ea`（上一版 `26359ea2d79c6f6b` 在 `releases/dev358b/previous-20261205T101118Z`）。Chromium（`e2e-alice`，同上的只读注入）：1280 与 390 宽度下，正文不再出现说明文字，悬停感叹号后弹层显示完整说明；没有横向溢出和页面错误。截图 `dev-live-hint-1280.png`、`dev-live-hint-390.png`。

## 5c. Fable 周额度加标签（2026-12-12）

- 本人反馈：卡片里两行都叫「7 天窗口」，分不清（截图 `.foundry/attachments/20261212/att_dninb9a1p7ck_0_image.png`）。
- 原因：第二行是 `seven_day_overage_included`（网关账本里的 `7d_oi`），Worker 没给它 label。Claude Code 2.1.332 自己的映射是 `seven_day: "weekly limit"`、`seven_day_overage_included: "Fable limit"`、`overage: "usage credit limit"`（从 CLI 二进制读出）；SDK 类型里 `model_scoped` 的说明也以 'Fable' 为例。
- 修复：`native-quota.ts` 给该窗口加 `label: "Fable"`、`scope: "model"`，卡片显示「Fable · 7 天窗口」；Web `account-usage-windows.tsx` 把 `overage` 与 `extra_usage` 一样显示为「额外用量」。
- 检查（CanWendeMac-mini，干净 worktree）：worker `claude-account-usage.test.mjs` 2/2；web `account-usage-windows.test.mjs` + `chat-account-usage.test.mjs` 11/11（新增标签用例）；Prettier 通过。
- 部署：Web `63c4baf8b1464183`（上一版 `806649bbbea9e406` 在 `releases/dev-fable-quota-label/`）；Worker `0.5.7-dev.811.gdff78a08.local.1797068417`（回滚 `release.json.pre-dev-fable-quota-label`），7 台在线设备更新成功。旧会话里已存的观测不带标签，下一次模型响应后刷新。
- 验收：打开一个 Limen 会话发一句话，对话详情的 Usage 卡片应显示「7 天窗口」和「Fable · 7 天窗口」两行。

## 6. 已知边界

- 只有会话里发生过模型请求、并且上游带了限额头时才有数据；空闲时不会主动查询（按本人要求不改 Limen，也不加轮询）。
- 目前 Limen 账号的上游响应只带 7 天窗口：5 小时窗口没有观测到。Fable 周额度（`7d_oi`）在 12 月起已随 `rate_limit_event` 出现，见 5c。
- 卡片跟随输入框当前选择的 Agent（与原有的本机实时用量一致）：选择本机登录的订阅时显示实时读取，否则显示本会话的观测。
- 观测的是会话当前绑定的那个账号；文案已写明网关号池里其他账号可能不同。

## 7. 验收步骤（本人）

1. 在任意设备用 `Limen · default` 开一个对话并发一句话。
2. 打开右上角「显示对话详情」。预期：「Usage · 账号额度」显示 7 天窗口的已用百分比和重置时间；标题行右侧有感叹号，悬停时显示数据来自本会话最近一次模型响应、经网关时是当前账号。
3. 把输入框的 Agent 切到本机登录的 Claude/Codex 订阅。预期：回到原有的实时读取，不显示「本会话最近一次报告」的文案。

## 8. 提交

- 2026-12-05 22:10 UTC+8：DEV-358（含 DEV-358b）单独拆成 PR #338，14/14 CI 通过，合入 `main`（merge `35dd7724`）。共享工作树里其余已验证、已部署的未提交改动（DEV-356 Windows 补充、DEV-356/357 devlog）走 PR #339，14/14 通过，合入（merge `9cf81b46`）。随后本地 `main` 对齐 `origin/main`，工作树干净。
