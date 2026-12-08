# DEV-381 已批准的连接器写入重放返回 415

2026-12-08 · Server 热修 · dev 已部署，待真实审批复验

一次飞书文档写入在审批后返回 HTTP 415。直发使用原请求头，DEV-265 的重放从提案里读取请求体，却给上游传入空请求头。OpenLark 要求 JSON 写入带 `Content-Type`。

连接器网关用同一组请求头处理直发和重放，并随提案保存内容类型、编码、语言及标准请求条件等可重放头。连接器配置及认证在发送时统一注入。旧提案有合法 JSON 请求体时补 `application/json`，连接器配置的默认值仍可优先。两条路径使用相同的路由校验、路径转义和查询编码，并按实际请求体生成长度。经设备转发的连接器仍使用同一请求构建流程。批准中的提案由审批流程独占，新的网关请求无法同时消费同一次批准。

## 历史失败

2026-12-08 只读查询 dev 的 `pa_proposals`，自 DEV-265（2026-11-17）起，筛选 `connector_write`、记录了 `replay=true`、已决定且带重放错误的失败提案，共 **6 条**。其中 **4 条**为 HTTP 415，另外 2 条的写入路由未匹配。

## 验证与发布

- 合并树在 byte-dev 通过 connectors、gateway 和 httpapi 的审批重放、转达权限与路由定向测试。Linux Server 构建验证通过。与上一版 Server 的可执行源码差异只有本热修的五个文件。
- 2026-12-08 08:54:51 UTC，dev Server `c52da117c403` 健康上线。接管前抽样的 11 个运行中会话在观察结束时 4 个完成、7 个继续运行。两分钟 Server 日志无 panic、fatal、SQLite 锁或迁移错误。

## dev 合成复验

2026-12-08 UTC 在 e2e-alice 的 DEV-148 测试设备上注册独立的 Server-held 扩展，使用设备网络访问仅监听 `127.0.0.1` 的合成服务。真实文档写入已取消。测试助理的首个命令因作用域权限配置未继承连接器环境变量，在发出 HTTP 请求之前失败。更正该助理的权限后，测试脚本用同一帮手会话从正式设备 API 获取网关句柄，再通过网关发起原合成请求。网关返回 403 `FOUNDRY_NEEDS_CONFIRMATION`，提案 `pap_4cb1941c45cb4077806dc6498f00920d` 保存了 `Content-Type: application/json`。

助理通过 `send_message` 转达 e2e-alice 的单字「写」，并附上核实引文。帮手消耗该输入（`97383cec-f8ef-409f-a4cb-fcd28ec1867b`），此时提案仍为待审批，上游收到零条合成写入。 随后助理将同一张卡 `pnd_5257597c-815d-4aaa-8b58-bcea72be1e2b` 交给 e2e-alice。dev Server `bad5ea80eb58` 上，测试浏览器点击两次「Allow」，两次真实 `/decide` 请求分别返回 HTTP 200 和 409。由于 dev 待办列表在高负载下反复超时，浏览器使用从当前 dev API 捕获的合成卡片响应渲染界面，审批 POST 保持真实。首次审批将提案标为 `applied`。上游只收到一条带 JSON 类型的 POST，返回 201 与合成写入 ID `b75e6b21-0804-4329-890a-93e602aa8182`，Server 日志亦记录该提案 `upstream_status=201`。第二次点击未增加写入。验后停止上游服务，保留仅 e2e-alice 可用的夹具。

直接向测试服务发送无 `Content-Type` 的 JSON 得到 415，保留作轻量反例。未回滚 dev 运行旧版本。可复用的夹具见[合成连接器操作说明](test-environment.md#server-held-connector-replay-fixture-dev-381--dev-378)。

## 真实提案复验

两条真实的 `connector_write` 提案仍待本人审批。批准后核对 Server 的 `connector replay` 记录、上游 2xx 状态和提案的 `applied` 状态，并在目标文档读回变更。历史失败记录保留供后续复查。

## Needs you 刷新跟进

实测 e2e-alice 两次列表请求分别耗时 16.6 秒和 23.7 秒。原轮询每 20 秒取消前一条 GET，慢响应可能一直无法渲染。Web 现在保留进行中的读请求，并把期间的刷新合为一次。写入成功后发起新读取，防止旧响应覆盖已更新的卡片。定向回归覆盖刷新合并、卸载终止和成功写入替换旧读请求。

Web `9017d7dae6cbfe15` 包含此修复和 DEV-393。e2e-alice 页面使用真实 GET 加载 91,802 字节，HTTP 200，约 1.7 秒后显示 13 张卡。桌面与 390 px 均无横向溢出。截图与检测结果见 `.foundry/attachments/dev375-unified/`。列表服务的长尾延迟仍可单独排查。

## 2026-12-08 · 等你处理列表读取耗时复测

dev Server `87d296b28c97` / Web `fb6be67d56cafe96`（含写入队列修复与 DEV-395 轮询修复）：e2e-alice 只读请求 `GET /api/pending-items`（44 项、91,802 B），重启后首个请求 10.10 s，其后 1.46 s、0.91 s，sg-chaos 负载 10.4–10.8。修复前同一请求 16.6–23.7 s，首个写入修复（`608554e71afd`）后 1.8–7.1 s。热请求约 1 s，仍未达到 200 ms 目标；重启后首个请求慢与启动维护争用有关，见 roadmap CHAT-9。
