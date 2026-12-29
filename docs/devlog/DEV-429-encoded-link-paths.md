# DEV-429 回答里中文文件名的链接打开成了 URL 编码的路径

2026-12-29，本人截图反馈（`sess_1798516156817559988`）：回答里的链接「主会话经验」点开后，右栏 Device file 标题是 `%E4%B8%BB%E4%BC%9A%E8%AF%9D%E7%BB%8F%E9%AA%8C.md`，报「Could not read from the device / The file was not found」。

## 原因

模型写 Markdown 链接时按 URL 规则把非 ASCII 文件名百分号编码（`[主会话经验](/…/%E4%B8%BB….md)`）。两处都把链接目标当成路径原样用：

- Web `markdown-content.tsx` 的链接组件先用原始目标查找，其中「本人的设备文件」兜底（`devicePathReference`，按形状识别工作区外的绝对路径 / `~/` 路径）对编码后的字符串同样成立，于是解码后的查找根本没轮到，打开的是编码路径。
- Worker `session-file-references.ts` 校验回答里的链接时也不解码，工作区内中文名的链接永远核验不到，不会成为可点的文件引用。

## 修复

- Worker：链接目标先 `decodeURI`（失败则保留原文）再取路径；引用的 `text` 仍是回答里的原文，Web 按原文对上。
- Web：链接先按原文、再按解码后的文本查已核验的引用，设备文件兜底只用解码后的目标。代码片段（`` `…` ``）不是 URL，不解码。

## 测试

- Worker `session-files.test.mjs`：「a percent-encoded link target names the decoded file」（工作区内中文名，编码链接核验到真实文件；残缺编码不报错、不链接）。
- Web `chat-device-files.test.mjs`：「a percent-encoded link opens the decoded file」（已核验的工作区引用和设备文件兜底都打开解码后的路径）。

## 检查（byte-dev，Mac mini 离线）

- Worker `session-files.test.mjs` 28/28；Web `chat-device-files` + `chat-file-paths` 6/6；Web `tsc` 通过。

## 部署（2026-12-29）

- `scripts/deploy-dev.sh --prebuilt … --label dev429 --web --worker --replaces 6475f40625824b0b`：Web `c9b2ee89d686a929`（原 `6475f40625824b0b`，备份在 `releases/dev429/`），Worker `0.5.7-dev.924.g1eca3b6b.local.1798517049`（原 `.917…1797926919`，回滚 `worker-packages/release.json.pre-dev429`）。
- 与线上 source manifest 相比只有本项的 4 个代码/测试文件，以及 `docs/roadmap.md`、`docs/devlog/README.md` 两个文档（线上是它们提交前的工作区版本，之后的提交是超集，不进包）；工作区里 6 天前已随 dev428 上线的其他未提交改动原样保留。
- 本人的 6 台在线设备（sg-chaos、byte-dev、byte-dev-sg、cottoncpp、limen-canada、macbook）经 `update_worker` 全部在 `.924` 上重连；CanWendeMac-mini、lg-gram 离线，上线后再更新。

## 真实环境验证（2026-12-29，e2e-alice，headless Chromium，dev）

- DEV-148 合成设备 Worker 换到 `.924`（`worker-run.sh.pre-DEV-429` 为原件）。合成工作区 `ws_68dbe9ca-…` 下写 `dev429/主会话经验.md`，工作区外写 `/tmp/dev429-outside/快照.md`（验后删除）。
- Claude（`limen_default`，haiku）会话 `sess_1798517426706731357` 原样回复 `[主会话经验](dev429/%E4%B8%BB….md) and [快照](/tmp/dev429-outside/%E5%BF%AB%E7%85%A7.md)`。
- 页面 build `c9b2ee89d686a929`：两个链接都可点。「主会话经验」是 Worker 已核验的工作区引用（title「打开 /home/windeng/dev148-synthetic-workspace/dev429/主会话经验.md」），右栏显示 `主会话经验.md` 和文件内容；「快照」走设备文件（「在本设备上打开 /tmp/dev429-outside/快照.md」），右栏标题 `快照.md`、内容正常。页面上没有出现 `%E…`，也没有「Could not read」。

## 验收

在任一会话里让模型回复带中文文件名、百分号编码的链接（工作区内、工作区外各一个），点开：右栏标题是中文文件名，内容能读出。

## 限制

- 修复前已生成的回答：工作区外的链接（本人设备）现在能打开；工作区内的旧链接当时没被 Worker 核验，仍是普通文字，新回答才可点。
