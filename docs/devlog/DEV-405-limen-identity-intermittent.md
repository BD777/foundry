# DEV-405 byte-dev 上 Limen 身份确认间歇失败：Limen 适配器泄漏 CLOSE-WAIT 连接占满 64 上限；helper 的错误码进到提示里

2026-12-09。本人（sess_1796492438672280674，06:49Z）：byte-dev 提示「Unavailable on this device: Limen · default could not confirm its identity (the helper exited with code 1) after 3 attempts. (last confirmed 6685s ago)」；06:54Z：「byte-dev恢复了，可能是网络问题」。

状态：根因在 Limen 适配器（见下）。byte-dev 已于 07:03Z 平滑轮换适配器 worker 恢复；Limen 侧修复见 Limen #416 / PR #417（draft，待本人同意后合并与发布）。Worker 提示补丁（helper 错误码）已交部署指挥会话 sess_1796699376756858932（随 Worker 713 树），待发布。遗留：MOD-3（显示）、DEVTOOL-11（runner 不再借用 Limen 适配器出网）。

## 时间线（UTC）

- 04:06Z：sess_1796719805819730050（Limen · default）连接准备 `client_connection_failed`；04:39–04:42Z 多次 “Model request retry”。
- 04:57:34Z：最后一次通过的身份探测（`~/.foundry/extension-model-providers.json` 的 `lastConfirmedAt`）。此后 Worker 每轮探测 3 次都失败，provider 标为不可用。
- 06:51–06:52Z：在 byte-dev 手动跑 `bun ~/.local/share/limen/host-connection-v1/connection.js default ~/.config/limen/client --describe`：13 次里约 11 次在 ~80 ms 内失败，退出码 1，stderr `code: "client_connection_failed"`（"Could not verify the pinned gateway connection."）；成功的一次约 1.3 s。
- 约 06:52:30Z 起暂时通过；06:53:14Z Worker 自己的探测通过（`problem` 清空），本人 06:54Z 以为已恢复。06:53–06:56Z 的手动探测全部通过。
- 06:59:52Z 起又全部失败（8/8）。fetch 钩子显示底层错误是连上 127.0.0.1:12263 后 1 ms 内 `ECONNRESET`；`curl -x http://127.0.0.1:12263 https://api.anthropic.com/` 在 CONNECT 时 “Connection reset by peer”。
- 07:02Z：适配器 worker（pid 422929，11-17 起运行）在 :12263 上有 **62 个 inbound CLOSE-WAIT** 连接、1 个 ESTAB，真正活着的客户端只有 2 个。

## 失败在哪一跳

```text
helper --describe ── fetch(api.anthropic.com/limen/client/check, proxy: http://127.0.0.1:12263)
   → Limen 本机适配器（`limen serve` / `limen worker`，pid 422929，已运行 21 天）
   → egress 10.251.248.226:17890 → Limen gateway
```

- helper 的预检不读 `HTTP(S)_PROXY` / `NO_PROXY`：`proxy` 显式指定为本机 Limen 适配器 :12263（profile 的 `runtime.json`）。空环境、Worker 出网变量（`worker-proxy.json`）、再加 DEV-403 的 `NO_PROXY=localhost,127.0.0.1,::1`，三种环境的失败完全一样。
- (a) 不是今天的 Worker 改动：DEV-400（运行时清理）不碰 bun、helper 或 Limen 客户端目录；DEV-403 只改 `NO_PROXY`，这条路径不读它。失败始于 04:57Z，在 712（~00:00Z）和 713（~06:00Z）之间；06:52Z 恢复时 Worker 没有任何变化。
- 根因（Limen，`~/workspace/limen` `src/client/bridge.ts`）：适配器用 `createServer({ allowHalfOpen: true })` 接收连接，再交给 proxy-chain 的 HTTP server，并设了 `accept.maxConnections = 64`。客户端发 FIN 后，有一类连接适配器从不关闭自己这一侧，停在 CLOSE-WAIT 并继续占用名额；累计到 64 后，每个新连接都被立即重置（不进隧道，所以 `tunnels/events-*.jsonl` 没有记录）。有几个名额释放时请求又能通过，于是表现为间歇：04:57–06:52 失败，短暂恢复，06:59 起再失败。DEV-403 测得的「共享代理在并发下重置连接」就是同一个上限；byte-dev 的 remote-check runner 也把 :12263 当中继用，进一步消耗名额。哪条路径留下半开连接（被拒或失败的 CONNECT、空闲 keep-alive 等）还没确定，需在 Limen 仓库里复现。
- (b) 不是出网代理：同时段经同一上游 `curl -x 10.251.248.226:17890 https://api.anthropic.com/` 10/10（0.29–0.35 s）。
- (c) 不是凭据过期：名额释放时同一份保存的 key 即可通过。同期 `client_error ECONNRESET` 的隧道记录是另一回事：隧道空闲约 300 s（`last_rx_age_ms` ≈ 297 000）后被客户端关闭。
- daemon 日志里另有一条「Limen could not read its status: limen did not answer in 30s」（无时间戳）。
- 没有硬重启 Limen 适配器或 Worker，没有碰凭据。

## 恢复（07:03Z，请求方决定）

- 向 supervisor（pid 422895）发 SIGUSR2：Limen 的原地升级路径从同一个已安装文件（0.1.0，inode 不变）起新 worker 2317250（generation 2），旧 worker 422929 停止接收并排空（`open: 63`）。正在运行的 run 的隧道留在旧 worker 上，直到自然结束。
- 验证：`--describe` 20/20（07:04:08–07:04:35Z，每次约 1.32 s）；经 :12263 的 curl CONNECT 5/5（api.anthropic.com 404，1.3 s）；新 worker 0 个 CLOSE-WAIT；旧 worker 只剩 62 个 CLOSE-WAIT，它们不会自己关闭，旧 worker 要到 Limen 的排空上限才退出，这本身也说明了泄漏。

## Foundry 这边的问题

helper 的错误没被捕获时，Bun 会打印一段错误转储：错误码在 `code: "…"` 一行，最后一行是 `Bun v1.4.2 (Linux x64)`。`helperErrorCode` 只读最后一行，所以 Worker 只能说「the helper exited with code 1」，丢掉了真正的原因 `client_connection_failed`。

## 修复（packages/worker）

- `harness/external-connection.ts` `helperErrorCode`：仍先认最后一行的 `(code)` 写法；没有时读运行时转储里第一个 `code: "…"` / `code: '…'` 行（Bun / Node）。只接受至少两个词的小写 snake_case，不会取到 `ECONNRESET` 这类 Node 错误码、路径或其他文本；stderr 的其他内容仍不外传。
- 测试：`external-connection.test.mjs` 覆盖真实 Bun 1.4 转储、Node 转储，并确认拒绝 `ECONNRESET` 和路径；`connector-declarative.test.mjs` 新增一个打印 Bun 转储并以 1 退出的 helper，期望 provider 的问题写成「could not confirm its identity (client_connection_failed) after 3 attempts.」。

## 检查

- CanWendeMac-mini，`scripts/remote-check.sh --worker test external-connection.test.mjs connector-declarative.test.mjs connector-extensions.test.mjs`（先构建 protocol 与 Worker，`tsc` 通过）：external-connection 23/23，connector-declarative + connector-extensions 26/26，PASS（2026-12-09 06:57Z，base `3517e9cf`）。

## 遗留

- Limen 适配器（Limen #416，PR #417，draft）：客户端 FIN 后，连接若处在请求之间就立即关闭，否则静默 60 s 后关闭（任一方向有字节就重新计时）；连接数到上限时写 stderr（每分钟至多一次）。复现测试 `tests/client-half-open.test.ts`：修复前 6 过 2 败（另一端永不结束的隧道一直不关；上限不报），修复后 8/8；相关客户端测试 74 过 0 败（macOS arm64，Bun 1.4.2）。Linux 由 PR 转为 ready 后的 CI（`make test-linux`）验证。合并与给设备发布新 Limen 前先告知本人。
- DEVTOOL-12：byte-dev 的 remote-check / remote-build 会探测并借用 :12263 作 Go / npm / GitHub 中继，与 Limen 会话抢同一组连接名额，改用设备出网代理。
- Roadmap MOD-3：

- Worker 在探测失败时把「(last confirmed 6685s ago)」写死进问题文本：显示的是原始秒数，本人看着的时候也不会变。Web 应该从 `lastConfirmedAt` 显示实时的紧凑相对时间；短时故障后又恢复的探测，不应只显示「不可用」而不提示失败是间歇的。

## 验收

1. 发布后，byte-dev 的 Worker 版本包含本补丁。
2. 让一次 `--describe` 失败（例如在安全窗口短暂停掉 Limen 适配器，或等下一次真实故障）：provider 提示为「Limen · default could not confirm its identity (client_connection_failed) after 3 attempts.」。
3. 适配器正常时，provider 没有问题提示，`lastConfirmedAt` 持续更新。
