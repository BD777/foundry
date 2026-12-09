# DEV-407 远程检查对 sg-chaos 的开销

2026-12-09 08:46Z 前后 sg-chaos（2 核，同时是 dev Server 的主机）load average 21、运行队列 20–26：`scripts/remote-check.sh` 上传树到 Mac 时同时跑着约 19 个 `node packages/worker/dist/foundry-cli.js resource operate …` 进程（DEV-399 的运行经 `run-bd.sh`）。本人感觉到的是切换事项变慢。

## 原因

`scripts/lib/remote-compute.sh` 的每一次设备调用都是一串新进程：`args_command`/`args` 各一个 node 来拼 JSON，`foundry` CLI（`packages/worker/dist/foundry-cli.js`，一启动就加载整个 Worker 包）一个，结果再用 1–3 个 `json` node 解析。上传按 512 KiB 一片，每片两个进程。`job()` 轮询、`rc_slot_acquire` 等待也都走同一条路。多个会话同时跑检查时 sg-chaos 上同时有十几个这样的进程；它们和 Server 抢同样的两个核。新的基线提交还要把 13 MB 的归档从 sg-chaos 经 Server 传给设备。

## 实测（sg-chaos，一次 `remote-check.sh --sh true`，只数脚本及其子进程）

| 场景                                 | 修复前                                                               | 修复后                                                                         |
| ------------------------------------ | -------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| 基线提交设备上已有（常见）           | 42 s，13.8 CPU 秒，101 个 node 进程（22 个 `foundry` CLI）           | 32 s，1.3 CPU 秒，7 个 node 进程（1 个 CLI）                                   |
| 新的基线提交（每次合并后第一次）     | 133 s，30.7 CPU 秒，217 个 node 进程（50 个 CLI），13 MB 经过 Server | 35 s，1.0 CPU 秒，7 个 node 进程，设备自己从 GitHub 取，没有经过 Server 的上传 |
| 基线取不到、必须上传（对照回退路径） | —                                                                    | 31 s，1.8 CPU 秒，7 个 node 进程，13 MB 由一个进程分 23 片依次上传             |
| `remote-build.sh --web`              | —                                                                    | 38 s，2.2 CPU 秒，9 个 node 进程，产物校验通过                                 |

CPU 秒是 `user + sys`，包含所有等待过的子进程。

## 修复

1. **一个长驻进程**：新增 `scripts/lib/remote-ops.mjs`，脚本启动后拉起一次，经两个命名管道（保持打开的普通文件描述符，子 shell 都继承）收发单行请求，用 `FOUNDRY_SERVER_URL` 加租约令牌直接走 `/api/mcp operate_resource`（和 `remote-fetch.mjs` 同一条路）。请求有：`run`（命令放文件、输出写文件、回复退出码）、`op`（通用操作）、`upload`、`get`。`remote-compute.sh` 的 `run_shell`、`operate`、`upload`、`get_piece` 先走它；没有它（bash < 4.1、没有服务器地址或令牌、`REMOTE_NO_HELPER=1`、或它中途死了）就逐次回到原来的 CLI 路径，行为不变。（第一版用 bash 的 `coproc`，在 `remote-build.sh` 里构建结束后描述符被 bash 关掉，改成命名管道后端到端通过。）
2. **上传**：一次请求，由它按顺序送片；设备只在已收字节数处接受下一片（`put_files` 的 `upload_offset`），所以同一份上传不可能并行，同时在途最多 1 个；一片的 base64 不超过服务器的 768 KiB 上限，原始 560 KiB（原来 512 KiB）。某片已到达但回复丢了时，设备在 `upload_offset` 里报告它已有多少字节，helper 从那里继续。
3. **基线提交由设备自己取**：`rc_sync` 先看设备上有没有 `cache/sources/<提交>.tar.gz`；没有就让设备在临时裸仓库里 `git fetch --depth=1 <GitHub 地址> <提交>` 再 `git archive` 成这个文件，不经过 sg-chaos；取不到（提交没推送、设备连不上仓库）才回退到本机 `git archive` 加上传。以前每次都先在本机打包一份归档，哪怕设备上已经有；现在只在需要上传时才打包。树的改动（`git diff --binary` 含未跟踪文件）照旧单独上传，通常几十 KB。
4. **让位**：`remote-compute.sh` 在被加载时对自己 `renice -n 19`、`ionice -c3`，其后所有子进程（`git add`、`git archive`、`gzip`、node）继承。

## 验证

- `scripts/test-remote-ops.mjs`（新，9 项，假设备 + 真 helper 进程 + 真 bash 函数）：`run`（输出与退出码走文件）、拒绝与损坏的回答只回一行 `ERR`、上传是一次请求且片依次发出、每片在大小上限内、同一时刻最多 1 片在途、空文件、片已到达但回复丢了时从设备已有的字节继续、`get` 追加写文件且服务器截断结果时改用小片、shell 函数全程不起 `foundry` CLI（`FOUNDRY_CLI=/bin/false`）、没有服务器地址时退回 CLI、helper 中途被杀后下一次调用走 CLI。已加入 `scripts/run-script-tests.mjs`。在 CanWendeMac-mini 上：系统自带 bash 3.2 跑 7 项（2 项需要 4.1，自动跳过），Homebrew bash 5.3 跑满 9 项；既有的 `test-remote-slot-contention.sh`、`test-remote-runner-fallback.sh`、`test-remote-lease-release.sh` 仍通过。
- 上表的端到端测量，包括回退上传与 `remote-build.sh`。

## 验收

1. 用修复后的脚本跑 `scripts/remote-check.sh <lease> …`，同时 `uptime`、`ps` 看 sg-chaos：不再出现一串 `foundry-cli.js resource operate` 进程；一次检查的脚本进程总共不超过十来个 node。
2. 合并之后第一次用新基线提交跑检查，日志出现 `base <sha> fetched on the device from GitHub (nothing uploaded)`。

## 限制

- 设备需要能访问 GitHub 才能自己取基线；取不到时仍回退到上传（那条路径现在也只花 1.8 CPU 秒）。
- helper 要求 bash ≥ 4.1，macOS 自带的 3.2 上不启用，行为与以前相同（Homebrew 的 bash 可以）。
- `remote-clean.sh` 目前仍走 CLI（它每个批次只跑几次）。
- 测量是在 sg-chaos 自己当时的负载下做的（load 11–15），CPU 秒是脚本进程树自己的，不含 Server。
