# DEV-342 助理改不了 Cloudflare DNS：本人在 Connectors 里怎么改都仍是「只读」

[Devlog](README.md)

## 问题

2026-12-02 本人让助理（`sess_1796181652564237186`）给 `strangeoutlier.com` 加 `grader` A 记录。助理被拒（“needs Read + DNS edit; this workspace's binding has Read”），让本人去 Connectors 给 Assistant 工作区改权限。本人 03:55 绑定了 Assistant 工作区并设为 zero_trust，助理再试两次仍被拒，报的还是 “Read”。

## 调查

`external_account_events`（只读查询，账号 `xacc_68a4beb7…`）：

- 03:21 助理在 Assistant 工作区**没有任何绑定**时就能 `GET /zones`、读 DNS 记录：助理的会话不走工作区绑定。
- 03:55:39 `bound ws_240d283d…`，03:55:40 `access_changed read → zero_trust`：本人的设置已保存。
- 03:56:22、03:56:44 `cloudflare_write … refused … binding has "Read"`。

原因在 `connectors/cloudflare_gateway.go` 的 `assistantCloudflareBinding`（DEV-156 引入）：助理会话持有的级别写死为 `read`，zone 取本人所有工作区绑定的并集，从不读助理自己工作区的绑定。助理的权限包对该账号是 `write`（`pp_4ab2184a…` `connectorDefault: write`），但这个「可写」从未映射到 Cloudflare 的级别上，于是 DNS 写在流水线第 4 步（级别比较）就被拒，走不到 2026-11-10 批准的「DNS 变更先发确认卡片」（`need.Risk = "dns_change"` 已存在）。拒绝文案又指向工作区绑定，本人改了一个对助理不生效的开关。

设计上的毛病：助理有两套权限来源（工作区绑定的 read/dns_edit/zero_trust，权限包的 off/read/write），Cloudflare 网关在助理路径上两套都没真正用上；拒绝文案按普通会话写。

## 修复

- 助理自己的对话持有 Cloudflare 最高级别（目录最后一级），读写由权限包决定（off / read / write，流水线已有检查），每次改动都经确认卡片（所有 Cloudflare 写都标了风险）。工作区绑定的级别只管该工作区的会话。
- 结果：权限包 write → DNS 写生成确认卡片；权限包 read → 拒绝文案为“需要在 Assistant settings → Connectors 开写权限”，不再指向工作区绑定。
- 测试 `TestCloudflareAssistantChangesFollowItsPackageAndTheCard`（去掉修复时失败）。

未改：App Store Connect 助理路径取各工作区绑定里最后一个非空级别，结果依赖遍历顺序；同类问题，单独处理。

## 部署与检查

- `go test ./internal/connectors ./internal/externalaccounts ./internal/gateway` PASS，`go vet` 通过；新测试去掉修复时失败。
- dev Server `616fe5745eb2`（2026-12-02 07:25 UTC，label dev342，回滚副本 `foundry-server.pre-dev342`；CanWendeMac-mini 构建）。部署时 `--replaces` 上一版：被替换的 3 个文件线上哈希与 HEAD 相同，只差本修复和文档。healthz ok；重启后错误日志只有已存在的飞书群成员 scope 报错（12-01 同样出现）。
- 真实会话（2026-12-02 07:26 UTC）：助理在 `sess_1796181652564237186` 重试，网关不再按级别拒绝，生成提案 `pap_5ae4c4c0…`（pending），审计行为 “The assistant wants to change DNS in Cloudflare”。

- 本人 2026-12-02 12:49 UTC 在 Web 上批准 `pap_5ae4c4c0…`（status applied），助理 12:50:30 重放成功（审计 `cloudflare_write … grader.strangeoutlier.com A 43.128.121.82 succeeded`）。sg-chaos 外网检查：解析到 Cloudflare 代理地址，https 返回 401（应用的登录框），http 301 跳 https。

## 验收

1. 让助理加 `grader.strangeoutlier.com` → `43.128.121.82`（开代理）。
2. 期望（第 1 步已由助理完成，提案 `pap_5ae4c4c0…` 待批准）：出现一张“助理想改 Cloudflare DNS”的确认卡；批准后记录创建，助理从外网打开验证。
