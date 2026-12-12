// The live data catalog: every piece of server data the web keeps current,
// declared once with defineLiveResource (../define.ts), one file per area
// (personal-agent.ts, later pending.ts, chats.ts, sessions.ts, …). Open these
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
  assistantHomeUnread,
  assistantItemDetail,
  assistantItemPages,
  assistantItems,
  assistantItemsPageSize,
  assistantOverview,
  assistantWork,
  readAssistantItem,
  readAssistantItems,
  readAssistantItemsPage,
  type AssistantItemsParams,
  type AssistantWork,
} from "./personal-agent";
export {
  assistantChannels,
  assistantKnowledge,
  assistantMaintenance,
  assistantRuns,
  readAssistantChannels,
  readKnowledgeEntries,
  type AssistantKnowledge,
  type AssistantRuns,
} from "./assistant-settings";
export {
  backgroundOutputFollowRenewMs,
  backgroundOutputPollMs,
  backgroundOutputShownChars,
  backgroundTaskOutput,
  mergeBackgroundOutput,
  readBackgroundOutput,
  type BackgroundOutput,
  type ShownBackgroundOutput,
} from "./chats";
