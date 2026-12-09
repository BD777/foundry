# DEV-404 「等你处理」弹窗里的问题卡滚不动，Background 看不全

2026-12-09 本人截图：从事项对话打开的「Needs you」弹窗里，“4 questions for you”卡片无法滚动，底部被截断；操作栏（`Answered 4 / 4 · ⌘↵ Next question` 加按钮）下面还有一个 Background，文字被切掉，够不到。

## 根因

1. 卡片外框 `PendingCardFrame` 用 `overflow-hidden` 做圆角裁剪。它因此成为滚动容器，在弹窗正文（定高 grid，`overflow-y: auto`）里自动最小高度为 0，网格行收缩到正文高度，卡片被裁掉而不是撑高正文，所以正文没有可滚动的内容（base 实测 `scrollHeight == clientHeight`，操作栏按钮在视口外）。
2. 事项里带 `questions` 的单卡路径（`PendingQuestionContent`）把 Background 和“Your message”折叠放在表单（含操作栏）之后。多问题集 `PendingQuestionSet` 和聊天里的 `AgentQuestionCard` 都是 Background 在表单之前，三处顺序不一致。

## 修复（DEV-393 的同一组件）

- `pending-card-frame.tsx`：`overflow-hidden` 改 `overflow-clip`。仍裁出圆角，但不是滚动容器，卡片按内容撑高，弹窗正文负责滚动。
- `question-form.tsx`：操作栏在 `StickyQuestionFooterContext` 为真时 `sticky bottom-0`。默认不 sticky：等你处理页和聊天里的滚动容器有自己的底部内边距，sticky 会悬在内边距之上，选项从下面透出来。
- `item-pending-cards.tsx`（事项里的「Needs you」弹窗）：选中卡片时弹窗正文去掉底部内边距（`pb-0`，窄屏同样），由卡片外的包裹层补回末尾间距，并提供上述 context，操作栏就贴在滚动区底边，不透出。列表视图保持原内边距。
- `pending-question-card.tsx`：带 `questions` 的结构化问题卡，Background 放到答案表单之前（和多问题集、聊天内问题卡一致）。单问题卡保持“问题、选项、Background”的既有顺序（DEV-393 的用例固定了它）。“Your message”折叠和时间等信息仍在操作栏之后，弹窗现在可以滚到。
- `question-form.tsx` 的另一个缺陷：下一步按钮与提交按钮在同一位置，React 复用了同一个 DOM 元素，把 `type` 从 `button` 改成 `submit`。当前页是倒数第二页且四题都有答案时，这一次点击在翻到最后一页的同时提交了表单（headless Chromium 复现：合成卡片点 3 次 Next 后出现“The reply was not sent”）。两个按钮各加 `key`，点击翻页不再提交。

## 设计确认：“Answered 4 / 4”时第一页显示 Next question

这是有意设计：`QuestionForm` 只有最后一页才出现提交按钮（`ready` 要求 `last && 全部已答`），前面各页是 Next question（⌘↵ 同样先翻页），最后一页显示 `Submit 4 answers`，还有 Previous。已有用例（`pending-items.test.mjs`「Submit 2 answers」）覆盖；本次 Chromium 截图 `last-1280x600-light-1top.png` 中最后一页是 `Submit 4 answers`。

## 验收

1. 在事项对话里打开有多问题的「Needs you」弹窗（本人这条 Blinklet 事项即可）。窗口高度很矮时（如 600px 高）弹窗正文可滚动，卡片下方不被截断。
2. 操作栏始终贴在弹窗正文底部可见；滚到最后，操作栏落在卡片底部，圆角完整。
3. Background 在问题与选项之前，可展开读完整段。
4. 在等你处理页与聊天内问题卡同样检查一次：Background 在表单之前。

## 验证

- Chromium（CanWendeMac-mini 构建的 Web `dist`，经 Playwright 路由替换 dev 前端，e2e-alice 登录）：浏览器内合成 GET `/api/pending-items` 与事项详情；脚本拦下所有非 GET 的 `/api/` 请求（登录除外）并记录，全程 0 次写入尝试。4 个问题、每个选项长描述、6 段 Background；1280×800、1280×600、390×844、390×600，浅色与深色，用鼠标滚轮滚到顶部、中部、底部各一张，外加 1280×600 连点 3 次 Next 后的最后一页。
  - 度量（`shot2.mjs` 输出）：顶部与中部操作栏下沿与滚动区下沿的间距均为 0，底部为包裹层间距（桌面 25.5px，窄屏 18.6px），操作栏背景是不透明的 `panel-soft`，宽度占满卡片内宽（左右各 1px 为卡片边框）；后三行选项不再从操作栏下透出。连点 3 次 Next 后停在最后一页，显示 `Submit 4 answers`，没有错误提示。
  - base：`scrollHeight == clientHeight`，操作栏按钮在视口外。
  - 截图目录：[../../.foundry/attachments/20261209/dev404/](../../.foundry/attachments/20261209/dev404/)（`v2-*` 为最终版，`base-*` 修复前，`v1-fix-*` 与 `v1-last-*` 为第一版及其 390 宽的悬空问题）。
- 回归测试：`pending-items.test.mjs` 新增三例（卡片 `overflow-clip`、结构化卡 Background 在表单前；操作栏仅在 context 下 sticky，且下一步与提交是不同的元素），其中前两例在 base 上失败（第一版实测）；`items-ui.test.mjs` 在弹窗用例里断言选中卡片时正文 `pb-0`、包裹层补间距。
- CanWendeMac-mini（v2 最终树）：Web typecheck 通过，UI audit 16 项通过；`pending-items` 67 项通过，0 失败、`items-ui` 35 项、`assistant-side-card` 7 项、`chat-needs-me` 1 项通过。第一版曾有 1 个既有用例失败（单问题卡顺序），当时我误报为无失败，v2 已修并重跑。

## 修正记录

第一版（`v1-*`）：390 宽下操作栏悬在滚动区中部，下面透出选项；根因是 sticky 的参照是弹窗正文的内边距内沿。v2 去掉该内边距并改为 context 开关。另外第一版把 Background 的重排用到所有问题卡，打破 DEV-393 用例固定的单问题卡顺序（`the page shows an item in its own words…` 失败），v2 限定为结构化问题卡。

## 部署验证（2026-12-09）

v2 已部署到 dev，Web `874fa7871da1375b`（main 3517e9cf 加 v2 补丁）。

- 入口资源 `assets/index-M6WVx8MO.js` 与本地 v2 构建的同名文件逐字节一致（sha256 前 16 位 `359d00f357b3cd05`）。
- 用 `shot2.mjs` 直接对 `https://dev.foundryapp.app` 重跑（e2e-alice 登录，浏览器内合成卡片，所有非 GET 的 `/api/` 请求被拦下，0 次尝试）。1280×800、1280×600、390×844、390×600，浅色与深色，鼠标滚轮到顶部、中部、底部：
  - 操作栏下沿与滚动区下沿间距在顶部与中部均为 0，底部为包裹层间距（桌面 25.5px，窄屏 18.6px）；背景为不透明 `panel-soft`；滚动区最大滚动距离 122 / 322 / 389 / 633px，都大于 0。
  - 1280×600 浅色在第一页连点 3 次 Next：停在最后一页，显示 `Previous` 与 `Submit 4 answers`，没有任何提交，也没有错误提示。
  - 截图：[../../.foundry/attachments/20261209/dev404/](../../.foundry/attachments/20261209/dev404/) 的 `live-*`（`live-1280x600-light-4lastpage.png` 为最后一页）。
- 首次对 dev 重跑时第一个视口等待“Review”按钮超时（部署刚重启，页面未就绪），把等待上限从 20 秒调到 60 秒后，整套 25 张全部通过；没有其他变化。

## 限制

- happy-dom 没有布局，所以回归测试断言类名与 DOM 顺序；真实布局由 Chromium 截图与度量证明。
- 合成数据只在浏览器内；没有在本人账号下操作。
