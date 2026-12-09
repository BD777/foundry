# DEV-410 对话文件树：深层布局与「下载 / 下载 zip」

2026-12-09 人提出：对话侧边栏的 Workspace 文件树层级多了之后布局出问题（截图里每层缩进把名字挤出窄面板），问左右滚动还是省略号；并要求加右键菜单，先放「下载」，目录则是「下载 zip」（压缩后下载）。人的决定：参照 VS Code 资源管理器，不做横向滚动（窄侧栏和触屏上别扭）。

## 调查

- 树是 `components/ui/file-tree*.tsx` 的 `FileTree`（对话上下文卡的 Files / Changes）。截图的每层缩进量出来是 12 px，已经是 VS Code 的量级；真正吃宽度的是每行固定的箭头 + 图标 + 计数，以及 `depthPadding` 只有 9 档、深于 8 层后不再缩进（深度读不出来）。
- 多层单子文件夹合并（`recon/_work`）早已有，但只在「文件夹只含一个文件夹」时合并；截图里的 `recon` 还有别的内容，所以没有合并。显示用 `a/b`，改为 VS Code 的 `a / b`。
- 文件下载已有：`GET /api/agent-sessions/{id}/files/download`（经会话文件账本）、设备经 `read_file` + `download`（偏移分块、修订号校验，DEV-402 的自适应窗口承载）。目录没有。
- 树里的文件夹是「这次对话碰过的文件」的分组，但磁盘上是真实文件夹：「下载 zip」打包的是设备上该文件夹的全部内容，不只是对话碰过的文件。工作区之外（绝对路径）的虚拟文件夹不提供 zip。

## 设计与修改

Web（`apps/web`）：

- 缩进：每层一条 12 px 的细引导线（在上一层箭头正下方），不再有深度上限；行首与标题对齐。
- 名字：省略号截断，文件保留扩展名（茎 `truncate`，扩展名 `flex-none`）；列表视图的所属文件夹提示先收缩；tooltip 是完整相对路径。
- 紧凑文件夹：`recon / _work`，单击展开一次。
- 右键菜单（长按、Shift+F10、菜单键同样打开）与每行一个可见的「…」按钮，两者列同一组项；`FileTree` 新增 `actions(target)` 属性，行没有操作就没有菜单。「…」在悬停、聚焦、选中时浮在行尾（不占位），触屏和 ≤480 px 常显并给它留位。菜单关闭后焦点回到该行。`RowMenu` 增加 `compact`、`triggerClassName`、`triggerTabIndex`。
- 下载（v2，2026-12-09 人评审后改）：不再把文件收进浏览器内存。`chat-context-files.tsx` 为文件给「Download」，为工作区下的文件夹给「Download zip」；点击后向 Server 要一个一次性下载链接，再交给浏览器自己的下载管理器（隐藏 `<a>` 点击，`Content-Disposition: attachment`），由它写盘并显示进度。页面只做「要链接」，所以 100 MiB 的内存理由没有了，上限改按设备临时磁盘定为 2 GiB。zip 先在 toast 里显示设备读取了多少文件 / 字节（扫描完成后是「12 / 300 个文件 · 1 MB / 4 MB」），链接交出去后改为「正在下载 …」并说明进度看浏览器。
- toast（`chat-tree-downloads.ts`）：准备或压缩期间有 Cancel；× 同样取消（并删除设备上的临时文件）且不能滑掉（`toast` 新增 `dismissible`、`onClose`），所以不会留下看不见的运行中 zip；失败说明原因并给 Retry。
- 粘性祖先行：**没做**。行是平铺列表，`position: sticky` 要求每个文件夹一组嵌套 DOM，否则粘住后不会在子树结束处释放；还要和面板自己的粘性标题错开偏移。属于重写行结构，登记为 [CHAT-24](../roadmap.md)。
- 面板不可拖宽（只有会话列表可拖），因此没有加宽度调整。

Worker / Server（后端子会话）：

- 协议：`workspace_archive`（`start` / `status` / `cancel`）→ `workspace_archived`；`read_file` 增加 `archiveId`。
- Worker `session/files/workspace-archive.ts`：用 `yazl` 流式写到 `<状态根>/tmp/archives` 的临时文件（一次读一个文件，不整体进内存）。沙箱同树读取：目录必须落在工作区内；任何深度的 `.git`、`.DS_Store` 不入包；符号链接只跟随目标仍在工作区内的，指向外面的（含 Foundry 链进来的技能）跳过；目录环、设备 / 管道 / 套接字跳过。**开压缩前先扫描**（只 stat）：文件数超过 20 000 或源数据超过 2 GiB 时在建临时文件之前就拒绝（`too_many_files` / `too_large`，消息写明文件夹的大小和上限）；临时目录可用空间低于 min(源数据, 2 GiB) + 512 MiB 时拒绝（`no_space`）；写入过程中压缩包超过 2 GiB 仍会中止（兜底）。扫描结果以 `totalFiles` / `totalBytes` 给进度用。同时最多 2 个任务在跑（否则 `busy`）；完成的任务保留 10 分钟（下载进行时顺延），每个工作区最多留 4 个。Worker 侧单文件读取的理智上限同为 2 GiB，真正的按路由上限由 Server 执行。
- Server：`workspace_archives.go` 的 `POST /api/workspace-files/archives?workspaceId&path`、`GET …/archives/{id}`、`DELETE …/archives/{id}`；`download_links.go` 的下载链接：`POST …/archives/{id}/download-link` 与 `POST /api/agent-sessions/{id}/files/download-link?path`（权限同各自的下载路由）答 `{url, expiresAt, name, size}`。**铸造时就做授权和首块读取**，所以文件不存在、过大、被禁（`file_sensitive`）、设备离线、zip 未就绪、磁盘不足等都在 toast 里以普通错误出现，而不是下载管理器里一个失败的下载。`GET /api/downloads/{token}` 是公开路由（令牌即凭据）：256 位随机、只在内存、5 分钟有效、限用一次（第二次、过期、未知令牌、或该用户已失去工作区角色，一律 404 `download_link_invalid`；HEAD 返回 405 且不消耗链接），通过原有 `streamDeviceFile` 分块流式输出，`Content-Disposition: attachment`、`Content-Length`、`Cache-Control: no-store`、`Referrer-Policy: no-referrer`。请求路径日志中的令牌被打码（`slow_requests.go`、`drain.go`）。上限：页内读取（预览、编辑器）的 GET 路由仍是 100 MiB（`maxFileDownloadBytes`），下载链接路由 2 GiB（`maxLinkedDownloadBytes`），链接下载整体超时 1 小时。原来的 `GET …/archives/{id}/download` 已删除。
- 新增依赖 `yazl` ^3.3.1（Worker `dependencies`，MIT，其依赖 `buffer-crc32` 也是 MIT）。已在 runner 上验证更新路径：`pack-worker-release.mjs` 打出的 worker 压缩包 `package.json` 列出它，把两个压缩包 `npm install` 到临时目录后 `node_modules` 里有 `yazl` 和 `buffer-crc32`，从安装出来的 worker 能加载 `workspace-archive.js`。
- 设备文件（`/api/devices/{id}/files/download`）、预览、编辑器与聊天详情标题栏的下载按钮仍走页内读取（100 MiB）；这次只改了文件树的下载。

## 验证（2026-12-09，CanWendeMac-mini；全部在补丁树 `foundry-dev410` 上，v2 后重跑）

- Web：`file-tree`、`file-tree-layout`（引导线、紧凑文件夹、截断、菜单：鼠标 / Shift+F10 / 菜单键 / 「…」、目标路径含共享前缀）、`chat-tree-downloads`（文件铸造链接并交给浏览器、zip 正常流程且交出链接后不删除、进度带总数、超大小 / 超文件数 / 磁盘不足 / 链接被拒为过大的提示、Cancel 与 × 都停止设备上的 zip 并删除临时文件）、`chat-change-detail`、`chat-group-context-menu`：全部通过；`tsc` 通过；`audit:ui` 16 项通过。
- Worker：`workspace-archive.test.mjs`（压缩前扫描拒绝且不建临时文件、`no_space` 边界、总数进度、夹具目录 zip 内容与 CRC、`.git` 与外链排除、取消、分块读出逐字节一致、他人 archiveId 拒绝、TTL、重启清扫）与 `file-downloads.test.mjs`（含 150 MiB 稀疏文件末字节）通过。
- Server：`workspace_archives_test.go`、`download_links_test.go`（单次使用、HEAD 不消耗、5 分钟过期、角色被撤销后 404、响应头、页内路由 100 MiB 与链接路由 2 GiB 上限、各种铸造拒绝、令牌唯一与日志打码）、`auth_coverage_test.go` 通过。
- 真浏览器端到端（`scripts/e2e/file-tree-zip.mjs`，真 Server + 真 Worker + Chromium，假 Claude 在回答里点名文件，已接入 CI e2e 任务；约 1 分钟）：夹具 7 层、80 字符长文件名、`.git`、指向工作区外的符号链接；1280 × 800 与 390 × 844 触屏，浅色 / 深色各一遍。每行引导线数等于深度、长名字被截断且 tooltip 是完整路径、页面和树都没有横向溢出、紧凑文件夹是一行；右键、Shift+F10、触屏「…」都能打开菜单；文件与 zip 由 Chromium 自己的下载管理器经 `/api/downloads/<令牌>` 取走（文件逐字节一致，zip 是有效归档、含深层文件、不含 `.git` 与外链），用过的链接再请求得 404；关闭菜单后焦点回到该行。
- 超过 100 MiB 的原生下载：设置 `FILE_TREE_ZIP_BIG=1` 加一个 120 MiB 文件，Chromium 下载并逐字节（sha256）一致，一次通过。因为这条夹具里的 Worker 还没有 DEV-402 的回复窗口，要约 10 分钟，所以默认不跑。
- 截图（随汇报发出）：`tree-1280-light` / `tree-1280-dark` / `tree-390-light` / `tree-390-dark` / `menu-1280-light` / `menu-390-dark`。

## 验收（部署后，人或代理）

1. 打开有文件的对话，右侧「Files」展开到 5 层以上：每层有细引导线，名字过长以「…」结尾并保留扩展名，悬停显示完整路径，面板无横向滚动条。
2. 在文件夹行右键（或聚焦后按 Shift+F10 / 菜单键，或点行尾「…」）：出现「Download zip」。点击后右上出现「Zipping …」，计数增长，然后是「Downloading …」进度；浏览器保存 `<文件夹名>.zip`，解压后是该文件夹的全部内容，没有 `.git`。
3. 在文件行同样操作：「Download」保存该文件。
4. 对一个超过 2 GiB（或超过 2 万个文件）的文件夹点 zip：在压缩开始前就提示超过上限，不保存任何东西；zip 进行中点 Cancel 或 toast 的 ×：toast 消失，设备上的临时文件删除，toast 滑不掉。再点一个 100 MiB 以上的文件：浏览器的下载列表里出现它并显示进度。
5. 390 px：每行「…」常显；菜单在面板内不溢出。

## 限制

- Worker 与 Server 都要更新：新 Server 对旧 Worker 的 `workspace_archive` 无回应，zip 会报设备超时；单文件下载不依赖新 Worker。Worker 更新后需 `pnpm install`（新增 `yazl`）。
- 单个很大的文件在读完前 `files` / `bytes` 计数不动。
- 下载链接交给浏览器之后的失败（网络中断、设备中途离线）只会出现在浏览器的下载列表里；一次性链接用过即作废，需要回到文件树重新点一次。
- 开始请求发出、返回前点取消，设备上的任务会留到 10 分钟 TTL 才清。
- 令牌在 URL 里：Server 的请求日志已打码，但 dev 上 Server 前面的 nginx（1.28）访问日志里会有 `/api/downloads/<令牌>`（2026-12-09 实测响应头 `server: nginx/1.28.3`）。令牌一次性、5 分钟，风险有限，但应在 nginx 里对该路径打码或不记。
- 下载吞吐：文件 / zip 的字节走 `read_file` 的偏移分块（64 KiB 一块、Server 同时 4 块），其回复属 `interactiveReplyTypes`，**不经 DEV-402 的自适应窗口**（那个只管 `resource_operated` 等非交互回复），所以 DEV-402 的数字不适用。dev 上实测 16 MiB 约 9–10 s（约 1.7 MB/s，两次），2 GiB 约 20 分钟，在链接下载 1 小时的整体超时内；hermetic e2e 里同样的 120 MiB 要约 10 分钟（约 200 KB/s），原因未查清。没有端到端跑过 2 GiB。登记为 CHAT-26。
- 设备文件、预览、编辑器与聊天详情标题栏的下载按钮仍是页内读取（100 MiB）；把它们也改成原生链接是后续项。
- 对话的所有文件都在同一文件夹时，该文件夹并入根标题，树里没有这一行，也就没有地方点「Download zip」（2026-12-09 在 e2e-alice 的 dev 对话里发现）；登记为 CHAT-27。
- 粘性祖先行未做（见上）。

## 部署

补丁交给部署指挥会话 sess_1796699376756858932（见下方时间线记录）。

## 2026-12-09 · dev 部署与线上核验

- dev Server `7b3fa44ff496`（s26，13:58:31Z 起）、Web `b6290e4268300ac9`、Worker `0.5.7-dev.713.gcf370949.local.1796821489`（逐台更新到全部 8 台设备；CanWendeMac-mini 先行，新运行时含 `yazl`）。
- e2e-alice 线上核验：单文件链接 200（`attachment`、`no-store`），再用 404；`dev410-sample` 文件夹 zip 有效，含 `a.txt`、`b.txt`，无 `.git`，链接一次性。
- dev nginx：`/api/downloads/` 的访问日志只记 `/api/downloads/<token>`（配置备份 `foundryapp.conf.bak-20261209-093005-pre-download-token`）；新下载后 nginx 与 Server 日志中令牌出现 0 次，此前的日志行已脱敏。
