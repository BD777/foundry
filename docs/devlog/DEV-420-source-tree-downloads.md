# DEV-420 Source 目录树：右键菜单与文件 / 目录（zip）下载

2026-12-14，本人原话（`sess_1797242012615586363`）：「source的目录里，也支持之前支持过的右键菜单栏、下载。如果是目录，就打包成zip再下载。做完直接部署、验证。我急着用。」

## 问题

聊天右栏 Source 面板（`WorkspaceDirectoryBrowser`，带 `Filter expanded files…`）的行是普通按钮，右键弹浏览器原生菜单。Changes / Files 树（`FileTree`，DEV-049 / DEV-402）早已有右键菜单、「…」按钮、Shift+F10，文件可下载，目录可打包 zip 下载。

## 复用的现有能力

- 菜单：`components/ui/file-tree-rows.tsx` 的行框（Radix ContextMenu + `RowMenu`「…」+ `openContextMenuFromKeyboard`），导出为 `FileTreeRowFrame`。Source 树每行套这个框，菜单样式与交互和 Changes / Files 完全一致。
- 目录 zip：`downloadWorkspaceFolder`（`features/chat/context/chat-tree-downloads.ts`）→ `POST /api/workspace-files/archives` → Worker `workspace-archive.ts` 在设备上用 yazl 流式写临时 zip（UTF-8 文件名标志、`lstat`/`realpath` 拒绝指向工作区外的链接、2 GiB / 20,000 文件上限、进度、可取消）→ 一次性下载链接，由浏览器下载管理器直接落盘。没有改 Worker。
- 文件：新增 `POST /api/workspace-files/download-link`（Viewer 角色，`downloadKindWorkspace`），按工作区相对路径读文件，走现有的 `wsReadFile` 分块读取（设备逐块校验路径、2 GiB 上限、revision 防拼接）；`Content-Disposition` 用 `mime.FormatMediaType`（中文名 RFC 2231/5987 `filename*`）。Web 新增 `createWorkspaceFileDownloadLink` 与 `downloadWorkspaceFile`，toast、重试、取消都复用 `withDownloadToast`。

## 改动

- Server：`download_links.go`（新 kind 与 mint handler）、`routes.go`（一条路由）；测试 `download_links_test.go`（中文名、单次使用、非成员 404、缺失 404、走 workspace reader），`auth_coverage_test.go`。
- Web：`file-tree-rows.tsx` 导出行框；`workspace-directory-browser.tsx` 增加 `actions` prop、行改用行框（hover/选中填充由行框画，按钮 `bare`），鼠标悬停时隐藏文件大小以免与「…」重叠，触屏 / 窄屏保留 `pr-8` 空间；`chat-detail-panel.tsx` 给 Source 树传「Download」/「Download zip」，指向工作区外或已失效的链接不给菜单；`api/workspaces.ts`、`chat-tree-downloads.ts`；测试 `workspace-directory-menu.test.mjs`（新）、`chat-tree-downloads.test.mjs`。

## 检查（CanWendeMac-mini）

- Go：`./internal/httpapi -run 'TestWorkspaceFileDownloadLink|TestSessionFileDownloadLink|TestDownloadLink|TestFileDownloads|TestAuth|Archive'` 通过。
- Web：`tsc` 通过；`workspace-directory-menu`、`chat-tree-downloads`、`file-tree-layout` 19/19；`audit:ui` 17 项全过。

## 部署

- `scripts/deploy-dev.sh --prebuilt`：Server `b9785c0bce95`（备份 `foundry-server.pre-srcdl`），Web `58ca8dfa2da003e9` 之后改为 `8563b6fc325307d5`（修悬停重叠）。
- 构建树 = `HEAD 198a38c9` + 本项 11 个文件；比对线上 source manifest 时，只有本项改的文件不一样（`--replaces` 明确替换），没有把主树里其他会话未部署的改动带上线。
- Worker 无改动；sg-chaos Worker `0.5.7-dev.811…1797068417` 在线，与 Server 版本一致。

## 真实环境验证（2026-12-14，e2e-alice，headless Chromium，dev）

- 在 DEV-148 合成工作区 `ws_68dbe9ca-…`（`~/dev148-synthetic-workspace`）放了合成目录 `第十届辩论赛_半决赛测试/`：嵌套 `一辩稿/附件/数据 2.bin`（300 KB 随机）、`一辩稿/立论.md`、空目录 `空目录/`、`资料.txt`。
- 在 Source 面板右键文件：`contextmenu` 被拦下（`defaultPrevented=true`，不出原生菜单），弹出 Foundry 菜单 `[Download]`；右键目录弹出 `[Download zip]`；Shift+F10 打开同一个菜单。
- 下载 `资料.txt`：和源文件 `cmp` 一致。
- 下载 `第十届辩论赛_半决赛测试.zip`：`testzip` 无错误，4 个条目都带 UTF-8 标志（0x800），空目录保留；解压后 `diff -r` 与源目录完全一致。
- 1440 宽浅色、深色截图：菜单、悬停「…」显示正常，没有横向溢出。

## 限制 / 待办

- 只给聊天右栏的 Source / 工作区路径面板加了菜单；助理设置的 Files 面板也用同一组件，没有传 `actions`，暂不提供下载。
- 390 宽度下，新会话页右栏要从其他入口打开，没有截到 Source 树。窄屏和触屏的显示沿用 `FileTree` 已验证的规则：「…」常驻，行右侧留 `pr-8`。
- 本人工作区（如 sg-chaos `/home/windeng/workspace/aqiu`）走的是同一条 Worker 链路，没有用本人账号实测。

## 验收步骤（本人）

1. 打开任一聊天右栏的 Source（例如 aqiu 工作区），右键一个文件，应看到 Foundry 菜单「下载」；选择后浏览器开始下载原文件。
2. 右键一个中文名目录，应看到「下载 zip」；toast 会显示打包进度，完成后浏览器下载 `<目录名>.zip`，解压后中文名、子目录和空目录都在。
