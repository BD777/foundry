# DEV-352 按 Device + Provider 独立配置 Agent Proxy 与统一 Steer 能力接口

## 背景与问题

1. **Agent 出站代理缺失**：`foundry-worker proxy`（`worker-proxy.json`）仅覆盖 Worker 自身与 Server 的传输、转发器及工具下载，不覆盖 Agent 进程。按本人要求，`foundry-worker proxy` 保持只管 Worker 自己，Agent 代理需要独立按 **Device + Provider** 粒度配置（支持 `http://`、`https://`、`socks5://`、`socks5h://`），可在 Model Providers 页面和 Foundry MCP 中配置。
2. **Antigravity 运行中消息投递缺失与能力接口粗粒度**：
   - `agy acp 1.5.23` 实测 `initialize` 与 JSON-RPC 探测表明，ACP v1 仅有 `session/prompt` 与 `session/cancel`（`session/steer` / `_session/steering` / `session/inject` / `session/queue` 均返回 `-32601 Method not found`）。
   - 遵循 **Native Agent First** 原则，Antigravity 不伪造无损 `At next step`（`boundary`），但应原生支持 **`Interrupt now`（`interrupt`）** + **`Next turn`（`turn_end`）**，并将结构化 `SteerCapabilities` 纳入三端统一 Runtime Interface，移除残留的 `Provider == "codex"` / `runtime === "claude"` / `SteerableRuntimeId` 硬编码。

## 实现摘要

### 1. 独立的按 Device + Provider Agent Proxy

- **契约与协议**：
  - `contracts/models/devices.yaml` 新增 `DeviceProviderProxy` 与 `DeviceProjection.providerProxies`（仅含脱敏 `scheme://host:port` 与可选 `noProxy`，不含凭据）；
  - `contracts/models/profiles.yaml` 在 `AgentProfileProjection` 新增 `proxy` 与 `proxyNoProxy`；
  - `packages/protocol/src/daemon-messages.ts` 新增 `set_provider_proxy` / `provider_proxy_set` 与对应负载类型，重新生成契约并构建 `@bd777/foundry-protocol`。
- **Worker 统一代理封装与全生命周期接入**：
  - 新增 `packages/worker/src/platform/provider-proxy.ts`：独立存储在设备 `~/.foundry/provider-proxies.json`（`0600`，按 `providerId` 索引，完全不碰 `worker-proxy.json`）；强制合并安全 `NO_PROXY`（始终包含 `localhost,127.0.0.1,::1` 保护本地 MCP/Connector 回环转发器）；对 `socks5://` / `socks5h://` 复用 `socks` 依赖按需启动本地 `127.0.0.1` HTTP CONNECT → SOCKS5 透明转发桥，确保 `agy`（gRPC/Go）、Claude（Node/undici）、Codex 与 `curl`/`npm` 在 `http(s)` 与 `socks5(h)` 下均可稳定工作；凭据通过 `registerKnownSecret()` 脱敏登记。
  - 全链路接入：`antigravity.ts`（`antigravityInvocationWithProxy` + 补齐 `ALL_PROXY`/`all_proxy`）、`antigravity-turn.ts`、`antigravity-inspection.ts`（catalog、官方 skills、健康检查、身份读取）、`session/preparation/index.ts`（Claude/Codex 会话）、`provider-check.ts`、`native-sign-in.ts`、`native-claude-quota.ts`、`codex-auth.ts`、`native-cli-install.ts`、`adapters.ts`、`models.ts`（`/models` 改走 `providerFetch`）。
  - `daemon/workspace-ops.ts` 声明 `provider_proxy_settings` 能力并上报脱敏 `providerProxies`；`daemon/handlers/device.ts` 处理 `set_provider_proxy` 并立即刷新上报。
- **Server REST API 与 Foundry MCP**：
  - 新增 `apps/server/internal/httpapi/device_provider_proxy.go` 与路由 `PUT /api/devices/{deviceId}/provider-proxies/{providerId}`（仅设备所有者可调用，凭据透传至设备不落库不打日志）。
  - `profiles.go` 将设备上报的 `providerProxies` 自动水合到设备与服务器两类 `AgentProfileProjection` 行。
  - `mcp_model_providers.go` / `mcp_tools.json` / Foundry 内置 Skill (`model-providers.md`)：`list_model_providers` 每个设备行新增 `proxy` / `proxyNoProxy`；`set_model_defaults` 扩展 `proxy`（`""` 清除）与 `proxyNoProxy`，支持对任意类型 Provider（`subscription` / `api` / `environment` / `discovered`）按设备配置出站代理。
- **Web UI**：
  - 新增 `apps/web/src/features/profiles/provider-proxy-dialog.tsx` 与双语 i18n 文案（`en` / `zh-CN`），在 Model Providers 页的 **Subscriptions**（`device-accounts.tsx`）、**API endpoints**（`connection-devices.tsx`）、**Launch environments**（`device-external-connections.tsx`）与 **Discovered**（`device-providers.tsx`）所有设备行均提供 **Proxy** 按钮与弹窗。

### 2. 统一 `SteerCapabilities` 接口与 Antigravity `Interrupt now`

- **Server**：`apps/server/internal/runtimes/registry.go` 将 `AllowSteer bool` 升级为 `SteerCapabilities`（`Modes`、`InterruptBehavior`、`BoundarySettle`）与 `SupportsDelivery()`；`chat_queue_steer.go` 移除 `session.Provider == "codex"`，按能力表执行 settle 与不支持模式降级。
- **Worker**：`packages/worker/src/session/runner/runtime-registry.ts` 纳入 `SteerCapabilities`；`antigravity-turn.ts` 实现热连接 `Interrupt now`（记录 `steeredIntoTurn` → 发 `session/cancel` → 在同一 `nativeId` 复用热 ACP 连接续发新 `session/prompt` 并发 `steerConsumed`，1.5s 超时兜底重连 `session/resume`），对 `boundary` 诚实拒绝。
- **Web**：`apps/web/src/components/agent-runtime/runtime-registry.ts`、`delivery-choices.ts`、`conversation-actions.ts`、`conversation.tsx`、`steer-status.tsx` 全面由 `SteerCapabilities` 驱动，移除 `runtime === "claude"` 与 `SteerableRuntimeId = "claude" | "codex"`；Antigravity 仅展示 `Interrupt now` + `Next turn`，普通回车默认 `turn_end`、`⌘/Ctrl+Enter` 触发 `interrupt`。

## 验证与部署证据

- **定向测试（全部通过）**：
  - Server：`go test ./internal/runtimes/...`（本地 PASS）；远端 `byte-dev` `go test ./internal/httpapi -run 'TestSetDeviceProviderProxy|TestChatQueue|TestEveryFoundryToolHasACategorySearchHint|TestWireDrift|TestModelProvider|TestMCPModelProvider'`（PASS）。
  - Worker（远端 `byte-dev`）：`provider-proxy.test.mjs`（3/3 PASS，含真实本地 SOCKS5→HTTP CONNECT 桥接、凭据脱敏与 `worker-proxy.json` 隔离）、`foundry-skill.test.mjs`（5/5 PASS）、`antigravity-turn.test.mjs`（1/1 PASS，含热连接 `Interrupt now` 与 `boundary` 诚实拒绝）。
  - Web：本地 `pnpm audit:ui` 15 项全通过（0 新增债务）；远端 `byte-dev` `tsc -p tsconfig.json` PASS、`test/chat-delivery-modes.test.mjs`（4/4 PASS，含 Antigravity 选项与快捷键验证）。
- **Dev 部署与全量 Worker 更新（2026-12-03 ～ 2026-12-04）**：
  - Server：`18462bfc6720`（PID `1291042`，回滚副本 `foundry-server.pre-dev352`）
  - Web：`66acd2b927f745c6`（`https://dev.foundryapp.app`，DEV-352c 移除行内重复 `Account & defaults`、统一展开面板为左右双栏 + `components/ui/` 组件体系：`Subheading` / `MutedText` / `FormField` / `InfoRow` / `MetaLine` / `selectTriggerVariants`、`ProviderProxyDialog` 改用 `FormLayout noValidate` + `type="text"`；Chromium 亮/暗 1280×900 与 390×844 复验通过，控件高度/字体/边框像素对齐、无横向溢出）
  - Worker：`0.5.7-dev.504.g38d28264.local.1796316801`（含 DEV-352d/352e/352f，回滚副本 `release.json.pre-dev352f`）：
    - DEV-352d：无桌面 Linux 补齐原生 `0600` 免口令默认 GNOME Keyring 自动初始化与非交互 D-Bus 解锁；
    - DEV-352e：macOS `ensureMacOSKeychainAccess` 为 `agy` 隔离 `HOME` 软链 `~/Library/Keychains` 与 `com.apple.security.plist`，根治 macOS 反复弹窗「找不到用于储存“antigravity”的钥匙串」；
    - DEV-352f：打通 Antigravity 在沙箱会话（Assistant Item 只读工作区、verifier、channel-lineage 等）中的运行能力——宿主机侧 `prepareAntigravitySandbox()` 预校验登录与解析 `provider-proxies.json` 代理并向沙箱仅只读开放 OS Keyring 路径（macOS `~/Library/Keychains` + `com.apple.security.plist` / Linux session D-Bus socket），将可写 per-session home 放入持久 `scratch/.antigravity-home`（跨回合保留 `session/resume` 状态），同时将 `runtime-registry.ts` 标记 `supportsSandbox: true`、移除 `host-child.ts` 仅限 Claude/Codex 的硬编码分支并补齐 `workspace.ts` 沙箱接入；远端 `byte-dev` Worker 定向测试 28/28 PASS（含 `antigravity-native.test.mjs` 新增沙箱准备与隔离环境单测、`antigravity-keyring.test.mjs`、`antigravity-turn.test.mjs`、`provider-proxy.test.mjs`、`personal-agent.test.mjs`）。
  - 已更新并确认在线（7/7 全部自有设备）：`macbook`、`CanWendeMac-mini`、`byte-dev`、`sg-chaos`、`byte-dev-sg`、`cottoncpp`、`limen-canada`。
  - 实机验证：
    - `byte-dev`（带 Basic Auth 代理）已 `healthy`，`cottoncpp` 自动解锁就绪；`macbook` 与 `CanWendeMac-mini` 本人确认不再弹出钥匙串提示；
    - 更新后，原先在 `CanWendeMac-mini` 上因 `"Antigravity subscription sessions require a device Chat workspace."` 失败的 Assistant Item 只读沙箱会话 `sess_1796315233601311509`（`pai_e30b40f150304b519cd0b8e3d3df91be`，`Antigravity Local` / `gemini-4-neon`）已自动恢复并正常启动 `agy acp`（`nativeSessionId: 7809d5b2-5762-45cf-af79-a2bba831929c`）、正常调用 MCP 工具并流式输出回答。
- **实机验证（`byte-dev` + `antigravity_local`）**：
  - 已为 `byte-dev` 的 `antigravity_local` 配置独立代理 `http://10.251.248.226:17890`（写入 `~/.foundry/provider-proxies.json`，`0600`，确认 `worker-proxy.json` 未改动）。
  - `list_model_providers` 立即在 `byte-dev` 的 `antigravity_local` 设备行返回 `"proxy": "http://10.251.248.226:17890"`。
  - 调用 `sign_in_subscription(action="install_cli", runtime="antigravity", deviceId="byte-dev")` 实测 `curl https://antigravity.google/cli/install.sh` 确实经 `http://10.251.248.226:17890` 发出并返回 `407 Proxy Authentication Required (Proxy-Authenticate: Basic realm="sing-box")`——验证代理生效，同时发现该代理需要 Basic Auth 账号密码（`http://user:password@10.251.248.226:17890`）。

## 人工验收步骤与预期结果

1. 打开 **Model Providers → Subscriptions → Antigravity Local → `byte-dev`**，点击 `Proxy · http://10.251.248.226:17890` 按钮，填入带 Basic Auth 凭据的地址 `http://<user>:<pass>@10.251.248.226:17890` 并保存；预期按钮显示脱敏后的 `Proxy · http://10.251.248.226:17890`（不回显密码），点击安装 CLI 与 Google 登录均可正常通过该代理完成，且不影响 `byte-dev` 的 `foundry-worker proxy` 与内网 API 端点。
2. 在 Antigravity 会话运行中打开输入框投递菜单：预期仅展示 **Interrupt now** 与 **Next turn**（不展示 `At next step`）；按 `⌘+Enter` 或选 **Interrupt now** 应立即中断当前生成并在同一会话上续接响应新指令。
3. 在新会话中让 Agent 调用 `set_model_defaults` 的 `proxy` / `proxyNoProxy` 参数，验证可通过 Foundry MCP 配置/清除任意设备的任意 Provider 代理。

## 遗留限制

- `byte-dev` 与 `cottoncpp` 现已自动就绪至可登录状态，待本人在订阅页点击 **Sign in** 完成 Google 授权与真实模型回合验收。
