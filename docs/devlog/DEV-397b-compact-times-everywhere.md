# DEV-397b 列表行的相对时间一律紧凑

DEV-397 之后，模型指南列表行仍写「Updated 17 hours ago」。DEV-380 只统一了独立的时间标签，DEV-397 补了「等你处理」卡片族，行内句子里的相对时间（「checked 3 minutes ago」「last seen 5 minutes ago」等）各处仍用长格式。

## 规则与盘点

- 列表行、徽标、状态行里的相对时间用 DEV-380 的紧凑写法（`now`、`5min`、`3h`、`2d`，满七天显示日期）：独立时间用 `CompactTime`，句子里的时间用 `compactWhen`。悬停是完整本地化时间。
- 长格式 `relativeWhen`（「3 hours ago」）只保留给详情视图里的句子。
- 未来的时间（到期）在行里用 DEV-380b 的 `compactCountdown`（`expires in 3d 2h`），已过期的用 `compactWhen`（`expired 3h`）。

盘点：对 `apps/web/src` 搜索 `relativeWhen`、`Intl.RelativeTimeFormat`、英文 `ago` / `yesterday`、中文 `分钟前|小时前|天前`。除 `lib/time-format.ts` 外有 22 个文件在用 `relativeWhen`（另有两处再导出），没有别的格式化器，文案里没有写死的相对时间。

改为紧凑（16 个文件，两处再导出随之改名）：模型指南行（`Updated 17h by …`）、资源行与资源来源（`Last seen 3min`、`Gone 2d`、`last report 2h`、锁持有者 `since 5min`）、连接器页的应用行、设备连接器行（`Offline · last read 9min`）、设备授权组、服务器托管实例、账号行的保活状态（过期倒计时 `lapses in 19h 59m`，已过期 `lapsed 3h`）、Cloudflare 访问列表的 `Last used`、设备托管连接器的登录到期（`expires in 28d 23h`）、助理设置的状态徽标 / 渠道最近事件 / 记忆更新、飞书应用面板最近事件、工作区服务隧道最近发现。可补悬停的行都补了完整时间（模型指南行、飞书面板、授权组）；时间拼在一个拼接字符串里的行（应用行、设备连接器行）没有单独的悬停元素。

保留长格式（6 个文件，原因记在审计里）：设备恢复横幅、聊天里的用量观察提示、授权范围变更的说明句、设备托管连接器的登录到期提醒、事项历史里绝对时间旁的字段、提案详情的到期句。

简体中文模板同步调整，原先把「前」写在模板里的（`{{when}}更新`、`{{when}}检查`、`{{when}}开始`、`{{when}}停下`、`{{when}}过期`）改成 `更新 {{when}}`、`检查 {{when}}`、`开始 {{when}}`、`停下 {{when}}`、`{{when}}后过期` / `已过期 {{when}}`；新增 `keepAlive.offLapsed`。

## 审计

`apps/web/scripts/audit-relative-time.mjs`（`pnpm audit:relative-time`，已并入 `audit:ui`，现为 16 项）：

- `relativeWhen` 只能出现在 `lib/time-format.ts` 和 `detailProse` 表里列出的文件，表里每项写明原因；列了却不再使用的文件也失败，表不会过期。
- `Intl.RelativeTimeFormat` 只能在 `lib/time-format.ts`。
- 文案里不能写出相对时间：英文 `ago`，中文 `分钟/小时/天前`（`{{time}} 前有效` 这类不算）。

测试 `test/audit-relative-time.test.mjs` 覆盖：长格式列表行失败、紧凑写法通过、白名单内通过、白名单项过期失败、另一个格式化器失败、英文和中文文案失败、真实源码通过。`test/model-guides-row-time.test.mjs` 渲染模型指南行，断言 `Updated 17h by e2e-alice` 和悬停提示。

## 验证

- CanWendeMac-mini：Web 类型检查通过；16 项 UI 审计通过；定向测试通过（新增两份；`device-held-connectors`、`edge-access`、`external-accounts`、`workspace-service-tunnels`、`resources-feature`、`pending-items`、`chat-account-usage`、`personal-agent`、`items-ui` 中依赖长格式的断言已改成紧凑格式，其中 `resources-feature` 的「2 hours ago」其实是 1.5 小时，长格式四舍五入，紧凑格式向下取整，断言改为 `1h`）。
- 真实浏览器：本树构建的 Web（入口 `index-CrfpiwJc.js`）在 Chromium 里替换 `https://dev.foundryapp.app` 的页面资源，API 走 dev Server，e2e-alice，只读。`.foundry/attachments/dev397b/`，1280 / 390 px，亮色：`guides-updated-compact-*`（`Updated 8h by e2e-alice`、`Updated 16h by …`）、`resources-compact-times-*`（`Online · last report 1min`、`Last seen 1min`，超过一周的 `Offline · last report 10/21`、`Last seen 11/4`）。
- 限制：e2e-alice 的数据里没有账号行、设备连接器、隧道、助理渠道的数据，这几处只由单元 / DOM 测试覆盖，没有截图；暗色和中文没有在浏览器复验。

## 部署后验证（2026-12-08，dev Web `dce2a3c457eab6b4`，Server 不变）

e2e-alice 在 Chromium 里登录公网 dev（入口 `index-CrfpiwJc.js`，与部署前替换资源验证用的构建相同，无响应改写），只读，1280 / 390 px，亮色。截图 `.foundry/attachments/dev397b/post-deploy-*`，共 4 张。

- 模型指南（Model providers → Model guides）：两行 `Updated 8h by e2e-alice`、`Updated 17h by e2e-alice`，两个宽度相同；悬停是完整本地化时间（`12/8/2026, 9:15:12 AM`）。
- Resources：`Online · last report now`（390 px 复验时为 `1min`）、`Offline · last report 10/21`、`Last seen 10/21`；页面里没有 `ago`。超过一周的时间显示日期。
- 没有写入任何数据，仅登录、浏览、登出。限制同上：e2e-alice 没有账号行、设备连接器、隧道和助理渠道的数据，那几处仍只由测试覆盖。

## 验收步骤

1. 模型指南（Model providers → Model guides）：每行 `Updated 8h by e2e-alice`，悬停是完整时间。
2. Resources：`Last seen …`、`last report …` 都是 `now` / `3min` / `2h` / `2d` / 日期，没有 `ago`。
3. 在有数据的账号上看：Connectors 的账号行与设备连接器行、Cloudflare 访问列表、助理设置的状态徽标与渠道、工作区的服务隧道，都不再出现 `… ago`。
4. 在源码里新增 `relativeWhen` 调用：`pnpm audit:relative-time` 失败并指向该文件。
