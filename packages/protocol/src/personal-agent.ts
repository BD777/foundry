// The Personal Agent ("助理"): each person's one assistant, its settings,
// memory, proposals, tasks, the digests it routes by and its audit trail
// (docs/personal-agent.md). The server owns every record here; the web reads
// and edits them through /api/personal-agent, the assistant through its MCP
// tools. Times are RFC 3339 strings.

import type { WorkspaceAccessRole, WorkspaceKind } from "./workspace.js";
import type { ExecutionModelDefault } from "./profiles.js";
import type { MemoryLayerScope, NativeRuntimeId } from "./contract.gen.js";

export type {
  AddMemoryEntryInput,
  AssistantList,
  AssistantMemoryLayers,
  AssistantSummary,
  ConnectorAccessLevel,
  ConnectorAccountPermission,
  CreateAssistantInput,
  MemoryEntryMove,
  MemoryLayer,
  MemoryLayerEntry,
  MemoryLayerScope,
  MemorySortActionInput,
  MemorySortList,
  MemorySortRecord,
  MoveMemoryEntryInput,
  PermissionIdentityResources,
  PermissionListRule,
  PermissionListScope,
  PermissionPackage,
  PersonalAgentConnector,
  PersonalAgentConnectorsView,
  SetPersonalAgentConnectorLevelsInput,
  UpdateAssistantInput,
} from "./contract.gen.js";

/** "stopped": the stop switch was pressed; nothing runs until resumed. */
export type PersonalAgentState = "active" | "stopped";

/** What the server does when the assistant attempts an action. */
export type PersonalAgentDecision = "auto" | "ask" | "deny";

/**
 * The managed actions of §4, the keys of the policy. "rename_workspace"
 * covers name and purpose; "remove_skill_created" removes a skill from a
 * project the assistant created, "remove_skill" from any other; the first
 * "bind_connector" per account and project is what the decision governs.
 * Actions that are never allowed (deleting, sharing, device settings,
 * changing projects the person does not own) have no key: no setting can
 * allow them.
 */
export const personalAgentActions = [
  "create_workspace",
  "register_folder",
  "rename_workspace",
  "add_skill",
  "remove_skill_created",
  "remove_skill",
  "bind_connector",
  "unbind_connector",
  "archive_workspace",
  "archive_session",
  "restore_workspace",
] as const;

export type PersonalAgentAction = (typeof personalAgentActions)[number];

/** The decision for every managed action. */
export type PersonalAgentPolicy = Record<
  PersonalAgentAction,
  PersonalAgentDecision
>;

/** The panel's presets: ask more, the defaults of §4, hands off. */
export type PersonalAgentPolicyPreset = "cautious" | "default" | "hands_off";

/** How the assistant speaks: follow the person, plain words, technical. */
export type PersonalAgentSpeakingStyle = "auto" | "plain" | "technical";

export type PersonalAgentVerbosity = "concise" | "detailed";

/** What model work the assistant hands off runs with. */
export type PersonalAgentDelegateModel = "same_as_assistant" | "device_default";

/** A person's assistant (table personal_agents). */
export interface PersonalAgent {
  /** The assistant id (asst_…); a person may have several (DEV-191). */
  id: string;
  /** Its label in lists; empty means the language's default name. */
  name: string;
  /** The person's default assistant: the one /api/personal-agent answers. */
  isDefault: boolean;
  /** The owner. */
  userId: string;
  /** The person's Personal Agent Workspace (kind personal_agent). */
  workspaceId: string;
  /** The device its folder is on (~/Foundry/personal-agent). */
  homeDeviceId: string;
  state: PersonalAgentState;
  settings: PersonalAgentSettings;
  /** The permission package every access decision for this assistant reads. */
  permissionPackageId: string;
  /** The version of the embedded system prompt its sessions start with. */
  promptVersion: string;
  createdAt: string;
  updatedAt: string;
  /** When the stop switch was last pressed, while stopped. */
  stoppedAt?: string;
  /**
   * The workspaces it lived in before it moved to another computer, oldest
   * first (archived projects of the person's now): its earlier
   * conversations are there.
   */
  formerWorkspaceIds?: string[];
}

/**
 * Everything the settings panel edits (PUT /api/personal-agent/settings,
 * the person's cookie only). An empty string means the default named.
 */
export interface PersonalAgentSettings {
  runDefault?: import("./personal-agent-runtime.js").PersonalAgentRunPreference;
  roleOverrides?: Record<
    string,
    import("./personal-agent-runtime.js").PersonalAgentRunPreference
  >;
  /**
   * This assistant's helper override. Absent: follow the target workspace's
   * execution model, then the global one.
   */
  executionModels?: PersonalAgentExecutionModels;
  /** Empty: "助理" or "Assistant", by language. */
  assistantName: string;
  /** A BCP 47 tag; empty: the account's language. */
  language: string;
  /**
   * An IANA zone. The web fills an empty one from the browser; still empty:
   * Asia/Shanghai when the language is Chinese, else UTC.
   */
  timezone: string;
  speakingStyle: PersonalAgentSpeakingStyle;
  verbosity: PersonalAgentVerbosity;
  /** Appended as "the person's requests"; at most 2,000 characters. */
  extraInstructions: string;
  /**
   * What the person put this assistant in charge of, in their words; at
   * most 300 characters. The assistants list shows it and every assistant
   * of the person reads each one's.
   */
  responsibility: string;
  policy: PersonalAgentPolicy;
  /** One entry per device the person owns; a missing one: work, no create. */
  devices: PersonalAgentDeviceSettings[];
  /** Where new projects go first; empty: the home device. */
  preferredDeviceId: string;
  /** The assistant's own profile on the home device; empty: its default. */
  assistantProfileId: string;
  /** The assistant's model; empty: the profile's default. */
  assistantModel: string;
  delegateModel: PersonalAgentDelegateModel;
  /** Signing in lands on /assistant. */
  homePage: boolean;
  /**
   * The simple interface (§10): the sidebar shows only the assistant and
   * settings, in every browser the person signs in to.
   */
  simpleInterface: boolean;
  /** The person's Feishu direct chat goes to the assistant. */
  feishuDirectChat: boolean;
  /** The Feishu app of that chat; empty: the person's app in Connectors. */
  feishuAppId: string;
  dailyDigest: boolean;
  workspaceChatReview?: boolean;
  /** "HH:MM", in timezone. */
  dailyDigestTime: string;
  /** "HH:MM": notifications outside these hours wait for the start. */
  activeHoursStart: string;
  activeHoursEnd: string;
  /** Things that need the person's decision are sent at any hour. */
  urgentAnytime: boolean;
  limits: PersonalAgentLimits;
  /** Where the person's notices go (DEV-294). */
  notify: PersonalAgentNotifySettings;
  /** Counts the saves of these settings; a save's own value is ignored (DEV-298). */
  revision: number;
}

/** The default and alternatives a coordinator may choose for this assistant's helpers. */
export type PersonalAgentExecutionModels = Pick<
  ExecutionModelDefault,
  | "providerKind"
  | "providerId"
  | "runtime"
  | "model"
  | "workerGroupId"
  | "effort"
  | "alternatives"
>;

/** What the assistant may do on one of the person's devices. */
export interface PersonalAgentDeviceSettings {
  deviceId: string;
  /** Hand work to projects on it. */
  allowWork: boolean;
  /** Create projects in its managed roots. */
  allowCreate: boolean;
}

/** The limit §9 still sets: the stuck notice, not a cap. Legacy cap fields are ignored. */
export interface PersonalAgentLimits {
  /** A task nobody asked about for this long is reported as possibly stuck. */
  stuckAfterMinutes: number;
}

/** The connector instance that receives the person's notices, and which kinds. */
export interface PersonalAgentNotifySettings {
  sinks: PersonalAgentNotifySink[];
}

export interface PersonalAgentNotifySink {
  connectorInstanceId: string;
  kinds: string[];
}

/** A conversation the person can receive notices in. */
export interface PersonalAgentNotifyChat {
  feedId: string;
  name: string;
}

/** Discovery answer: the chat that was filled in, or why it was not. */
export interface PersonalAgentNotifyChatResult {
  connectorInstanceId: string;
  chat?: PersonalAgentNotifyChat;
  reason?: string;
}

export interface PersonalAgentNotifyTestResult {
  status: "sent" | "failed";
  messageId?: string;
  reason?: string;
}

/** An extension instance the person has, and whether it can carry notices now. */
export interface PersonalAgentNotifyInstance {
  connectorInstanceId: string;
  label: string;
  /** Empty when the instance can carry notices; otherwise why it cannot yet. */
  reason?: string;
  /** The sink the person is best served by: the built-in bot once paired. */
  recommended?: boolean;
  /** Per bot app the cards go out on: whether button presses come back. */
  cardCallbacks?: FeishuCardCallbackHealth[];
}

/**
 * Whether a Feishu app's card callbacks (`card.action.trigger`) reach the
 * server: unknown before any card with buttons went out, not_receiving while
 * button cards get no press back, working once a press came back.
 */
export type FeishuCardCallbackStatus = "unknown" | "not_receiving" | "working";

export interface FeishuCardCallbackHealth {
  /** Feishu's id of the app (cli_…). */
  appId: string;
  appName?: string;
  /** The app's page in the Feishu (or Lark) developer console. */
  consoleUrl: string;
  status: FeishuCardCallbackStatus;
  lastCallbackAt?: string;
  lastButtonCardAt?: string;
  /** When the test notice, whose one button proves presses come back, last went out. */
  lastProbeAt?: string;
}

export interface PersonalAgentNotifyInstancesResult {
  instances: PersonalAgentNotifyInstance[];
}

/** GET /api/personal-agent: the caller's assistant, or how to set one up. */
export interface PersonalAgentOverview {
  /** Absent until the person sets it up. */
  agent?: PersonalAgent;
  homeDeviceOnline: boolean;
  /** Without an agent: the device the setup card offers (most online). */
  suggestedHomeDeviceId?: string;
  /** Open items this assistant may see, for its home card. */
  needsYou?: PersonalAgentNeedsYou;
}

/** The assistant-scoped part of the person's "needs you" list. */
export interface PersonalAgentNeedsYou {
  open: number;
  /** The newest three items. */
  items: PersonalAgentNeedsYouItem[];
}

/**
 * Whether the assistant's home conversation holds an answer newer than the
 * person's last view of it (DEV-278).
 */
export interface AssistantHomeUnread {
  unread: boolean;
  /** The newest answer's time; absent before the first one. */
  lastAnswerAt?: string;
}

/**
 * One row of the card: the item as the needs-you page reads it (the
 * fields its headline is made of), and where it came from.
 */
export interface PersonalAgentNeedsYouItem {
  id: string;
  workspaceId: string;
  sessionId?: string;
  issueId?: string;
  eventId?: string;
  /** A pending item source: question, turn_failed, account, … */
  source: string;
  rule?: string;
  state: string;
  title: string;
  excerpt: string;
  context?: string;
  occurrences: number;
  handler?: string;
  note?: string;
  handedReason?: string;
  failureCategory?: string;
  failureResetAt?: string;
  createdAt: string;
  updatedAt: string;
  from: PersonalAgentNeedsYouFrom;
}

/**
 * Where an item came from, in names and never ids: the assistant's own
 * conversation, a helper it handed work to, a message channel's
 * conversation, a chat, an Issue, a project, or the person's own (an
 * account, a device sign-in, an update; `name` is its connector kind).
 */
export interface PersonalAgentNeedsYouFrom {
  kind:
    | "assistant"
    | "helper"
    | "channel"
    | "chat"
    | "issue"
    | "project"
    | "personal";
  /** The chat, helper, channel, assistant or project. */
  name?: string;
  /** The chat's project, or the channel's conversation. */
  detail?: string;
}

/** POST /api/personal-agent: set the assistant up on this device. */
export interface PersonalAgentSetupInput {
  deviceId: string;
  /** The browser's IANA time zone: the setting's first value. */
  timezone?: string;
}

/**
 * Where a memory came from. "stated": the person said it in the turn the
 * tool ran in; "edited": the person wrote it in the panel; "inferred": the
 * assistant's guess; "external": proposed by content (a web page, a
 * forwarded document, a helper's output). The server decides it.
 */
export type PersonalAgentMemoryOrigin =
  "stated" | "edited" | "inferred" | "external";

/**
 * "pending": external, waiting for the person; "superseded": replaced by a
 * newer item (supersedes points back); "forgotten": its content is erased.
 */
export type PersonalAgentMemoryStatus =
  "active" | "pending" | "transferring" | "superseded" | "forgotten";

/** One fact or preference about the person (table pa_memory). */
export interface PersonalAgentMemoryItem {
  id: string;
  /** At most 300 characters; empty once forgotten. */
  content: string;
  origin: PersonalAgentMemoryOrigin;
  status: PersonalAgentMemoryStatus;
  /** The session and message it came from. */
  sourceSessionId?: string;
  sourceInputId?: string;
  /** The item this one replaced. */
  supersedes?: string;
  createdAt: string;
  updatedAt: string;
  /** When the person last confirmed it, or wrote it. */
  verifiedAt?: string;
  /** The memory layer a recalled fact is in; absent on a legacy record. */
  scope?: MemoryLayerScope;
}

/** remember's op. */
export type PersonalAgentMemoryOp = "add" | "update" | "forget";

/** remember's item, and the panel's add and edit. */
export interface PersonalAgentMemoryInput {
  /** Required to update or forget. */
  id?: string;
  /** Required to add or update. */
  content?: string;
  /** The assistant guessed it: stored as inferred whatever the turn. */
  inferred?: boolean;
}

/**
 * A proposal's kind: a managed action, loosening the rules, one risk write
 * through a connector, or a message channel the assistant creates or widens.
 */
export type PersonalAgentProposalKind =
  PersonalAgentAction | "relax_rules" | "connector_write" | "channel_change";

export type PersonalAgentProposalStatus =
  "pending" | "accepted" | "declined" | "expired" | "applied" | "failed";

/** Where the person answered a proposal. */
export type PersonalAgentProposalChannel =
  "web" | "feishu" | "reply" | "assistant";

/** An action waiting for the person's yes (table pa_proposals). */
export interface PersonalAgentProposal {
  id: string;
  /** The assistant session that proposed it; the result goes back there. */
  sessionId: string;
  kind: PersonalAgentProposalKind;
  /** The project it acts on; absent for creating one and for rules. */
  workspaceId?: string;
  /** The tool's arguments, applied exactly as approved. */
  spec: unknown;
  /** What it does, in the person's words, for the card. */
  summary: string;
  status: PersonalAgentProposalStatus;
  createdAt: string;
  /** 24 hours after createdAt. */
  expiresAt: string;
  decidedAt?: string;
  decidedVia?: PersonalAgentProposalChannel;
  /** Why applying it failed. */
  error?: string;
}

/** A write tool's answer when the policy says ask: a card is shown. */
export interface PersonalAgentNeedsConfirmation {
  status: "needs_confirmation";
  proposalId: string;
  summary: string;
  expiresAt: string;
}

/** update_rules' change: tightening applies, loosening is a proposal. */
export interface PersonalAgentRuleChange {
  action: PersonalAgentAction;
  decision: PersonalAgentDecision;
}

/**
 * "queued": its session waits for its device (or for the project's writing
 * session to finish); "blocked": its session waits on an approval or a
 * question asked while its turn runs; "asking": its turn ended on a question
 * still waiting for an answer.
 */
export type PersonalAgentTaskStatus =
  "queued" | "running" | "blocked" | "asking" | "done" | "failed" | "cancelled";

/** Work the assistant handed off and follows up (table pa_tasks). */
export interface PersonalAgentTask {
  id: string;
  /** The assistant session that follows it up; events go there. */
  conversationSessionId: string;
  /** The session doing it; absent while queued. */
  sessionId?: string;
  /** The item this helper works on (PersonalAgentItem.id); absent when none. */
  itemId?: string;
  workspaceId: string;
  title: string;
  status: PersonalAgentTaskStatus;
  /** A read-only investigation: may run beside the project's writer. */
  readOnly: boolean;
  createdAt: string;
  updatedAt: string;
  lastEventAt?: string;
  endedAt?: string;
  /** Set once it ran past stuckAfterMinutes without anyone asking. */
  stuckSince?: string;
  /**
   * When listed: the name of the offline computer its session is queued
   * for. It starts by itself once that computer is back online.
   */
  waitingFor?: string;
}

/** Why the server wakes the assistant about a task. */
export type PersonalAgentTaskEventKind =
  "finished" | "failed" | "asked" | "silent";

/**
 * One event sent to the conversation following a task; events of one
 * conversation within two minutes arrive as one input.
 */
export interface PersonalAgentTaskEvent {
  taskId: string;
  sessionId: string;
  workspaceId: string;
  kind: PersonalAgentTaskEventKind;
  at: string;
}

/**
 * What the server knows of one project for one person (table
 * workspace_digests): the deterministic part, computed without a model, and
 * the summary a digest session wrote.
 */
export interface WorkspaceDigest {
  workspaceId: string;
  name: string;
  kind: WorkspaceKind;
  /** The one-sentence purpose the assistant or the person gave. */
  purpose: string;
  deviceId: string;
  deviceLabel: string;
  deviceOnline: boolean;
  /** The person's role there. */
  accessRole: WorkspaceAccessRole;
  archived: boolean;
  unavailable: boolean;
  /** The first paragraph of its AGENTS.md or README. */
  intro: string;
  /** The latest five, newest first. */
  recentSessions: WorkspaceDigestSession[];
  openIssues: WorkspaceDigestIssue[];
  skills: string[];
  connectors: string[];
  /** Connectors paired with the account IDs used for permission filtering. */
  connectorRefs?: DigestConnector[];
  gitBranch?: string;
  gitDirty?: boolean;
  lastActivityAt?: string;
  /** The person's own latest chat there: a Foundry chat they started or a native chat on its device. */
  personActiveAt?: string;
  /** When the deterministic part was computed. */
  compiledAt: string;
  /** What it was computed from; a new one makes the summary dirty. */
  sourceRev: string;
  /** The summary predates the deterministic part. */
  dirty: boolean;
  /** The summary: one L0 line, the summary and when to route here. */
  l0: string;
  summary: string;
  routeWhen: string[];
  notWhen: string[];
  summarizedAt?: string;
}

export interface WorkspaceDigestSession {
  id: string;
  title: string;
  status: string;
  updatedAt: string;
}

export interface WorkspaceDigestIssue {
  id: string;
  title: string;
  status: string;
}

/**
 * The JSON a digest session must answer; anything else is discarded and
 * the previous summary kept. l0 at most 100 characters, summary at most 600.
 */
export interface WorkspaceDigestSummary {
  l0: string;
  summary: string;
  routeWhen: string[];
  notWhen: string[];
}

/** One connector login a workspace's sessions may use. */
export interface DigestConnector {
  name: string;
  /** Empty when the login has no account ID. */
  accountId: string;
}

/** What the server knows of one of the person's devices. */
export interface DeviceDigest {
  deviceId: string;
  label: string;
  /** "macOS 15.1", as the worker reports it. */
  system: string;
  online: boolean;
  /** Runtimes signed in on it: "claude", "codex". */
  runtimes: string[];
  /** Its model services (profiles), by name. */
  modelServices: string[];
  /** Resource kinds available on it: screen control, browser, compute. */
  resources: string[];
  /** Logins sessions on the device may use under the assistant's permissions. */
  accounts: DeviceAccount[];
  /** Networks a device-held connector's check reached from this device. */
  reaches?: string[];
  /** Whether the assistant runs on this device, set for the reader. */
  assistantHere?: boolean;
  workspaceCount: number;
  compiledAt: string;
}

/** One login available to sessions on a device. */
export interface DeviceAccount {
  accountId: string;
  /** The connector's display name. */
  label: string;
  /** The connector's program, such as "olk". */
  command?: string;
  /** The account label or tenant as the person sees it. */
  identity?: string;
  /** The instance or app the account belongs to. */
  appName?: string;
  /** Where the login is held: "device" or "server". */
  holding: string;
  /** A server-held login reaches its service through this device's network. */
  throughDevice?: boolean;
  status: string;
}

/** The kind of message, as step 1 of the prompt sorts it. */
export type PersonalAgentRequestClass =
  "stop" | "reply" | "question" | "remember" | "task" | "small_talk";

/** Where a request went: a project, a new one, the assistant, a question. */
export type PersonalAgentRouteTarget = "workspace" | "new" | "self" | "ask";

export type PersonalAgentRouteConfidence =
  "sure" | "fairly_sure" | "unsure" | "none";

/** One routing choice (table pa_routing_decisions), for evals and notes. */
export interface PersonalAgentRoutingDecision {
  id: string;
  sessionId: string;
  inputId?: string;
  /** The person's request, cut to 500 characters. */
  request: string;
  requestClass: PersonalAgentRequestClass;
  target: PersonalAgentRouteTarget;
  /** The project, for target workspace (and new, once created). */
  workspaceId?: string;
  confidence: PersonalAgentRouteConfidence;
  /** The projects the assistant considered, in its order. */
  candidates: string[];
  /** The person redirected it. */
  corrected: boolean;
  correctedWorkspaceId?: string;
  createdAt: string;
}

/** What became of one write tool call. */
export type PersonalAgentActionOutcome =
  "applied" | "proposed" | "refused" | "failed";

/** Why a call was refused. */
export type PersonalAgentRefusal =
  "not_allowed" | "not_owner" | "limit" | "stopped" | "invalid" | "no_place";

/**
 * One write tool call, refused ones included, or one approved proposal
 * applied (table pa_actions, kept 90 days; the panel's activity).
 */
export interface PersonalAgentActionRecord {
  id: string;
  sessionId: string;
  /** The tool, or the proposal kind when applying an approved proposal. */
  tool: string;
  /** Its arguments, shortened for people. */
  argsSummary: string;
  workspaceId?: string;
  /** The policy's decision; absent when refused before the policy. */
  decision?: PersonalAgentDecision;
  outcome: PersonalAgentActionOutcome;
  refusal?: PersonalAgentRefusal;
  proposalId?: string;
  /** Set when an approved proposal was applied: where it was approved. */
  confirmedVia?: PersonalAgentProposalChannel;
  error?: string;
  createdAt: string;
}

export interface WorkspaceComposerSkill {
  id: string;
  name: string;
  description?: string;
  draft?: boolean;
  package?: string;
}

export interface AssistantComposerProject {
  id: string;
  name: string;
  deviceLabel?: string;
  offline: boolean;
  skills: WorkspaceComposerSkill[] | null;
}

export interface AssistantComposerSkills {
  workspaceId: string;
  runtime?: NativeRuntimeId;
  native: WorkspaceComposerSkill[];
  projects: AssistantComposerProject[];
}
