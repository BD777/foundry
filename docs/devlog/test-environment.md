# Dev 验证环境登记

需要独立测试账号时，先查看本表并复用已有账号；没有时才创建。这里只保存非敏感身份和复用信息，密码、令牌及浏览器认证状态保存在仓库外，不写入文档、截图或测试日志。

| 环境                            | 测试账号标识     | 用途/合成数据范围                                                                                                                                | 凭据管理方式（不含秘密）                                 | 维护 session                                                            | 最近验证   |
| ------------------------------- | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------- | ----------------------------------------------------------------------- | ---------- |
| dev                             | 尚未登记独立账号 | 后续创建前先核对已有账号；本表不代表账号已创建                                                                                                   | 仓库外保存                                               | —                                                                       | —          |
| 本机合成栈 isolation-dev006-007 | scratch-admin    | DEV-006/007 草稿与独立 Issue 验收；新 Workspace `ws_9a7f5fdc-72da-4599-a24a-782e59e1171e` 与无改动场景 `ws_d3f03f56-3125-4a8f-82f1-4e2c8618de09` | 实例 instance.env 与浏览器状态均在仓库外                 | [Astra 接续](https://dev.foundryapp.app/chats/sess_1792389911761860653) | 2026-10-19 |
| 日常 dev                        | e2e-alice        | 既有独立账号，本轮仅登录并核验部署页面；不修改旧 Workspace/Issue                                                                                 | `~/.foundry/server/e2e-alice.password`，认证状态在仓库外 | [Astra 接续](https://dev.foundryapp.app/chats/sess_1792389911761860653) | 2026-10-19 |

**合成测试的边界（2026-11-23，Needs you review S0①）**：合成测试只用 e2e-alice，或本人账号下单独新建、名称写明「测试」的会话或工作区。不进本人真实的助理对话、助理首页和消息通道，也不往这些地方发合成提问、`needs_you ask` / `tell` 或通知卡片。需要经本人的飞书机器人私聊验证卡片时，先由编排会话告诉本人并得到同意，卡片标题写明「[测试]」。

用户已授权在其 dev 账号下验证。采用用户账号时使用明确标记的合成 Workspace/Issue，避免更改无关业务数据。采用独立账号时记录稳定账号标识，后续复用。清理只处理本次明确创建且不再需要的测试数据，验收证据需留存。

2026-10-20：DEV-025 复用 e2e-alice 完成日常 dev 登录与 build smoke，无新增业务对象；本轮隔离 HTTP/UI fixture 使用独立临时 DB，不连接 Worker。浏览器认证状态保留仓库外，本轮临时 vault 项已删除。

2026-10-27 DEV-048：复用 `e2e-alice` 验证 dev 会话归档。新增合成设备 `dev_1d7e8a04-44f5-4865-a650-c10939fd5c65`（DEV048 synthetic archive）与工作区 `ws_d4da0f57-8b07-40e2-b85d-54f813982f19`；所有新会话/定时工作限定在此工作区。独立 Worker 状态和原生 Codex/Claude 数据目录在仓库外 `~/.foundry/dev048-acceptance/`，认证 Cookie、配对凭据及检查状态均不入库。该合成 Worker 可单独停止做离线重连验证，不停止正在处理用户会话的 Worker。

2026-10-27 DEV-050：复用 e2e-alice 登录日常 dev；浏览器内仅对 `dev050-long` 的只读 API 请求注入 640 事件合成 transport，工作区沿用 DEV-048 的独立 `ws_d4da0f57-8b07-40e2-b85d-54f813982f19`。不创建持久会话、不发送消息、不运行模型；真实用户示例仅以数据库只读连接及 Foundry events 读取核对。认证 vault 临时项在验收后删除，未保存用户登录态或凭据到仓库。

2026-10-27 DEV-049：复用 `e2e-alice` 登录 dev 做部署后只读界面/菜单验证；浏览器使用本任务独立临时 profile。归档、Undo、错误、菜单与提示矩阵用本地合成 fixture（不写用户真实会话/配置），未新建业务对象。临时认证 vault 将在收尾删除，认证不写入仓库。

2026-10-27 DEV-051：复用 e2e-alice 登录真实 dev，仅对既有 DEV-048/023 合成工作区图片、文件预览/下载及未知路径发 GET，验证离线/缺失状态与缓存头；核对最终 Web build `72eeef927ba62eb0`，无新增业务对象、消息或模型请求。图片/文件加载、失败、键盘重试、下载取消与主题/宽度矩阵在独立浏览器 fixture 中验证；两种文件下载均逐字节比较合成原始 JSON。临时认证 vault 项已删除，浏览器已关闭；认证信息留在仓库外，不写入截图或测试日志。

2026-10-27 DEV-053：复用 e2e-alice，新建独立合成设备 `dev_2682e76d-069e-459b-88cc-697bf2c848fe`（DEV053 proxy synthetic）与工作区 `ws_f6059fa3-9711-4c02-95d8-8d4f09780e1b`。私有 Worker 状态、认证 Cookie 与原生 Codex 测试目录均在仓库外 `~/.foundry/dev053-proxy-acceptance/`；本地 auth.json 只链接已有 Codex 登录，不复制登录凭据进仓库。临时代理只监听 127.0.0.1，仅设置此合成设备；真实设备代理保持原样。测试使用真实 Codex CLI 会话与 256 KiB 合成文件，未创建 Git commit。

2026-10-27 DEV-051 第二轮：e2e-alice 的独立临时浏览器 profile 复验 Web `1792b54a13066032`，只读 GET 未知附件两种 variant 均 404/no-store。另用 localhost 合成 HTTP fixture 验证小图先显示、预览、缓存、1,000,000 B 原图流进度/完整下载、light/dark × 1280/390 及键盘；未创建真实会话或运行模型。安装校验通过 compute self-update entry，linux-dev 第一次因私有 registry 缺少 socks^2.8.10 在重启前失败；原 daemon/忙碌宿主保留，下载 manifest 已恢复前版。后续最终版本/清理回执记在 DEV-051 交付记录。

DEV-051 最终补验：经 DEV-053 协调，仅在其 e2e-alice 合成工作区 `ws_f6059fa3-9711-4c02-95d8-8d4f09780e1b` 上传一个 `DEV051-production-preview-synthetic.png`（1,057,794 B），通过真实公网 API 验证预览/缓存/原图流及 workspace-files/download 字节哈希，不创建会话、不运行模型。临时 DEV051 auth vault 项删除、浏览器关闭、fixture32051 关闭、远端 helper 目录清理且 compute lease 释放；DEV-053 独立测试服务由其所有者确认停止。最终 Worker `.1793104558` 的旧 ffmpeg 三文件 helper 在 linux-dev 实测并与打包 SHA 相同；真实用户公网请求仍交本人/协调者验收。

2026-10-28 DEV-054：复用 e2e-alice 登录真实 dev，在独立 headless Chromium profile 中只读验证 id 链接与跨 workspace 路由（DEV-053 工作区 `ws_f6059fa3-…` ↔ DEV-048 工作区 `ws_d4da0f57-…`）。合成消息只在浏览器内替换 GET 响应文本，Issue 只 mock 了 `GET /api/issues/iss_9054001`；没有新建业务对象、没有发消息、没有运行模型。playwright-cli 回显登录脚本时，测试密码出现在该会话的工具输出中（磁盘日志已检查，无残留），建议轮换。

2026-10-28 DEV-055：复用 e2e-alice。为做真实设备读取，临时启动 DEV-048 合成设备 Worker（`~/.foundry/dev048-acceptance/state`），在合成工作区 `ws_d4da0f57-8b07-40e2-b85d-54f813982f19` 新建一个 Codex 会话 `sess_1793120845188154104`（原样回复路径，未运行工具），并在 `dev055/`、`dev055-after/` 下写入小型合成文件。验证结束后 daemon 与其执行宿主已停止，20 MiB 测试文件已删除；认证只在临时浏览器中，未入库。

2026-10-28 编排会话：DEV-054 的工具输出曾回显 e2e-alice 测试密码，已用 `foundry-server users reset-password --password-stdin` 轮换（旧会话全部登出），新密码只写入仓库外 `~/.foundry/server/e2e-alice.password`（0600），未在任何输出中显示；公网登录核验新密码 200、错误密码 401。规则：会话不得打印配置/凭据文件、token 或登录脚本，只读取所需字段。

2026-10-28 DEV-060：复用 e2e-alice 在独立 headless profile（验后删除）登录日常 dev，在 DEV-048 合成工作区 `ws_d4da0f57-8b07-40e2-b85d-54f813982f19` 对合成会话“DEV048 ready 确认回复”做一次归档并 Undo 恢复，最终状态与操作前相同；密码仅由 shell 从仓库外文件读入表单，未输出。

2026-10-28 DEV-055 Phase 2：复用 e2e-alice（密码由编排轮换，只以不回显的方式读取）。DEV-048 合成设备 Worker 用已发布的 `.104` runtime 临时运行，合成会话 `sess_1793155947693648643` 只读取 `/tmp/dev055-outside/` 下的合成文件（含假密钥和指向 `~/.ssh/known_hosts` 的链接，后者只验证被拒绝）。开关曾在合成设备上关闭后恢复为开启。daemon 与其执行宿主已停止，浏览器关闭；认证信息未入库。

2026-10-28 DEV-068：复用 e2e-alice，在 DEV-048 合成工作区 `ws_d4da0f57-8b07-40e2-b85d-54f813982f19` 临时设置工作区默认智能体，做 API 与浏览器验证，结束后已清空。没有新建会话，也没有运行模型；密码只由脚本从仓库外文件读取，未输出；临时 cookie 已删除并登出。

2026-10-29 发布验收（DEV-050–068，用户 2026-10-28 委托 Agent 准出）：复用 e2e-alice（密码只由脚本从仓库外文件读取，cookie 在临时目录、验后登出并删除）。DEV-048 合成设备 Worker 用已发布的 `.1793191889` runtime 临时运行，验后停止；在 DEV-048 合成工作区新建一条 Codex 会话 `sess_1793202140770104457`（8 个短回合，验后归档），只写 `/tmp` 与合成工作区内的小型合成文件（验后删除）。临时调整过的设置均已恢复：设备 “从会话打开工作区外文件” 恢复开启，工作区默认智能体恢复为空，合成设备代理设置已清除；本机临时 CONNECT 代理只监听 127.0.0.1，验后关闭。真实设备、用户会话与设置未改动。

2026-10-29 DEV-073：DEV-048 合成设备 `dev_1d7e8a04-44f5-4865-a650-c10939fd5c65` 的配对凭据曾两次出现在工具输出中，已用 e2e-alice 的一次性配对令牌重新配对轮换（设备 id 不变）；旧凭据访问 API 返回 401，新凭据 200，两者都未输出。新凭据仍只在仓库外的合成 Worker 状态目录。验证中临时运行该 Worker（验后停止，含其执行宿主），在合成工作区新建一条 Codex 会话 `sess_1793214221359754288`（一个短回合）；设备“从会话打开工作区外文件”开关测试后已恢复开启。密码只由脚本读入，cookie 已登出删除。

2026-10-29 DEV-076：复用 e2e-alice，新建合成设备 `dev_faace23c-1e1c-43c7-bb2d-9c6c3238e5a1`（DEV076 synthetic services）与工作区 `ws_eb2f887a-5546-42fd-bbcb-0511370a765a`（DEV076 services (synthetic)），私有 Worker 状态在仓库外 `~/.foundry/dev076-acceptance/`；配对令牌只经文件传给 setup、未输出，用后删除。合成 Codex 会话 `sess_1793217793937550357` 在该工作区启动 `dev076-svc/server.js`（127.0.0.1:18476，静态页 + WS echo）并用 `register_service` 登记 “DEV076 echo”。密码只由脚本读取，cookie 验后登出删除。不改本人任何 Workspace、映射或进程。

2026-10-29 DEV-075：复用 e2e-alice（密码只由脚本从仓库外文件读取，cookie 在 0700 临时目录，验后登出并删除）。DEV-048 合成设备 Worker 临时用当前工作树构建运行，验后停止（含执行宿主）。在合成工作区 `ws_d4da0f57-…` 写入合成静态页 `dev075/page.html`，新建一条 Claude 会话 `sess_1793219191813911387`（一个回合，用 agent-browser 截图 3 张）；这 3 张截图作为该会话的画面保留在合成工作区 `.foundry/attachments/frames/` 下，供人工验收。浏览器使用独立临时 profile，验后删除。真实设备、用户会话与设置未改动。

2026-10-29 DEV-078：复用 e2e-alice，只读验证聊天页布局（密码只由脚本从仓库外文件读取，未输出；cookie 只在临时 headless 浏览器上下文中，验后登出）。只打开 DEV-048 合成工作区 `ws_d4da0f57-…` 与 DEV-076 合成工作区 `ws_eb2f887a-…` 的既有会话和页面，点开文件/画面详情；未发消息、未运行模型、未新建或修改任何业务对象。部署前的验证在浏览器内把静态资源替换为本地构建，API 仍走真实 dev。

2026-10-29 DEV-081：复用 e2e-alice（密码只由脚本从仓库外文件读取，未输出；cookie 在 0700 临时目录，验后登出并删除）。DEV-048 合成工作区位于 `~/.foundry/` 下，Worker 视其为私有路径，不会验证其中任何路径。因此为 DEV-048 合成设备新增合成工作区 `ws_833f54ee-95bb-40ed-8b55-3a4442b65d21`（`~/dev081-synthetic-workspace`，内有 shell 写入的合成目录与说明文件）。在其中新建一条 Codex 会话 `sess_1793263040154419599`（一个回合，原样回复，不用工具）；另在 DEV-048 工作区留下一条同内容的会话 `sess_1793262521585436526`（因上述私有路径原因没有引用）。合成设备 Worker 临时用当前工作树构建运行，验后已停止（含执行宿主）。没有改动用户本人的工作区、设备或会话；只读核对了用户报告中的那条会话的回答与文件账本。

2026-10-29 DEV-079 P1：复用 e2e-alice（密码只由脚本从仓库外文件读取，未输出；cookie 在 0700 临时目录，验后登出并删除）。DEV-048 合成设备 Worker 以独立 `systemd-run --user` 单元临时运行（已发布 runtime），验后停止。在合成工作区 `ws_d4da0f57-…` 新建 4 条 Codex 合成对话（提问、`cat /etc/shadow` 等预期失败的只读命令、一个不存在的模型），从「待处理」页回复其中一条；验后 4 条全部归档。只读命令未使用 sudo；`sudo -n true` 在该机免密成功，未做任何改动。浏览器为 Foundry 启动器的 headless Chromium，独立上下文。

2026-10-29 DEV-082/083：复用 e2e-alice（密码只由脚本从仓库外文件读取，未输出；cookie 在 0700 临时目录，验后登出并删除）。DEV-048 合成设备 Worker 以 `systemd-run --user` 临时运行，先用已发布 runtime，DEV-083 时改用本项构建，验后停止（含执行宿主）。在合成工作区 `ws_d4da0f57-…` 新建一条 Claude（外部连接，low）合成对话 `sess_1793275417660833114`，只执行 `sleep`，验后归档。另用 `scripts/scratch-stack.sh` 起了空库合成栈 `dev082`（私有源码副本、本机 Codex 登录、合成工作区 `/tmp/dev082-ws`），其中写入的合成压缩记录已标明为合成数据，栈验后删除。真实设备、用户会话与设置未改动。

2026-10-29 DEV-089：复用 e2e-alice（密码只由脚本从仓库外文件读取，未输出；登录只在临时 headless 浏览器上下文和 0700 临时目录的 cookie 中，验后删除）。DEV-048 合成设备 Worker 以 `systemd-run --user`（`dev089-dev048-worker`，已发布 runtime）临时运行，验后停止（含执行宿主）。在合成工作区 `ws_d4da0f57-…` 新建 6 条 Claude（外部连接，low）合成对话，只执行 `sleep`，其中 3 条经后台任务停止接口停止了前台 `sleep`；验后归档。页面静态资源在浏览器内替换为本项构建，API 走真实 dev。真实设备、用户会话与设置未改动。

2026-10-30 DEV-091：没有使用真实账号。回调用 `DEV091_CALLBACK_FIXTURE` 测试夹具：临时 DB、合成用户和合成 Cloudflare 提供方，在真实 Chromium 中验证。卡片用 `scripts/scratch-stack.sh` 的空库临时栈 `dev091`（`SCRATCH_SOURCE_DB` 指向空库，`FOUNDRY_INTEGRATIONS=off`），在 scratch-admin 名下写入合成账号 `synthetic.user@example.invalid`，200 项权限，没有 grant 或令牌。验证后栈已删除。

2026-10-30 DEV-055 步骤 8 复验：复用 e2e-alice（密码只由脚本从仓库外文件读取，未输出；登录只在临时 headless 浏览器上下文中，验后登出）。DEV-048 合成设备 Worker 以 `systemd-run --user`（`dev055-recheck-dev048-worker`，已发布 runtime，`FOUNDRY_STATE_ROOT` 指向其仓库外状态目录）临时运行，验后停止。只打开既有合成会话 `sess_1793155947693648643`，没有新建会话、发送消息或运行模型。设备“从会话打开工作区外文件”开关临时关闭，测完恢复开启。真实设备、用户会话与设置未改动。

2026-10-30 DEV-095：复用 e2e-alice（密码只由脚本从仓库外文件读取，未输出；cookie 和浏览器 profile 在临时目录，验后登出并删除）。DEV-048 合成设备 Worker 以 `systemd-run --user`（`dev095-dev048-worker`，已发布 runtime）临时运行，验后停止（含执行宿主）。在合成工作区 `ws_d4da0f57-…` 新建合成父会话 `sess_1793327509711466830`，由它建了子会话 `sess_1793327520331970061`（Claude，只执行 `sleep` 和一段无工具的文字回答），验后都已归档。真实设备、用户会话与设置未改动。

2026-10-30 DEV-098：复用 e2e-alice，只读验证聊天页右侧卡片（密码只由脚本从仓库外文件读取，未输出；登录只在临时 headless 浏览器 profile 中，验后登出，profile 已删除）。只打开 DEV-048 合成工作区 `ws_d4da0f57-…` 中已归档的合成会话 `sess_1793202140770104457`；没有发消息、没有运行模型，也没有新建或修改业务对象。

2026-10-31 DEV-106：复用 e2e-alice（密码只由脚本从仓库外文件读取，未输出；cookie 在临时目录，验后登出并删除）。DEV-048 合成设备 Worker 以 `systemd-run --user`（`dev106-dev048-worker`，当时的已发布 runtime）临时运行，验后停止。在合成工作区 `ws_d4da0f57-…` 新建两条 Claude（外部连接，low）合成会话，只执行 `sleep`（后台 300/420 s），验后已归档。真实设备、用户会话与设置未改动。

2026-11-03 DEV-107：部署后用 e2e-alice 真实浏览器在设备页移除三台离线合成设备 DEV048（`dev_1d7e8a04-…`）、DEV053（`dev_2682e76d-…`）、DEV076（`dev_faace23c-…`），其工作区与会话随之删除；e2e-alice 现只余 DEV023 合成设备（承载其助理工作区）。仓库外的 `~/.foundry/dev048-acceptance/`、`~/.foundry/dev053-proxy-acceptance/` 本地状态未删（移除设备不删本机文件）。浏览器为临时上下文，密码仅由脚本从文件读取、未输出。

2026-11-08 DEV-147：复用 e2e-alice（密码只由脚本从仓库外文件读入登录表单，未输出；headless Chromium 独立上下文，验后登出）。只打开其既有会话 `sess_1794014494961809154`，在浏览器内替换 `GET /api/agent-session-threads/…` 的事件为两轮合成空答；未写库、未发消息、未运行模型。用户本人会话 `sess_1793699947780564649` 只读读取 Server DB 事件；byte-dev 上的 Codex rollout 经本人允许用 compute lease 只读 grep（未放代码、未构建），lease 已释放。

2026-11-12 DEV-189：复用 e2e-alice 做 Web 真实浏览器截图（headless Chromium，独立会话，验后登出、清 cookie、关闭浏览器并删除临时目录）。为核对登录请求的 Origin 头，`agent-browser network requests` 意外带出了登录请求体；随即用 `foundry-server users reset-password --password-stdin` 轮换 e2e-alice 密码并让旧会话失效，新密码只写入 0600 的仓库外 `~/.foundry/server/e2e-alice.password`，未输出。重新登录后确认 `/api/auth/login` 为 200 且请求含 `Origin: https://dev.foundryapp.app`；设备页只拦截 `GET /api/foundry-data` 渲染一台重连、一台离线设备，未写服务器数据。

2026-11-12 DEV-191 executor：复用 e2e-alice（密码只由 agent-browser 从仓库外文件读入 auth vault，未输出；验收后删除 vault、登出并关闭浏览器）。只打开助理设置的“用哪个模型”页：先确认无 executor 覆盖时显示“沿用工作区或全局”，再通过同源 API 临时写入一个合成覆盖并刷新确认 UI 显示 `Codex Local / gpt-6.1-terra`，最后用页面“改回沿用工作区或全局”与共享保存按钮清除并回读确认 `executionModels` 已不存在。另在 390×844、深色模式下确认按钮和说明文字均在视口内且页面无横向溢出。没有发消息、运行模型、修改工作区或其他助理设置。

2026-11-13 DEV-223：复用 e2e-alice（密码只由脚本从仓库外文件读入，未输出；cookie 在 0700 临时目录，验后登出并删除）。DEV-148 合成设备 Worker（`dev_a870ddf7-…`，承载 e2e-alice 的助理工作区）以 `systemd-run --user`（`dev223-dev148-worker`，已发布 runtime `.1794580954`）临时运行，验后停止（含之前遗留的执行宿主）。向 e2e-alice 的助理发两条合成收件消息（Codex 只答 “OK”），在其 AGENTS.md 说明里写入合成编辑与一行合成改动，最后用「采用默认」恢复为默认说明。另用空库 scratch 栈 `dev223`（scratch-admin、合成工作区 `/tmp/dev223-ws`、`/tmp/dev223-channel`、合成通道），验后整栈与合成目录已删除。本人账号未读写。
2026-11-19 DEV-315：复用 e2e-alice（密码只由脚本从仓库外文件读取，未输出；cookie 在 0700 临时目录，用后删除）。在 e2e-alice 名下新增合成设备 `dev_881ccb3c-2f85-4c77-8e61-85d0065a5b79`（VM-4-8-debian，隔离 HOME 与 state，`FOUNDRY_STACK=dev315alice`）与合成工作区 `ws_1866c86f-d416-402c-a4a1-68ae8961dd1e`（临时路径）；Codex 会话与注释消息经 API 运行，浏览器只读复现。四个测试会话已归档（`arch_01a1f25c-35c5-794b-b41e-0c7c6cf09cf8`）；设备与工作区保留，待本人决定是否清理；隔离 Worker 已停止，凭据副本已删除。

2026-11-21 DEV-322（未完成，受阻）：复用 e2e-alice（密码只由脚本从仓库外文件读取，未输出；cookie 在 0700 临时目录，验后登出并删除）。DEV-048 合成设备已于 DEV-107 移除，改用 DEV-148 合成设备 `dev_a870ddf7-…` 与其合成工作区 `ws_68dbe9ca-7d89-47d2-97ce-7d0a9fe83384`（dev148-synthetic-workspace）。Worker 以 `systemd-run --user`（`dev322-dev148-worker`，dev 当时提供的 runtime `0.5.7-dev.375.g7df58eb4.local.1795190952`，与 `/api/worker/release` 的包逐文件一致）临时运行，验后停止（含其执行宿主；另停掉了 2026-11-19 起遗留的该设备旧执行宿主）。该设备的 Claude 本机登录不可用，临时在其仓库外状态目录装上内置 Limen 扩展并做了一次连接验证，结果是 Limen 周额度已用完（quota_exhausted），随即移除扩展。没有新建会话、没有发消息；真实设备、用户会话与设置未改动。

2026-11-21 DEV-322（改用临时栈，通过）：没有使用 dev 上的账号。在 `scripts/scratch-stack.sh up dev322 --egress` 的数据库副本中，只在副本里重置了本人账号的密码并以本人身份登录，使用本人的 hell-tw 模型服务，并通过 API 把它启用到新配对的临时设备上。临时 Worker 以本人身份配对（需加 `--share-system-account`），工作区建在实例目录下。会话从 Web 输入框发起（`source=chat`），只运行 `sleep`/`echo`。验后执行了 `worker stop` 和 `down`，并按 ExecStart 核对后手动停止了脚本漏停的执行宿主单元。截图和事件时间线在仓库外的 `/tmp/dev322-e2e/`。dev 的数据库、本人的会话和设备、sg-chaos 的 Worker 都没有改动。

2026-11-24 助理端到端实测（事项 `pai_4f6caa92…`，报告 `.foundry/reports/assistant-live-e2e-20261124.md`）：复用 e2e-alice（密码只由脚本读取，未输出；cookie 在 0700 临时目录，验后登出删除）。DEV-148 合成设备 `dev_a870ddf7-…` 用 dev 发布的 runtime `.395.local` 以 `systemd-run --user`（`e2elive-dev148-worker`）临时运行，验后停止（含执行宿主）。新建三个名字带「测试」的合成工作区（交易服务测试 `ws_313944e0-…`、NAS工具测试 `ws_520f0d4c-…`、个人事务测试 `ws_7ab9c917-…`，目录 `~/e2e-alice-test-20261124/`），向 e2e-alice 的默认助理发 13 条合成请求；验后会话与工作区已归档、事项已关闭归档、目录已删除。该设备凭据曾出现在工具输出中，已用一次性配对令牌重新配对轮换（设备 id 不变）。本人账号未读写。

2026-11-24 助理复测（生产同款配置，报告同上「复测」节）：e2e-alice 默认助理的 `runDefault` 与帮手 `executor` 改为 `limen_default` / opus / high 并**保留**；为此在 DEV-148 合成设备状态目录装了内置 Limen 扩展（与 sg-chaos 共用系统账号的 `limen` 客户端，用的是本人的 Limen 额度）。Worker 以 `e2elive2-dev148-worker` 临时运行，验后停止（含执行宿主）。合成工作区 `ws_564149c3-…`、`ws_b49ecc17-…`、`ws_5bc83639-…`（目录 `~/e2e-alice-test-20261124b/`）及其会话、事项验后已归档，目录已删除。本人账号未读写。

2026-12-03 DEV-351：复用 e2e-alice（密码只由脚本从仓库外文件读取，未输出；独立 headless Chromium 上下文，验后均已调用 `/api/auth/logout` 登出关闭）只读核验 dev Server `222eba8aa1b8` / `bb15bbcb90c8`、Web `26ea7764ceb86ba9` / `8e73dd9e1b8215b1`：确认实时 `/api/foundry-data?fields=builtinSkills` 返回 `antigravity` 的 `foundry` 与 `foundry-orchestration`，并在浏览器内只读叠加合成 Antigravity profile 验证 `/chats` 新占位文案、1280×800 亮色 `/` 补全菜单（含内置/官方/工作区 Skill、过滤回车补全）与 390×844 暗色无横向溢出。未新建会话、未发消息、未运行模型；本人账号与真实工作区未改动。
2026-12-03 DEV-352：复用 e2e-alice（密码只由脚本从仓库外文件读取，未输出；独立 headless Chromium 会话验后登出关闭）只读核验 dev Server `18462bfc6720` 与 Web `e3b97692e85a3629` / `28dc889d2a483996` / `66acd2b927f745c6`：确认 `PUT /api/devices/{id}/provider-proxies/{pid}` 路由生效（未知设备返回 404），以及 `/model-providers/subscriptions` 行头移除重复 `Account & defaults`、展开面板左右双栏与 `ModelCombobox`/`SelectMenu`/`InfoRow` 对齐，亮/暗 1280×900 与 390×844 均无横向溢出；未新建会话或改动 e2e-alice 业务数据。
2026-12-05 DEV-357：复用 e2e-alice（密码只由脚本从仓库外文件读取，未输出；独立 agent-browser Chromium 会话验后调用 `/api/auth/logout` 登出关闭）只读核验 dev Server `cdef5151c504` 与 Web `da080ce0b3ffaefc`：确认 live `GET /api/foundry-data` 返回 9/9 条会话均含不可变 `createdAt`，`/assistants/asst_3fc8b4a2107893e6b1e36425a39aacdb` 页头显示新 3 态徽章（无旧 `Running`/`运行中`），并在 `/pending` 通过浏览器路由只读叠加合成 `reminder`/`digest` 条目核验提醒徽章、原事项链接、每日小结与「知道了」按钮；桌面 1280×800 亮色与移动 390×844 暗色均零横向溢出、零 page error；未写库、未发消息、未改动本人账号或 e2e-alice 业务数据。
2026-12-10 DEV-415：复用 e2e-alice（密码只由脚本从仓库外文件读取，未输出；独立 headless Chromium 会话验后调用 `/api/auth/logout` 登出关闭）只读核验 dev Server `d9bb62fe0b87` 与 Web `c91e098ae66ccc1d`：确认 `/version.json` 一致，通过浏览器内只读路由叠加合成 `item_done` 结项卡与已结项事项，在桌面 1280×800 亮色与移动 390×844 暗色下核验助理首页（`Needs you` 结项行与弹窗、`Items` 未读已结项前置在 `Finished 1` 之上）及 `/pending` 结项卡片，零横向溢出、零 page error；未写库、未发消息、未改动本人账号或 e2e-alice 业务数据。
2026-12-10 DEV-416 / DEV-415 复审：复用 e2e-alice（密码只由脚本从仓库外文件读取，未输出；独立 headless Chromium 上下文验后调用 `/api/auth/logout` 登出关闭）只读核验 dev Server `677c77661c9c`、Web `d535fb21cdcf019b` 与 Worker `0.5.7-dev.811.gdff78a08.local.1796897308`：在浏览器内只读叠加 `sg-chaos` 真实 `readAntigravityCatalog("antigravity_local")` 返回的 8 模型目录，在 1280×800 亮色与 390×844 暗色下核验 `/chats` 的 `Gemini 4 Carbon` `Effort` 菜单（`Low`/`Medium`/`High`）、从 `Neon (Extra)` 切到 `Carbon` 自动回退 `High`、`Orchestrator (Carbon)` 隐藏 `Effort` 行及零横向溢出；未写库、未发消息、未改动本人账号或 e2e-alice 业务数据。

2026-12-07 DEV-373：DEV-148 的 e2e-alice 测试设备已绑定 Antigravity 本地 profile `antigravity_local`。经本人同意，隔离 profile 复用了已授权的登录状态和 Antigravity 订阅额度。只保留登录所需文件和 profile 绑定，不复制对话、brain 或日志。更新 Worker 后通过设备的 profile 列表确认状态为 `healthy`。登录状态保留，后续可以用此测试设备回归 Antigravity，测试数据写入 e2e-alice。

### Server-held connector replay fixture (DEV-381 / DEV-378)

The data-only extension and loopback upstream live in [scripts/e2e/fixtures/connector-replay](../../scripts/e2e/fixtures/connector-replay). Install the directory with `foundry-worker extension add` on the isolated DEV-148 e2e-alice Worker using its own state root. Run `node scripts/e2e/fixtures/connector-replay/upstream.mjs 31987` on that device. The service accepts connections only on `127.0.0.1` and logs the status and synthetic marker for writes.

In e2e-alice, create or reuse the **DEV-381 synthetic replay** extension instance, using device networking via the DEV-148 device and `http://127.0.0.1:31987`. The Server holds the instance; the Worker reaches its loopback upstream. Bind it to the DEV-148 synthetic workspace, and set that account to Write in the specific e2e-alice Assistant’s permission package. A named Assistant has its own package. Preserve unrelated bindings and permissions. The fixture contains no credentials or real data.

Have an Assistant helper make one POST to `$REPLAY_FIXTURE_BASE/fixture/write` with the bearer stand-in `$REPLAY_FIXTURE_TOKEN`, `Content-Type: application/json`, and a unique JSON body such as `{"marker":"DEV381-live-abc123"}`. A pending card and zero upstream POSTs are expected. Relay the test person's exact reply `写` to the helper and confirm the card and zero count persist. Have the Assistant hand over the card, then explicitly use Allow in the e2e-alice Needs you UI. Confirm one 201 in both the upstream journal and the Server replay log, and confirm a second approval adds zero writes. Stop the fixture service and close the isolated browser. Keep the fixture files for reuse.

2026-12-19 DEV-423：复用 e2e-alice（密码只由脚本从仓库外文件读取，未输出；验后登出）。常驻的 DEV-148 合成设备 Worker（`dev410-alice-worker.service`，`dev_a870ddf7-…`）更新到 `0.5.7-dev.901.gb0a8203b.local.1797680020`（`package-versions/` 下，`worker-run.sh` 原件留作 `worker-run.sh.pre-DEV-423`）。在合成工作区 `ws_68dbe9ca-…` 各开一个隐私 chat（Claude `limen_default`、Codex `codex_local`、Antigravity `antigravity_local`），验后经 Done 彻底删除；另向默认助理发一条合成收件消息（只答 PONG）。Codex 本机账号额度用尽至 2027-01-09。本人账号未读写。

2026-12-29 DEV-434：复用 e2e-alice（密码只由脚本从仓库外文件读取，未输出；验后登出）和常驻的 `dev410-alice-worker.service`。在合成工作区 `ws_68dbe9ca-…` 用 `limen_default` 的 Haiku 5.5 开两组主会话各带两个子会话（`sess_1798555332897753370`、`sess_1798556486678725977`），验后归档。本人账号未读写。

2027-01-01 DEV-436：复用 e2e-alice（密码只由脚本从仓库外文件读取，未输出；验后登出）和常驻的 `dev410-alice-worker.service`。在合成工作区 `ws_68dbe9ca-…` 用 `limen_default` 的 Haiku 5.5 开隐私聊天，各一轮（只答 PONG），随即 Done 彻底删除。本人账号只读查询，未写入。

2027-01-01 DEV-437：复用 e2e-alice（密码只由脚本从仓库外文件读取，未输出；每次验后登出）和常驻的 `dev410-alice-worker.service`（先单独换上新 Worker 包，原件 `worker-run.sh.pre-DEV-437`）。新建合成工作区 `ws_66ae5ac9-…`（`~/e2e-alice-private-trace-test/ws`）和本机假的日志服务、git 远端（回环地址 9418、9419），用 `limen_default` 的 Haiku / Opus 和 `antigravity_local` 跑普通与隐私聊天，验后工作区、目录和假服务已删除。Codex 账号额度用尽至 2027-01-09。本人账号未读写。
