// Where each page's code loads from. A page is a chunk fetched when the page
// is first shown (or ahead of it, on the intent to open it); the shell and the
// landing page are what the first screen loads. One module owns the split, so
// the views list, the sidebar and the entry point never name chunks.

import { lazy, type ComponentType } from "react";
import { preloadChatSurface } from "../features/chat";
import type { NavView } from "../lib/routes";
import { recoverStaleChunk } from "./stale-chunk";

/** A page: the component `name` of the module `load` fetches, on first use. */
function page<M, K extends keyof M>(load: () => Promise<M>, name: K) {
  return lazy(() =>
    load()
      .then((module) => ({
        default: module[name] as Extract<M[K], ComponentType<any>>,
      }))
      .catch(recoverStaleChunk),
  );
}

const loadPersonalAgent = () => import("../features/personal-agent");
const loadPending = () => import("../features/pending");
const loadIssues = () => import("../features/issues");
const loadIssueDetail = () => import("../features/issue-detail");
const loadSkills = () => import("../features/skills");
const loadDevices = () => import("../features/devices");
const loadProfiles = () => import("../features/profiles");
const loadResources = () => import("../features/resources");
const loadUsage = () => import("../features/usage");
const loadSkillLibrary = () => import("../features/skill-library");
const loadAccountView = () => import("./account-views");
const loadConnectorsView = () => import("./connectors-view");
const loadWorkspaceHub = () => import("./workspace-hub-view");

export const AssistantHome = page(loadPersonalAgent, "AssistantHome");
export const AssistantItemsPage = page(loadPersonalAgent, "AssistantItemsPage");
export const AssistantList = page(loadPersonalAgent, "AssistantList");
export const AssistantSettings = page(loadPersonalAgent, "AssistantSettings");
export const PendingFeature = page(loadPending, "PendingFeature");
export const IssuesFeature = page(loadIssues, "IssuesFeature");
export const IssueDetailView = page(loadIssueDetail, "IssueDetailView");
export const FoundrySkillPage = page(loadSkills, "FoundrySkillPage");
export const DevicesFeature = page(loadDevices, "DevicesFeature");
export const ProfilesFeature = page(loadProfiles, "ProfilesFeature");
export const ResourcesFeature = page(loadResources, "ResourcesFeature");
export const UsageFeature = page(loadUsage, "UsageFeature");
export const SkillLibraryFeature = page(
  loadSkillLibrary,
  "SkillLibraryFeature",
);
export const AccountView = page(loadAccountView, "AccountView");
export const ConnectorsView = page(loadConnectorsView, "ConnectorsView");
export const WorkspaceHubView = page(loadWorkspaceHub, "WorkspaceHubView");

/** What showing a view loads; a view with nothing to load has no entry. */
const viewChunks: Record<NavView, ReadonlyArray<() => Promise<unknown>>> = {
  assistants: [loadPersonalAgent],
  assistant: [loadPersonalAgent],
  items: [loadPersonalAgent],
  assistantSettings: [loadPersonalAgent],
  pending: [loadPending],
  account: [loadAccountView],
  members: [loadAccountView],
  issues: [loadIssues],
  issue: [loadIssueDetail],
  chats: [preloadChatSurface],
  assets: [loadWorkspaceHub],
  skills: [loadWorkspaceHub],
  foundrySkill: [loadSkills],
  channels: [loadWorkspaceHub],
  sharing: [loadWorkspaceHub],
  settings: [loadWorkspaceHub],
  profiles: [loadProfiles],
  connectors: [loadConnectorsView],
  usage: [loadUsage],
  workspaceConnectors: [loadWorkspaceHub],
  library: [loadSkillLibrary],
  workspace: [loadWorkspaceHub],
  locations: [],
  devices: [loadDevices],
  resources: [loadResources],
};

/** Every view, for what must reach them all (idle-preload.ts). */
export const pageViews = Object.keys(viewChunks) as NavView[];

/**
 * Starts fetching a view's code, for an intent to open it (hover, focus), a
 * route the page was opened on, or idle time. A failed fetch is not reported
 * here: showing the view asks again and handles the failure (stale-chunk.ts).
 * Settles when the code arrived or failed.
 */
export async function preloadPage(view: NavView): Promise<void> {
  await Promise.allSettled(viewChunks[view].map((load) => load()));
}
