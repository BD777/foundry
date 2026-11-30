# DEV-339 助理代发飞书消息：批准后重放找不到写路由，批准几次都要重新确认

[Devlog](README.md)

## 问题

2026-11-29 助理（`sess_1795974234656005239`）让 byte-dev 上的帮手 `sess_1795839840610064453` 用公司飞书（OpenLark 扩展）给同事发消息。本人批准两次，每次都又出现新的确认，最后只能自己手动发。

## 调查

`pa_proposals`（只读查询）：

| 提案            | 创建     | 批准（经助理） | 状态   | 错误                                                     |
| --------------- | -------- | -------------- | ------ | -------------------------------------------------------- |
| `pap_030d33da…` | 17:46:35 | 17:48:37       | failed | the route is no longer in the instance's write directory |
| `pap_e5a9c15b…` | 17:48:56 | 17:49:36       | failed | 同上                                                     |

两张卡 fingerprint、bodyDigest 相同，是同一个请求。卡上记录的是网关路径 `/api/connectors/extensions/openlark/gateway/agent/v1/conversations/<feed>/messages`（`gateway/pipeline.go:381` 写入 `r.URL.EscapedPath()`）。批准后 `connectors/confirmations_replay.go` 用这条带前缀、未解码的路径查扩展的路由目录，匹配不到 → 提案 failed；帮手重试时 Review 只复用 pending/accepted 的提案，于是生成新卡，循环。路由本身在写目录里（去掉前缀后 `:feedId` 模板可匹配），「写路由没放行」的猜测不成立。

## 修复

- `extension_gateway.go`：抽出 `extensionUpstreamPath(kind, gatewayPath)`，网关处理与重放共用同一个「网关路径 → 连接器路径」映射。
- `confirmations_replay.go`：重放先解码记录的路径，再用 `extensionUpstreamPath` 得到连接器路径，查路由与发请求都用它。
- 测试 `TestReplayConfirmedWriteSendsTheRecordedRequest` 改为按真实流水线记录网关路径。

## 部署与检查

- `go test ./internal/connectors -run 'Replay|Confirm|ExtensionGateway'`（CanWendeMac-mini）PASS。
- dev Server `da506d554213`（2026-11-30 03:36 UTC，label dev339，回滚副本 `foundry-server.pre-dev339`），healthz ok。部署时 `--replaces` 上一版：差异只有本修复与已部署的 Web/文档格式化提交（DEV-335/336/337）。

## 验收

1. 让助理代发一条飞书消息（经 byte-dev 的 OpenLark），在确认卡上批准一次。
2. 期望：消息发出，提案状态为完成；不再出现第二张确认卡。

限制：未在 dev 上实际发出站消息自测（会发给真人，需本人批准）；以单测覆盖记录路径与重放路径的一致性。
