# DEV-368 Skills 页连接器用例偶发失败

## 现象与根因

PR #354 的 `go-httpapi-1` 首次运行中，`TestConnectorSkillsAreOnInTheWorkspaceSkillsPage` 关闭一个连接器 Skill 后读到四个空字段。相同提交重跑通过。[CI 首次运行](https://github.com/BD777/foundry/actions/runs/47686810987/attempts/1)

此前 main 的 `c719bb44` 同一分片也失败。其日志记录的是 `TestDeviceHeldConnectorThroughTheDevice` 读到 6 次状态请求，预期 5 次。[main 分片日志](https://github.com/BD777/foundry/actions/runs/47679626970/job/146177454088)

用例等到 Worker WebSocket 可见后就写入一条没有过期时间的有效登录。连接回调里的后台刷新若在写入后查询，就会向假 Worker 读取该登录。假 Worker 将未设置的 `expires` 格式化为 `0001-01-01T00:00:00Z`。Server 将这条状态保存为 `expired`，`BoundKinds` 随后排除该连接器。

关闭 Skill 的 PUT 在同一事务里写入排除项并在提交后使投影失效。下一次 GET 读取的连接器已过期，Skills 页只显示当前授权所贡献的 Skill 及其排除项，所以四个字段都为空。后台刷新在两次 GET 之间完成时，失败出现在关闭后的断言。

在 CanWendeMac-mini 上将旧用例的刷新固定在 PUT 之后，复现了 CI 的四个空字段。数据库里仍有 `skill-corp-search` 排除项，连接器状态已被刷新为 `expired`，过期时间为 `0001-01-01T00:00:00Z`。

真实 Worker 可以省略过期时间。例如 GitHub CLI 适配器的 `parseGhAuthStatus` 成功时只返回登录标记和用户名；声明式适配器也只在读到过期时间时返回该字段。Worker 的 `DeviceHeld.status` 将读值放进 `connector_reply`，序列化时省略 `undefined`。Server 的 `DeviceConnectorState.ExpiresAt` 是字符串，字段缺失或为空时解码为 `""`，`Record` 跳过时间格式化并原样存入 SQLite。`withExpiry` 对解析不了的时间把已登录状态归为 `ready`。Skills 页的 `BoundKinds` 和会话下发的 `SessionConnectors` 都通过 `SessionUses` 读取这个派生状态。测试中的显式公元 1 年时间可以解析，因而走了过期分支。

## 修复与验收

用例通过 daemon 注册路径写入已验证的连接器描述，再同步写入登录和退出状态。这样可以继续通过 HTTP 验证 Skills 页与关闭操作，并用会话技能解析验证关闭确实生效。连接时刷新由 `TestDeviceConnectorsAreReadAgainWhenTheDeviceConnects` 单独覆盖。此次只改测试和 devlog，无需部署 Server。

CanWendeMac-mini 的串行 `-race` 压测在 Go 默认 10 分钟上限处终止。旧用例已出现 24 次空投影，修复后在超时前没有用例断言失败。两轮都未完成预定次数，未开启 verbose 的输出也不含逐次通过记录。该机另一次定向 `-race` 检查通过，覆盖 Skills 页、连接时刷新、登录过期提醒和无过期时间的 GitHub 登录。

byte-dev 上带 race detector 的测试结果为修复前 76/200 次失败，修复后 0/500 次失败。旧用例的 76 次失败均在 PUT 后读到四个空字段。修复后的第一轮完成 495 次，全部通过，五个分组各自在最后一次运行期间触及 20 分钟上限。随后使用 `-count=5 -race -v -timeout=15m` 单独补跑，五次全部通过。

验收运行 `go test ./internal/httpapi -run '^TestConnectorSkillsAreOnInTheWorkspaceSkillsPage$' -count=500 -race`，预期初读列出两个默认 Skill，关闭后仍列出连接器并保留另一个 Skill，退出登录后清空连接器贡献。
