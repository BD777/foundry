# DEV-403 Server 重启后运行中的智能体 Foundry MCP 断连

2026-12-09 04:38:39–41Z dev Server 交接重启，`sess_1796719805819730050`（Claude，byte-dev）04:39:29Z 的 Foundry MCP 调用报 `ECONNRESET: The socket connection was closed unexpectedly`，此后同一回合的调用全是 `MCP server "foundry" is not connected`。本人的会话在更早的重启后也这样，到下一回合才恢复。

## 排查

**会话的 Foundry MCP 走哪条路。** Claude Code 用 HTTP MCP 连 `http://127.0.0.1:<端口>/api/mcp`：这是 Worker（或执行宿主）里的本机转发器（`startServerMcpForwarder`，`serverMcpURL` 改写会话的 MCP 地址），转发器再连 Server。Server 的 `/api/mcp` 只收 POST，每次调用是一个独立请求（没有 MCP 会话、没有 SSE 流），交接时旧进程按 `serving.stop` 先停止接收、等待新连接、排空在途请求，日志里 23:38:40 仍有一个 12.7 s 的 MCP 调用在关闭期间正常答完。所以“旧进程退出后长连接失效”不是这条路径的问题。

**会话自己的 MCP 日志给出了现场**（byte-dev，`~/.cache/claude-cli-nodejs/<项目>/mcp-logs-foundry/`，每次连接一个文件）：

- `04:39:29.463Z` 的文件：`Initializing HTTP transport to http://127.0.0.1:19693/api/mcp`，随后 14 ms 内 `ECONNRESET`；Claude 约每 0.5–1.5 s 重连一次，**每次都在 4–30 ms 内被重置**，持续约 90 s（到 04:41:00 才连上，耗时 1006 ms）。
- 同一个会话更早的 `04:08:23Z`（42 次失败）和 `04:37:04Z`（24 次失败，在 04:38:39 的交接之前）有同样的重置风暴。所以这不是重启特有的：重置发生在会话到转发器这一段，重启只是常常伴随一阵并发的 MCP 重试。
- 文件里记录的会话环境：`HTTP_PROXY=http://127.0.0.1:12263`、`HTTPS_PROXY` 同值、`NO_PROXY=dev.foundryapp.app`。**NO_PROXY 只排除了 Server 的域名，没有回环地址**，所以会话对 `127.0.0.1:19693` 的请求被送去了 12263 这个设备共享的出口代理（byte-dev 上由 limen 提供）。

**在 byte-dev 上复现**（只读，访问转发器自己的 404 路径，不碰 Server）：

| 路径                | 并发                               | 结果                                              |
| ------------------- | ---------------------------------- | ------------------------------------------------- |
| 直连转发器          | 100 并发 × 400 次，两轮            | 800 次全部 404（到达转发器），0 次重置，约 160 ms |
| 经 12263 代理       | 1–2 并发 40 次                     | 全部正常                                          |
| 经 12263 代理       | 5 并发                             | 40 次中 7 次 ECONNRESET                           |
| 经 12263 代理       | 10 并发                            | 23 次 ECONNRESET                                  |
| 经 12263 代理       | 20–50 并发                         | 33 次 ECONNRESET                                  |
| 经 12263 代理       | 100 并发 × 400 次，两轮            | 396 和 390 次 ECONNRESET                          |
| `/api/mcp`，20 并发 | 直连 20/20 成功；经代理 13/20 重置 |                                                   |

单个请求经代理是通的（所以平时看不出来）。出口代理是整台设备的共享中继，byte-dev 上有几十个会话，会话开始一回合、Server 重启后一起重连时，回环请求在中继里一并被重置。Claude Code 的 MCP 客户端遇到传输错误把 foundry 标成断开；在同一回合里它的重连也撞在同一阵重置里，所以整个回合都不通。

## 原因

Foundry 在会话里给的 Foundry MCP 地址是 Worker 的回环转发器，但会话进程继承的代理设置（`HTTP_PROXY` 加只列了 Server 域名的 `NO_PROXY`）会把回环请求也送给设备的共享出口代理。该代理对回环目标在并发超过几个时就重置连接。NO_PROXY 不含回环是设备本身的代理配置（`foundry-worker proxy set --no-proxy dev.foundryapp.app`），Foundry 产生子进程环境时没有保证回环直连：`provider-proxy.ts` 的 `mergeSafeNoProxy` 早就为按提供方配置的代理加上回环，但默认路径（继承 Worker 的代理）没有。

## 修复

不改 Claude Code / Codex 的配置，只保证 Foundry 起的 Agent 进程环境里回环直连：

- 新增 `platform/loopback-no-proxy.ts`：`mergeLoopbackNoProxy`（回环在前，去重）和 `withLoopbackDirect(env)`：环境里有任何代理变量时，把 `NO_PROXY` 与 `no_proxy` 都设为含 `localhost,127.0.0.1,::1` 的并集；没有代理时原样返回，不复制调用方的环境。`mergeSafeNoProxy` 改为调用同一个函数。
- `spawnAgentProcess`（Codex 与受监督的 Claude 等 Agent 进程的起点，包括 macOS 守护和 Windows job 路径）起进程前应用 `withLoopbackDirect`；Claude 在 Worker 不监督时由 SDK 自己起进程，所以 `claude-launch.ts` 也在组装 `baseOptions.env` 时应用；`workerProxyEnvironment`（给 Worker 的子程序、技能与连接器的代理变量）也应用。
- 没有改的：Server 的交接逻辑（已经排空在途请求，没有证据表明它是问题）、转发器本身（每个请求新开到 Server 的连接，不复用连接）。

## 验证

`packages/worker/test/loopback-direct.test.mjs`（新，5 项，CanWendeMac-mini）：

- 环境规则：只有存在代理变量时才补回环；`NO_PROXY` 与 `no_proxy` 合并；`*` 保留；不改调用方的对象；`workerProxyEnvironment` 的结果含回环。
- 一个会重置回环流量的假出口代理 + 真转发器 + 真 Server 假体 + 读环境代理的客户端（undici `EnvHttpProxyAgent`，与 Claude Code 一样读 `HTTP_PROXY`/`NO_PROXY`）：作为普通子进程启动（对照），12 次调用没有一次成功、全部进了代理；经 `spawnAgentProcess` 启动，12 次全部 200，代理一次没收到。
- Claude 的启动环境（`claudeTurnOptions`，没有 Worker 监督时 SDK 自己起进程，不经 `spawnAgentProcess`）：给定带 `HTTP_PROXY` 和只列 Server 域名的 `NO_PROXY`，`baseOptions.env` 的 `NO_PROXY` 含回环。
- 转发器背后的 Server 在连接之间被替换（旧进程关闭，新进程占用同一端口）：客户端用保持连接的 Agent 连转发器，下一次调用成功（对照这条路径没有问题）。

## 验收

1. 更新 byte-dev 的 Worker 后，在一个运行中的 Claude 会话里同时让它连续调用 Foundry MCP（`list_sessions` 之类）并重启一次 dev Server：不再出现 `ECONNRESET`，`mcp-logs-foundry` 里没有 `Connection failed … (ECONNRESET)` 的重连风暴。
2. 在 byte-dev 上 `cat /proc/<claude pid>/environ` 的 `NO_PROXY` 含 `localhost,127.0.0.1,::1`。

## 限制

- 只对 Worker 起的进程生效；已经在跑的会话要到下一回合（新进程）才有新的环境。
- 没有查到出口代理自己为什么在并发 5 时重置回环请求（它是设备上的外部服务）；Foundry 不再把回环请求交给它。
- Claude Code 在传输错误后把 MCP 服务标成断开的行为是它自己的，Foundry 不改；这次的修复是不让这些错误出现。

## 无关的既有失败

`packages/worker/test/server-proxy.test.mjs` 的 “HTTPS proxy + HTTPS target retain certificate validation; SOCKS5h WSS uses remote DNS” 在 CanWendeMac-mini（Node 26.0.0）上失败：`ERR_INVALID_ARG_VALUE`。未打补丁的 main 上同样失败，与本项无关；本补丁相关测试（27 项）其余全部通过。
