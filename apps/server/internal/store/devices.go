package store

import "context"

// DaemonCapabilityVerificationSessions: the worker runs a verification
// session in a sandbox that keeps the workspace read-only while it runs
// commands. A worker declares it only while that sandbox (bubblewrap on
// Linux) is ready.
const DaemonCapabilityVerificationSessions = "verification_sessions"

// DaemonCapabilityPrivateSessions: the worker runs a person's private chat
// (AgentSession.Private) in the read-only sandbox, keeps it out of its
// native chat sync, and removes its local files on session_purge. Declared
// only while that sandbox is ready.
const DaemonCapabilityPrivateSessions = "private_sessions"

// DaemonCapabilitySessionPurge: the worker answers session_purge (removes
// what a purged session left on the device). Declared by every Worker that
// has the handler, whether or not its sandbox runs private chats.
const DaemonCapabilitySessionPurge = "session_purge"

// DaemonCapabilityAntigravityFork: the worker starts a forked Antigravity
// session from agy's own copy of the source conversation. An older one is
// given the conversation as text.
const DaemonCapabilityAntigravityFork = "antigravity_fork"

// DaemonCapabilityNativeSignIn: the worker signs Claude Code or Codex in to
// its subscription through the CLI on the device (native_sign_in).
const DaemonCapabilityNativeSignIn = "native_sign_in"

// DaemonCapabilityProfileCheck: the worker checks a server profile it is
// handed with one short conversation through the agent's own SDK
// (check_agent_profile).
const DaemonCapabilityProfileCheck = "profile_check"

// DaemonCapabilityDispatchRetry: the worker gives every automatic model retry
// a fresh dispatch identity, so the same logical input can run again without
// its durable completion marker suppressing the retry.
const DaemonCapabilityDispatchRetry = "dispatch_retry"

// DaemonCapabilityReadOnlyWorkspaceSessions: the worker runs a session whose
// workspaceAccess is read inside the same sandbox as a verifier, keeping its
// workspace read-only (DEV-203 message channel sessions). Declared only while
// that sandbox is ready.
const DaemonCapabilityReadOnlyWorkspaceSessions = "read_only_workspace_sessions"

// DaemonCapabilityReadOnlyAssistantItemSessions requires the read-only sandbox
// and native assistant-home instructions and skills for item conversations.
const DaemonCapabilityReadOnlyAssistantItemSessions = "read_only_assistant_item_sessions"

// DaemonCapabilityWorkspaceFileWrite: the worker writes one text file in a
// workspace on the server's request (write_file).
const DaemonCapabilityWorkspaceFileWrite = "workspace_file_write"

// DaemonCapabilityWorkspaceFileManage: the worker renames or deletes one
// file of a workspace (manage_file, DEV-223).
const DaemonCapabilityWorkspaceFileManage = "workspace_file_manage"

// DaemonCapabilityAssistantInstructionsBlock: the worker replaces only
// Foundry's managed block of the assistant's AGENTS.md and keeps the rest,
// the person's instructions (DEV-223).
const DaemonCapabilityAssistantInstructionsBlock = "assistant_instructions_block"

// DaemonCapabilityAssistantComputerFiles: the worker takes the assistant's run
// files under .foundry/computers/ (one file per computer, DEV-338). Without it
// Foundry leaves them out of the run's files; the worker refuses those paths.
const DaemonCapabilityAssistantComputerFiles = "assistant_computer_files"

// DaemonCapabilitySharedLeases: the worker runs shared leases of one
// resource side by side (a provider session per lease, resetLeaseOnly
// resets, operate requests marked shared). Without it the server gives
// the device's resources one lease at a time.
const DaemonCapabilitySharedLeases = "shared_leases"

type UpsertAgentRuntimeSettingsInput struct {
	DeviceID string               `json:"deviceId,omitempty"`
	Settings AgentRuntimeSettings `json:"settings"`
}

// DeviceRuntimeStateStore keeps the latest admission sample a worker
// reported. The server stores it as-is; it does not calculate resource
// limits.
type DeviceRuntimeStateStore interface {
	SaveDeviceRuntimeState(ctx context.Context, deviceID string, state DeviceRuntimeState) error
	// DeviceRuntimeState is the sample last saved for the device; ok is
	// false when there is none.
	DeviceRuntimeState(ctx context.Context, deviceID string) (state DeviceRuntimeState, ok bool, err error)
}
