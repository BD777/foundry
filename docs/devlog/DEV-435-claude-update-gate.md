# DEV-435 换用新版 Claude Code 前，先确认 Limen 接受它

2026-12-21，Limen 对 Claude Code 2.1.352 返回 422（「版本未验证」）。Foundry 会自动更新 Claude Code，更新过的设备都用不了 Limen。当天 `sess_1797834697652789502` 写好了防复发的改动，但不在提交时段，一直留在 worktree 里。2026-12-29 整理本地改动时找到，本人同意合入。

## 现在的行为

- **自动更新**：装好新版后、启用之前，经设备上每个外部连接用新版发一次很短的请求（「Reply with the single word OK.」）。
  - 新版失败、现有版本能用：留在现有版本，同一版本 24 小时内不再试；官方发布更新的版本后立即再试。
  - 两个版本都失败（断网、额度用尽、网关故障）：与版本无关，照常更新。
  - 只有 SDK 更新、Claude Code 版本没变：不发请求。
- **手动更新**：「模型服务」页的「更新到稳定版」不做这项检查，可以强制更新。
- **「模型服务」页**：更新失败时显示原因。以前只写「更新未完成，可以重试」，原因早就传到网页，只是没显示。
- **检查连接**：Claude 有时把「API Error: 422 …」放在 `subtype: success` 的结果里返回，以前会被当成检查通过，现在算失败。
- `FOUNDRY_AGENT_AUTO_UPDATE=0`（关闭自动更新）在重装 Worker 服务后保留。

## 与原来那份改动的区别

- **去掉「连接检查结果随 Claude Code 版本失效」。** 外部连接要检查通过才能用，而且只在本人点「检查」时才检查。照原样合入，升级 Worker 后每台设备上的 Limen 会立刻变成「还没检查」，不能用，以后每次更新 Claude Code 都再来一次。
- 原来任何失败都算「版本不兼容」并停更 24 小时；现在先用现有版本对照。
- 原来 SDK 每次更新也发请求，SDK 几乎每天发版；现在只看 Claude Code 版本。

更新设计原本不允许更新时发真实请求，例外写在[更新设计](../research/agent-runtime-unification-and-updates.md)里。

## 测试

- `claude-update-compat-gate.test.mjs`：假的 npm、SDK 和网关跑完整更新流程——被拒时不启用、清掉新装的目录、换了 SDK 也不重试、下一个版本启用；网关对两个版本都失败时照常更新；手动安装不受限。
- `agent-runtime-update.test.mjs`（冷却）、`service-stack.test.mjs`（环境变量）。
- 整批检查在 byte-dev：prettier、类型检查、Web 测试、审计、契约通过。Worker 和 Server 各有一次高负载下的超时或重复派发（`codex-writer-cleanup.test.mjs`、`TestDeviceDeliversADueClaudeTimerOnceMarkedAsCatchUp`），单独重跑 3 轮和 4,800 次都通过；`service-listeners.test.mjs` 是已知的 WS-15。

## 真实验证（2026-12-29，sg-chaos，隔离目录，构建出的 Worker 代码）

用真实的 npm、Claude Code、SDK 走完整更新流程，只把「官方稳定版」改成 2.1.358：

- 经真实 Limen：2.1.358 用 6 秒得到答复，启用。
- 网关换成本机假的（对 2.1.358 回 422，对 2.1.352 正常）：2 秒内判定被拒，留在 2.1.352，新装的目录已删，状态里写着「Limen · default does not work with Claude Code 2.1.358, so the current version stays: API Error: 422 …」。

## 部署（2026-12-30）

- Web `f0b673c6a5116ffb`（原 `3a06b97ade821842`，备份 `releases/dev435/`）；Worker `0.5.7-dev.932.g111b2943.local.1798559212`（回滚 `release.json.pre-dev435`）；Server 没有改动。
- 6 台在线设备都已更新。CanWendeMac-mini、lg-gram 离线，已设定时，上线后更新。
- e2e-alice 在真实浏览器里看「模型服务」页：桌面浅色、手机深色，三倍长的原因折叠为三行，可展开。更新失败的数据是在浏览器里改出来的，不是真实设备的状态。

## 解除 12-21 的版本锁定

那次为应急，5 台设备的 Worker 用 `FOUNDRY_CLAUDE_BIN` 固定在 2.1.352，自动更新因此一直停着，SDK 也停在 0.3.353。说好这项改动发版后解除：

- 已解除：sg-chaos、byte-dev、cottoncpp（删 `foundry-worker.service.d/pin-claude-2.1.352.conf`）、macbook（删 `dev.foundry.dev.worker.plist` 里的变量）。
- CanWendeMac-mini 离线，上线后删 `dev.foundry.worker.plist` 里的变量，再更新 Worker。

## 局限

- Limen 真的拒绝某个版本的情况还没遇到，只用假网关验证过。
- 检查期间这台设备不能开始新的 Claude 会话，正常几秒，最坏每个连接两分钟。
