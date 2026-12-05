import type { devices as en } from "../en/devices";
import type { Translation } from "../../translation";

export const devices: Translation<typeof en> = {
  list: {
    title: "设备",
    intro: "选择一台设备，浏览它的工作区、管理 Agent 登录，或配置执行。",
    add: "添加设备",
    refresh: "刷新状态",
    refreshing: "正在刷新…",
    workspaceCount_one: "{{count}} 个工作区",
    workspaceCount_other: "{{count}} 个工作区",
    offlineSince: "{{time}}起离线",
    view: "查看 →",
    sharedWithYou: "与你共享",
    actionsFor: "{{device}} 的操作",
    removeFromFoundry: "从 Foundry 移除…",
    emptyTitle: "还没有连接设备",
    emptyBody:
      "点击“添加设备”，把一个 Foundry Worker 与这台服务器配对。配对后它会出现在这里，并列出已注册的工作区。",
  },
  recovery: {
    offlineSince: "{{time}}起离线（{{relative}}）",
    offline: "离线",
    cause: {
      device_closed:
        "设备意外断开了连接：它的 Foundry Worker 停止了，或者机器关机、休眠、断网。",
      network:
        "连接一直没有响应，直到超时，通常是设备与 Foundry 之间的网络问题。",
      server: "Foundry 服务器结束了连接。",
      unknown: "Foundry 没有记录它为什么不再响应。",
    },
    bringBack: "让它重新上线",
    intro: "在 {{device}} 上以 {{user}} 身份登录（例如通过 ssh），运行：",
    introNoUser:
      "在 {{device}} 上以运行 Foundry 的账户登录（例如通过 ssh），运行：",
    unitAssumed:
      "{{unit}} 是 Foundry 默认安装的名称；这台设备还没有上报它自己的名称。",
    unitHelpLabel: "关于服务名称",
    sharedOwner: "只有 {{device}} 的所有者能让它重新上线。",
    steps: {
      status: "查看 Worker 状态",
      linger: "退出登录后保持运行（由管理员运行一次）",
      restart: "重新启动",
      logs: "查看停止原因",
      memory: "看看是否内存不足",
      foreground: "改在这个终端里运行",
    },
    copy: "复制",
    copied: "已复制",
    copyLabel: "复制用于“{{step}}”的命令",
    keepRunning: {
      title: "退出登录后保持运行",
      yes: "是：这个账户退出登录后，它的服务仍会运行。",
      no: "否：{{user}} 退出 {{device}} 的登录后，systemd 会停止 Foundry Worker，设备随之离线。由管理员运行一次即可开启：",
      noAlert:
        "{{user}} 退出 {{device}} 的登录后，systemd 会停止 Foundry Worker，设备随之离线。由管理员运行一次即可开启：",
      noTitle: "{{user}} 退出登录后会停止",
    },
    oom: {
      title: "因内存不足被停止",
      detail_one:
        "过去 7 天里，系统因内存不足停止过 {{device}} 上的 Foundry 进程 1 次。",
      detail_other:
        "过去 7 天里，系统因内存不足停止过 {{device}} 上的 Foundry 进程 {{count}} 次。",
      last: "最近一次在 {{time}}。",
    },
    swap: {
      title: "添加交换空间",
      intro:
        "{{device}} 没有交换空间。它只有 {{memory}} 内存，添加 2 GB 交换空间可避免内存耗尽时系统停止会话或 Worker：",
    },
  },
  readiness: {
    checklistLabel: "{{device}} 运行智能体所需",
    pairedIntro: "安装它要运行的智能体；在你选择之前不会安装任何东西。",
    setupIntro:
      "这台设备还没有可用的智能体，暂时不能在这里开对话。安装要用的智能体，装好后到「模型服务」页登录账号。",
    worker: {
      title: "Foundry Worker",
      online: "已连接。",
      offline:
        "离线。启动 {{device}} 和它的 Foundry Worker；此列表会自动更新。",
    },
    runtime: {
      unknown: "{{device}} 上线后显示。",
      missing: "{{device}} 上没有安装。",
      missingAssigned_one:
        "{{device}} 上没有安装。分配到那里的模型提供方需要它。",
      missingAssigned_other:
        "{{device}} 上没有安装。分配到那里的 {{count}} 个模型提供方需要它。",
      installing: "正在 {{device}} 上安装… {{elapsed}}",
      installFailed: "未能在 {{device}} 上安装。",
      outdated:
        "{{version}} 低于 Foundry 需要的 {{target}}。它由 Foundry 管理，会自动更新。",
      updating: "正在 {{device}} 上更新… {{elapsed}}",
      externalUpdate: "{{version}}，你自己安装的 · 可更新到 {{target}}。",
      externalUpdateHelpLabel: "关于你自己安装的这一份",
      externalUpdateHelp:
        "Foundry 无法更新你自己安装的这一份，但可以安装一份自己管理的并保持更新。",
      readyManaged: "{{version}}，由 Foundry 管理，自动更新。",
      readyExternal: "{{version}}，你自己安装的。",
      ready: "已安装。",
      notSignedIn: "未登录官方账号；使用模型提供方时不需要。",
      offline: "{{device}} 上线后再安装。",
      notOwner: "请让 {{device}} 的所有者安装。",
    },
    actions: {
      install: "安装",
      installLabel: "在 {{device}} 上安装 {{name}}",
      installBoth: "全部安装",
      installBothLabel: "在 {{device}} 上安装 Claude Code 和 Codex",
      retry: "重新安装",
      retryLabel: "在 {{device}} 上重新安装 {{name}}",
      update: "立即更新",
      updateLabel: "立即更新 {{device}} 上的 {{name}}",
      switch: "改用 Foundry 管理的版本",
      switchLabel: "在 {{device}} 上安装由 Foundry 管理的 {{name}}",
    },
    memory: {
      title: "内存",
      low: "{{device}} 只有 {{memory}} 内存，Claude Code 建议 4 GB；会话可能变慢或中断。",
    },
    log: "安装输出",
    summary: {
      needsSetup: "需要设置",
      installing: "正在安装…",
    },
    picker: {
      install: "在 {{device}} 上安装 {{name}}",
      installing: "正在 {{device}} 上安装 {{name}}…",
      failed: "在 {{device}} 上重新安装 {{name}}",
      detail: "这台设备上没有安装；装好之前，依赖它的选项都不可用。",
      action: "安装",
    },
    assign: {
      willInstall: "{{device}} 上没有安装 {{name}}；分配时会一并安装。",
      installing: "正在 {{device}} 上安装 {{name}}。",
      offline: "{{device}} 上没有安装 {{name}}。{{device}} 上线后再安装。",
      notOwner:
        "{{device}} 上没有安装 {{name}}。请让 {{device}} 的所有者安装。",
      andInstall: "分配并安装 {{name}}",
      andInstallLabel:
        "把 {{connection}} 分配给 {{device}} 并在那里安装 {{name}}",
    },
  },
  status: {
    online: "在线",
    reconnecting: "重连中…",
    offline: "离线",
  },
  detail: {
    notFoundTitle: "找不到设备",
    notFoundBody: "这台设备已不再注册。你当前的工作区没有变化。",
    backToDevices: "返回设备列表",
    allDevices: "全部设备",
    ownedNote: "设备设置 · 查看这台设备不会切换你的工作区。",
    sharedNote: "共享设备 · 查看这台设备不会切换你的工作区。",
    offline:
      "这台设备已离线。已保存的工作区和历史仍可查看；登录和执行需要设备重新连接。",
    reconnecting: "这台设备正在重连，通常几秒内恢复；恢复前无法登录或执行。",
    sections: "设备分区",
    workspacesLink_one: "{{count}} 个工作区",
    workspacesLink_other: "{{count}} 个工作区",
    sectionResources: "资源",
    sectionAgents: "模型与账号",
    sectionSkills: "Skills",
    sectionSettings: "设置",
    sectionDiagnostics: "诊断",
    sharedTitle: "与你共享",
    sharedBody:
      "你通过工作区访问这台设备。模型、账号、Skills 和设置由配对它的账号管理。",
  },
  rename: {
    action: "重命名",
    title: "重命名设备",
    description:
      "所有能看到这台设备的人都会看到这个名字。主机名 {{hostname}} 仍会显示在设备详情中。",
    label: "设备名称",
    submit: "保存名称",
    failed: "无法重命名设备。",
  },
  accountShare: {
    detailsFor: "{{device}} 的共用系统账号详情",
    unreadFor: "{{device}} 有未读的共用系统账号提示",
    acceptedOn: "于 {{date}} 确认共用。",
    read: "已读；这台电脑的系统账号仍处于共用状态。",
    refreshFailed: "已保存已读状态，但无法刷新设备。",
    label: "与 {{names}} 共用一个系统账号",
    body_one:
      "{{names}} 也在使用这台电脑上的这个系统账号：你们在这里使用相同的文件和相同的 Claude/Codex 登录；Foundry 不会把你们的工作分开。",
    body_other:
      "{{names}} 也在使用这台电脑上的这个系统账号：你们在这里使用相同的文件和相同的 Claude/Codex 登录；Foundry 不会把你们的工作分开。",
    chosen: "自 {{date}} 起，由 {{acceptedBy}} 选择共用。",
    noticed_one: "Foundry 发现你们都在使用这台电脑上的这个系统账号。",
    noticed_other: "Foundry 发现你们都在使用这台电脑上的这个系统账号。",
    noticeTitle: "有其他人也在使用这个系统账号了",
    notice_one:
      "{{names}} 现在也在 Foundry 中使用 {{device}} 的系统账号：你们共用它的文件和 Claude/Codex 登录。",
    notice_other:
      "{{names}} 现在也在 Foundry 中使用 {{device}} 的系统账号：你们共用它的文件和 Claude/Codex 登录。",
    dismiss: "知道了",
    dismissing: "正在保存…",
    dismissFailed: "无法保存你已读过这条提示。",
  },
  details: {
    missing: "这台设备的 Worker 早于 0.5.7，不会上报系统信息；更新后即可看到。",
    hostname: "主机名",
    system: "系统",
    kernel: "内核",
    cpu: "处理器",
    cpuValue: "{{model}} · {{count}} 核 · {{arch}}",
    memory: "内存",
    user: "用户",
    worker: "Worker",
    node: "Node.js",
  },
  worker: {
    title: "Worker",
    behindTitle: "这台设备的 Worker 落后于服务器",
    runnerTitle: "会话运行器尚未切换到新版本",
    changeTo: "切换到",
    helpLabel: "Worker 更新是怎样进行的",
    helpConnection:
      "Worker 由两部分组成。连接服务负责与服务器通信，点击“更新”后会立即以新版本重启。",
    helpRunner:
      "会话运行器负责执行 Agent 的回合。为了不打断正在运行的回合，它会在这些回合结束后自动切换，更新之后你无需再操作。",
    helpSwitchNow:
      "“立即切换”不再等待：它会停止正在运行的回合（会话保留），并马上切换。",
    running: "运行的 Worker 版本：{{version}}。",
    proxyFallbackDirect:
      "无法通过代理 {{proxy}} 连接 Foundry，这台设备已改为直连。",
    proxyFallbackEnvironment:
      "无法通过代理 {{proxy}} 连接 Foundry，这台设备已改用环境变量里的代理 {{environmentProxy}}。",
    proxyFallbackBody: "自 {{since}} 起。{{proxy}} 恢复后会自动切回。",
    proxyStopUsing: "不再使用这个代理",
    proxyUseAnother: "改用别的代理…",
    proxyUseAnotherTitle: "改用别的代理",
    proxyUseAnotherDescription: "从现在起，这台设备通过这个地址连接 Foundry。",
    proxyAddress: "代理地址",
    proxyAddressPlaceholder: "http://主机:端口",
    proxyAddressHint:
      "以 http://、https://、socks5:// 或 socks5h:// 开头，后面写主机和端口。需要用户名和密码时写在主机前面（user:password@）。",
    proxyAddressInvalid:
      "这不是代理地址：请以 http://、https://、socks5:// 或 socks5h:// 开头，写上主机和端口，后面不要再加别的。",
    proxyChanged: "已保存，设备会在几秒内重新连接。",
    proxyChangeFailed: "没能修改代理：{{error}}",
    unknownVersion: "早于 0.5.7",
    serverBuild: "服务器提供的版本：{{version}}。",
    serverNpm: "服务器使用 npm 发布版。",
    serverLoading: "正在读取服务器提供的 Worker 版本…",
    serverUnknown:
      "无法读取服务器提供的 Worker 版本，正在重试；读到后才会提供更新。",
    runLocal: "在 {{device}} 上运行，更新并重启 Worker：",
    runOnce:
      "在 {{device}} 上运行一次；它会找到与这台服务器配对的 Worker 并更新。之后设备就有自己的更新命令。",
    updateNow: "立即更新",
    updateAgain: "重新更新",
    updateStalledTitle: "更新没有完成",
    updateStalled: "{{time}} 开始的更新没有完成：设备仍在运行旧的 Worker。",
    updateStalledLog:
      "{{time}} 开始的更新没有完成：设备仍在运行旧的 Worker。设备上的日志：{{log}}",
    updating: "正在更新…",
    updateStarted:
      "设备正在更新 Worker，完成后会自动重启；重新连上后这里会显示新版本。",
    updateRunningSince:
      "{{time}} 起正在更新；Worker 会以新版本重启，重新连上后这里会显示新版本。",
    updateSlow:
      "设备还没有以新版本重新连上。可在“设置 → Worker”或设备上的日志中查看。",
    updateFailed: "无法开始更新。",
    updateAll_one: "更新 {{count}} 台设备的 Worker",
    updateAll_other: "更新 {{count}} 台设备的 Worker",
    updateAllStarted_one:
      "正在更新 {{count}} 台设备；Worker 重启并重新连接后会显示新版本。",
    updateAllStarted_other:
      "正在更新 {{count}} 台设备；Worker 重启并重新连接后会显示新版本。",
    updateAllRunning: "Worker 正在更新；列表会持续刷新直到它们重新连接。",
    updateAllManual:
      "以下设备无法在这里更新（离线或 Worker 版本过旧）：{{devices}}。打开设备查看更新命令。",
    updateAllFailure: "{{device}}：{{error}}",
    stateUpdatable: "有可用更新",
    stateManual: "Worker 版本落后",
    stateUpdating: "正在更新 Worker…",
    stateStalled: "更新未完成",
    stateFailed: "更新失败",
    steps: {
      starting: "开始更新",
      checking: "向服务器确认要安装的 Worker",
      downloading: "下载新的 Worker",
      downloadingVersion: "下载 {{version}}",
      installing: "安装",
      installingVersion: "安装 {{version}}",
      restarting: "重启 Worker",
    },
    stepRunning: "正在{{step}}…",
    updateStepSince:
      "正在{{step}}…{{time}} 开始；Worker 会以新版本重启，重新连上后这里会显示新版本。",
    updateWaiting: "等待中：{{detail}}",
    updateFailedTitle: "更新失败",
    updateFailedReason: "原因：{{reason}}",
    failedVanished: "更新进程没有报告结果就退出了。",
    failedNotBack: "更新后 Worker 没有重新连上。",
    updateLastStep: "最后一步：{{step}}。",
    updateExitCode: "退出码 {{code}}。",
    updateLogTail: "更新日志的末尾",
    updateLogTailAt: "更新日志的末尾（设备上的 {{log}}）",
    sourceCheckout: "它从源码目录运行，用 git 更新。",
    connectionService: "连接服务",
    sessionRunner: "会话运行器",
    stateCurrent: "已是最新",
    updateWorker: "更新 Worker",
    runner: {
      pending: "等待切换",
      switching: "正在切换…",
      failed: "切换失败",
      unavailable: "无响应",
      notAnswering:
        "会话运行器没有响应。连接服务会持续重试，若确认卡死会替换它；在此期间新回合会等待。",
      reclaiming: "会话运行器已无响应，正在替换；新回合会等待新的运行器。",
      badgeUnavailable: "运行器无响应",
      waitingUntil_one:
        "{{count}} 个回合运行中。新回合最晚等到 {{time}}，交给新运行器；除非你立即切换，运行中的回合不会被停止。",
      waitingUntil_other:
        "{{count}} 个回合运行中。新回合最晚等到 {{time}}，交给新运行器；除非你立即切换，运行中的回合不会被停止。",
      pastDeadline_one:
        "{{count}} 个回合在 {{time}} 后仍在运行，新回合暂时交给旧运行器；没有回合运行时会自动切换。",
      pastDeadline_other:
        "{{count}} 个回合在 {{time}} 后仍在运行，新回合暂时交给旧运行器；没有回合运行时会自动切换。",
      background:
        "没有回合运行，但旧运行器还有后台任务、定时器或服务；它们结束后切换。",
      held_one: "{{count}} 个新回合在等待新运行器。",
      held_other: "{{count}} 个新回合在等待新运行器。",
      failedReason:
        "上次切换失败：{{error}}。几分钟后会重试；在此期间新回合在旧运行器上运行。",
      switchNow: "立即切换",
      confirmTitle: "立即切换会话运行器？",
      confirmDescription:
        "下面的回合会立即停止。会话会保留，收到下一条消息时继续。旧运行器里的后台任务也会停止。",
      confirmNone: "现在没有回合运行。旧运行器的后台任务、定时器或服务会停止。",
      loading: "正在读取运行中的回合…",
      backgroundOnly: "仅后台任务",
      untitled: "会话 {{id}}",
      confirm_one: "停止 {{count}} 个回合并切换",
      confirm_other: "停止 {{count}} 个回合并切换",
      confirmEmpty: "立即切换",
      switchingNow: "正在停止并切换…",
      switchFailed: "无法切换：{{error}}",
      badgePending: "运行器待切换",
      badgeSwitching: "运行器切换中",
      badgeFailed: "运行器切换失败",
    },
    updateAllRunners:
      "会话运行器待切换：{{devices}}。运行中的回合结束后各自切换；打开设备可立即切换。",
  },
  outsideFiles: {
    title: "会话中的文件",
    allow: "允许从会话打开这台设备工作区外的文件",
    hint: "回答提到 {{device}} 上工作区外的文件时，可以在这里打开。只有你作为设备所有者可以；与你共享工作区的人和 Agent 都不能。",
    helpLabel: "关于工作区外的文件",
    help: "凭据库、浏览器配置目录和系统机密永远不会打开，看起来是密钥的文件在你点击显示前保持隐藏。",
    saving: "正在保存…",
    failed: "无法更改此设置，请重试。",
  },
  settings: {
    title: "执行设置",
    intro: "{{device}} 上的所有工作区共用这些设置。",
    liveTitle: "当前并发",
    mode: {
      adaptive: "自适应",
      forced: "强制",
    },
    currentLimit: "上限",
    running: "运行中",
    queued: "排队中",
    limitedTurns: "受限回合",
    exemptTurns: "放行回合",
    turnLoad: "{{running}} 运行 / {{queued}} 排队",
    cpuCores: "CPU 核数",
    sampledAt: "采样于 {{time}}",
    basisTitle: "上限依据",
    memory: "可用 / 总内存",
    cpuPressure: "CPU 压力",
    memoryPressure: "内存压力",
    percent: "{{value}}%",
    estimatesTitle: "每个会话的估计占用",
    estimateMeta: "{{runtime}} · 典型 {{typical}} · 峰值 {{peak}}",
    estimateCpu: "{{cpu}} 核 CPU",
    defaultEstimate: "默认估计",
    unknownWorkspace: "未知工作区",
    unknownWorkspaceWithId: "未知工作区 · {{id}}",
    unknownRuntime: "未知运行时",
    noEstimates: "Worker 还没有积累每个会话的占用数据。",
    liveUnavailable: "Worker 还没有上报实时容量，下一次心跳后会显示。",
    adaptiveHelp:
      "以典型回合占用和可用内存（含 Swap）决定目标，且不低于并行下限；CPU 压力持续偏高时只会降到该下限。",
    forcedToggle: "强制上限（超频）",
    forcedHelp: "内存足够时使用这个固定上限，不再采用自适应目标值。",
    forcedLimit: "强制上限",
    forcedLimitHint: "输入 1 到 16 之间的整数。",
    invalidForcedLimit: "请输入 1 到 16 之间的整数。",
    forcedWarningTitle: "已开启强制上限",
    forcedWarning: "已超过自适应上限，可能变慢；内存过低时仍会暂停新任务。",
    migrationTitle: "并发控制已改为自适应",
    migrationBody:
      "原来的固定回合上限已迁移为自适应模式。如有需要，可以在下方强制指定上限。",
    dismiss: "关闭",
    hardHoldTitle: "内存不足，新任务暂停",
    hardHoldBody: "运行中的回合会继续；可用内存恢复后，排队任务会开始。",
    runtimeCache: "空闲 Agent 进程保留时间（分钟）",
    runtimeCacheLabel: "空闲 Agent 进程保留分钟数",
    runtimeCacheHint:
      "在这段时间内发送的消息会复用仍在运行的进程，启动更快。它不影响模型服务商的提示缓存（prompt cache）。",
    saved: "设置已保存。",
    saveFailed: "无法保存设置。",
    save: "保存设置",
    removeTitle: "移除设备",
    removeBody:
      "从这台 Foundry 服务器删除 {{device}}，连同它的工作区及其中的对话、Issue 和运行历史。机器上的任何内容都不会被删除。",
  },
  add: {
    dialogTitle: "添加或修复设备",
    dialogIntro: "用一条命令配对新机器，或检查、更新已设置好的设备。",
    platform: {
      label: "目标设备的操作系统",
      macos: "macOS",
      linux: "Linux",
      windows: "Windows",
    },
    windows: {
      prerequisitesTitle: "准备 Windows 设备",
      prerequisitesIntro:
        "使用将运行 Worker 的 Windows 账号打开 PowerShell。安装并登录 Claude Code 或 Codex，也可以两者都装。",
      checkNode:
        "安装 Node.js 22 x64（含 npm），运行 <command>node --version</command> 和 <command>npm.cmd --version</command> 检查。",
      checkGit:
        "运行 <command>winget install --id Git.Git</command> <command>-e --source winget</command> 安装 Git for Windows，再用 <command>git --version</command> 检查。",
      claude:
        "运行 <command>winget install Anthropic.ClaudeCode</command> 安装 Claude Code，再运行 <command>claude auth login</command> 登录、<command>claude auth status</command> 检查。如果 Git Bash 安装在自定义位置，请把 <command>CLAUDE_CODE_GIT_BASH_PATH</command> 设为 <command>bash.exe</command> 的完整路径。",
      codex:
        "运行 <command>npm.cmd install -g @openai/codex</command> 安装 Codex，再运行 <command>codex.cmd login</command> 登录、<command>codex.cmd login status</command> 检查。",
      codexAuth:
        'Foundry 从 <filePath>%USERPROFILE%\\.codex\\auth.json</filePath> 或 <command>CODEX_HOME</command> 目录下的 <command>auth.json</command> 读取 Codex 登录信息。如果 Codex 使用其他凭据存储，请在同一目录的 <command>config.toml</command> 顶层设定 <command>cli_auth_credentials_store = "file"</command>，然后重新登录。<docs>Codex 配置参考</docs>',
      intro:
        "生成一次性安装器：直接下载并双击 .cmd 一键完成（缺 Node.js / Git 会自动通过 winget 安装、配对并启动自启服务），或复制单行命令到普通 PowerShell 执行。",
      downloadInstaller: "下载一键安装脚本 (.cmd)",
      copyPowerShell: "复制 PowerShell 命令",
      workspacePath: "工作区文件夹（可选）",
      workspaceExample: "C:\\Projects\\My workspace",
      tokenWorkspace: "设备上线后，也可以在「工作区」页面添加文件夹。",
      checkTitle: "检查或更新 Worker",
      checkIntro:
        "配对后，Worker 会在登录 Windows 时自动启动。在该设备的 PowerShell 中运行下列命令，可查看状态、排查问题或更新 Worker。",
      resourcesTitle: "设备资源",
      browser:
        "浏览器使用（Browser Use）会检测已安装的 Chrome、Edge 或 Playwright Chromium。每个 Foundry 会话使用独立的浏览器配置。",
      computerUse:
        "如需使用电脑操控（Computer Use），请在设备的「资源」中选择「安装 cua-driver」。在「资源」中选择要操控的窗口，然后在 Windows 电脑上点击「Allow（允许）」。可在「资源」中撤销访问。",
    },
    title: "添加新设备",
    intro:
      "在要执行工作的机器上打开终端，运行一条命令（macOS 或 Linux，需 Node.js 20 或更高版本）。它会安装 Worker、与你的账号配对，并在登录时自动启动。",
    tokenExpiry: "令牌只能使用一次，将于 {{time}} 过期。",
    tokenWorkspace:
      "设备连上后默认没有工作区：在“工作区”页面添加你想用的文件夹即可；也可以加上 <code>{{flag}}</code> 现在就注册一个。",
    mirrorNote:
      "如果 npm 使用的私有镜像无法访问，在命令后加上 <code>{{flag}}</code>。",
    mirrorHelpLabel: "关于私有 npm 镜像",
    repairTitle: "检查或修复已设置好的设备",
    repairIntro:
      "在那台机器上运行。第一条命令不下载任何东西，只做检查；第二条更新 Worker 并重启。",
    repairLegacy:
      "用更早版本设置的设备，先运行一次 <code>{{update}}</code> 就会有这条命令。",
    repairServerBuild:
      "上面的更新命令会跟随它。使用 npm 发布版、或用更早版本设置的设备，先运行一次下面的命令切换过来：",
    repairServerBuildTitle: "这台服务器提供自己构建的 Worker（{{version}}）。",
    copyCommand: "复制命令",
    newToken: "重新生成令牌",
    creating: "正在创建…",
    create: "生成配对命令",
    failedTitle: "无法创建配对令牌",
    consent: {
      title: "这个系统账号已有人在用",
      body_one:
        "这台电脑上的这个系统账号已经被 {{names}} 在 Foundry 中使用。如果继续，你们将共用它：你们会使用这个账号上相同的文件和相同的 Claude/Codex 登录；这里没有任何东西能把你们的工作分开。想要自己独立的空间，请在这台电脑上另建一个系统账号。",
      body_other:
        "这台电脑上的这个系统账号已经被 {{names}} 在 Foundry 中使用。如果继续，你们将共用它：你们会使用这个账号上相同的文件和相同的 Claude/Codex 登录；这里没有任何东西能把你们的工作分开。想要自己独立的空间，请在这台电脑上另建一个系统账号。",
      continue: "继续",
      continuing: "正在继续…",
      cancel: "取消",
      cancelling: "正在取消…",
      failed: "无法记录你的选择",
      acceptedTitle: "你选择了共用这个系统账号",
      accepted:
        "这台电脑会自行完成配对。之后两台设备都会显示它们共用这个系统账号。",
      cancelledTitle: "配对已取消",
      cancelled: "这次配对已取消。要配对这台电脑，请重新生成配对命令。",
      expiredTitle: "配对命令已过期",
      expired: "这个令牌已不能再用，请重新生成配对命令。",
      pairedTitle: "设备已配对",
      paired: "这台电脑已配对，现在会出现在你的设备列表中。",
    },
  },
  removal: {
    title: "要从 Foundry 移除这台设备吗？",
    description:
      "这会从这台 Foundry 服务器上删除该设备及 Foundry 为它保存的一切。删除后无法撤销，但机器本身的任何内容都不会被删除。",
    failed: "无法移除这台设备。",
    notFound: "这台设备已不再注册。请刷新列表。",
    workspaces_one:
      "这台设备上的 {{count}} 个工作区会连同其对话、会话、Issue、队列和运行历史一起删除。",
    workspaces_other:
      "这台设备上的 {{count}} 个工作区会连同其对话、会话、Issue、队列和运行历史一起删除。",
    localKept:
      "本地文件夹和仓库、Claude/Codex 登录、机器上保存的服务商密钥，以及 Worker 设置都不会被删除。",
    connectionsKept:
      "模型服务及其加密保存的密钥对其他设备仍然可用；只撤销这台设备的访问权限。",
    online:
      "Worker 当前在线。它会立即断开并停止正在运行的内容，不会重连，必须在这台机器上重新设置才能恢复。",
    offline:
      "设备当前离线。它留下的运行中内容会一并删除；如果它再次联系这台服务器，会被告知已移除。要恢复，请在那台机器上重新设置。",
    blocked:
      "你当前的工作位置在这台设备上。请先切换到另一台设备上的工作区，再移除它。",
    turnsRunning:
      "这台设备上正有轮次在运行。移除它会停止这些轮次，并删除它们所在的对话。",
    stopAndRemove: "停止轮次并移除",
    removing: "正在移除…",
    remove: "移除设备",
  },
  access: {
    title: "模型与账号",
    summaryIntro:
      "{{device}} 上的对话能用的模型。登录、检查、默认设置和提升都在模型服务页。",
    manage: "在模型服务页管理",
    summary: {
      claude: "Claude 订阅",
      antigravity: "Antigravity 订阅",
      codex: "ChatGPT 订阅",
      server: "服务端 API",
      found: "在设备配置里发现",
      environments: "启动环境",
      signedIn: "已登录",
      signedInAs: "已登录 {{account}}",
      notSignedIn: "未登录",
      none: "无",
    },
  },

  resources: {
    title: "资源",
    intro: "{{device}} 上可供会话使用的软件。",
    introHelpLabel: "关于资源检测",
    introHelp: "由它的 Worker 在连接时检测。Foundry 从不安装资源。",
    detected: "已重新检测资源。",
    settingsOpen:
      "{{device}} 上已打开系统设置（{{panes}}）。请在那里打开 Foundry Worker 的权限，然后点击“重新检测”。",
    promptsShown:
      "{{device}} 已弹出权限请求。请在那里允许，然后点击“重新检测”。",
    unreachable: "无法连接到设备。",
    detecting: "正在检测…",
    detectAgain: "重新检测",
    screenAccess:
      "要让会话截取和控制这台 Mac，请在“录屏与系统录音”和“辅助功能”中允许运行 Foundry Worker 的程序。权限请求和系统设置会在 {{device}} 上打开。",
    screenAccessGrantTo:
      "要让会话截取和控制这台 Mac，请在“录屏与系统录音”和“辅助功能”中允许运行 Foundry Worker 的程序（<code>{{grantTo}}</code>）。权限请求和系统设置会在 {{device}} 上打开。",
    asking: "正在请求设备…",
    screenAccessTitle: "屏幕控制需要你的许可",
    openSettings: "打开系统设置…",
    summary: {
      label: "{{device}} 的资源清单",
      count_one: "{{count}} 个资源",
      count_other: "{{count}} 个资源",
      unready_one: "{{count}} 个未就绪",
      unready_other: "{{count}} 个未就绪",
      stale_one: "{{count}} 个过期",
      stale_other: "{{count}} 个过期",
      open: "在资源页查看",
      remoteOn: "远程命令：开",
      remoteOff: "远程命令：关",
      manageRemote: "管理",
      manageRemoteLabel: "管理 {{device}} 的远程命令",
      loading: "正在读取资源清单…",
      failed: "无法读取资源清单。",
    },
  },
  diagnostics: {
    report: {
      heading: "{{device}} 的诊断 · Worker {{version}} · {{at}}",
      connections: "最近的连接：",
      log: "Worker 日志：",
    },
    title: "诊断",
    intro:
      "让这台设备的 worker 自检并给出报告：与服务器的连接、运行状况、Agent，以及日志末尾。",
    introHelpLabel: "关于诊断",
    introHelp: "报告已去除敏感信息，不会发起任何模型请求。",
    run: "运行诊断",
    running: "运行中…",
    runningNotice: "worker 正在自检，最多需要一分钟。",
    copy: "复制报告",
    offline: "设备离线，等它重新连上后才能诊断。",
    lastDisconnect: "上次断开：{{line}}",
    noDisconnect: "服务器启动以来没有记录到断开。",
    generated: "Worker {{version}} · {{at}}",
    log_one: "Worker 日志（{{count}} 行，已去除敏感信息）",
    log_other: "Worker 日志（{{count}} 行，已去除敏感信息）",
    status: { ok: "正常", info: "信息", warn: "注意", error: "问题" },
    group: {
      connection: "连接",
      runtime: "Worker",
      agents: "Agent",
      workspaces: "工作区",
      skills: "Skill",
      chats: "本地对话",
    },
    check: {
      server: "能否访问服务器",
      socket: "长连接往返延迟",
      drops: "最近 30 分钟的断开",
      proxy: "代理",
      eventLoop: "Worker 响应情况",
      memory: "内存",
      disk: "磁盘空间",
      sandbox: "沙箱隔离 (bwrap)",
      workspaces: "已登记的文件夹",
      skills: "Skill 扫描",
      chats: "本地对话同步",
    },
    ms: "{{ms}} 毫秒",
    server: {
      answered: "{{url}} 在 {{ms}} 毫秒内响应（HTTP {{status}}）",
      failed: "{{url}} 没有响应：{{error}}",
      adviceFailed: "这台设备访问不到服务器，请检查它的网络、VPN 或代理。",
      adviceSlow: "从这台设备访问服务器很慢，请检查两者之间的网络。",
    },
    socket: {
      advice:
        "长连接没有及时响应。如果一直掉线，可能是网络或代理在切断空闲连接。",
    },
    drops: {
      none: "没有",
      some_one: "{{count}} 次 · 最近一次：{{last}}",
      some_other: "{{count}} 次 · 最近一次：{{last}}",
      adviceSilent:
        "其中 {{silentServer}} 次是服务器的数据不再到达，worker 才重连。很可能是设备和服务器之间的网络设备或代理切断了连接；可以换个网络试试，或联系网络管理员。",
      advice: "连接反复断开。下次断开后再运行一次诊断，并复制报告。",
    },
    proxy: {
      none: "没有设置代理",
      set: "代理 {{proxy}}",
      advice:
        "请在设备上检查 worker 的代理地址、认证信息及 NO_PROXY 绕过列表。",
    },
    eventLoop: {
      uptime: "已运行 {{uptimeMinutes}} 分钟",
      delay: "延迟 p99 {{p99Ms}} 毫秒，最大 {{maxMs}} 毫秒",
      stalls_one: "{{count}} 次卡顿",
      stalls_other: "{{count}} 次卡顿",
      lastStall: "最近一次卡顿 {{lastStall}}",
      advice:
        "worker 曾经一次卡住好几秒，期间服务器可能会断开它。请复制这份报告分享出来。",
    },
    memory: {
      used: "占用 {{rssMb}} MB",
      advice: "worker 占用内存较多，更新或重启后会释放。",
    },
    disk: {
      free: "{{path}} 剩余 {{freeGb}} GB",
      advice: "请清理这台设备的磁盘空间。",
    },
    sandbox: {
      available: "Bubblewrap 沙箱可用",
      missing: "缺少 bubblewrap (bwrap) 或未开启 user namespace",
      advice:
        "请在设备上安装 bubblewrap（'sudo apt install -y bubblewrap'）以支持沙箱验证。",
    },
    agent: {
      notInstalled: "未安装",
      version: "版本 {{version}}",
      outdated: "有可用更新",
      advice: "到这台设备的「模型与账号」页登录或更新。",
    },
    login: {
      verified: "账号已验证",
      local_login: "已在本机登录",
      not_signed_in: "未登录",
      unavailable: "无法获取登录状态",
      error: "读取登录状态失败：{{loginError}}",
    },
    workspaces: {
      allThere: "已登记的文件夹都在",
      missing_one: "{{count}} 个文件夹已不存在：{{paths}}",
      missing_other: "{{count}} 个文件夹已不存在：{{paths}}",
      advice: "可以在下方忘掉它们，这只是 worker 自己的记录。",
    },
    activity: {
      notRun: "worker 启动后还没运行过",
      last: "最近 {{at}}",
      seconds: "{{seconds}} 秒",
      error: "失败：{{error}}",
      skills_one: "{{count}} 个 Skill",
      skills_other: "{{count}} 个 Skill",
      workspaces_one: "{{count}} 个工作区",
      workspaces_other: "{{count}} 个工作区",
    },
    connection: {
      lasted: "持续 {{seconds}} 秒",
      closedBy: {
        worker: "worker 主动重连（收不到服务器数据）",
        server: "服务器关闭了连接",
        network: "被网络切断",
      },
      error: "错误 {{error}}",
      silence: "断开前 {{seconds}} 秒最后一次收到服务器数据",
      blocked: "worker 自身卡住了 {{seconds}} 秒",
    },
    disconnect: {
      server: "服务器：{{reason}}",
      worker: "worker：{{line}}",
    },
    repair: {
      title: "修复",
      helpLabel: "关于修复",
      intro: "每项都要你确认后才会在这台设备上执行。",
      running: "正在修复…",
      forgetCount_one: "忘掉 {{count}} 个不存在的文件夹",
      forgetCount_other: "忘掉 {{count}} 个不存在的文件夹",
      action: {
        "forget-missing-workspaces": "忘掉不存在的文件夹",
        "clear-skill-scan-cache": "清空 Skill 扫描缓存",
        "recheck-agents": "重新检查 Agent",
        "install-bubblewrap": "安装 bubblewrap (bwrap)",
      },
      confirm: {
        "forget-missing-workspaces": "确定忘掉已不存在的文件夹？再点一次",
        "clear-skill-scan-cache": "下次从头重新扫描所有 Skill？再点一次",
        "recheck-agents": "重新查找 Claude Code 和 Codex？再点一次",
        "install-bubblewrap": "尝试通过系统包管理器安装 bubblewrap？再点一次",
      },
      done: {
        "forget-missing-workspaces_one": "已忘掉 {{count}} 个不存在的文件夹。",
        "forget-missing-workspaces_other":
          "已忘掉 {{count}} 个不存在的文件夹。",
        "clear-skill-scan-cache": "已清空，下次扫描会重新读取所有 Skill。",
        "recheck-agents": "正在重新查找 Claude Code 和 Codex。",
        "install-bubblewrap": "bubblewrap 安装成功。",
      },
    },
  },
  labels: {
    title: "这台电脑有什么",
    intro: "助理据此决定新项目放在哪里。",
    helpLabel: "关于这台电脑的信息",
    help: "需要公司网络或工作文件的事，会放到有这些的电脑上。记下 Foundry 查不到的，其余它会自己补上。",
    yours: "你记下的",
    detected: "Foundry 查到的",
    keyLabel: "名称",
    valueLabel: "值（可不填）",
    keyPlaceholder: "network",
    valuePlaceholder: "corp",
    remove: "删除 {{label}}",
    add: "添加一条",
    suggested: "常用",
    suggest: "添加 {{label}}",
    empty: "还没有记下任何东西。",
    save: "保存",
    saved: "已保存。",
    saveFailed: "没能保存。",
    loading: "正在读取这台电脑的情况…",
    loadFailed: "没能读取这台电脑的情况。",
    retry: "重试",
    invalid:
      "名称用字母、数字、'.'、'_' 或 '-'（最多 40 个）；值写在一行里，不含 ':'。",
    nothingDetected: "还没查到什么，电脑连上后会出现。",
    online: "最近 {{days}} 天里 {{percent}}% 的时间在线",
    onlineHours: "最近 {{hours}} 小时里 {{percent}}% 的时间在线",
    onlineNone: "Foundry 跟踪这台电脑的时间还不够长，看不出它多常开着。",
    facts: {
      os: "系统：{{detail}}",
      arch: "处理器：{{value}}",
      toolchain: "{{detail}}",
      gpu: "显卡：{{detail}}",
      reaches: "能连上 {{detail}}",
      "always-on": "一直开着：最近一周几乎都在线",
    },
  },
};
