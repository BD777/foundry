package httpapi

import (
	"encoding/json"
	"errors"
	"net/http"

	"github.com/foundry-dev/foundry/apps/server/internal/sessions"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

const (
	wsNativeArchiveType            = "native_archive"
	wsNativeArchiveResultType      = "native_archive_result"
	wsSessionPurgeType             = "session_purge"
	wsSessionPurgeResultType       = "session_purge_result"
	wsServiceTunnelOpenType        = "service_tunnel_open"
	wsContextPatchType             = "context_patch"
	wsContextPatchedType           = "context_patched"
	wsKnowledgeCommandType         = "knowledge_command"
	wsKnowledgeResultType          = "knowledge_result"
	wsCheckoutWorkspaceSkillType   = "checkout_workspace_skill"
	wsWorkspaceSkillCheckedOutType = "workspace_skill_checked_out"
	wsRefreshWorkspaceSkillsType   = "refresh_workspace_skills"
	wsWorkspaceSkillsRefreshedType = "workspace_skills_refreshed"
	wsAckType                      = "ack"
	wsErrorType                    = "error"
	wsHelloType                    = "hello"
	wsHeartbeatType                = "heartbeat"
	wsReadFileType                 = "read_file"
	wsWriteFileType                = "write_file"
	wsFileWrittenType              = "file_written"
	wsManageFileType               = "manage_file"
	wsFileManagedType              = "file_managed"
	wsFileReadType                 = "file_read"
	wsReadDeviceFileType           = "read_device_file"
	wsDeviceFileReadType           = "device_file_read"
	wsReadSubagentTranscriptType   = "read_subagent_transcript"
	wsSubagentTranscriptReadType   = "subagent_transcript_read"
	wsReadNativeHistoryType        = "read_native_history"
	wsNativeHistoryReadType        = "native_history_read"
	wsReadSessionUsageType         = "read_session_usage"
	wsSessionUsageReadType         = "session_usage_read"
	wsReadSessionFileType          = "read_session_file"
	wsSessionFileReadType          = "session_file_read"
	wsReadSessionFileDiffType      = "read_session_file_diff"
	wsSessionFileDiffReadType      = "session_file_diff_read"
	wsReadBackgroundTaskOutputType = "read_background_task_output"
	wsBackgroundTaskOutputReadType = "background_task_output_read"
	wsStopBackgroundTaskType       = "stop_background_task"
	wsBackgroundTaskStoppedType    = "background_task_stopped"
	wsControlSessionGoalType       = "control_session_goal"
	wsSessionGoalControlledType    = "session_goal_controlled"
	wsListSubagentsType            = "list_subagents"
	wsSubagentsListedType          = "subagents_listed"
	wsListDirectoriesType          = "list_directories"
	wsDirectoriesListedType        = "directories_listed"
	wsListWorkspaceTreeType        = "list_workspace_tree"
	wsListServiceListenersType     = "list_service_listeners"
	wsServiceListenersListedType   = "service_listeners_listed"
	wsWorkspaceTreeListedType      = "workspace_tree_listed"
	wsWorkspaceArchiveType         = "workspace_archive"
	wsWorkspaceArchivedType        = "workspace_archived"
	wsInspectWorkspaceType         = "inspect_workspace"
	wsInspectNativeAccountType     = "inspect_native_account"
	wsNativeAccountInspectedType   = "native_account_inspected"
	wsInstallNativeCliType         = "install_native_cli"
	wsNativeCliInstalledType       = "native_cli_installed"
	wsNativeSignInType             = "native_sign_in"
	wsNativeSignInReplyType        = "native_sign_in_reply"
	wsUpdateWorkerType             = "update_worker"
	wsWorkerUpdateStartedType      = "worker_update_started"
	wsReadWorkerUpdateStatusType   = "read_worker_update_status"
	wsWorkerUpdateStatusType       = "worker_update_status"
	// The session runner and its switch (device_runner.go).
	wsExecutionRunnerType              = "execution_runner"
	wsReadExecutionRunnerType          = "read_execution_runner"
	wsExecutionRunnerReadType          = "execution_runner_read"
	wsSwitchExecutionRunnerType        = "switch_execution_runner"
	wsExecutionRunnerSwitchedType      = "execution_runner_switched"
	wsSetWorkerProxyType               = "set_worker_proxy"
	wsWorkerProxySetType               = "worker_proxy_set"
	wsSetProviderProxyType             = "set_provider_proxy"
	wsProviderProxySetType             = "provider_proxy_set"
	wsInstallToolType                  = "install_tool"
	wsRunDiagnosticsType               = "run_diagnostics"
	wsDiagnosticsReadyType             = "diagnostics_ready"
	wsRunRepairType                    = "run_repair"
	wsRepairDoneType                   = "repair_done"
	wsToolInstalledType                = "tool_installed"
	wsCheckToolType                    = "check_tool"
	wsToolCheckedType                  = "tool_checked"
	wsConnectorRequestType             = "connector_request"
	wsConnectorReplyType               = "connector_reply"
	wsConnectorProgressType            = "connector_progress"
	wsExtensionRequestType             = "extension_request"
	wsExtensionReplyType               = "extension_reply"
	wsReadRepositoryRefsType           = "read_repository_refs"
	wsRepositoryRefsReadType           = "repository_refs_read"
	wsFetchSkillRepositoryType         = "fetch_skill_repository"
	wsSkillRepositoryFetchedType       = "skill_repository_fetched"
	wsFetchRepositoryToolArchiveType   = "fetch_repository_tool_archive"
	wsRepositoryToolArchiveFetchedType = "repository_tool_archive_fetched"
	wsWorkspaceInspectedType           = "workspace_inspected"
	wsSetupWorkspaceType               = "setup_workspace"
	wsWorkspaceReadyType               = "workspace_ready"
	wsForgetWorkspaceType              = "forget_workspace"
	wsWorkspaceForgottenType           = "workspace_forgotten"
	wsRelinkWorkspaceType              = "relink_workspace"
	wsWorkspaceRelinkedType            = "workspace_relinked"
	wsFindMovedWorkspaceType           = "find_moved_workspace"
	wsMovedWorkspaceFoundType          = "moved_workspace_found"
	// Moving a workspace to another device (workspace_migration_wire.go).
	wsWorkspaceMigrationScanType            = "workspace_migration_scan"
	wsWorkspaceMigrationScannedType         = "workspace_migration_scanned"
	wsWorkspaceMigrationCheckType           = "workspace_migration_check"
	wsWorkspaceMigrationCheckedType         = "workspace_migration_checked"
	wsWorkspaceMigrationTransferType        = "workspace_migration_transfer"
	wsWorkspaceMigrationTransferStartedType = "workspace_migration_transfer_started"
	wsWorkspaceMigrationProgressType        = "workspace_migration_progress"
	wsWorkspaceMigrationVerifyType          = "workspace_migration_verify"
	wsWorkspaceMigrationVerifiedType        = "workspace_migration_verified"
	wsWorkspaceMigrationRescanType          = "workspace_migration_rescan"
	wsWorkspaceMigrationRescannedType       = "workspace_migration_rescanned"
	wsWorkspaceMigrationActivateType        = "workspace_migration_activate"
	wsWorkspaceMigrationActivatedType       = "workspace_migration_activated"
	wsWorkspaceMigrationRetireType          = "workspace_migration_retire"
	wsWorkspaceMigrationRetiredType         = "workspace_migration_retired"
	wsWorkspaceMigrationAbortType           = "workspace_migration_abort"
	wsWorkspaceMigrationAbortedType         = "workspace_migration_aborted"
	wsWorkspaceMigrationPurgeType           = "workspace_migration_purge"
	wsWorkspaceMigrationPurgedType          = "workspace_migration_purged"
	wsUpsertAgentProfileType                = "upsert_agent_profile"
	wsAgentProfileUpsertedType              = "agent_profile_upserted"
	wsUpsertRuntimeSettingsType             = "upsert_agent_runtime_settings"
	wsRuntimeSettingsUpsertedType           = "agent_runtime_settings_upserted"
	wsRefreshResourcesType                  = "refresh_resources"
	wsResourcesRefreshedType                = "resources_refreshed"
	wsListAgentModelsType                   = "list_agent_models"
	wsAttachmentWriteType                   = "attachment_write"
	wsAttachmentWrittenType                 = "attachment_written"
	wsAttachmentReadType                    = "attachment_read"
	wsAttachmentChunkReadType               = "attachment_chunk_read"
	wsAgentModelsListedType                 = "agent_models_listed"
	wsReadProviderKeyType                   = "read_provider_key"
	wsProviderKeyReadType                   = "provider_key_read"
	wsPrepareSkillsType                     = "prepare_skills"
	wsScanSkillsType                        = "scan_skills"
	wsSkillsScannedType                     = "skills_scanned"
	wsReadSkillContentType                  = "read_skill_content"
	wsReadSkillFileType                     = "read_skill_file"
	wsSkillFileReadType                     = "skill_file_read"
	wsSkillContentReadType                  = "skill_content_read"
	wsRegisteredType                        = "registered"
	wsRegistrationNeededType                = "registration_needed"
	wsIssueEnvironmentType                  = "issue_environment"
	wsIssueEnvironmentResultType            = "issue_environment_result"
	wsEvidenceRequestType                   = "evidence_request"
	wsEvidenceResultType                    = "evidence_result"
	wsReadyForIssueType                     = "ready_for_issue"
	wsRunSessionType                        = "run_session"
	wsSteerSessionType                      = "steer_session"
	wsSessionSteeredType                    = "session_steered"
	wsCancelSessionType                     = "cancel_session"
	wsSessionCanceledType                   = "session_canceled"
	wsSessionStartedType                    = "session_started"
	wsDispatchTimingType                    = "dispatch_timing"
	wsSessionEventType                      = "session_event"
	wsSessionBlockedType                    = "session_blocked"
	wsSessionResumedType                    = "session_resumed"
	wsSessionNativeSessionIDType            = "session_native_session_id"
	wsSessionCompleteType                   = "session_completed"
	wsRecoverSessionType                    = "recover_session"
	// A model turn a session's agent started or ended on its own (a
	// timer's, or its follow-up after background work).
	wsSessionTurnType = "session_turn"
	// A piece of a large envelope; see daemon_reply_chunks.go.
	wsReplyChunkType = "reply_chunk"
)

// Changes a device tells on its own; nothing answers them.
const (
	// Which of its workspaces a worker serves and which it has lost the
	// folder of (workspace_availability.go).
	wsWorkspaceFoldersType            = "workspace_folders"
	wsBackgroundTaskOutputChangedType = "background_task_output_changed"
	wsIssueEnvironmentChangedType     = "issue_environment_changed"
	// A worker's whole resource inventory (resources.go).
	wsResourcesReportType = "resources_report"
	// Operating a leased resource on its hosting worker, fencing and
	// resetting it, installing a backend (resource_leases.go).
	wsResourceOperateType           = "resource_operate"
	wsResourceOperatedType          = "resource_operated"
	wsResourceResetType             = "resource_reset"
	wsResourceResetDoneType         = "resource_reset_done"
	wsInstallResourceBackendType    = "install_resource_backend"
	wsResourceBackendInstalledType  = "resource_backend_installed"
	wsWindowsWindowAccessType       = "windows_window_access"
	wsWindowsWindowAccessResultType = "windows_window_access_result"
	// The device owner's resource settings, which the worker enforces too.
	wsResourceSettingsType        = "resource_settings"
	wsResourceSettingsAppliedType = "resource_settings_applied"
)

type wsEnvelope struct {
	Error   string          `json:"error,omitempty"`
	ID      string          `json:"id,omitempty"`
	Payload json.RawMessage `json:"payload,omitempty"`
	Type    string          `json:"type"`
}

type wsReadFilePayload struct {
	Download *wsFileDownloadRequest `json:"download,omitempty"`
	// ArchiveID reads the download from a finished workspace archive (Path
	// then only names it).
	ArchiveID   string `json:"archiveId,omitempty"`
	WorkspaceID string `json:"workspaceId"`
	Path        string `json:"path"`
}

type wsFileReadPayload struct {
	DownloadChunk *wsFileDownloadChunk `json:"downloadChunk,omitempty"`
	DownloadCode  string               `json:"code,omitempty"`
	WorkspaceID   string               `json:"workspaceId"`
	Path          string               `json:"path"`
	Content       string               `json:"content"`
	Truncated     bool                 `json:"truncated"`
	RealPath      string               `json:"realPath,omitempty"`
	ReadOnly      bool                 `json:"readOnly,omitempty"`
	wsReplyError
}

type wsReadSubagentTranscriptPayload struct {
	WorkspaceID string `json:"workspaceId"`
	SessionID   string `json:"sessionId"`
	TaskID      string `json:"taskId"`
}

type wsSubagentTranscriptReadPayload struct {
	store.AgentSubagentTranscript
	wsReplyError
}

type wsReadSessionFilePayload struct {
	Download    *wsFileDownloadRequest `json:"download,omitempty"`
	WorkspaceID string                 `json:"workspaceId"`
	SessionID   string                 `json:"sessionId"`
	Path        string                 `json:"path"`
}

type wsSessionFileReadPayload struct {
	DownloadChunk *wsFileDownloadChunk `json:"downloadChunk,omitempty"`
	DownloadCode  string               `json:"code,omitempty"`
	store.SessionFileRead
	wsReplyError
}

type wsReadSessionFileDiffPayload struct {
	WorkspaceID string `json:"workspaceId"`
	SessionID   string `json:"sessionId"`
	Path        string `json:"path"`
	InputID     string `json:"inputId,omitempty"`
}

type wsSessionFileDiffReadPayload struct {
	store.SessionFileDiff
	wsReplyError
}

type wsListSubagentsPayload struct {
	WorkspaceID string `json:"workspaceId"`
	SessionID   string `json:"sessionId"`
	// View is subagentDigestView for the list as a chat shows it.
	View string `json:"view,omitempty"`
}

// subagentDigestView asks a device for its subagent list as digests
// (store.AgentSubagentDigest).
const subagentDigestView = "digest"

type wsSubagentsListedPayload struct {
	SessionID string          `json:"sessionId"`
	Subagents json.RawMessage `json:"subagents"`
	wsReplyError
}

type wsListDirectoriesPayload struct {
	Path string `json:"path"`
}

type wsDirectoriesListedPayload struct {
	Path        string                          `json:"path"`
	Directories []store.WorkspaceDirectoryEntry `json:"directories"`
	wsReplyError
}

type wsListWorkspaceTreePayload struct {
	WorkspaceID string `json:"workspaceId"`
	Path        string `json:"path"`
}

type wsWorkspaceTreeListedPayload struct {
	WorkspaceID string                     `json:"workspaceId"`
	Path        string                     `json:"path"`
	Entries     []store.WorkspaceTreeEntry `json:"entries"`
	wsReplyError
}

type wsListServiceListenersPayload struct {
	WorkspaceID string `json:"workspaceId"`
}

type wsServiceListener struct {
	Port        int    `json:"port"`
	Process     string `json:"process,omitempty"`
	InWorkspace bool   `json:"inWorkspace"`
	Debugger    bool   `json:"debugger,omitempty"`
	TLS         bool   `json:"tls,omitempty"`
}

type wsServiceListenersListedPayload struct {
	WorkspaceID string              `json:"workspaceId"`
	Listeners   []wsServiceListener `json:"listeners"`
	wsReplyError
}

type wsSetupWorkspacePayload struct {
	Path string `json:"path"`
	// Create makes the folder first; the worker refuses a path outside its
	// managed roots or one that exists.
	Create *wsSetupWorkspaceCreate `json:"create,omitempty"`
}

// wsSetupWorkspaceCreate is an empty folder (Kind "empty", GitInit to run
// git init) or a clone of URL (Kind "clone").
type wsSetupWorkspaceCreate struct {
	Kind    string `json:"kind"`
	URL     string `json:"url,omitempty"`
	GitInit bool   `json:"gitInit"`
	// Files are written into the new empty folder (the assistant's
	// AGENTS.md).
	Files []wsSetupWorkspaceFile `json:"files,omitempty"`
}

// wsSetupWorkspaceFile is one file of a new folder, Path relative to it.
type wsSetupWorkspaceFile struct {
	Path         string `json:"path"`
	Content      string `json:"content"`
	ManagedBlock bool   `json:"managedBlock,omitempty"`
	Seed         string `json:"seed,omitempty"`
}

type wsWorkspaceReadyPayload struct {
	Registration store.DaemonRegistration `json:"registration"`
	wsReplyError
}

// A device refusing to set a folder up (not inside its managed roots,
// already there, not a folder) is a conflict the person can resolve, not a
// server failure.
func (p wsWorkspaceReadyPayload) refusal() error {
	if p.Error == "" {
		return nil
	}
	return &statusError{http.StatusConflict, errors.New(p.Error)}
}

type wsForgetWorkspacePayload struct {
	WorkspaceID string `json:"workspaceId"`
	Path        string `json:"path"`
}

type wsWorkspaceForgottenPayload struct {
	WorkspaceID string `json:"workspaceId"`
	wsReplyError
}

type wsUpsertAgentProfilePayload struct {
	Profile store.CreateAgentProfileInput `json:"profile"`
}

type wsAgentProfileUpsertedPayload struct {
	Registration store.DaemonRegistration     `json:"registration"`
	Profile      store.AgentProfileProjection `json:"profile"`
	wsReplyError
}

type wsUpsertAgentRuntimeSettingsPayload struct {
	Settings store.AgentRuntimeSettings `json:"settings"`
}

type wsAgentRuntimeSettingsUpsertedPayload struct {
	Registration store.DaemonRegistration   `json:"registration"`
	Settings     store.AgentRuntimeSettings `json:"settings"`
	wsReplyError
}

// wsRefreshResourcesPayload asks a device to detect its resources again,
// first asking the person there for access to one (RequestAccess) if set.
type wsRefreshResourcesPayload struct {
	RequestAccess string `json:"requestAccess,omitempty"`
}

type wsResourcesRefreshedPayload struct {
	Registration store.DaemonRegistration `json:"registration"`
	// Opened names the settings panes the device opened for the person.
	Opened []string `json:"opened,omitempty"`
	wsReplyError
}

type wsListAgentModelsPayload struct {
	Profile store.CreateAgentProfileInput `json:"profile"`
}

type wsAgentModelsListedPayload struct {
	Models []store.AgentModelOption `json:"models"`
	wsReplyError
}

// wsReadProviderKeyPayload asks the daemon for the key one provider's own
// configuration names, so promotion can seal it server-side. It names the
// provider, never a variable. The value comes back in wsProviderKeyReadPayload
// and is never logged.
type wsReadProviderKeyPayload struct {
	ProfileID string `json:"profileId"`
}

type wsProviderKeyReadPayload struct {
	// KeySource names where the key was read, e.g. "$LLM_GATEWAY_KEY"; empty
	// when the provider's configuration names none.
	KeySource  string `json:"keySource,omitempty"`
	Credential string `json:"credential,omitempty"`
	wsReplyError
}

type wsAssistantConversation string

const wsAssistantItemConversation wsAssistantConversation = "item"

type wsRunSessionPayload struct {
	DispatchTiming        bool                    `json:"dispatchTiming,omitempty"`
	AssistantConversation wsAssistantConversation `json:"assistantConversation,omitempty"`
	Session               store.AgentSession      `json:"session"`
	// Profile is the authoritative server-owned definition for sessions that
	// run a server profile. Without it the daemon falls back to its local
	// profiles file, which would silently drop baseUrl and send the credential
	// to the vendor's public endpoint.
	Profile    *store.ProfileDefinition `json:"profile,omitempty"`
	Credential string                   `json:"credential,omitempty"`
	// SessionToken is the one-time bearer token the spawned agent presents to
	// the MCP/CLI surface. Minted per dispatch (so reconnects rotate it);
	// never persisted in plaintext.
	SessionToken string `json:"sessionToken,omitempty"`
	// Issue is the Issue an issue_execution session implements, with its
	// confirmed contract attached.
	Issue *store.Issue `json:"issue,omitempty"`
	// UserFiles lets the Issue's processes read the device owner's own files
	// and credentials. Only an Issue the device owner started may; anyone
	// else's Issue must not act with the owner's credentials.
	UserFiles string `json:"userFiles,omitempty"`
	// Clarification is the draft and conversation an issue_clarification
	// input is about.
	Clarification *store.ClarificationTurn `json:"clarification,omitempty"`
	// ExternalAccounts are the third-party accounts the session may act as,
	// each with a short-lived access token (never a refresh token); only an
	// account owner's own session on their own device gets them.
	ExternalAccounts []store.ExternalAccountMaterial `json:"externalAccounts,omitempty"`
	// DeviceConnectors are the device-held connectors on the session's
	// device and what the session may do with each (connectors.DeviceHeld).
	DeviceConnectors []store.DeviceConnectorUse `json:"deviceConnectors,omitempty"`
	// PersonalAgentFiles are written into a personal_agent session's folder
	// before the run: its AGENTS.md (the assistant's instructions, filled
	// with its settings) and the worked examples beside it. Nothing about the
	// person is in them (docs/personal-agent.md §12).
	PersonalAgentFiles []wsSetupWorkspaceFile `json:"personalAgentFiles,omitempty"`
	// ToolPins are the tool versions the session runs: the ones its bundle
	// skills were chosen for (deviceSkillRefs).
	ToolPins []store.SessionToolPin `json:"toolPins,omitempty"`
}

type wsSteerSessionPayload struct {
	SentBySessionID string                         `json:"sentBySessionId,omitempty"`
	Message         string                         `json:"message"`
	Attachments     []store.ChatAttachment         `json:"attachments,omitempty"`
	Annotations     []store.SessionInputAnnotation `json:"annotations,omitempty"`
	SessionID       string                         `json:"sessionId"`
	// InputID is the message's id (a queued message's): a worker that
	// already applied a steer with it answers without applying it again,
	// and names its transcript event evt_<InputID>.
	InputID string `json:"inputId,omitempty"`
	// Delivery is when a message from another session enters the turn
	// (store.DeliveryInterrupt or DeliveryBoundary); empty is the
	// runtime's own way, a person's. BoundaryLimitMs bounds how long a
	// boundary message waits.
	Delivery        string `json:"delivery,omitempty"`
	BoundaryLimitMs int64  `json:"boundaryLimitMs,omitempty"`
	// Choices are the run choices the message changes, applied to the
	// running turn where its runtime can (DEV-430).
	Choices *store.SessionChoices `json:"choices,omitempty"`
}

type wsSessionSteeredPayload struct {
	wsReplyError
	// NotSteerable: the session has no turn that takes input now (it is
	// starting, finishing or compacting); the message was not taken.
	NotSteerable   bool   `json:"notSteerable,omitempty"`
	OutcomeUnknown bool   `json:"outcomeUnknown,omitempty"`
	SessionID      string `json:"sessionId"`
	// InputID echoes the steer's id.
	InputID string `json:"inputId,omitempty"`
}

func (p wsSessionSteeredPayload) refusal() error {
	if p.NotSteerable {
		return errors.Join(sessions.ErrNotSteerable, replyRefusal(p.Error))
	}
	if p.OutcomeUnknown {
		return &deviceNoAnswerError{device: "the native runtime", cause: replyRefusal(p.Error)}
	}
	return p.wsReplyError.refusal()
}

type wsCancelSessionPayload struct {
	SessionID string `json:"sessionId"`
	// InputID names the input to stop, so a cancel that reaches the worker
	// before the input starts cannot stop a later input of the session.
	InputID string `json:"inputId,omitempty"`
}

type wsSessionCanceledPayload struct {
	InputID string `json:"inputId,omitempty"`
	Pending bool   `json:"pending,omitempty"`
	Stopped bool   `json:"stopped,omitempty"`
	wsReplyError
	SessionID string `json:"sessionId"`
	// Answered: the turn had already answered, and the stop ended only the
	// background work it waited for. The device reports the session
	// completed with that answer instead of canceled.
	Answered bool `json:"answered,omitempty"`
}

type wsSessionStartedPayload struct {
	SessionID string `json:"sessionId"`
	// InputID names the input this lifecycle message belongs to; a message
	// about an earlier input of the session is stale and ignored.
	InputID    string `json:"inputId,omitempty"`
	DispatchID string `json:"dispatchId,omitempty"`
}

// wsSessionTurnPayload: the session's agent runs a turn of its own
// (running) or no longer does.
type wsSessionTurnPayload struct {
	SessionID string `json:"sessionId"`
	Running   bool   `json:"running"`
}

type wsSessionEventPayload struct {
	Event store.AgentSessionEvent `json:"event"`
}

type wsSessionNativeSessionIDPayload struct {
	SessionID       string `json:"sessionId"`
	NativeSessionID string `json:"nativeSessionId"`
}

type wsSessionCompletedPayload struct {
	SessionID       string `json:"sessionId"`
	InputID         string `json:"inputId,omitempty"`
	DispatchID      string `json:"dispatchId,omitempty"`
	NativeSessionID string `json:"nativeSessionId,omitempty"`
	Response        string `json:"response,omitempty"`
	Error           string `json:"error,omitempty"`
	// IssueResult is what an issue_execution session produced: the candidate
	// it left and the acceptance artifact.
	IssueResult *store.CompleteIssueInput `json:"issueResult,omitempty"`
	// ClarificationResult is an issue_clarification session's reply.
	ClarificationResult *store.ClarificationResponse `json:"clarificationResult,omitempty"`
	// NativeWork: the session's agent goes on working on its own past this
	// turn (background tasks, timers…), as the next heartbeats will claim.
	// Claimed here too, so a background command never meets the moment
	// between the turn's end and the next heartbeat.
	NativeWork bool `json:"nativeWork,omitempty"`
}

// wsRecoverSessionPayload asks a device about an input it no longer runs. The
// device answers with session_completed: the result it recorded, or that the
// result was lost.
type wsRecoverSessionPayload struct {
	SessionID   string `json:"sessionId"`
	InputID     string `json:"inputId,omitempty"`
	WorkspaceID string `json:"workspaceId"`
	IssueID     string `json:"issueId,omitempty"`
	// Role and Source (with IssueID) tell the device where the session kept
	// its result.
	Role   string `json:"role,omitempty"`
	Source string `json:"source,omitempty"`
}

// wsReplyError is the refusal a device's answer to a request may carry.
type wsReplyError struct {
	Error string `json:"error,omitempty"`
}

func (r wsReplyError) refusal() error { return replyRefusal(r.Error) }

// replyRefusal is the error an answer's error field reports, nil for none.
func replyRefusal(message string) error {
	if message == "" {
		return nil
	}
	return errors.New(message)
}

// A session file answer's error is the device refusing the path.
func (p wsSessionFileReadPayload) refusal() error {
	if p.DownloadCode != "" {
		return fileDownloadRefusal{p.DownloadCode, p.Error}
	}
	return sessionFileRefused(p.Error)
}
func (p wsSessionFileDiffReadPayload) refusal() error { return sessionFileRefused(p.Error) }

// sessionFileRefusal is a device's answer that the path is not one of the
// session's readable files (not recorded, moved, or private).
type sessionFileRefusal struct{ reason string }

func (r sessionFileRefusal) Error() string { return r.reason }

func sessionFileRefused(reason string) error {
	if reason == "" {
		return nil
	}
	return sessionFileRefusal{reason}
}

// The explicit check of a server profile on a device (profile_checks.go).
const (
	wsCheckAgentProfileType   = "check_agent_profile"
	wsAgentProfileCheckedType = "agent_profile_checked"
)

// Explicit external connection management (external_connections.go).
const (
	wsCheckExternalConnectionType   = "check_external_connection"
	wsExternalConnectionCheckedType = "external_connection_checked"
	wsRemoveExternalConnectionType  = "remove_external_connection"
	wsExternalConnectionRemovedType = "external_connection_removed"

	wsReadExternalConnectionSetupType      = "read_external_connection_setup"
	wsExternalConnectionSetupReadType      = "external_connection_setup_read"
	wsStartExternalConnectionSetupType     = "start_external_connection_setup"
	wsExternalConnectionSetupStartedType   = "external_connection_setup_started"
	wsCancelExternalConnectionSetupType    = "cancel_external_connection_setup"
	wsExternalConnectionSetupCancelledType = "external_connection_setup_cancelled"
)

// A file outside the device's workspaces, for its owner (device_files.go).
type wsReadDeviceFilePayload struct {
	Path     string                 `json:"path"`
	Mode     string                 `json:"mode"`
	Download *wsFileDownloadRequest `json:"download,omitempty"`
}

type wsDeviceFileRead struct {
	Path          string               `json:"path"`
	Kind          string               `json:"kind"`
	RealPath      string               `json:"realPath,omitempty"`
	Bytes         int64                `json:"bytes,omitempty"`
	MtimeMs       float64              `json:"mtimeMs,omitempty"`
	Sensitive     bool                 `json:"sensitive,omitempty"`
	Binary        bool                 `json:"binary,omitempty"`
	Content       *string              `json:"content,omitempty"`
	Truncated     bool                 `json:"truncated,omitempty"`
	DownloadChunk *wsFileDownloadChunk `json:"downloadChunk,omitempty"`
	DownloadCode  string               `json:"code,omitempty"`
	wsReplyError
}

func (p wsDeviceFileRead) refusal() error {
	if p.DownloadCode != "" {
		return fileDownloadRefusal{p.DownloadCode, p.Error}
	}
	return p.wsReplyError.refusal()
}
