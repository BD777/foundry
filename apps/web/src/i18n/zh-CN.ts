import { account as zhAccount } from "./locales/zh-CN/account";
import { agents as zhAgents } from "./locales/zh-CN/agents";
import { assets as zhAssets } from "./locales/zh-CN/assets";
import { channels as zhChannels } from "./locales/zh-CN/channels";
import { chat as zhChat } from "./locales/zh-CN/chat";
import { common as zhCommon } from "./locales/zh-CN/common";
import { connectionSetup as zhConnectionSetup } from "./locales/zh-CN/connectionSetup";
import { conversation as zhConversation } from "./locales/zh-CN/conversation";
import { devices as zhDevices } from "./locales/zh-CN/devices";
import { externalAccounts as zhExternalAccounts } from "./locales/zh-CN/externalAccounts";
import { feishu as zhFeishu } from "./locales/zh-CN/feishu";
import { issueDetail as zhIssueDetail } from "./locales/zh-CN/issueDetail";
import { issues as zhIssues } from "./locales/zh-CN/issues";
import { pending as zhPending } from "./locales/zh-CN/pending";
import { personalAgent as zhPersonalAgent } from "./locales/zh-CN/personalAgent";
import { profiles as zhProfiles } from "./locales/zh-CN/profiles";
import { resources as zhResources } from "./locales/zh-CN/resources";
import { runs as zhRuns } from "./locales/zh-CN/runs";
import { sharing as zhSharing } from "./locales/zh-CN/sharing";
import { shell as zhShell } from "./locales/zh-CN/shell";
import { skills as zhSkills } from "./locales/zh-CN/skills";
import { ui as zhUi } from "./locales/zh-CN/ui";
import { usage as zhUsage } from "./locales/zh-CN/usage";
import { workspaces as zhWorkspaces } from "./locales/zh-CN/workspaces";

import type { en } from "./resources";

/**
 * The zh-CN namespaces. Loaded when the interface is shown in Chinese, not
 * with the first page (index.ts reads them through its backend).
 */
export const zhCN = {
  account: zhAccount,
  agents: zhAgents,
  assets: zhAssets,
  channels: zhChannels,
  chat: zhChat,
  common: zhCommon,
  connectionSetup: zhConnectionSetup,
  conversation: zhConversation,
  devices: zhDevices,
  externalAccounts: zhExternalAccounts,
  feishu: zhFeishu,
  issueDetail: zhIssueDetail,
  issues: zhIssues,
  pending: zhPending,
  personalAgent: zhPersonalAgent,
  profiles: zhProfiles,
  resources: zhResources,
  runs: zhRuns,
  sharing: zhSharing,
  shell: zhShell,
  skills: zhSkills,
  ui: zhUi,
  usage: zhUsage,
  workspaces: zhWorkspaces,
} satisfies Record<keyof typeof en, unknown>;
