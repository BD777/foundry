import type { NativeArchiveItem, NativeArchiveTarget } from "./chat.js";
import type {
  SessionInputAnnotation,
  WorkspaceNativeSessionsMoved,
} from "./contract.gen.js";
// Canonical daemon WebSocket message vocabulary. Every envelope `type` that
// crosses the server <-> daemon socket is named here exactly once, so the
// TypeScript worker never spells a wire literal by hand.
//
// The Go side keeps its own `ws*Type` constants in
// apps/server/internal/httpapi/daemon_wire.go. `scripts/audit-contract.mjs`
// mechanically compares the two sets; it checks the vocabulary, not payload
// shapes or direction.
//
// The payload interfaces below are the requests the server sends a worker.
// The same audit compares each one's JSON field names with its Go struct:
// `ws<Name>` in apps/server/internal/httpapi, unless its name map says
// otherwise. Keep them flat (no inline object types, no `extends`) so the
// audit can read them.

import type { ChatAttachment, TranscriptMessage } from "./chat.js";
import type { AgentRuntimeSettings, DeviceRepairAction } from "./device.js";
import type { ExternalAccountMaterial } from "./external-accounts.js";
import type { DeviceConnectorUse } from "./connectors.js";
import type { ClarificationTurn, Issue } from "./issue.js";
import type {
  AgentConfigScope,
  AgentConnectionType,
  AgentProfileProjection,
  ProfileDefinition,
} from "./profiles.js";
import type {
  SessionSkillRef,
  SessionToolPin,
  SkillBundleCheckStep,
  SkillBundleTool,
} from "./skills.js";
import type { AgentSession } from "./session.js";

export const daemonMessageTypes = {
  dispatchTiming: "dispatch_timing",
  serviceTunnelOpen: "service_tunnel_open",
  listServiceListeners: "list_service_listeners",
  serviceListenersListed: "service_listeners_listed",
  ack: "ack",
  agentModelsListed: "agent_models_listed",
  agentProfileUpserted: "agent_profile_upserted",
  attachmentChunkRead: "attachment_chunk_read",
  attachmentRead: "attachment_read",
  attachmentWrite: "attachment_write",
  attachmentWritten: "attachment_written",
  agentRuntimeSettingsUpserted: "agent_runtime_settings_upserted",
  cancelSession: "cancel_session",
  directoriesListed: "directories_listed",
  inspectWorkspace: "inspect_workspace",
  inspectNativeAccount: "inspect_native_account",
  nativeAccountInspected: "native_account_inspected",
  installNativeCli: "install_native_cli",
  nativeCliInstalled: "native_cli_installed",
  nativeSignIn: "native_sign_in",
  nativeSignInReply: "native_sign_in_reply",
  workspaceInspected: "workspace_inspected",
  error: "error",
  fileRead: "file_read",
  /** Device answers: a file outside the workspaces (device-files.ts). */
  deviceFileRead: "device_file_read",
  contextPatch: "context_patch",
  contextPatched: "context_patched",
  knowledgeCommand: "knowledge_command",
  knowledgeResult: "knowledge_result",
  forgetWorkspace: "forget_workspace",
  /** Server asks: folders near a missing workspace's that look like it. */
  findMovedWorkspace: "find_moved_workspace",
  movedWorkspaceFound: "moved_workspace_found",
  heartbeat: "heartbeat",
  hello: "hello",
  issueEnvironment: "issue_environment",
  issueEnvironmentResult: "issue_environment_result",
  issueEnvironmentChanged: "issue_environment_changed",
  evidenceRequest: "evidence_request",
  evidenceResult: "evidence_result",
  listAgentModels: "list_agent_models",
  listDirectories: "list_directories",
  listSubagents: "list_subagents",
  listWorkspaceTree: "list_workspace_tree",
  readFile: "read_file",
  /** Server asks: write one text file in a workspace (write_file, answered file_written). */
  writeFile: "write_file",
  fileWritten: "file_written",
  manageFile: "manage_file",
  fileManaged: "file_managed",
  /** Server asks, for the device's owner: a file outside the workspaces. */
  readDeviceFile: "read_device_file",
  /** Server asks: the key one provider's own configuration names. */
  readProviderKey: "read_provider_key",
  /** Server asks: run the explicit check of one external connection (uses quota). */
  checkExternalConnection: "check_external_connection",
  externalConnectionChecked: "external_connection_checked",
  /**
   * Server asks: check a server profile with one short conversation through
   * the agent's SDK (uses quota), sent only to a worker that declared
   * profile_check (CheckAgentProfilePayload, answered agent_profile_checked).
   */
  checkAgentProfile: "check_agent_profile",
  agentProfileChecked: "agent_profile_checked",
  /** Server asks: remove one external connection from the device. */
  removeExternalConnection: "remove_external_connection",
  externalConnectionRemoved: "external_connection_removed",
  /** Server asks: an external connection's setup on the device, live. */
  readExternalConnectionSetup: "read_external_connection_setup",
  externalConnectionSetupRead: "external_connection_setup_read",
  /** Server asks: run a connection's registered setup command (remote commands on). */
  startExternalConnectionSetup: "start_external_connection_setup",
  externalConnectionSetupStarted: "external_connection_setup_started",
  cancelExternalConnectionSetup: "cancel_external_connection_setup",
  externalConnectionSetupCancelled: "external_connection_setup_cancelled",
  providerKeyRead: "provider_key_read",
  readSkillFile: "read_skill_file",
  skillFileRead: "skill_file_read",
  checkoutWorkspaceSkill: "checkout_workspace_skill",
  workspaceSkillCheckedOut: "workspace_skill_checked_out",
  refreshWorkspaceSkills: "refresh_workspace_skills",
  workspaceSkillsRefreshed: "workspace_skills_refreshed",
  readSkillContent: "read_skill_content",
  readSubagentTranscript: "read_subagent_transcript",
  /** Server asks: the part of a native chat's log before a byte offset. */
  readNativeHistory: "read_native_history",
  nativeArchive: "native_archive",
  nativeArchiveResult: "native_archive_result",
  /** Server asks: delete everything a deleted private session left on this device. */
  sessionPurge: "session_purge",
  sessionPurgeResult: "session_purge_result",
  readSessionUsage: "read_session_usage",
  readSessionFile: "read_session_file",
  sessionFileRead: "session_file_read",
  readSessionFileDiff: "read_session_file_diff",
  sessionFileDiffRead: "session_file_diff_read",
  readBackgroundTaskOutput: "read_background_task_output",
  backgroundTaskOutputRead: "background_task_output_read",
  backgroundTaskOutputChanged: "background_task_output_changed",
  stopBackgroundTask: "stop_background_task",
  backgroundTaskStopped: "background_task_stopped",
  /**
   * The person pauses, resumes or clears a Codex session's goal
   * (SessionGoalControlPayload), answered with session_goal_controlled
   * (SessionGoalControlledPayload).
   */
  controlSessionGoal: "control_session_goal",
  sessionGoalControlled: "session_goal_controlled",
  readyForIssue: "ready_for_issue",
  refreshResources: "refresh_resources",
  resourcesRefreshed: "resources_refreshed",
  windowsWindowAccess: "windows_window_access",
  windowsWindowAccessResult: "windows_window_access_result",
  /**
   * Worker news, unasked: its whole resource inventory (ResourcesReport).
   */
  resourcesReport: "resources_report",
  /**
   * One operation on a resource a session holds a lease on
   * (ResourceOperateRequest), answered with resource_operated
   * (ResourceOperateResult).
   */
  resourceOperate: "resource_operate",
  resourceOperated: "resource_operated",
  /**
   * Fences a resource at a generation (ResourceResetRequest): operations of
   * older leases are refused, their provider sessions reset and closed.
   * Answered with resource_reset_done (ResourceResetResult).
   */
  resourceReset: "resource_reset",
  resourceResetDone: "resource_reset_done",
  /**
   * Installs a resource backend the person chose to install on this device
   * (ResourceBackendInstallRequest), answered with
   * resource_backend_installed (ResourceBackendInstallResult).
   */
  installResourceBackend: "install_resource_backend",
  resourceBackendInstalled: "resource_backend_installed",
  /**
   * The device owner's resource settings for this device
   * (ResourceSourceSettings): sent when they change and after hello, only
   * to a worker that declared resources_compute_v1, which keeps them and
   * enforces them itself. Answered with resource_settings_applied (the
   * settings the worker now enforces).
   */
  resourceSettings: "resource_settings",
  resourceSettingsApplied: "resource_settings_applied",
  recoverSession: "recover_session",
  registered: "registered",
  /**
   * The server's answer to a registration (hello or workspace_ready) that
   * left out sections it does not have (RegistrationNeededPayload): the
   * registration was not taken; send it again in full.
   */
  registrationNeeded: "registration_needed",
  /** A piece of a large envelope a worker sends in pieces (reply_chunk). */
  replyChunk: "reply_chunk",
  runSession: "run_session",
  scanSkills: "scan_skills",
  prepareSkills: "prepare_skills",
  sessionCanceled: "session_canceled",
  sessionBlocked: "session_blocked",
  sessionResumed: "session_resumed",
  sessionCompleted: "session_completed",
  sessionEvent: "session_event",
  sessionNativeSessionId: "session_native_session_id",
  sessionStarted: "session_started",
  /**
   * Worker news (SessionTurnPayload): a session's agent started or ended a
   * model turn of its own, one the session's status does not show (a
   * timer's, or its follow-up after background work).
   */
  sessionTurn: "session_turn",
  sessionSteered: "session_steered",
  sessionUsageRead: "session_usage_read",
  skillContentRead: "skill_content_read",
  setupWorkspace: "setup_workspace",
  /** Server asks: serve this workspace (same id) from another folder. */
  relinkWorkspace: "relink_workspace",
  workspaceRelinked: "workspace_relinked",
  /**
   * Moving a workspace to another device (DEV-146,
   * docs/devlog/DEV-146-workspace-migration.md). Each request has its
   * reply; workspace_migration_progress is worker news, unasked.
   */
  workspaceMigrationScan: "workspace_migration_scan",
  workspaceMigrationScanned: "workspace_migration_scanned",
  workspaceMigrationCheck: "workspace_migration_check",
  workspaceMigrationChecked: "workspace_migration_checked",
  workspaceMigrationTransfer: "workspace_migration_transfer",
  workspaceMigrationTransferStarted: "workspace_migration_transfer_started",
  workspaceMigrationProgress: "workspace_migration_progress",
  workspaceMigrationVerify: "workspace_migration_verify",
  workspaceMigrationVerified: "workspace_migration_verified",
  workspaceMigrationRescan: "workspace_migration_rescan",
  workspaceMigrationRescanned: "workspace_migration_rescanned",
  workspaceMigrationActivate: "workspace_migration_activate",
  workspaceMigrationActivated: "workspace_migration_activated",
  workspaceMigrationRetire: "workspace_migration_retire",
  workspaceMigrationRetired: "workspace_migration_retired",
  workspaceMigrationAbort: "workspace_migration_abort",
  workspaceMigrationAborted: "workspace_migration_aborted",
  workspaceMigrationPurge: "workspace_migration_purge",
  workspaceMigrationPurged: "workspace_migration_purged",
  steerSession: "steer_session",
  subagentTranscriptRead: "subagent_transcript_read",
  nativeHistoryRead: "native_history_read",
  subagentsListed: "subagents_listed",
  skillsScanned: "skills_scanned",
  upsertAgentProfile: "upsert_agent_profile",
  upsertAgentRuntimeSettings: "upsert_agent_runtime_settings",
  updateWorker: "update_worker",
  workerUpdateStarted: "worker_update_started",
  readWorkerUpdateStatus: "read_worker_update_status",
  workerUpdateStatus: "worker_update_status",
  /** Worker news (DeviceRunner): its session runner, whenever it changes. */
  executionRunner: "execution_runner",
  /** Server asks: the runner and the turns it runs (DeviceRunnerDetail). */
  readExecutionRunner: "read_execution_runner",
  executionRunnerRead: "execution_runner_read",
  /** Server asks for its owner: stop the listed turns and switch the runner now. */
  switchExecutionRunner: "switch_execution_runner",
  executionRunnerSwitched: "execution_runner_switched",
  /**
   * Server asks for its owner: save or clear the Worker's proxy setting
   * (worker-proxy.json); the Worker reconnects on the new route (DEV-217).
   */
  setWorkerProxy: "set_worker_proxy",
  workerProxySet: "worker_proxy_set",
  /**
   * Server asks for its owner: save or clear a per-provider outbound proxy
   * on the device (provider-proxies.json), independent of worker-proxy.json.
   */
  setProviderProxy: "set_provider_proxy",
  providerProxySet: "provider_proxy_set",
  installTool: "install_tool",
  toolInstalled: "tool_installed",
  /** Server asks: check a tool version on the device (a bundle rollout). */
  checkTool: "check_tool",
  toolChecked: "tool_checked",
  /** Server asks: one action on a device-held connector (connectors.ts). */
  connectorRequest: "connector_request",
  connectorReply: "connector_reply",
  connectorProgress: "connector_progress",
  /** Server asks for its owner: install, update or remove an extension. */
  extensionRequest: "extension_request",
  extensionReply: "extension_reply",
  readRepositoryRefs: "read_repository_refs",
  repositoryRefsRead: "repository_refs_read",
  fetchSkillRepository: "fetch_skill_repository",
  skillRepositoryFetched: "skill_repository_fetched",
  fetchRepositoryToolArchive: "fetch_repository_tool_archive",
  repositoryToolArchiveFetched: "repository_tool_archive_fetched",
  runDiagnostics: "run_diagnostics",
  diagnosticsReady: "diagnostics_ready",
  runRepair: "run_repair",
  repairDone: "repair_done",
  workspaceForgotten: "workspace_forgotten",
  /**
   * Worker news, unasked: which of its workspaces it serves and which it
   * still has but whose folder is gone (WorkspaceFoldersPayload).
   */
  workspaceFolders: "workspace_folders",
  workspaceReady: "workspace_ready",
  workspaceTreeListed: "workspace_tree_listed",
  /** Server asks: build, poll or cancel a zip of a workspace folder (answered workspace_archived). */
  workspaceArchive: "workspace_archive",
  workspaceArchived: "workspace_archived",
} as const;

export type DaemonMessageType =
  (typeof daemonMessageTypes)[keyof typeof daemonMessageTypes];

const knownDaemonMessageTypes: ReadonlySet<string> = new Set(
  Object.values(daemonMessageTypes),
);

export function isDaemonMessageType(value: string): value is DaemonMessageType {
  return knownDaemonMessageTypes.has(value);
}

/** workspace_folders, and the same two lists in hello. */
export interface WorkspaceFoldersPayload {
  /** Workspaces the worker serves, their folders present. */
  servedWorkspaceIds: string[];
  /** Workspaces the worker still has whose folder no longer exists. */
  missingWorkspaceIds: string[];
}

/**
 * registration_needed: the sections, by name, the server does not have. The
 * server keeps the sections of a device's registrations it was sent, by
 * digest, while it runs: a registration may leave out a section the server
 * has (omittedSections) and name each section's digest (sections).
 */
export interface RegistrationNeededPayload {
  sections: string[];
}

/** session_turn: whether the session's agent runs a turn of its own. */
export interface SessionTurnPayload {
  sessionId: string;
  running: boolean;
}

/** A chat's native session, as relink_workspace names it. */
export interface NativeSessionRef {
  provider: "claude" | "codex";
  id: string;
}

/** relink_workspace: serve workspaceId from path, keeping its identity. */
export interface RelinkWorkspacePayload {
  workspaceId: string;
  /** The existing folder to serve it from (absolute, on the device). */
  path: string;
  /** The folder it had (its last known path); may no longer exist. */
  previousPath: string;
  /** Its chats' native sessions, to make them resumable in path. */
  nativeSessions: NativeSessionRef[];
  /**
   * The device moves the folder itself first (DEV-251): it must be the
   * workspace's registered folder, and `path` must not exist yet.
   */
  moveFrom?: string;
}

/** find_moved_workspace: look for the moved folder near previousPath. */
export interface FindMovedWorkspacePayload {
  workspaceId: string;
  previousPath: string;
}

/**
 * Workspace migration (DEV-146). The server drives; the source and target
 * workers talk over a relayed byte stream (GET
 * /api/daemon/migration-streams/{streamId}) with the framing in
 * packages/worker/src/daemon/workspace-migration/. Every reply may carry error:
 * the device's refusal, shown to the person as it is.
 */
export interface WorkspaceMigrationScanPayload {
  migrationId: string;
  workspaceId: string;
  /** The workspace folder on the source device. */
  path: string;
  /** Its chats' native sessions: their transcripts travel with it. */
  nativeSessions: NativeSessionRef[];
}
export interface WorkspaceMigrationWarning {
  kind:
    | "external_symlink"
    | "case_conflict"
    | "long_path"
    | "unreadable"
    | "special_file";
  path: string;
  detail?: string;
}
export interface WorkspaceMigrationScannedPayload {
  files: number;
  bytes: number;
  /** Manifest digest of this scan (sha256 over its sorted entries). */
  manifestDigest: string;
  warnings: WorkspaceMigrationWarning[];
  error?: string;
}
export interface WorkspaceMigrationCheckPayload {
  migrationId: string;
  /** The folder to create on the target device (absolute). */
  path: string;
  /** Bytes the scan reported. */
  bytes: number;
}
export interface WorkspaceMigrationCheckedPayload {
  ok: boolean;
  /** Why the path cannot take it (exists and not empty, not writable…). */
  reason?: string;
  freeBytes: number;
  /** The path as the device resolved it (~ expanded, normalized). */
  path: string;
  error?: string;
}
export interface WorkspaceMigrationTransferPayload {
  migrationId: string;
  role: "source" | "target";
  /** Dial GET /api/daemon/migration-streams/<streamId> with this id. */
  streamId: string;
  workspaceId: string;
  /** Source: the workspace folder. Target: the folder to create. */
  path: string;
  nativeSessions: NativeSessionRef[];
}
/** workspace_migration_transfer_started: the worker took the transfer. */
export interface WorkspaceMigrationTransferStartedPayload {
  error?: string;
}
/** Worker news while a transfer runs, and once when it ends. */
export interface WorkspaceMigrationProgressPayload {
  migrationId: string;
  role: "source" | "target";
  phase: "manifest" | "transferring" | "received" | "sent" | "failed";
  files: number;
  bytes: number;
  totalFiles: number;
  totalBytes: number;
  /** Target, phase received: the manifest digest the staging holds. */
  manifestDigest?: string;
  error?: string;
}
export interface WorkspaceMigrationVerifyPayload {
  migrationId: string;
  path: string;
}
export interface WorkspaceMigrationVerifiedPayload {
  ok: boolean;
  manifestDigest: string;
  /** Up to 50 entries that are missing or differ. */
  mismatches: string[];
  error?: string;
}
export interface WorkspaceMigrationRescanPayload {
  migrationId: string;
  workspaceId: string;
  path: string;
  nativeSessions: NativeSessionRef[];
}
export interface WorkspaceMigrationRescannedPayload {
  manifestDigest: string;
  /** False when nothing changed since the manifest the transfer sent. */
  changed: boolean;
  /** Up to 50 changed paths. */
  changes: string[];
  error?: string;
}
export interface WorkspaceMigrationActivatePayload {
  migrationId: string;
  workspaceId: string;
  name: string;
  path: string;
  /** The folder on the source device. */
  previousPath: string;
  nativeSessions: NativeSessionRef[];
}
export interface WorkspaceMigrationActivatedPayload {
  /** Same shape as workspace_relinked's registration. */
  registration?: unknown;
  nativeSessions?: WorkspaceNativeSessionsMoved;
  /** The execution root on the target (Issue environments live under it). */
  executionRoot?: string;
  /** The execution root it had on the source. */
  previousExecutionRoot?: string;
  error?: string;
}
export interface WorkspaceMigrationRetirePayload {
  migrationId: string;
  workspaceId: string;
  targetDeviceId: string;
}
export interface WorkspaceMigrationRetiredPayload {
  error?: string;
}
export interface WorkspaceMigrationAbortPayload {
  migrationId: string;
  path: string;
}
export interface WorkspaceMigrationAbortedPayload {
  error?: string;
}
export interface WorkspaceMigrationPurgePayload {
  migrationId: string;
  workspaceId: string;
  /** False: list what would be removed and refused, remove nothing. */
  confirm: boolean;
  /** Remove even the paths that changed after the migration. */
  includeChanged?: boolean;
}
export interface WorkspaceMigrationPurgedPayload {
  /** Paths removed (confirm) or that would be (preview). */
  removed: string[];
  /** Paths kept because they changed after the migration. */
  changed: string[];
  bytes: number;
  done: boolean;
  error?: string;
}

/** Raw file downloads use bounded chunks, distinct from truncated text previews. */
export interface FileDownloadRequest {
  offset: number;
  /** The first chunk's identity: refuse a changed file on subsequent reads. */
  revision?: string;
}
export interface FileDownloadChunk {
  offset: number;
  size: number;
  revision: string;
  dataBase64: string;
}

/**
 * write_file: replace one UTF-8 text file inside a workspace, atomically
 * (temporary file + rename), creating parent folders. `path` is relative to
 * the workspace, "/"-separated, never absolute, never "..", never inside
 * `.git`, and must not resolve through a symlink outside the workspace.
 * With `expectedSha256` the file's current content must hash to it ("" means
 * the file must not exist yet), else the write is refused with code
 * `conflict`. At most 512 KiB. Answered with file_written.
 */
export interface WriteFilePayload {
  workspaceId: string;
  path: string;
  content: string;
  expectedSha256?: string;
}

/** file_written: the file as written, or an error (code conflict, invalid_path, too_large). */
export interface FileWrittenPayload {
  workspaceId: string;
  path: string;
  /** SHA-256 (hex) of the content now in the file. */
  sha256: string;
  bytes: number;
  error?: string;
  code?: string;
}

/**
 * manage_file: rename or delete one file inside a workspace, with the same
 * path rules as write_file (never a folder, a link or `.git`). Rename
 * refuses an existing `toPath` and creates its parent folders. With
 * `expectedSha256` the file's current content must hash to it, else code
 * `conflict`. Answered with file_managed. Workers declare
 * `workspace_file_manage`.
 */
export interface ManageFilePayload {
  workspaceId: string;
  op: "rename" | "delete";
  path: string;
  toPath?: string;
  expectedSha256?: string;
}

/** file_managed: what was done, or an error (code conflict, invalid_path, exists, missing). */
export interface FileManagedPayload {
  workspaceId: string;
  op: "rename" | "delete";
  path: string;
  toPath?: string;
  error?: string;
  code?: string;
}

/** read_file */
export interface ReadFilePayload {
  download?: FileDownloadRequest;
  /**
   * With `download`: read chunks of this finished workspace archive instead
   * of the file at `path` (which then only names it).
   */
  archiveId?: string;
  path: string;
  workspaceId: string;
}

/**
 * read_device_file: a file of the device outside its workspaces, asked by
 * the server only for the device's owner. `stat` answers what it is; `read`
 * adds the start of a text file unless it looks like a secret; `reveal`
 * adds it even then. A download is refused for a secret.
 */
export interface ReadDeviceFilePayload {
  /** Absolute, or `~/…` for the home folder of the worker's account. */
  path: string;
  mode: "stat" | "read" | "reveal";
  download?: FileDownloadRequest;
}

/** device_file_read */
export interface DeviceFileRead {
  path: string;
  /**
   * `denied`: a credential store or other place Foundry never opens;
   * `not_file`: a folder, device or pipe.
   */
  kind: "file" | "missing" | "denied" | "not_file";
  realPath?: string;
  bytes?: number;
  mtimeMs?: number;
  /** Named or shaped like a secret: shown masked until revealed. */
  sensitive?: boolean;
  /** Not text: only a download shows it. */
  binary?: boolean;
  /** The start of the file, for `read` (not for a secret) and `reveal`. */
  content?: string;
  truncated?: boolean;
  downloadChunk?: FileDownloadChunk;
  /** Why a download chunk was refused (`sensitive`, `too_large`, …). */
  code?: string;
  error?: string;
}

/** read_subagent_transcript */
export interface ReadSubagentTranscriptPayload {
  sessionId: string;
  taskId: string;
  workspaceId: string;
}

/** read_native_history */
export interface ReadNativeHistoryPayload {
  workspaceId: string;
  provider: "claude" | "codex";
  nativeSessionId: string;
  /** Byte offset in the native log: the page ends where this starts. */
  before: number;
}

/** native_history_read: the page, and where it starts (0 at the log's start). */
export interface NativeHistoryReadPayload {
  transcript: TranscriptMessage[];
  before: number;
  error?: string;
}

/** read_session_file */
export interface ReadSessionFilePayload {
  download?: FileDownloadRequest;
  workspaceId: string;
  sessionId: string;
  path: string;
}

/** read_session_file_diff */
export interface ReadSessionFileDiffPayload {
  workspaceId: string;
  sessionId: string;
  path: string;
  inputId?: string;
}

/**
 * read_background_task_output and stop_background_task. The request names a
 * task, never a path. A read that follows a running task's log continues
 * from `after`; stop reads only sessionId and taskId.
 */
export interface BackgroundTaskRequestPayload {
  workspaceId: string;
  sessionId: string;
  taskId: string;
  after?: number;
  follow?: boolean;
}

/** control_session_goal: Codex's native thread/goal/set or thread/goal/clear. */
export interface SessionGoalControlPayload {
  workspaceId: string;
  sessionId: string;
  action: "pause" | "resume" | "clear";
}

/** session_goal_controlled */
export interface SessionGoalControlledPayload {
  sessionId: string;
  error?: string;
}

/** list_subagents */
export interface ListSubagentsPayload {
  sessionId: string;
  workspaceId: string;
  /**
   * "digest": the list as a chat shows it (AgentSubagentDigest), which the
   * reply names; else the whole list, prompts and answers.
   */
  view?: string;
}

/** The view of a subagent list a chat reads (see ListSubagentsPayload). */
export const subagentDigestView = "digest";

/** list_directories */
export interface ListDirectoriesPayload {
  path: string;
}

/**
 * workspace_archive: a zip of a workspace folder, built on the device into a
 * temporary file. `start` builds `path` (workspace-relative; empty for the
 * workspace itself), `status` and `cancel` name the `archiveId` it returned.
 * Once `ready`, the zip is read with read_file `archiveId` + `download`.
 */
export interface WorkspaceArchivePayload {
  workspaceId: string;
  op: "start" | "status" | "cancel";
  path?: string;
  archiveId?: string;
}

export type WorkspaceArchiveState =
  "running" | "ready" | "failed" | "cancelled";

export type WorkspaceArchiveCode =
  | "too_large"
  | "too_many_files"
  | "not_found"
  | "cancelled"
  | "busy"
  | "no_space"
  | "error";

/**
 * workspace_archived. A refused request (not a folder, outside the workspace,
 * busy, unknown id) carries only `workspaceId`, `error` and `code`; a job
 * that ran and failed or was cancelled has a `state` and its counters.
 */
export interface WorkspaceArchiveReply {
  workspaceId: string;
  archiveId?: string;
  state?: WorkspaceArchiveState;
  /** The download's file name: the folder's name plus `.zip`. */
  name?: string;
  /** Entries added so far. */
  files?: number;
  /** Source bytes read so far. */
  bytes?: number;
  /** The zip's size, once `ready`. */
  archiveBytes?: number;
  /** What the scan before the zip found (files, source bytes), once done. */
  totalFiles?: number;
  totalBytes?: number;
  /** Files left out because they could not be read. */
  skipped?: number;
  code?: WorkspaceArchiveCode;
  error?: string;
}

/** list_workspace_tree */
export interface ListWorkspaceTreePayload {
  path?: string;
  workspaceId: string;
}

/** attachment_write: one chunk of an upload, or its abort. */
export interface AttachmentWritePayload {
  workspaceId: string;
  relativePath: string;
  offset: number;
  dataBase64?: string;
  final?: boolean;
  abort?: boolean;
}

/** attachment_read: one chunk of an attachment image or workspace file. */
export interface AttachmentReadPayload {
  workspaceId: string;
  path: string;
  offset: number;
  maxBytes: number;
  /** "workspace": any file of the workspace, not only an image attachment. */
  scope?: "workspace" | "session_temp";
  /** With "session_temp": the session whose own temp folder holds the file. */
  sessionId?: string;
  /** Image derivative; omitted reads original bytes. */
  variant?: "preview" | "placeholder";
  /** Smaller blocks keep original-image progress responsive. */
  chunkBytes?: number;
}

/** setup_workspace */
export interface SetupWorkspacePayload {
  path: string;
  /**
   * Make the folder first (Personal Agent, docs/personal-agent.md §4). The
   * worker refuses a path that, resolved, is outside its managed roots or
   * already exists.
   */
  create?: SetupWorkspaceCreate;
}

/** setup_workspace's create: an empty folder or a clone. */
export interface SetupWorkspaceCreate {
  kind: "empty" | "clone";
  /** The repository to clone; required for "clone". */
  url?: string;
  /** Run `git init` in the new empty folder; a clone is already one. */
  gitInit: boolean;
  /**
   * Files to write into the new empty folder (the Personal Agent's
   * AGENTS.md): never for a clone, never over an existing file.
   */
  files?: SetupWorkspaceFile[];
}

/** One file setup_workspace's create writes into the new folder. */
export interface SetupWorkspaceFile {
  /** Relative to the folder, "/"-separated; never absolute, never "..". */
  path: string;
  /** UTF-8 text. */
  content: string;
  /**
   * The assistant's AGENTS.md (DEV-223): `content` is only Foundry's managed
   * block, from its start marker to its end marker. The worker replaces the
   * block in the file and keeps the rest, the person's instructions; a
   * missing file, or one Foundry wrote whole before, becomes the block and
   * `seed`. Sent only to workers that declare `assistant_instructions_block`.
   */
  managedBlock?: boolean;
  /** The default instructions written below the block when there are none. */
  seed?: string;
}

/** forget_workspace */
export interface ForgetWorkspacePayload {
  path: string;
  workspaceId: string;
}

/** The profile upsert_agent_profile and list_agent_models carry. */
export interface DaemonAgentProfileInput {
  /**
   * Write-only: supplied for a catalog read so the endpoint can be asked with
   * the same key a run would use. Never persisted by this payload.
   */
  apiKey?: string;
  baseUrl?: string;
  antigravityEffort?: string;
  antigravityPermissionMode?: string;
  claudeEffort?: AgentProfileProjection["claudeEffort"];
  claudePermissionMode?: AgentProfileProjection["claudePermissionMode"];
  codexApprovalPolicy?: AgentProfileProjection["codexApprovalPolicy"];
  codexReasoningEffort?: AgentProfileProjection["codexReasoningEffort"];
  codexSandboxMode?: AgentProfileProjection["codexSandboxMode"];
  contextWindows?: Record<string, number>;
  codexSpeed?: AgentProfileProjection["codexSpeed"];
  configScope?: AgentConfigScope;
  connectionType?: AgentConnectionType;
  deviceId?: string;
  id?: string;
  label: string;
  model?: string;
  promptPrefix?: string;
  runtime: string;
  workspaceId?: string;
}

/** upsert_agent_profile */
export interface UpsertAgentProfilePayload {
  profile: DaemonAgentProfileInput;
}

/** list_agent_models */
export interface ListAgentModelsPayload {
  profile: DaemonAgentProfileInput;
}

/**
 * check_agent_profile: a server profile with its server-held key, as
 * run_session carries them; the worker keeps neither.
 */
export interface CheckAgentProfilePayload {
  profile: ProfileDefinition;
  credential?: string;
}

/** upsert_agent_runtime_settings */
export interface UpsertAgentRuntimeSettingsPayload {
  settings: AgentRuntimeSettings;
}

/**
 * read_provider_key: the key one API provider's own configuration names
 * (its `keySource`), for promoting it to a server profile. The server names
 * the provider, never a variable; a provider that names no key yields none.
 */
export interface ReadProviderKeyPayload {
  profileId?: string;
}

/**
 * check_external_connection / remove_external_connection, sent only to a
 * worker that declared external_connection_manage_v1.
 */
export interface ExternalConnectionRequestPayload {
  profileId: string;
}

/** Best-effort execution-host observations, separate from transcript events. */
export interface DispatchTimingPoint {
  phase:
    | "worker.accepted"
    | "worker.scheduled"
    | "worker.connectors"
    | "worker.role"
    | "worker.profile"
    | "worker.skills"
    | "worker.draft_scan"
    | "native.start"
    | "native.init"
    | "native.mcp_wait"
    | "native.mcp_bridge_start"
    | "native.mcp_token"
    | "native.mcp_initialize"
    | "native.mcp_catalog"
    | "native.prompt_submit"
    | "native.first_text"
    | "native.first_reasoning"
    | "native.first_output"
    | "model.stream_start"
    | "model.first_visible"
    | "model.stream_end"
    | "model.planner_record"
    | "model.estimated_start"
    | "model.estimated_end"
    | "model.usage"
    | "native.tool_start"
    | "native.tool_end";
  at: string;
  durationMs?: number;
  bytes?: number;
  /** Reserved for Server-owned reasons. Worker values are discarded. */
  reason?: string;
  requestId?: string;
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
    firstDeltaMs?: number;
    estimated?: boolean;
  };
}

export interface DispatchTimingPayload {
  sessionId: string;
  inputId: string;
  dispatchId: string;
  sentAt: string;
  workerVersion?: string;
  nativeVersion?: string;
  points: DispatchTimingPoint[];
}

/** run_session */
export interface RunSessionPayload {
  dispatchTiming?: boolean;
  session: AgentSession;
  /** Durable assistant item binding, set only on a read-only item run. */
  assistantConversation?: "item";
  /** Server-held credential for the session's profile; memory-only. */
  credential?: string;
  /** One-time bearer token for the spawned agent's MCP/CLI surface. */
  sessionToken?: string;
  /**
   * Server-owned profile definition for this run. When present it is
   * authoritative and the local profiles file is not consulted, so a profile
   * that exists only in the control plane keeps its endpoint and knobs.
   */
  profile?: ProfileDefinition;
  /** The Issue an issue_execution session implements, with its contract. */
  issue?: Issue;
  /** Server decision: readable only for Issues the device owner started. */
  userFiles?: "readable" | "hidden";
  /** The draft and conversation an issue_clarification input is about. */
  clarification?: ClarificationTurn;
  /** Third-party accounts the session may act as: minted tokens, no refresh. */
  externalAccounts?: ExternalAccountMaterial[];
  /** Device-held connectors on the session's device and what it may do with each. */
  deviceConnectors?: DeviceConnectorUse[];
  /**
   * The tool versions this session runs (docs/skills.md, Bundle 版本): the
   * versions its bundle skills were chosen for. The worker links each into
   * the session's own tool folder, so an update never changes a running
   * session's CLI.
   */
  toolPins?: SessionToolPin[];
  /**
   * Files the worker writes into a personal_agent session's folder before
   * the run (docs/personal-agent.md §12): its AGENTS.md, the assistant's
   * instructions that Claude Code and Codex read natively, and the worked
   * examples beside it. Nothing about the person is in them.
   */
  personalAgentFiles?: SetupWorkspaceFile[];
}

/**
 * install_tool: install a bundle's tool version (`install`, the default;
 * `activate: false` only stages it in its version folder), run its setup
 * step (`setup`), make an installed version current (`activate`) or delete
 * a staged version that never became current (`remove`). Answered with
 * tool_installed `{ name, version, error?, output? }`.
 */
export interface InstallToolPayload {
  tool: SkillBundleTool;
  step?: "install" | "setup" | "activate" | "remove" | "uninstall";
  /** With `install`: false stages the version without making it current. */
  activate?: boolean;
  /**
   * With `install` of a repository tool: the server holds the tool's folder
   * (read by another device that can read the upstream); install from it
   * instead of reading the repository here. `sha256` is the archive's digest.
   */
  archive?: { downloadPath: string; sha256: string };
}

/** fetch_repository_tool_archive: pack one repository tool's folder and upload it. */
export interface FetchRepositoryToolArchivePayload {
  tool: SkillBundleTool;
  uploadPath: string;
}

/** repository_tool_archive_fetched */
export interface RepositoryToolArchiveFetchedPayload {
  sha256: string;
  error?: string;
}

/** One command a tool version check runs, from the connector's catalog entry. */
export interface ToolCheckCommand {
  args: string[];
  /** Text the command's output must contain. */
  expect?: string;
  /** What a passed run shows in one line (its output is not reported). */
  result?: "status" | "refresh" | "read";
  /** A dotted path into the JSON output whose value the result names. */
  show?: string;
}

/**
 * check_tool: check an installed (or staged) tool version: `--version`
 * names it, then each command runs in the session environment of the
 * connector the tool belongs to (for a server-held one, with the check's
 * stand-in material). Answered with tool_checked.
 */
export interface CheckToolPayload {
  tool: SkillBundleTool;
  commands?: ToolCheckCommand[];
  /** A server-held connector's stand-ins for this check only. */
  externalAccounts?: ExternalAccountMaterial[];
}

/** tool_checked */
export interface ToolCheckedPayload {
  name: string;
  version: string;
  steps: SkillBundleCheckStep[];
  error?: string;
}

/** steer_session */
export interface SteerSessionPayload {
  /** Authenticated sending session; absent for direct user input. */
  sentBySessionId?: string;
  message?: string;
  attachments?: ChatAttachment[];
  annotations?: SessionInputAnnotation[];
  sessionId?: string;
  /**
   * The message's id (a queued message's): a steer the server sends again
   * is applied once.
   */
  inputId?: string;
  /**
   * When a message from another session enters the turn: "interrupt" at
   * once, "boundary" at the turn's next completed step (DEV-057). Absent
   * is the runtime's own way, a person's message.
   */
  delivery?: SteerDelivery;
  /** The longest a boundary message waits before it steers in anyway. */
  boundaryLimitMs?: number;
  choices?: TurnChoices;
}

export type SteerDelivery = "interrupt" | "boundary";

/**
 * The run choices a message changes as it enters a running turn (DEV-430).
 * The runtime applies them there where it can. The server keeps them on the
 * session as well, so the next turn has every one of them.
 */
export type TurnChoices = Partial<
  Pick<
    AgentSession,
    | "model"
    | "antigravityEffort"
    | "antigravityPermissionMode"
    | "claudeEffort"
    | "claudePermissionMode"
    | "codexReasoningEffort"
    | "codexSandboxMode"
    | "codexApprovalPolicy"
    | "codexSpeed"
  >
>;

/** cancel_session */
export interface CancelSessionPayload {
  sessionId?: string;
  inputId?: string;
}

/** recover_session: answered with session_completed. */
export interface RecoverSessionPayload {
  sessionId?: string;
  inputId?: string;
  workspaceId: string;
  issueId?: string;
  role?: AgentSession["role"];
  /** With role and issueId, where the device recorded the result. */
  source?: AgentSession["source"];
}

/** read_repository_refs */
export interface ReadRepositoryRefsPayload {
  remote: string;
  /** Every tag (git). */
  tags?: boolean;
  /** HEAD, refs/heads/<name>, refs/tags/<name> and its peeled ref (git). */
  patterns?: string[];
  /** npm registry (https); absent uses this device's npm settings. */
  registry?: string;
}

/** fetch_skill_repository */
export interface FetchSkillRepositoryPayload {
  remote: string;
  ref?: string;
  subpath?: string;
  registry?: string;
  uploadPath: string;
}

export interface CheckoutWorkspaceSkillPayload {
  issueId?: string;
  workspaceId: string;
  ref: SessionSkillRef;
}

/** Disposable prewarm; it never grants a session access to these files. */
export interface PrepareSkillsPayload {
  refs: SessionSkillRef[];
}

/** scan_skills */
export interface ScanSkillsPayload {
  roots?: string[];
  /** Programs library skills need; the reply says which the device has. */
  tools?: unknown;
  /**
   * The digest of the device's last scan answer the server keeps. An answer
   * with that digest goes as only "unchanged" and the digest; every answer
   * carries its digest. Absent when the server keeps none.
   */
  knownDigest?: string;
}

/** read_skill_content */
export interface ReadSkillContentPayload {
  draft?: import("./workspace-draft-skills.js").WorkspaceDraftSkill;
  root?: string;
  dirName?: string;
}

/** run_repair */
export interface RunRepairPayload {
  action?: DeviceRepairAction;
}

/** One requested outbound data stream; only an explicit loopback port. */
export interface ServiceTunnelOpenPayload {
  streamId: string;
  workspaceId: string;
  port: number;
  protocol: string;
}

/** list_service_listeners: loopback-reachable TCP listeners on the device. */
export interface ListServiceListenersPayload {
  workspaceId: string;
}
/** A listening port. process is an executable/script basename, never argv
 * (command lines can carry secrets), and only for inWorkspace listeners:
 * those whose cwd is in the workspace. */
export interface ServiceListener {
  port: number;
  process?: string;
  inWorkspace: boolean;
  /** A DevTools or Node inspector endpoint: never offered for publishing. */
  debugger?: boolean;
  /** It completed a TLS handshake (checked for workspace listeners only). */
  tls?: boolean;
}
export interface ServiceListenersListedPayload {
  workspaceId: string;
  listeners: ServiceListener[];
  error?: string;
}

export interface NativeArchivePayload {
  items: NativeArchiveItem[];
  dryRun?: boolean;
}
export interface NativeArchiveResultPayload {
  error?: string;
  items: NativeArchiveTarget[];
}

/**
 * session_purge: the Server has deleted a private session; the worker stops
 * any process it still runs and removes every file the session left on the
 * device. Idempotent: a session already gone answers purged with nothing
 * removed. The Server repeats it on every registration until it is answered.
 */
export interface SessionPurgePayload {
  /**
   * Files the session was handed that may still sit in the workspace's
   * shared `.foundry/attachments` (never moved into its private folder),
   * relative to that folder with `/` separators. The Worker removes only
   * paths that stay inside it, following no link.
   */
  attachments?: string[];
  sessionId: string;
  workspaceId: string;
}
export interface SessionPurgeResultPayload {
  error?: string;
  sessionId: string;
  /** True once nothing of the session remains on the device. */
  purged: boolean;
  /** How many paths were removed (no path names: they may hold the title). */
  removed: number;
}

/** set_provider_proxy */
export interface SetProviderProxyPayload {
  providerId: string;
  url?: string;
  noProxy?: string;
  clear?: boolean;
}

/** provider_proxy_set */
export interface ProviderProxySetPayload {
  providerId: string;
  proxy?: string;
  noProxy?: string;
  error?: string;
}
