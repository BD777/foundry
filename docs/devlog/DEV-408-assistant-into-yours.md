# DEV-408 侧栏：助理并入「Yours」，助理设置不再常驻

本人原话（2026-12-09）：「菜单栏，把 assistant 挪到 yours 里吧。然后 assistant settings，放到 assistant 给个入口是不是就 ok？就不用常驻菜单栏了」。

## 变化

- 侧栏不再有「Assistant」分组：`YOURS` 现在是 Needs you、Items、Assistant（`apps/web/src/app/navigation.ts`，完整与简洁两种界面都一样）。「Assistant settings」从侧栏移除。
- 顺序选 Needs you → Items → Assistant，没有改成助理在前：Needs you 带计数、是人要先看的收件箱；Items 是人跟进的事；助理是进入对话的入口，三者按「先处理等我的、再看事项、再去对话」排；Needs you 保持第一行，计数位置不动。
- 助理页（`/assistants/<id>`）标题行右侧有可见文字的「Settings」按钮（图标 + 文字，之前在操作行里，窄屏会单独掉到第三行）。点击发出 `settings.open`，进入原来的设置视图。
- 设置视图（`assistantSettings`，URL 不变：`/assistants/<id>/settings[/<section>]`）打开时侧栏高亮「Assistant」（`app-sidebar.tsx` 的 `activeItemId` 映射，和 `assistants` 列表页一样）。
- Workspace 分组之后原来由助理分组带的分隔线改由「Global management」分组承担，Workspace 范围仍两侧有分隔。
- 助理入口的悬浮提示仍是「Assistant: <名字> · <名字>」（条目自带 scopeLabel），Needs you / Items 仍是「Global · …」。
- 删除不再使用的文案 `nav.assistantSection`、`nav.assistantSettings`（en、zh-CN 同步）；`views.assistantSettings`（页面标题、文档标题）保留。

## 其他指向助理设置的入口

Needs you 卡片、连接器/权限提示、通道面板、聊天提示、onboarding 都经路由或 `in-app-navigation.ts` 打开 `assistantSettings` 视图，不依赖侧栏条目，行为不变；落地后侧栏现在高亮 Assistant（以前高亮已删除的设置行）。

## 验证

- 远程（CanWendeMac-mini，DEV-407 脚本）：`pnpm typecheck` 通过；`pnpm audit:ui` 16 项通过；`pnpm test` 242 个文件 / 990 项，986 通过、4 跳过、0 失败。
- 新增/改写的测试：`test/sidebar-scope.test.mjs`（Yours 含 assistant、无 assistant 分组与 assistantSettings 条目、设置视图高亮 assistant、窄屏抽屉当前项、折叠态保留助理入口、分隔线）、`test/app-navigation.test.mjs`（两种界面都是 Yours = pending/items/assistant，且没有设置条目）、`test/assistants-web.test.mjs`（助理页 Settings 按钮发出 `settings.open`）。键盘方向键导航用例覆盖含助理的全局条目。
- 真实浏览器：本地构建（Web `e8db5a4f928a1863`）经反向代理连 dev，e2e-alice 登录，只读浏览；1280 与 390、浅色与深色，助理页、设置视图、折叠侧栏、窄屏菜单抽屉。截图在 `/tmp/dev408-shots/`（本机，不入库）。

## 验收

1. 打开侧栏：Yours 下三行 Needs you / Items / Assistant，没有 Assistant 分组和「Assistant settings」。
2. 点 Assistant → 助理页，标题行右侧有「Settings」；点击进入设置，侧栏仍高亮 Assistant，浏览器后退回到助理页。
3. 直接打开 `/assistants/<id>/settings/status` 能进设置并高亮 Assistant；窄屏（390）菜单与折叠侧栏同样。

## 限制

- 设置视图没有新增「返回助理」按钮，回助理靠侧栏的 Assistant（高亮项）和浏览器后退；如需要可加。
- 简洁界面开关在设置里，简洁界面下进设置只能经助理页的 Settings 按钮（或深链）。
- zh-CN 只删了两条文案，没有新增键；未单独截图。
- 尚未部署：Web-only，补丁交给部署指挥会话。
