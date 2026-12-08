# DEV-402 大回复经 WebSocket 的吞吐被固定窗口按往返次数卡死

2026-12-08 夜间，runner 经 dev Server 取回产物很慢：`operate_resource get_file` 1 MB 要 27 s，4 MB 超过 120 s 超时；而链路本身不慢（更早 28 MB 约 140 s）。DEV-401 让取回在慢的时候能完成，本项查慢的原因。

## 路径与逐段测量

请求链：调用方 `POST /api/mcp operate_resource` → Server 的 `operateResourceForMCP`（租约票据、操作记录写库）→ 设备 WebSocket 请求 `resource_operate` → Mac 上 Worker 的 compute 提供者 `getFile`（读文件、base64、`JSON.stringify`）→ Worker 的 `sendWebSocket` 回复 → Server 读循环收集 → MCP 响应。

测量都在 CanWendeMac-mini → dev Server（`https://dev.foundryapp.app`）上，只读、一次一个请求（Server 在 22:32Z 重启后 10–18 分钟，当时负载较轻）：

| 段                            | 测量                                                                                                      | 结论                                      |
| ----------------------------- | --------------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| 空操作往返（`run true`）      | 0.13–0.57 s                                                                                               | 请求、租约、Server 处理与设备往返本身很快 |
| Worker 读文件 + base64 + JSON | 4 KiB `get_file` 0.12–0.13 s，与空操作相同                                                                | 可忽略                                    |
| Server CPU                    | 取回 1 MiB 期间 `top` 约 7%（进程累计均值 31%，主要是启动后的初始化）                                     | 不是 Server CPU                           |
| 回复进 Server 后到响应结束    | 1 MiB 回复（1.4 MB 响应体）`body` 阶段 0.10–0.13 s                                                        | Server 装配与回写很快                     |
| 响应头到达前的等待            | 1 MiB：6.1–6.8 s，几乎全部时间                                                                            | 全部花在设备 → Server 的 WebSocket 回复上 |
| Mac → Server 往返             | TLS 握手 0.13–0.47 s（经本机代理，TCP 连接 2 ms），第一字节 0.19–0.74 s；RTT 约 0.07–0.13 s，抖动到 0.4 s |                                           |

随大小的时间（一次一个）：4 KiB 0.12 s、16 KiB 0.24 s、64 KiB 0.6–1.0 s、256 KiB 1.4–1.6 s（一次 6.9 s）、1 MiB 6.2–6.9 s、4 MiB 28.6 s。吞吐约 150 KiB/s（线上约 215 KB/s），**与大小成正比**，不是固定开销。

并发不加速：同时 1、2、4 个 1 MiB 的读取，各自耗时 8.8 s、15.5 s、32 s，合计吞吐一直是 120–130 KiB/s。限制是共享的，不是每个请求的。

## 原因

Worker 的可靠发件箱（`packages/worker/src/transport/transport.ts`，DEV-084）为了让慢上行链路上的心跳和小回复不被大消息堵住，把大于 16 KiB 的信封拆成最多 4 KiB 的 `reply_chunk`，并给“批量”流量一个**固定 32 KiB 的未确认窗口**：写出的分片要等服务器逐片确认才释放额度，且与排队的会话事件轮流写。`resource_operated` 不在“交互式回复”（文件读取、附件分片）之列，所以走这条受限路径。

固定窗口每个往返最多送出一个窗口：吞吐 ≈ 32 KiB ÷ 确认的往返时间。RTT 0.13 s 时是 250 KB/s，和测得的 215 KB/s 吻合；1.4 MB（1 MiB 回复的 JSON）要 43 个往返。确认变慢（Server 读循环忙、Mac 忙、链路抖动）时，吞吐按比例下降，反推：27 s/MB（约 38 KB/s）对应确认往返约 0.85 s，比现在测到的 0.13 s 大得多，符合当时 Server 重载（读循环忙）；那段时间的确认往返没有直接记录，是推算，不是测量。链路的带宽根本没有用上。

其他假设逐一排除：Server 每片只做追加、确认，不查库（`authorizeTarget` 对 `reply_chunk` 直接返回）；`wirerecord` 默认关闭；没有每片的操作记录行（每个请求一行，在请求结束后）；base64 和 JSON 的开销是 1.37 倍，不是 10 倍；4 个并发不增加吞吐；Server CPU 约 7%。

## 修复

窗口跟着链路走（`transport.ts`，`adaptWindow`）：

- 窗口从 `pacedWindowBytes`（32 KiB）起步，上限 `pacedWindowMaxBytes`（默认 1 MiB），下限不变。
- 每收到一个分片的确认，量出写出到确认的时间 L，并记下近 60 秒里最快的确认时间 base（没有排队时一个往返的代价）。L ≤ 1.25·base + 30 ms：没有排队，窗口增加刚确认的字节（每个往返翻倍）。L > 2·base + 100 ms：分片在路上排队，窗口减半，每个往返最多一次。其间不动。
- 新连接（`bind` / `unbind`）回到下限并清掉 base：新连接可能是另一条路由。
- 慢上行链路（10 KB/s）上只有窗口里第一片的确认很快，其余因排队都慢：窗口停在下限附近，行为同以前。事件的确认不参与调节（它们包含数据库存储时间）。

## 验证

`packages/worker/test/paced-window-adapt.test.mjs`（新，7 项，虚拟时间模拟带宽、往返和抖动；CanWendeMac-mini 上与 paced-window、large-envelope-pieces、reliable-session-transport、chat-image-transport 一起 41 项通过）：

- 130 ms 往返、5 MB/s：1.4 MB 的回复，固定 32 KiB 窗口 5301 ms，自适应 787 ms（6.7 倍），窗口开到 1 MiB 上限。
- 10 KB/s、400 ms 往返的慢上行：200 KB 的回复未确认字节峰值 38 913 B（下限 32 768 B 加一个分片），20.6 s 送完，理想值约 20.2 s。
- 1 MB/s、100 ms：6 MB 回复 6262 ms 送完（理想 6100 ms），峰值在途 296 KB（链路装得下约 100 KB，窗口追到约 3 倍后停住，不是 1 MiB）。
- 路由变慢（往返 6 倍、带宽 1/16）：窗口从 1 MiB 回到 32 KiB。
- 每第 7 个确认晚 300 ms：固定窗口 7006 ms，自适应 942 ms。
- 新连接回到下限；窗口始终在配置的上下限之内。

新增 `scripts/measure-compute-transfer.mjs`，复测同一组 `get_file` 耗时。

## 验收

这是 Worker 改动：补丁上线后，需要更新设备的 Worker 才生效。

1. 更新 CanWendeMac-mini 的 Worker 后，`FOUNDRY_SERVER_URL=… FOUNDRY_LEASE_TOKEN=… node scripts/measure-compute-transfer.mjs <lease> 65536,1048576,4194304`：1 MiB 的 `get_file` 应在约 1–2 s（此前 6–7 s），4 MiB 约 3–6 s（此前 28 s，慢的时候超过 120 s）；并行 4 个时合计吞吐应高于单个。
2. 同时跑一个活跃的会话（有事件流），回复的时间应只略有增加；会话事件的送达延迟不明显变长（DEV-084 的事件 p95）。

## 限制

- 窗口只在 Worker 一侧生效；Server 对每片逐一确认没有变。1 MiB 窗口时 Server 待发送的确认最多 256 条，远低于 `maxPendingReplies`（4096）。
- 上限 1 MiB 是保守值：真正的带宽时延积更大的链路还可以更快，需要时调 `pacedWindowMaxBytes`。
- 事件与回复仍然轮流写；窗口变大后，一个长回复期间事件排队的字节数也可以更多，但受同一套排队时延检测约束（排队时延超过 base 的两倍加 100 ms 就减半）。
- 没有改的：base64 + JSON 的 1.37 倍开销，以及不经 JSON 的二进制传输（不是瓶颈，改动大）。

## dev 发布与复测（2026-12-09）

Worker 包 `0.5.7-dev.712.g3f355f77`（PR #388，合并前先发 dev）。先只更新 CanWendeMac-mini，同一租约、同一 16 MiB 测试文件，经 dev.foundryapp.app 用 `scripts/measure-compute-transfer.mjs` 计时；同时让该设备上一个 Claude 会话连续执行 20 条命令产生事件流，事件延迟按事件 id 内 Worker 时间戳到服务器写入时间计算（含两机时钟差）。

| 项                   | 更新前（694）                           | 更新后（712）                            |
| -------------------- | --------------------------------------- | ---------------------------------------- |
| 1 MiB × 1            | 2.96 s                                  | 0.91 s                                   |
| 4 MiB × 1            | 11.91 s                                 | 2.57 s                                   |
| 1 MiB × 2 并发       | 5.49 / 5.68 s，合计 361 KiB/s           | 0.94 / 1.06 s，合计 1931 KiB/s           |
| 4 MiB × 2 并发       | 21.38 / 23.00 s，合计 356 KiB/s         | 4.73 / 9.38 s，合计 873 KiB/s            |
| 事件延迟（传输期间） | 89 条，p50 48 ms，p95 85 ms，最大 89 ms | 47 条，p50 39 ms，p95 80 ms，最大 117 ms |

事件延迟没有退化，随后更新其余在线设备（sg-chaos、byte-dev、byte-dev-sg、cottoncpp、limen-canada、lg-gram）；macbook 离线，仍为 659，重新上线后更新。
