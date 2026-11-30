# DEV-338 助理看得到哪台电脑能用哪些账号与工具；默认只规划

[Devlog](README.md)

## 问题

本人（2026-11-30）：「我在某个device有的权限它没有，然后它就直接放弃了……assistant就是想要封装起这些东西，让人可以不用管」；「默认就应该assistant只做规划……"获取信息"这个事情可以派发下去」。

证据：助理在 CanWendeMac-mini，公司飞书 OpenLark 只能经 byte-dev 网络用。`sess_1796004360249165076` 被问「追问发没发」只翻历史，答「我查不到」；`sess_1795974234656005239`、`sess_1794926293119810398` 先跑本机个人租户 `feishu-cli` 才派过去；「我这边打不开你的浏览器」被本人纠正。

根因：电脑摘要只有系统/运行时/资源，没有账号；项目文件 Connectors 只列显式绑定；本机拿不到的账号被 `connectors/module.go` 静默丢弃；`system.md` 写着一次性查询「自己做更快」，助理 Workspace 继承本人全部默认技能（飞书、浏览器）。

## 做法

- 能力地图（事实，不排序不推荐）：`.foundry/computers/<slug>.md` 每台电脑一份（与这台绑定的账号：设备登录 / 经此电脑网络的 server-held；状态 ready / expiring / needs sign-in；浏览器、屏幕、compute、内网可达；`you run here`）；project-index 电脑行 `accounts: …`，任何电脑都能用的账号单独一行；项目 Connectors 写明「device login on X」「through X's network」；`list_computers` 同源。按助理权限包过滤，同一函数 `deviceAccounts` 计算。
- 说明：`system.md` 默认规划与判断；要去取的信息或要做的事交给信息/工具所在地方的帮手，已在眼前的东西自己判断；`assistant-handoff` 先找哪台电脑能用这个账号，都没有才让本人去连接；派出时一句人话、不讲管道、不让本人贴原文。Version 2026-11-29.1。
- 助理 Workspace 不再继承本人默认技能与技能包（`resolveWorkspaceSkills`），工作区显式选择照常生效。
- 未做（本人决定 D 先不做）：远程直接调用别的电脑上的只读命令。

## 事故（2026-11-30 03:45–03:52 UTC）

第一次部署后，`throughDevice` 对非扩展账号读扩展配置报 `not a connector extension instance`，digest 刷新与 `PromptInput` 失败，助理回合全部派发失败（被 `sessions/dispatch.go:76` 记成 "local daemon is not connected"），本人一条消息进了失败的新段、首页看不见。03:52 回滚。修复：非扩展账号不读扩展配置；单个账号读取失败只跳过该账号并记日志；新增走 httpapi 组装路径的混合账号测试 `TestDigestAndPromptSurvive…`。暴露的对话链路架构问题另立复审（见 README 对应条目）。

## 部署与检查

- dev Server `8ba7f957e029`（2026-11-30 04:52 UTC，label dev338d；前序 dev338b/c）。部署前：`personalagent/...`、`workspacedigest`、`sqlitestore` 全包，httpapi 相关 `-run` 全过。部署后 2 分钟日志无新错误；本人助理 `computers/byte-dev.md` 列出 `openlark — server-held, through this computer's network; byte-dev OpenLark（内网）`，Mac mini 行 `you run here` 且无 OpenLark，project_a Connectors `openlark: through byte-dev's network`。
- 副作用：项目 Connectors 加入电脑行后所有摘要内容版本变化，各项目重新概括一次（按每小时 10 个限速，日志中显示 postponed）。
- 同批修复 DEV-336 遗漏：`pa_conversation_breaks` 登记随会话删除（`workspace_deletions.go`），sqlitestore 两个结构审计测试恢复通过。
- 评测：改动前旧提示 4 例路由对 1；新提示重跑中（`sess_1796010440228833936`）。

## 验收

1. 新开话题问助理「我给某同事的追问发了没」（公司飞书里的事）。期望：不先试本机工具，直接派 byte-dev 的项目（或交给已在跟的会话），中间只一句人话，不让你贴原文。
2. 让它「在浏览器里装个脚本」。期望：派到有浏览器控制的项目，而不是说打不开你的浏览器。

## 第二次回滚与收尾（2026-11-30 04:57–05:45 UTC）

- 04:52 的版本里，回合启动文件（`prompt.RunFiles`）带上了 `.foundry/computers/`，Worker 白名单（`packages/worker/src/session/personal-agent-files.ts`）不认，助理每个回合都会启动失败；digest 写文件走 daemon 文件写、不经白名单，所以文件看起来正常，日志也无报错。评测会话在独立栈真实跑助理回合时发现；04:57 回滚，期间线上没有助理回合发生。
- 收尾：Worker 白名单加入 `.foundry/computers/`（read-only 会话同样），新增能力 `assistant_computer_files`；Server 只给声明该能力的 Worker 在回合启动时带 computers 文件（`assistantSetupFiles`），老 Worker 仍由 digest 写入。测试：Worker `personal-agent.test.mjs` 17/17；`TestAssistantComputerFilesGoOnlyToWorkersThatTakeThem`。
- 上线门槛：byte-dev 独立评测栈，用同一份源码构建的 Server+Worker 真实跑助理回合 `sess_1796016356563541543`：completed（79 s），派到合成「Atlas」项目，`.foundry/computers/` 写入 9 个文件，无拒绝、无 server 错误。
- 部署：dev Server `861c416a0f83`（label dev338e）、Worker 包 `0.5.7-dev.422.g207fd811.local.1796017230`；CanWendeMac-mini、byte-dev、sg-chaos 已更新到该版本（update_worker succeeded）。部署后 2 分钟日志无新错误。同一 Worker 包带上 DEV-334 的 Worker 部分（测试 21/21，服务端部分此前已上线）。
- 限制：其余设备（macbook、cottoncpp、byte-dev-sg、limen-canada）仍是旧 Worker，按能力声明不收 computers 启动文件；过期电脑文件没有清理清单。评测只跑了 1 个新提示用例（旧提示 4 例对 1）。
