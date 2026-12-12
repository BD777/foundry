import { account as enAccount } from "./locales/en/account";
import { agents as enAgents } from "./locales/en/agents";
import { assets as enAssets } from "./locales/en/assets";
import { channels as enChannels } from "./locales/en/channels";
import { chat as enChat } from "./locales/en/chat";
import { common as enCommon } from "./locales/en/common";
import { connectionSetup as enConnectionSetup } from "./locales/en/connectionSetup";
import { conversation as enConversation } from "./locales/en/conversation";
import { devices as enDevices } from "./locales/en/devices";
import { externalAccounts as enExternalAccounts } from "./locales/en/externalAccounts";
import { feishu as enFeishu } from "./locales/en/feishu";
import { issueDetail as enIssueDetail } from "./locales/en/issueDetail";
import { issues as enIssues } from "./locales/en/issues";
import { pending as enPending } from "./locales/en/pending";
import { personalAgent as enPersonalAgent } from "./locales/en/personalAgent";
import { profiles as enProfiles } from "./locales/en/profiles";
import { resources as enResources } from "./locales/en/resources";
import { runs as enRuns } from "./locales/en/runs";
import { sharing as enSharing } from "./locales/en/sharing";
import { shell as enShell } from "./locales/en/shell";
import { skills as enSkills } from "./locales/en/skills";
import { ui as enUi } from "./locales/en/ui";
import { usage as enUsage } from "./locales/en/usage";
import { workspaces as enWorkspaces } from "./locales/en/workspaces";

/**
 * Every English namespace: the language the interface starts in and falls back
 * to. A feature adds its namespace here and in ./zh-CN.ts; zh-CN files are
 * typed against the English ones, so they cannot miss or invent a key.
 */
export const en = {
  account: enAccount,
  agents: enAgents,
  assets: enAssets,
  channels: enChannels,
  chat: enChat,
  common: enCommon,
  connectionSetup: enConnectionSetup,
  conversation: enConversation,
  devices: enDevices,
  externalAccounts: enExternalAccounts,
  feishu: enFeishu,
  issueDetail: enIssueDetail,
  issues: enIssues,
  pending: enPending,
  personalAgent: enPersonalAgent,
  profiles: enProfiles,
  resources: enResources,
  runs: enRuns,
  sharing: enSharing,
  shell: enShell,
  skills: enSkills,
  ui: enUi,
  usage: enUsage,
  workspaces: enWorkspaces,
};

export const resources = { en };
