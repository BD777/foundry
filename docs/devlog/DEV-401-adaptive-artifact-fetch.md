# DEV-401 产物取回：慢 Server 下自适应并可续传

2026-12-08 夜间，runner 产物从 CanWendeMac-mini 取回 sg-chaos 反复失败：4 次构建取回和 1 次 `--fetch-only` 失败，成功的 28 MB Server 产物也要 134–147 s。

## 原因

`scripts/lib/remote-fetch.mjs` 经 dev Server 的 `/api/mcp` 按 4 MB 一片、多片并行地读设备上的文件，每片 `AbortSignal.timeout(120_000)`。dev Server 负载高时有的片 120 s 内答不完，抛出 `TimeoutError: The operation was aborted due to timeout`。重试逻辑只把含 `timed out` 的文本当作可重试，这条错误不匹配，于是同一大小的片重试几次后整个取回失败，已经下载的部分也全部丢弃，下一次从头来。

部署会话同晚的实测（取回 DEV-399/397 产物时）：4 MB 的 `get_file` 即使只有 2 路并行也在整 120 s 处超时，64 KB 和 1 MB 的读取正常（最后一个 1 MB 片耗时 27 s）；旧的 `retryable()` 也不认 `AbortSignal` 抛出的 DOMException（“aborted due to timeout”），所以这些片从不重试。

## 修复

`remote-fetch.mjs`：

- **超时与中止按片处理**：请求自身的超时或中止（`TimeoutError`、`AbortError`、`The operation was aborted`、HTTP 客户端的 `UND_ERR_*TIMEOUT`）归为“慢”，不再原样重试。设备错误和连接中断仍按原来的退避重试。
- **自适应**：一片超时后，该片按一半大小拆成两片重新请求；并把之后的片大小与同时在途的片数各减半（片不小于 256 KiB，在途至少 1；两次收缩至少间隔 10 s，避免同一次拥塞里连续收缩）。连续 8 片成功后在途数加一，回到起始值为止。起始值沿用原来的（4 MB 片 2 路，小片 12 路）；首片探测超时时降一档片大小，并以 2 路开始。最小片超时 `REMOTE_FETCH_RETRIES`（默认 6）次后才失败。
- **续传**：调用方给出文件的 sha256（`remote-build.sh` 已有设备端算好的值）时，已完成的字节区间和数据保存在 `~/.cache/foundry-remote-fetch/<sha256>/`（`REMOTE_FETCH_CACHE` 可改），区间表约每 2 s 和结束时写盘。取回失败或进程被杀后再运行（包括 `--fetch-only`），只请求缺的区间；设备上的文件大小变了就丢弃旧数据。3 天没动的缓存目录在下次运行时清理。
- **记住有效的片大小**：首片探测因超时而降档时，把落到的片大小写进 `~/.cache/foundry-remote-fetch/piece-size.json`（一天内有效），下次运行直接从该大小开始，省下超大探测片白白等的 120 s。
- **校验**：取完后算整个文件的 sha256，与给定值不符就删掉缓存并退出非零（提示“arrived damaged”）；通过后文件移到目标位置并删除缓存目录。没有给 sha256 时与以前一样直接写目标文件，不缓存。
- 服务器短答一片（没到文件尾）时再补取缺口，最多 5 轮。

`remote-compute.sh` 的 `download` 多接受一个 sha256 参数，`remote-build.sh` 传设备端算出的 `build-out.tgz.sha256`；`where-things-live.md` 说明了行为。

## 验证

- `scripts/test-remote-fetch-adapt.mjs`（新，8 项，对一个会变慢、中止、失败的模拟 Server 运行真实脚本）：4 MB 都答不过时用 1 MiB 片，在途不超过 2；第一片之后超过 1 MiB 的都超时时，片大小 4 → 2 → 1 MiB、在途降到 1，文件逐字节一致；只有一片超时时先整片请求、再按一半请求；连接被重置会重试；第一次运行在 Server 开始挂起后因重试用尽而失败并保留已完成区间，第二次运行打印 `resuming`、只请求缺的字节、结束后缓存目录被删除；某一片被损坏时 sha256 校验失败、缓存被丢弃、不留输出文件；没有 sha256 时不使用缓存。加上原有的 `test-remote-fetch-retry.mjs`，在 CanWendeMac-mini 上连续 5 次 9/9 通过（超时 1 s）。已加入 `scripts/run-script-tests.mjs`。
- 真实传输（CanWendeMac-mini → sg-chaos，经当晚非常慢的 dev Server）：28 MiB 随机文件，31 次请求，1 次超时，片缩到 1 MiB，714 s 取完，sha256 与设备端一致；旧脚本遇到这次超时会失败。
- 真实续传（同一条链路）：12 MiB 随机文件取到已保存 4 MiB 时杀掉进程（`kill -9`），再运行同一条命令：打印 `resuming, 4194304 of 12582912 bytes already on disk`，只请求缺的部分（共 3 次请求，52 s），结果 sha256 与设备端一致，缓存目录随即删除。

## 验收

1. Server 慢或设备取回中途失败时，`scripts/remote-build.sh <lease> --fetch-only --out <空目录>` 不再整次失败：日志出现 `the server is slow; …` 后继续，结束时 `SHA256SUMS verified`。
2. 取回被打断后再运行同一条命令，日志出现 `resuming, N of M bytes already on disk`，不从头下载。

## 限制

- 吞吐受限于 dev Server 与设备之间的链路：28 MiB 当晚要 714 s。本修复让取回在慢的时候完成，不让它变快；Server 负载本身另见 CHAT-9。
- 缓存按 sha256 保存，在运行 `remote-build.sh` 的机器上；3 天没动的目录在下次运行时清理。
