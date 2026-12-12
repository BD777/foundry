# DEV-416 Antigravity 逐模型 Effort 目录读取与跨模不兼容档位兜底

本人 2026-12-10 反馈：在 Chat 选择器切换到 `Antigravity · Gemini 4 Carbon` 时，弹出的设置面板只有 `Model` 与 `Reset to connection defaults`，没有 `Effort` 选项（「为什么 carbon 没有 effort？」）。

## 问题与调查

在本机对官方 `agy 1.5.28`（`agy models` 与空闲 `agy acp`）实测并对照 Worker / Web 代码后定位根因：

1. **`agy acp` 的 `thought_level` 是「当前选中模型」的状态属性**：
   - `Gemini 4 Carbon`（`gemini-4-carbon`）原生支持 `low` / `medium` / `high` 三档 `thought_level`（默认 `high`）；`Gemini 4 Neon` / `Hydrogen` 支持 `low` / `medium` / `high` / `xhigh`（默认 `high`）；`Claude Opus 5.5` / `Sonnet 5.5` 支持 `low` / `medium` / `high`（默认 `medium`）；仅 `Orchestrator (*)` 系列无 `thought_level` 选项。
   - `session/new` 新建会话时默认落到 `currentValue = "gemini-4-neon"`，初始返回的 `configOptions` 中仅包含 `gemini-4-neon` 的 `thought_level`；其余模型需在同一空闲 ACP 会话中执行 `session/set_config_option`（切 `model`）才会返回各自对应的 `thought_level`。
2. **`readAntigravityCatalog` 只将 `reasoningEfforts` 挂给默认模型**：
   - `packages/worker/src/harness/native/antigravity-inspection.ts`（DEV-328 未登录环境下编写）仅调一次 `session/new`，且只对 `row.id === current` 写入 `reasoningEfforts`，导致除默认模型 `gemini-4-neon` 外，`gemini-4-carbon`、`gemini-4-hydrogen`、`claude-opus-5-5`、`claude-sonnet-5-5` 全部缺失 `reasoningEfforts`；同时未填 `isDefault` 与 `defaultReasoningEffort`。
   - Web 侧 `antigravityEffortOptions` 读到空数组后，`AgentSettingsPanels` 直接隐藏了 `Effort` 行。
3. **跨模切换不兼容档位未清理**：
   - 若先在 `Gemini 4 Neon` 选了 `xhigh`（`Extra`），再切到 `Gemini 4 Carbon`（最高 `high`）或 `Orchestrator`（无 `thought_level`），旧档位仍保留在草稿或档案默认项里，发消息时 `antigravity-turn.ts` 会对无 `thought_level` 的模型抛 `Antigravity did not advertise a thought_level option.`，或向 Carbon 传入不支持的 `xhigh`。

## 方案与实现

1. **Worker 目录逐模型读取与回合兜底**：
   - `packages/worker/src/harness/native/antigravity-inspection.ts`：`readAntigravityCatalog` 在同一空闲 ACP 会话内对非默认模型依次调用 `session/set_config_option` 读取各自 `thought_level`，为每个模型填入真实的 `reasoningEfforts` 与 `defaultReasoningEffort`（取 `thought_level.currentValue`），并将 `session/new` 默认模型标记 `isDefault: true`（无 `thought_level` 的 `Orchestrator` 保持不填）。
   - `packages/worker/src/session/runner/antigravity-turn.ts`：设置 `thought_level` 时，若目标模型未声明 `thought_level`（如 `Orchestrator`）或声明的可选值不包含残存档位（如档案默认 `xhigh` 跑在 `Carbon` 上），安全跳过并沿用该模型原生默认档位，不再抛错中断回合。
2. **Web 跨模型切换自动清理不兼容档位**：
   - `apps/web/src/lib/agent-effort.ts` 新增 `supportedAntigravityEffort(model, effort)`。
   - `apps/web/src/features/chat/session/use-chat-runtime.ts`、`apps/web/src/features/profiles/device-account-defaults.tsx`、`apps/web/src/components/workspace/agent-default-fields.tsx`：在目录已加载时切换 Antigravity 模型，若原选档位不在新模型 `reasoningEfforts` 中，自动清空回退到新模型默认档位（兼容档位如 `medium` 则保留）。

## 检查、部署与验证

- **自动化测试与检查**：
  - Worker：`packages/worker/test/antigravity-native.test.mjs`（覆盖 `Neon` / `Carbon` / `Orchestrator` 逐模型 `reasoningEfforts`、`defaultReasoningEffort` 与 `isDefault`）、`packages/worker/test/antigravity-turn.test.mjs`（覆盖无 `thought_level` 模型携带档案默认 `antigravityEffort` 时不崩溃），`byte-dev` 上 Worker `tsc` 与测试 6/6 全绿。
  - Web：`apps/web/test/codex-effort-menu.test.mjs` 新增 Antigravity 多模型档位与切模过滤单测，`byte-dev` `pnpm typecheck`、本机单测与 16/16 UI 审计全绿。
- **dev 部署与全设备 Worker 更新**（与 DEV-415 审查补丁合并构建发布，`--label dev416`）：
  - Server：`677c77661c9c`（SIGHUP 502ms 无缝接管，`startedAt: 2026-12-10T10:10:47Z`，回滚副本 `foundry-server.pre-dev416`）。
  - Web：`d535fb21cdcf019b`（`https://dev.foundryapp.app`，回滚目录 `releases/dev416/previous-20261210T101052Z`）。
  - Worker：`0.5.7-dev.811.gdff78a08.local.1796897308`（回滚副本 `release.json.pre-dev416`）；`sg-chaos`（已核实新执行宿主 `9e6e84006338` 加载上线，旧宿主平滑排空当前回合）、`CanWendeMac-mini`、`byte-dev`、`byte-dev-sg`、`macbook`、`cottoncpp`、`lg-gram`、`limen-canada` 共 8 台在线设备全部通过 `update_worker` 更新至 `0.5.7-dev.811.gdff78a08.local.1796897308` 并重连成功。
- **线上真实 `agy 1.5.28` 目录与真 Chromium 验证**：
  - 在 `sg-chaos` 直接调用已部署运行时的 `readAntigravityCatalog("antigravity_local")`，实测 `gemini-4-carbon` 返回 `reasoningEfforts: ["low", "medium", "high"]`、`defaultReasoningEffort: "high"`，`gemini-4-neon` 标 `isDefault: true`，三个 `Orchestrator` 无 `reasoningEfforts`，两个 `Claude 5.5` 返回 `["low", "medium", "high"]` / `"medium"`。
  - 独立账号 `e2e-alice` 真 headless Chromium（1280×800 亮色 + 390×844 暗色，只读拦截，验后登出）核验线上 Web `d535fb21cdcf019b`：切到 `Gemini 4 Carbon` 显示 `Effort: High` 及 `Low / Medium / High` 子菜单，从 `Neon (Extra)` 切到 `Carbon` 自动回落到 `High`，切到 `Orchestrator (Carbon)` 自动隐藏 `Effort` 行。
- **局限**：Web 已存在的前端内存缓存若当前标签页在 Worker 更新前已拉过一次旧目录，刷新页面或点模型面板刷新按钮即可拿到新版逐模型 Effort 目录；待本人在真实 Chat 中点选 `Gemini 4 Carbon` 档位验收。

## 验收步骤

1. 刷新 `https://dev.foundryapp.app`，在 Chat 输入框选择 `Antigravity · Antigravity Local`，打开右侧模型与强度面板并切换到 `Gemini 4 Carbon`：
   - 预期按钮与面板均显示 `Effort`（默认 `High`），点开 `Effort` 可选 `Low`、`Medium`、`High`（无 `Extra`）。
2. 先切到 `Gemini 4 Neon` 选 `Extra`，再切回 `Gemini 4 Carbon` 或 `Orchestrator (Carbon)`：
   - 预期切到 `Carbon` 后自动回落到 `High` 而非残留 `Extra`；切到 `Orchestrator (Carbon)` 后隐藏 `Effort` 行且发消息正常。

## 时间线

- 2026-12-10 定位 `readAntigravityCatalog` 仅读取 `session/new` 默认模型 `thought_level` 的根因；完成 Worker 逐模型 ACP 探测、回合兜底与 Web 切模清理，随 `dev416` 部署 Server `677c77661c9c`、Web `d535fb21cdcf019b`、Worker `0.5.7-dev.811.gdff78a08.local.1796897308` 并更新全部 8 台在线设备 Worker，完成真实 `agy 1.5.28` 目录与 `e2e-alice` Chromium 核验，待本人验收。
