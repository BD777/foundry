// The live data catalog: every piece of server data the web keeps current,
// declared once with defineLiveResource (../define.ts), one file per area
// (chats.ts, pending.ts, personal-agent.ts, …). Open these
// files to see every request a page repeats: what it reads (an api/
// function), which stream events change it and how, and when, if ever, it
// is polled. Views read a resource with useLive; nothing outside live/ calls
// these reads or starts a timer to repeat them (audit:live-reads).
// Design: docs/live-data-design.md.

export * from "./devices";
export * from "./connectors";
export * from "./account-logins";
export * from "./skills";
export * from "./workspaces";
export * from "./issues";
export {
  assistantConversationBreaks,
  assistantHomeReports,
  assistantHomeUnread,
  assistantInbox,
  assistantItemDetail,
  assistantItemModelHistory,
  assistantItemOperations,
  assistantItemPages,
  assistantItems,
  assistantItemsPageSize,
  assistantOperations,
  assistantOverview,
  assistantWork,
  readAssistantItem,
  readAssistantItems,
  readAssistantItemsPage,
  failedReadRetryMs,
  itemSeen,
  withListItems,
  type AssistantItemsParams,
  type AssistantWork,
} from "./personal-agent";
export {
  assistantChannels,
  assistantKnowledge,
  assistantMaintenance,
  assistantNotifyInstances,
  assistantRuns,
  readAssistantChannels,
  readKnowledgeEntries,
  type AssistantKnowledge,
  type AssistantRuns,
} from "./assistant-settings";
export {
  archivedChatCount,
  archivedChats,
  backgroundOutputFollowRenewMs,
  backgroundOutputPollMs,
  backgroundOutputShownChars,
  backgroundTaskOutput,
  mergeBackgroundOutput,
  readBackgroundOutput,
  sessionLink,
  sessionPurges,
  sessionWork,
  unreadWorkspaceChats,
  unreadWorkspaceChatsPage,
  workBusyRetryMs,
  workspaceChatReads,
  type BackgroundOutput,
  type ShownBackgroundOutput,
} from "./chats";
export { openPendingItems, pendingCounts, pendingInbox } from "./pending";
