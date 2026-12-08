# DEV-397 DEV-375 / DEV-380 验收遗留（PA-17、PA-18）

来源：2026-12-08 e2e-alice 联合验收（Web `fb6be67d56cafe96`，记录 `/tmp/acceptance-fb6be67d.md`）。

## 问题与原因

| 项    | 现象                                                               | 原因                                                                                                                                                                       | 处理                                                                                                                                          |
| ----- | ------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| 17a   | 事项帮手模型记录显示「Runtime default」，像是没记下 Agent 选的模型 | 模型名（`haiku`）一直显示在同一行。「Runtime default」是推理强度徽标在会话没有记录强度时的文案，Agent 选了模型但没指定强度，没有数据丢失，文案却被读成模型来源             | 无强度时的文案改为「Default effort / 默认推理强度」；有强度仍显示强度                                                                         |
| 17b   | 「Completion evidence」下的条目是空圆点，引用在下一行              | 证据 `summary` 为空时仍渲染一个空的 `ClampedText`                                                                                                                          | 空摘要不渲染，只显示引用；摘要和引用都为空的条目整条不渲染，全空则不显示该小节（评审态仍显示“需要证据”提示）                                  |
| 17c   | 新自由任务标签出现在指南详情统计里，但不在列表筛选里               | `GET /api/model-guides` 的 `taskTypes` 与按标签筛选只来自任务笔记和观察；详情统计来自派工记录（`session_model_inputs`、会话 `input.taskType`）与准入尝试，两边不是同一来源 | 新增 `ModelGuideStatTaskTypes`，与统计共用同一段尝试来源 SQL（只去掉逐尝试的指标与 429 事件扫描）；列表的标签和筛选取笔记、观察、统计三者并集 |
| 17d   | 一次计划模式回合的用量记为 `claude-sonnet-5-5`，所派是 haiku       | 见下节：CLI 实际用了 Sonnet，记账如实。但排查中发现指南统计的 canonical 映射有真问题                                                                                       | 原始用量不改。修正指南统计的归属（见下节）                                                                                                    |
| PA-18 | 「等你处理」卡片页头「From … · 11 hours ago」是长格式              | `PendingSourceLine` 的提问来源行用 `relativeWhen`，没用 DEV-380 的 `CompactTime`                                                                                           | 改用 `CompactTime`：`11h` / `11小时`，悬停与可访问名称是完整本地化时间                                                                        |

## 17d 调查

证据（只读 dev 库）：会话 `sess_1796747200680342923` 两回合的 `usage_turns`：

| 回合                  | `requested_model` | `model`             | 费用                 |
| --------------------- | ----------------- | ------------------- | -------------------- |
| 1（计划模式，出审批） | `haiku`           | `claude-sonnet-5-5` | $0.0979，`reported`  |
| 2（普通模式）         | `haiku`           | `claude-haiku-5-5`  | $0.0039，`estimated` |

- Worker 的 `model` 取自 SDK 流里的实际服务模型（`turn-usage.ts` 的 `servedModel`），不是推断。第 1 回合的费用由 CLI 报告，数额与 Sonnet 价格相符，Haiku 价格下同样 token 只有约 $0.004。
- 本机 Claude Code 2.1.295 二进制含 `haiku plan upgrade` 规则，及文案“planning uses the newest permitted model”：别名 `haiku` 在计划模式下由 CLI 升到更新的模型。所以这一回合 CLI 确实用了 Sonnet，不是记账错误。**原始用量保持 `model=claude-sonnet-5-5`、`requested_model=haiku`，两个字段都如实。** 在 `haiku` 上做计划类派工，实际费用和速度按 Sonnet 算。
- 另一处真问题：`modelGuideCanonicalNames` 把用量里“请求别名 ↔ 服务模型”配对映射到指南别名。`haiku→claude-sonnet-5-5` 与 `sonnet→claude-sonnet-5-5` 同时存在时，`claude-sonnet-5-5` 同时映射到 haiku 和 sonnet 两个指南，统计的 `LEFT JOIN canon` 产生重复行，一次真实 Sonnet 回合会同时算进 haiku 指南。已修：
  - 统计按派工的别名（`requested_model`）先匹配，没有时才按服务模型匹配。计划模式回合因此算在所派的 haiku 指南下。
  - 映射到多个指南的名字不再映射，保留该回合自己的模型 id。

## v2：评审意见

2026-12-08 评审第一版截图后补充三处，并撤回一个自己引入的退化。

- **原始 id 不外露**：帮手模型行显示的 `limen_default` 是连接的 id。`SessionModelBindingFacts` 增加只读的 `profileLabel`（合约 `contracts/models/personal_agent.yaml`，生成文件已重生并通过 `generate-contracts --check`）。Server 在 `itemModelHistory` 里填：当前绑定取会话已有的 `profileLabel`，切换记录里的 from/to 按 id 查本人拥有的连接的显示名；查不到或不是本人的连接不显示，不回退到 id。切换行的提示文字同样用显示名。
- **对齐**：「Helper models」原来套了 `ContextSection`（`px-5`/`px-3` 的卡片内分区），比同一面板里的「Completion evidence」和「Open current owner」多缩进约 12 px。改为与相邻「决定」小节相同的普通 `section` + `h3`，同一左边缘。
- **相对时间一律紧凑**：「等你处理」卡片族里所有相对时间用同一格式（`now/1min/1h/1d`，满七天显示日期），悬停仍是完整本地化时间：
  - 页脚的已解决状态（`Done 8h`），覆盖问题、通知、助理收件箱、连接器写入四类卡片；英文模板不变，简体中文模板改为 `{{state}} {{when}}`（`已解决 8小时`）。
  - 连接器写入的 `requested` 用紧凑时间；`expires` 是未来的倒计时，用 DEV-380b 的 `compactCountdown`（`expires in 2h 5m`，中文 `2小时5分钟后过期`），已过期则显示 `expired 3h`。
  - 事项侧栏的等你处理条（`items.needsYou`）的来源行与 `Oldest …`。
  - 对话内的 `AgentQuestionCard` 页头（DEV-393 与等你处理卡同族），用 `CompactTime`。
  - 不改：事项活动历史、设置页等非「等你处理」的详情时间。

### 引导指南列表的标签查询（自己引入的退化）

第一版让 `GET /api/model-guides` 多跑一条标签查询。在 dev 库只读直跑第一次是 3.6 秒（宿主负载 8–10，库带 267 MB WAL），之后 0.06–0.16 秒。查询每次都对所有 `agent_sessions` 做 `json_extract(payload_json, '$.input.taskType')`（约 3,500 行、30 MB JSON），而带任务类型的会话只有很少几条。处理：

- 新增部分表达式索引 `idx_agent_sessions_task_type`（`indexes.go`，只含有任务类型的会话；查询里的表达式与索引逐字一致，`EXPLAIN QUERY PLAN` 显示 `SCAN a USING INDEX idx_agent_sessions_task_type`）。详情的统计查询共用同一来源，同样受益。
- 在 dev 六张相关表的只读拷贝上（61 MB：`agent_sessions`、`session_model_inputs`、`model_admission_attempts`、`model_admission_meters`、`usage_turns`、`model_guide_aliases`；用 `posix_fadvise(DONTNEED)` 清掉拷贝的页缓存）：冷读 0.21 秒 → 0.03 秒，热读 0.06 秒 → 0.01 秒；结果行相同（3 行）。
- 3.6 秒那次在拷贝上复现不了（拷贝无 WAL、无并发），也没有再在原库上复现；更像是宿主争用加冷页。索引把这次查询从「与会话总数成正比」变成「与带标签的会话数成正比」，列表因此不再依赖会话总量。冷读到实际 0.3 秒以内的结论只来自拷贝，部署后仍要看真实 `GET /api/model-guides` 耗时。
- 单测 `TestModelGuideTaskLabelsDoNotScanEverySession` 检查查询计划用到这条索引。

## PA-19

详情接口 `GET /api/model-guides/{id}` 在联合验收时 55 秒（`haiku`）和 23 秒（`claude-sonnet-5-5`），宿主负载约 22。2026-12-08 在负载 4–6 复测：1.6 秒和 0.8 秒，列表 0.3 秒，没有复现。在 dev 库上只读直跑详情的统计查询（`ModelGuideTaskStats`，对 `agent_session_events` 约 155 万行的 `EXISTS` 429 检查并入）：冷 1.1 秒，热 0.1 秒；其他步骤各约 0.00 秒。慢在哪一步还没定位，已记 Roadmap PA-19，本事项不修。

## 验证

- CanWendeMac-mini（`scripts/remote-check.sh`，租约释放、任务目录清理）：
  - Go：`./internal/sqlitestore`（`ModelGuide|ModelObservation|Usage` 等）与 `./internal/httpapi -run ModelGuide|ModelHistoryNames` 通过。新用例：列表标签与逐指南统计标签一致；haiku 计划模式回合与真实 sonnet 回合各记一次；模型历史按显示名命名连接且只对本人的连接；标签查询用到任务类型索引。
  - 合约：`node scripts/generate-contracts.mjs --check` 通过（`profileLabel` 的手改生成文件与生成器输出一致）。
  - Web：`pnpm typecheck` 与 15 项 UI 审计通过；定向测试通过：`item-model-history`（显示名、无强度、有强度）、`pending-source-time`（页头紧凑，中英文）、`pending-items`（四类卡片的页脚与页头都不含 `ago`/`yesterday`，悬停有完整时间）、`agent-questions`（对话内页头 `11h`）、`personal-agent`（空证据）。
- 真实浏览器见下节。

## 浏览器验证

本树构建的 Web 在 Chromium 里替换 `https://dev.foundryapp.app` 的页面资源，API 仍走 dev Server，e2e-alice 登录，只读。因为 Server 的 `profileLabel` 尚未部署，截图里的显示名由浏览器内改写 GET 响应注入，并把部分提问卡的标题改成很长的合成标题来验证截断；改写在页面自己的 `fetch` 里完成（浏览器来源头保持真实），不写任何数据。截图在 `.foundry/attachments/dev397/`，1280 / 390 px，亮色与暗色，共 12 张：`needs-you-compact-times-*`（页头 `· 1d`、页脚 `Done 8h` / `Done 1d`，标题改成约 100 字的长合成标题，长标题截断而时间保留）、`item-plan-helper-models-*`（Helper models 与「Completion evidence」同一左边缘，连接显示名改成约 80 字符的长名称，截断；证据无空圆点）、`chat-question-card-header-*`（对话内提问卡页头 `Answered · 3h`）。

## 部署后验证（2026-12-08，dev Server `f58bb29f881d`，Web `fa1e00facbb8bd92`）

e2e-alice 在 Chromium 里登录公网 dev（入口 `index-CZdeo1g_.js`，无响应改写），22:33 UTC（Server 22:32:28Z 重启后约一分钟）。`idx_agent_sessions_task_type` 已由部署会话只读确认存在于 dev 库。截图在 `.foundry/attachments/dev397/post-deploy-*`，1280 / 390 px，亮色，共 8 张。

| 项                                | 结果                                                                                                                                                                                                                                                                                                                                                                                         | 证据                                                                                                             |
| --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| 列表 `GET /api/model-guides`      | 通过：121 ms（重启后第一次，页面内 `fetch` 计时），随后 79、48 ms；目标 ≤ 约 0.3 秒                                                                                                                                                                                                                                                                                                          | 登录后第一次调用；此前可能已有其他请求预热了库缓存，所以 121 ms 是「重启后一分钟的首次」，不是被清空缓存后的冷读 |
| 详情 `GET /api/model-guides/{id}` | `haiku` 144 ms 再 45 ms；`claude-sonnet-5-5` 220 ms。联合验收时为 55 s / 23 s（宿主负载约 22），PA-19 仍未定位根因                                                                                                                                                                                                                                                                           | 同一页内计时，宿主负载约 4                                                                                       |
| 事项执行计划显示连接显示名        | 通过：`GET /api/personal-agent/items/pai_281035ad…` 的 `modelHistory[0].current` 为 `{"runtime":"claude","profileId":"limen_default","profileLabel":"Limen · default","model":"haiku"}`；面板显示 `haiku · Default effort · Limen · default`，没有 `limen_default`；证据一行 `acc-fb6b/a.txt`，无空圆点；Helper models 与上方小节同一左边缘                                                  | `post-deploy-plan-{1280,390}-light.png`                                                                          |
| 「等你处理」时间紧凑              | 通过：Resolved 页 `Done 10h`、`1d`、`Done 1d`、`Superseded 11h`、`Dismissed 1d`；Open 页 `11h`、`17h`、`1d`、`2d`、`11/17`（超过一周显示日期）；页头 `From … · 1d`，390 px 下长标题截断而时间保留；没有 `ago` / `yesterday`                                                                                                                                                                  | `post-deploy-needs-{open,resolved}-{1280,390}-light.png`                                                         |
| 17c 指南筛选与统计同源            | 通过：列表 `taskTypes` 为 `acceptance-file-write`、`free-label-alice-20261208`、`guide-smoke-2a9394a0`、`native-label-e5f98b86`、`review`。`haiku` 详情统计的标签为 `acceptance-file-write`、`free-label-alice-20261208`、`review`，`claude-sonnet-5-5` 的为 `guide-smoke-2a9394a0`、`native-label-e5f98b86`、`review`；按每个标签筛选返回的指南与此一致。筛选下拉含 `acceptance-file-write` | `post-deploy-guides-filter-{1280,390}-light.png`                                                                 |

- 这次没有对 dev 写入任何数据：只做 GET、页面浏览和登录登出；没有点 Open 页里的 Retry 等操作。
- 长连接名称和暗色没有在线上复验（真实数据里的连接名是 `Limen · default`）；长名称截断见上节注入数据的截图。
- 指南列表自己的「Updated 17 hours ago」仍是长格式，它不属于「等你处理」卡片族，本事项未改。

## 限制

- 17c 的 Server 改动和 `profileLabel` 未部署，浏览器里的显示名是注入的；部署后核对真实响应。
- 新 Go 用例未在旧代码上先红后绿。
- 列表接口的标签查询在拷贝上冷读 0.03 秒，原库的真实耗时待部署后看。新增的索引在首次启动时建立（扫一遍约 3,500 个会话的 JSON，预期不到一秒），随后每次会话保存多算一次表达式。
- 中文只由 DOM 测试覆盖，浏览器截图为英文界面。

## 验收步骤

1. 「等你处理」（Open 与 Resolved）里所有卡片：页头 `From … · 1d`、页脚 `Done 8h`，没有 `ago` / `yesterday`；390 px 下长标题截断而时间保留；悬停可见完整时间。连接器写入卡：`requested 3h`，未到期的显示 `expires in 2h 5m`。
2. 一个对话里的提问卡页头：`Answered · 11h`。
3. 事项详情 → 执行计划：证据无空圆点；Helper models 与上方「Completion evidence」同一左边缘；帮手行显示 `haiku · Default effort · <连接显示名>`，长名称截断，不出现 `limen_default` 之类的 id。
4. 模型指南页：用 `create_session` / `dispatch_item` 带新的自由 `taskType` 派工并跑完，筛选里应出现该标签；同时记下 `GET /api/model-guides` 冷读耗时。
5. 对用过 `haiku` 计划模式的指南，详情统计里该回合只算在 haiku 下，不重复出现在 sonnet 指南。
