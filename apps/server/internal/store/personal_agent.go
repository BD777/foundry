package store

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
)

// The Personal Agent's records (docs/personal-agent.md), one Go struct per
// interface of packages/protocol/src/personal-agent.ts with the same JSON
// names (scripts/audit-contract.mjs). Fields tagged json:"-" are kept by the
// server and never sent. Times are RFC 3339 strings. Defaults and hard caps
// are in internal/personalagent/defaults.go.

// Workspace kinds (WorkspaceProjection.Kind).
const (
	WorkspaceKindProject       = "project"
	WorkspaceKindPersonalAgent = "personal_agent"
)

// AgentSessionRolePersonalAgent is the person's assistant: a session the
// person started in their Personal Agent Workspace. Only it lists the
// Personal Agent tools.
const AgentSessionRolePersonalAgent = "personal_agent"

// PersonalAgent.State.
const (
	PersonalAgentActive  = "active"
	PersonalAgentStopped = "stopped"
)

// PersonalAgentFeishuAppInUse says another of the owner's assistants already
// answers direct chats for the app.
type PersonalAgentFeishuAppInUse struct {
	AppID         string
	AssistantID   string
	AssistantName string
}

func (e *PersonalAgentFeishuAppInUse) Error() string {
	name := e.AssistantName
	if name == "" {
		name = "the default assistant"
	}
	return fmt.Sprintf("Feishu app %s is already used by assistant %q", e.AppID, name)
}

// Policy decisions.
const (
	PersonalAgentAuto = "auto"
	PersonalAgentAsk  = "ask"
	PersonalAgentDeny = "deny"
)

// The managed actions, the keys of PersonalAgentPolicy. Actions never
// allowed have no key, so no setting can allow them.
const (
	PersonalAgentActionCreateWorkspace = "create_workspace"
	// PersonalAgentActionRegisterFolder registers an existing folder outside
	// the managed roots.
	PersonalAgentActionRegisterFolder = "register_folder"
	// PersonalAgentActionRenameWorkspace covers name and purpose.
	PersonalAgentActionRenameWorkspace = "rename_workspace"
	PersonalAgentActionAddSkill        = "add_skill"
	// PersonalAgentActionRemoveSkillCreated removes a skill from a project
	// the assistant created; PersonalAgentActionRemoveSkill from any other.
	PersonalAgentActionRemoveSkillCreated = "remove_skill_created"
	PersonalAgentActionRemoveSkill        = "remove_skill"
	// PersonalAgentActionBindConnector is decided for the first binding of
	// an account to a project; later ones of the same pair are auto.
	PersonalAgentActionBindConnector   = "bind_connector"
	PersonalAgentActionUnbindConnector = "unbind_connector"
	PersonalAgentActionArchive         = "archive_workspace"
	PersonalAgentActionRestore         = "restore_workspace"
	PersonalAgentActionArchiveSession  = "archive_session"
	// PersonalAgentActionRemoveDevice is deliberately not a setting: removing
	// a device always asks the person, whatever their policy says.
	PersonalAgentActionRemoveDevice = "remove_device"
)

// PersonalAgentActions are the managed actions in the panel's order.
var PersonalAgentActions = []string{
	PersonalAgentActionCreateWorkspace,
	PersonalAgentActionRegisterFolder,
	PersonalAgentActionRenameWorkspace,
	PersonalAgentActionAddSkill,
	PersonalAgentActionRemoveSkillCreated,
	PersonalAgentActionRemoveSkill,
	PersonalAgentActionBindConnector,
	PersonalAgentActionUnbindConnector,
	PersonalAgentActionArchive,
	PersonalAgentActionRestore,
	PersonalAgentActionArchiveSession,
}

// PersonalAgentProposalRelaxRules is the proposal kind of loosening rules.
const PersonalAgentProposalRelaxRules = "relax_rules"

// PersonalAgentProposalSettings is a change to the assistant's own settings
// that spends money or widens reach (assistant_settings, DEV-298): accepting
// it applies the recorded patch.
const PersonalAgentProposalSettings = "settings_change"

// PersonalAgentProposalChannel is a message channel the assistant creates or
// a change that widens one (assistant_channels, DEV-298 S3): accepting it
// re-plans the recorded arguments and saves the channel as the person's route does.
const PersonalAgentProposalChannel = "channel_change"

// PersonalAgentProposalConnectorWrite is one risk write through a connector.
// Accepting it allows the same request once; the gateway consumes it.
const PersonalAgentProposalConnectorWrite = "connector_write"

// PersonalAgentPolicy maps each managed action to its decision.
type PersonalAgentPolicy map[string]string

// PersonalAgent is one of a person's assistants (table assistants,
// DEV-191). A person may have several; exactly one is their default, the
// one the /api/personal-agent aliases and GetPersonalAgent answer.
type PersonalAgent struct {
	// ID is the assistant's id (asst_…): every pa_* record, inbox entry,
	// operation and maintenance job carries it as assistant_id.
	ID string `json:"id"`
	// Name labels the assistant in lists and switchers; how it introduces
	// itself stays Settings.AssistantName.
	Name      string `json:"name"`
	IsDefault bool   `json:"isDefault"`
	// UserID is the owner (owner_user_id).
	UserID string `json:"userId"`
	// WorkspaceID is the assistant's home workspace (home_workspace_id,
	// kind personal_agent, one per assistant).
	WorkspaceID         string                `json:"workspaceId"`
	HomeDeviceID        string                `json:"homeDeviceId"`
	State               string                `json:"state"`
	Settings            PersonalAgentSettings `json:"settings"`
	PermissionPackageID string                `json:"permissionPackageId"`
	PromptVersion       string                `json:"promptVersion"`
	CreatedAt           string                `json:"createdAt"`
	UpdatedAt           string                `json:"updatedAt"`
	StoppedAt           string                `json:"stoppedAt,omitempty"`
	// FormerWorkspaceIDs are the workspaces the assistant lived in before it
	// moved (archived projects of the person's now), oldest first: its
	// earlier conversations are there.
	FormerWorkspaceIDs []string `json:"formerWorkspaceIds,omitempty"`
}

// PersonalAgentSettings is what the settings panel edits (settings_json).
// An empty string means the default named in the protocol.
type PersonalAgentSettings struct {
	RunDefault        *PersonalAgentRunPreference           `json:"runDefault,omitempty"`
	RoleOverrides     map[string]PersonalAgentRunPreference `json:"roleOverrides,omitempty"`
	ExecutionModels   *PersonalAgentExecutionModels         `json:"executionModels,omitempty"`
	AssistantName     string                                `json:"assistantName"`
	Language          string                                `json:"language"`
	Timezone          string                                `json:"timezone"`
	SpeakingStyle     string                                `json:"speakingStyle"`
	Verbosity         string                                `json:"verbosity"`
	ExtraInstructions string                                `json:"extraInstructions"`
	// Responsibility is what the person put this assistant in charge of, in
	// their words (D1, 2026-11-23): the assistants list shows it, and every
	// assistant of the person reads each one's as a fact.
	Responsibility      string                        `json:"responsibility"`
	Policy              PersonalAgentPolicy           `json:"policy"`
	Devices             []PersonalAgentDeviceSettings `json:"devices"`
	PreferredDeviceID   string                        `json:"preferredDeviceId"`
	AssistantProfileID  string                        `json:"assistantProfileId"`
	AssistantModel      string                        `json:"assistantModel"`
	DelegateModel       string                        `json:"delegateModel"`
	HomePage            bool                          `json:"homePage"`
	SimpleInterface     bool                          `json:"simpleInterface"`
	FeishuDirectChat    bool                          `json:"feishuDirectChat"`
	FeishuAppID         string                        `json:"feishuAppId"`
	DailyDigest         bool                          `json:"dailyDigest"`
	WorkspaceChatReview bool                          `json:"workspaceChatReview"`
	DailyDigestTime     string                        `json:"dailyDigestTime"`
	ActiveHoursStart    string                        `json:"activeHoursStart"`
	ActiveHoursEnd      string                        `json:"activeHoursEnd"`
	UrgentAnytime       bool                          `json:"urgentAnytime"`
	Limits              PersonalAgentLimits           `json:"limits"`
	Notify              PersonalAgentNotifySettings   `json:"notify"`
	// Revision counts the saves of these settings (SavePersonalAgentSettings
	// sets it; a caller's value is ignored). assistant_settings compares it
	// with what the assistant read (DEV-298).
	Revision int64 `json:"revision"`
}

// PersonalAgentNotifySettings is where the person's notices go (DEV-294): at
// most one connector instance whose descriptor takes notices, with the notice
// kinds it receives. An empty Sinks means no notices.
type PersonalAgentNotifySettings struct {
	Sinks []PersonalAgentNotifySink `json:"sinks"`
}

// PersonalAgentNotifySink names one connector instance and the notice kinds
// (question, approval, hand_over, ask) it receives. Its self chat is the
// instance's notify field, filled by discovery.
type PersonalAgentNotifySink struct {
	ConnectorInstanceID string   `json:"connectorInstanceId"`
	Kinds               []string `json:"kinds"`
}

// PersonalAgentExecutionModels is this assistant's helper override: the same
// default and alternatives as a workspace execution model, scoped to this
// assistant. An absent value follows the workspace, then global, choice.
type PersonalAgentExecutionModels struct {
	ProviderKind  ExecutionModelChoiceProviderKind `json:"providerKind,omitempty"`
	ProviderID    string                           `json:"providerId,omitempty"`
	Runtime       NativeRuntimeID                  `json:"runtime,omitempty"`
	Model         string                           `json:"model,omitempty"`
	WorkerGroupID string                           `json:"workerGroupId,omitempty"`
	Effort        string                           `json:"effort,omitempty"`
	Alternatives  []ExecutionModelChoice           `json:"alternatives"`
}

// PersonalAgentDeviceSettings is what the assistant may do on one device.
type PersonalAgentDeviceSettings struct {
	DeviceID    string `json:"deviceId"`
	AllowWork   bool   `json:"allowWork"`
	AllowCreate bool   `json:"allowCreate"`
}

// PersonalAgentLimits are the limits §9 still sets: only the stuck notice
// (after how long without a person's word a task is reported as possibly
// stuck). The former caps are gone; their legacy JSON fields are read as
// unknown and never written back.
type PersonalAgentLimits struct {
	StuckAfterMinutes int `json:"stuckAfterMinutes"`
}

// PersonalAgentOverview answers GET /api/personal-agent.
type PersonalAgentOverview struct {
	Agent                 *PersonalAgent         `json:"agent,omitempty"`
	HomeDeviceOnline      bool                   `json:"homeDeviceOnline"`
	SuggestedHomeDeviceID string                 `json:"suggestedHomeDeviceId,omitempty"`
	NeedsYou              *PersonalAgentNeedsYou `json:"needsYou,omitempty"`
}

// PersonalAgentNeedsYou is the part of the person's "needs you" list this
// assistant may see: the open count and the newest items for its home card.
type PersonalAgentNeedsYou struct {
	Open  int                         `json:"open"`
	Items []PersonalAgentNeedsYouItem `json:"items"`
}

// AssistantHomeUnread is whether the assistant's home conversation holds an
// answer newer than the person's last view of it (DEV-278). LastAnswerAt is
// the newest answer's time, empty before the first one.
type AssistantHomeUnread struct {
	Unread       bool   `json:"unread"`
	LastAnswerAt string `json:"lastAnswerAt,omitempty"`
}

// PersonalAgentNeedsYouItem is one row of an assistant's home card: the
// item as the needs-you page reads it, so the card says what is needed the
// way that page does, and where it came from.
type PersonalAgentNeedsYouItem struct {
	PendingItem
	From PersonalAgentNeedsYouFrom `json:"from"`
}

// PersonalAgentNeedsYouFrom is where a needs-you item came from, in names
// the person knows and never ids. Kind is one of the NeedsYouFrom values;
// Name is the chat, helper, channel, assistant or project (for a personal
// item, its connector kind); Detail the chat's project or the channel's
// conversation.
type PersonalAgentNeedsYouFrom struct {
	Kind   string `json:"kind"`
	Name   string `json:"name,omitempty"`
	Detail string `json:"detail,omitempty"`
}

// The kinds of PersonalAgentNeedsYouFrom.
const (
	NeedsYouFromAssistant = "assistant"
	NeedsYouFromHelper    = "helper"
	NeedsYouFromChannel   = "channel"
	NeedsYouFromChat      = "chat"
	NeedsYouFromIssue     = "issue"
	NeedsYouFromProject   = "project"
	NeedsYouFromPersonal  = "personal"
)

// PersonalAgentSetupInput is POST /api/personal-agent's body.
type PersonalAgentSetupInput struct {
	DeviceID string `json:"deviceId"`
	// Timezone is the browser's IANA time zone: the setting's first value.
	Timezone string `json:"timezone,omitempty"`
}

// PersonalAgentTimezoneInput is POST /api/personal-agent/timezone's body:
// the browser's IANA time zone.
type PersonalAgentTimezoneInput struct {
	Timezone string `json:"timezone"`
}

// Memory origins.
const (
	PersonalAgentMemoryStated   = "stated"
	PersonalAgentMemoryEdited   = "edited"
	PersonalAgentMemoryInferred = "inferred"
	PersonalAgentMemoryExternal = "external"
)

// Memory statuses.
const (
	PersonalAgentMemoryActive     = "active"
	PersonalAgentMemoryPending    = "pending"
	PersonalAgentMemorySuperseded = "superseded"
	PersonalAgentMemoryForgotten  = "forgotten"
)

// remember's ops.
const (
	PersonalAgentMemoryAdd    = "add"
	PersonalAgentMemoryUpdate = "update"
	PersonalAgentMemoryForget = "forget"
)

// PersonalAgentMemoryItem is one fact about the person (table pa_memory).
// Forgetting erases Content.
type PersonalAgentMemoryItem struct {
	ID     string `json:"id"`
	UserID string `json:"-"`
	// AssistantID is the assistant the record belongs to (DEV-191).
	AssistantID     string `json:"-"`
	Content         string `json:"content"`
	Origin          string `json:"origin"`
	Status          string `json:"status"`
	SourceSessionID string `json:"sourceSessionId,omitempty"`
	SourceInputID   string `json:"sourceInputId,omitempty"`
	Supersedes      string `json:"supersedes,omitempty"`
	CreatedAt       string `json:"createdAt"`
	UpdatedAt       string `json:"updatedAt"`
	VerifiedAt      string `json:"verifiedAt,omitempty"`
	// Scope is the memory layer a recalled fact is in (MemoryScopePerson or
	// MemoryScopeAssistant); empty on a legacy record.
	Scope string `json:"scope,omitempty"`
}

// PersonalAgentMemoryInput is remember's item and the panel's add and edit.
type PersonalAgentMemoryInput struct {
	ID       string `json:"id,omitempty"`
	Content  string `json:"content,omitempty"`
	Inferred bool   `json:"inferred,omitempty"`
}

// Proposal statuses.
const (
	PersonalAgentProposalPending  = "pending"
	PersonalAgentProposalAccepted = "accepted"
	PersonalAgentProposalDeclined = "declined"
	PersonalAgentProposalExpired  = "expired"
	PersonalAgentProposalApplied  = "applied"
	PersonalAgentProposalFailed   = "failed"
)

// Where a proposal was answered.
const (
	PersonalAgentViaWeb    = "web"
	PersonalAgentViaFeishu = "feishu"
	PersonalAgentViaReply  = "reply"
	// PersonalAgentViaAssistant: the assistant allowed a connector write,
	// citing the person's own words that ask for it (needs_you resolve).
	PersonalAgentViaAssistant = "assistant"
)

// PersonalAgentProposal is an action waiting for the person's yes (table
// pa_proposals). Spec is the tool's arguments, applied exactly as approved.
type PersonalAgentProposal struct {
	ID     string `json:"id"`
	UserID string `json:"-"`
	// AssistantID is the assistant the record belongs to (DEV-191).
	AssistantID string          `json:"-"`
	SessionID   string          `json:"sessionId"`
	Kind        string          `json:"kind"`
	WorkspaceID string          `json:"workspaceId,omitempty"`
	Spec        json.RawMessage `json:"spec"`
	Summary     string          `json:"summary"`
	Status      string          `json:"status"`
	CreatedAt   string          `json:"createdAt"`
	ExpiresAt   string          `json:"expiresAt"`
	DecidedAt   string          `json:"decidedAt,omitempty"`
	DecidedVia  string          `json:"decidedVia,omitempty"`
	Error       string          `json:"error,omitempty"`
}

// PersonalAgentNeedsConfirmation is a write tool's answer when the policy
// says ask; Status is always "needs_confirmation".
type PersonalAgentNeedsConfirmation struct {
	Status     string `json:"status"`
	ProposalID string `json:"proposalId"`
	Summary    string `json:"summary"`
	ExpiresAt  string `json:"expiresAt"`
}

// PersonalAgentNeedsConfirmationStatus is PersonalAgentNeedsConfirmation's
// Status.
const PersonalAgentNeedsConfirmationStatus = "needs_confirmation"

// PersonalAgentRuleChange is update_rules' change.
type PersonalAgentRuleChange struct {
	Action   string `json:"action"`
	Decision string `json:"decision"`
}

// Task statuses.
const (
	PersonalAgentTaskQueued  = "queued"
	PersonalAgentTaskRunning = "running"
	PersonalAgentTaskAsking  = "asking"
	// PersonalAgentTaskBlocked: its session waits on an approval or a
	// question asked while its turn runs (not its model service retrying,
	// which stays running).
	PersonalAgentTaskBlocked   = "blocked"
	PersonalAgentTaskDone      = "done"
	PersonalAgentTaskFailed    = "failed"
	PersonalAgentTaskCancelled = "cancelled"
)

// PersonalAgentTaskUnfinished are the statuses of a helper still at work.
var PersonalAgentTaskUnfinished = []string{PersonalAgentTaskQueued, PersonalAgentTaskRunning, PersonalAgentTaskBlocked, PersonalAgentTaskAsking}

// PersonalAgentTaskStatusOf is a helper's status from its session's.
func PersonalAgentTaskStatusOf(sessionStatus string) string {
	switch sessionStatus {
	case "completed":
		return PersonalAgentTaskDone
	case "failed":
		return PersonalAgentTaskFailed
	case "canceled":
		return PersonalAgentTaskCancelled
	case "blocked":
		return PersonalAgentTaskBlocked
	default:
		return PersonalAgentTaskRunning
	}
}

// PersonalAgentTask is work the assistant handed off and follows up (table
// pa_tasks).
type PersonalAgentTask struct {
	PersonTracked bool   `json:"-"`
	ID            string `json:"id"`
	UserID        string `json:"-"`
	// AssistantID is the assistant the record belongs to (DEV-191).
	AssistantID           string `json:"-"`
	ConversationSessionID string `json:"conversationSessionId"`
	SessionID             string `json:"sessionId,omitempty"`
	// ItemID is the item of the person's list this task helps with (pa_tasks.item_id).
	ItemID      string `json:"itemId,omitempty"`
	WorkspaceID string `json:"workspaceId"`
	Title       string `json:"title"`
	Status      string `json:"status"`
	ReadOnly    bool   `json:"readOnly"`
	CreatedAt   string `json:"createdAt"`
	UpdatedAt   string `json:"updatedAt"`
	LastEventAt string `json:"lastEventAt,omitempty"`
	EndedAt     string `json:"endedAt,omitempty"`
	StuckSince  string `json:"stuckSince,omitempty"`
	// WaitingFor, set when listed, is the name of the offline computer its
	// session is queued for; not stored.
	WaitingFor string `json:"waitingFor,omitempty"`
}

// Task event kinds.
const (
	PersonalAgentTaskEventFinished = "finished"
	PersonalAgentTaskEventFailed   = "failed"
	PersonalAgentTaskEventAsked    = "asked"
	PersonalAgentTaskEventSilent   = "silent"
)

// PersonalAgentTaskEvent is one event sent to the conversation following a
// task.
type PersonalAgentTaskEvent struct {
	TaskID      string `json:"taskId"`
	SessionID   string `json:"sessionId"`
	WorkspaceID string `json:"workspaceId"`
	Kind        string `json:"kind"`
	At          string `json:"at"`
}

// WorkspaceDigest is what the server knows of one project for one person
// (table workspace_digests): the deterministic part and the summary.
type WorkspaceDigest struct {
	UserID string `json:"-"`
	// AssistantID is the assistant the record belongs to (DEV-191).
	AssistantID    string                   `json:"-"`
	WorkspaceID    string                   `json:"workspaceId"`
	Name           string                   `json:"name"`
	Kind           string                   `json:"kind"`
	Purpose        string                   `json:"purpose"`
	DeviceID       string                   `json:"deviceId"`
	DeviceLabel    string                   `json:"deviceLabel"`
	DeviceOnline   bool                     `json:"deviceOnline"`
	AccessRole     string                   `json:"accessRole"`
	Archived       bool                     `json:"archived"`
	Unavailable    bool                     `json:"unavailable"`
	Intro          string                   `json:"intro"`
	RecentSessions []WorkspaceDigestSession `json:"recentSessions"`
	OpenIssues     []WorkspaceDigestIssue   `json:"openIssues"`
	Skills         []string                 `json:"skills"`
	Connectors     []string                 `json:"connectors"`
	// ConnectorRefs pair each connector's name with its account ("" for a
	// login the account id does not name), so a reader keeps only the ones its
	// permission package allows.
	ConnectorRefs  []DigestConnector `json:"connectorRefs,omitempty"`
	GitBranch      string            `json:"gitBranch,omitempty"`
	GitDirty       *bool             `json:"gitDirty,omitempty"`
	LastActivityAt string            `json:"lastActivityAt,omitempty"`
	// PersonActiveAt is the person's own latest chat there: a Foundry chat
	// they started or a native chat on its device, not helpers' work.
	PersonActiveAt string   `json:"personActiveAt,omitempty"`
	CompiledAt     string   `json:"compiledAt"`
	SourceRev      string   `json:"sourceRev"`
	Dirty          bool     `json:"dirty"`
	L0             string   `json:"l0"`
	Summary        string   `json:"summary"`
	RouteWhen      []string `json:"routeWhen"`
	NotWhen        []string `json:"notWhen"`
	SummarizedAt   string   `json:"summarizedAt,omitempty"`
}

type WorkspaceDigestSession struct {
	ID        string `json:"id"`
	Title     string `json:"title"`
	Status    string `json:"status"`
	UpdatedAt string `json:"updatedAt"`
}

type WorkspaceDigestIssue struct {
	ID     string `json:"id"`
	Title  string `json:"title"`
	Status string `json:"status"`
}

// WorkspaceDigestRecord is a stored digest with what the summary loop
// keeps beside it (internal/workspacedigest).
type WorkspaceDigestRecord struct {
	Digest WorkspaceDigest
	// ContentRev is what a summary reads (purpose, sessions, Issues,
	// skills, connectors, instruction files); the digest is dirty while it
	// differs from SummaryRev.
	ContentRev string
	// FilesRev is the instruction files' signature now; IntroRev the one
	// Intro was read from.
	FilesRev string
	IntroRev string
	// SummaryRev is the ContentRev the summary was written from.
	SummaryRev string
	// SummaryDueAt is when a summary is due ("" when none is).
	SummaryDueAt string
	// SummarySessionID is the summary session running, PendingRev the
	// ContentRev it was given.
	SummarySessionID string
	PendingRev       string
	// History is what the person asked there lately, in their own words:
	// the titles and first messages of its latest sessions and chats,
	// newest first. Files are its top-level entries. Both are ranking
	// evidence beyond the digest, so a project ranks by its history before
	// any summary was written.
	History []string
	Files   []string
}

// NeedsIntro reports whether the record's intro predates its instruction
// files: they changed, or none was read yet.
func (r WorkspaceDigestRecord) NeedsIntro() bool {
	return r.FilesRev != "" && r.FilesRev != r.IntroRev
}

// WorkspaceDigestStore keeps the digests (table workspace_digests): one row
// per person × workspace they can read, gone with their membership.
type WorkspaceDigestStore interface {
	// ListWorkspaceDigests lists userID's digests.
	ListWorkspaceDigests(ctx context.Context, userID string) ([]WorkspaceDigestRecord, error)
	// ListWorkspaceDigestsOf lists everyone's digests of workspaceID.
	ListWorkspaceDigestsOf(ctx context.Context, workspaceID string) ([]WorkspaceDigestRecord, error)
	// SaveWorkspaceDigest stores the deterministic part of a record and,
	// when its ContentRev is new, its SummaryDueAt. The summary, the intro
	// and a running summary session are kept (FinishWorkspaceDigestSummary,
	// SaveWorkspaceDigestIntro write them), except an intro whose files
	// are gone.
	SaveWorkspaceDigest(ctx context.Context, record WorkspaceDigestRecord) error
	// DeleteWorkspaceDigests deletes userID's digests of every workspace
	// but keep.
	DeleteWorkspaceDigests(ctx context.Context, userID string, keep []string) error
	DeleteWorkspaceDigest(ctx context.Context, userID, workspaceID string) error
	// SaveWorkspaceDigestIntro sets the intro of workspaceID's digests whose
	// instruction files are still filesRev.
	SaveWorkspaceDigestIntro(ctx context.Context, workspaceID, filesRev, intro string) error
	// DueWorkspaceDigests lists digests whose summary is due by now and not
	// running, most recently active first.
	DueWorkspaceDigests(ctx context.Context, now string, limit int) ([]WorkspaceDigestRecord, error)
	// ScheduleWorkspaceDigestSummary sets when the summary is due; "" for
	// never, unless it changes.
	ScheduleWorkspaceDigestSummary(ctx context.Context, userID, workspaceID, dueAt string) error
	// ClaimWorkspaceDigestSummary marks sessionID the summary session of a
	// digest none runs for, given its ContentRev rev; false when another
	// runs. The running session claims again with its pending rev kept.
	ClaimWorkspaceDigestSummary(ctx context.Context, userID, workspaceID, sessionID, rev string) (bool, error)
	// WorkspaceDigestForSummarySession is the digest sessionID summarizes,
	// ErrNotFound for none.
	WorkspaceDigestForSummarySession(ctx context.Context, sessionID string) (WorkspaceDigestRecord, error)
	// FinishWorkspaceDigestSummary ends sessionID's summary: with summary,
	// it is the digest's now, written from rev at at; without, the
	// previous one stays. A digest still dirty afterwards is due at
	// dueIfDirty.
	FinishWorkspaceDigestSummary(ctx context.Context, userID, workspaceID, sessionID string, summary *WorkspaceDigestSummary, rev, at, dueIfDirty string) error
	// CountDigestSessionsSince counts the summary sessions userID's
	// digests started since then.
	CountDigestSessionsSince(ctx context.Context, userID, since string) (int, error)
}

// WorkspaceDigestSummary is the JSON a digest session must answer.
type WorkspaceDigestSummary struct {
	L0        string   `json:"l0"`
	Summary   string   `json:"summary"`
	RouteWhen []string `json:"routeWhen"`
	NotWhen   []string `json:"notWhen"`
}

// DigestConnector is one login a workspace's sessions may use, by name and
// account id.
type DigestConnector struct {
	Name      string `json:"name"`
	AccountID string `json:"accountId"`
}

// DeviceDigest is what the server knows of one of the person's devices.
type DeviceDigest struct {
	DeviceID      string          `json:"deviceId"`
	Label         string          `json:"label"`
	System        string          `json:"system"`
	Online        bool            `json:"online"`
	Runtimes      []string        `json:"runtimes"`
	ModelServices []string        `json:"modelServices"`
	Resources     []string        `json:"resources"`
	Accounts      []DeviceAccount `json:"accounts"`
	// Reaches are the networks a device-held connector's check reached from
	// the device ("intranet.corp.example (Corp network)").
	Reaches []string `json:"reaches,omitempty"`
	// AssistantHere marks the computer the assistant runs on; set per reader,
	// not stored with the digest.
	AssistantHere  bool   `json:"assistantHere,omitempty"`
	WorkspaceCount int    `json:"workspaceCount"`
	CompiledAt     string `json:"compiledAt"`
}

// DeviceAccount is one of the person's logins that sessions on a device may
// use, under the assistant's permission package.
type DeviceAccount struct {
	AccountID string `json:"accountId"`
	// Label is the connector's display name, Command its program ("olk").
	Label   string `json:"label"`
	Command string `json:"command,omitempty"`
	// Identity names the account (its label or tenant), as the person sees it.
	Identity string `json:"identity,omitempty"`
	// AppName is the instance or app the account belongs to ("byte-dev OpenLark
	// (内网)"), the first tell between two logins with the same name.
	AppName string `json:"appName,omitempty"`
	// Holding is DeviceAccountHeldOnDevice (the device's own login) or
	// DeviceAccountHeldByServer (Foundry holds it).
	Holding string `json:"holding"`
	// ThroughDevice is set on a server-held account whose extension reaches
	// the outside through the device's network; empty means any computer.
	ThroughDevice bool   `json:"throughDevice,omitempty"`
	Status        string `json:"status"`
}

// Holding values of a DeviceAccount.
const (
	DeviceAccountHeldOnDevice = "device"
	DeviceAccountHeldByServer = "server"
)

// PersonalAgentRoutingDecision is one routing choice (table
// pa_routing_decisions). RequestClass, Target and Confidence take the
// values of the protocol's PersonalAgentRequestClass, RouteTarget and
// RouteConfidence.
type PersonalAgentRoutingDecision struct {
	ID     string `json:"id"`
	UserID string `json:"-"`
	// AssistantID is the assistant the record belongs to (DEV-191).
	AssistantID          string   `json:"-"`
	SessionID            string   `json:"sessionId"`
	InputID              string   `json:"inputId,omitempty"`
	Request              string   `json:"request"`
	RequestClass         string   `json:"requestClass"`
	Target               string   `json:"target"`
	WorkspaceID          string   `json:"workspaceId,omitempty"`
	Confidence           string   `json:"confidence"`
	Candidates           []string `json:"candidates"`
	Corrected            bool     `json:"corrected"`
	CorrectedWorkspaceID string   `json:"correctedWorkspaceId,omitempty"`
	CreatedAt            string   `json:"createdAt"`
}

// Action outcomes.
const (
	PersonalAgentOutcomeApplied  = "applied"
	PersonalAgentOutcomeProposed = "proposed"
	PersonalAgentOutcomeRefused  = "refused"
	PersonalAgentOutcomeFailed   = "failed"
)

// Refusals.
const (
	PersonalAgentRefusalNotAllowed = "not_allowed"
	PersonalAgentRefusalNotOwner   = "not_owner"
	PersonalAgentRefusalLimit      = "limit"
	PersonalAgentRefusalStopped    = "stopped"
	PersonalAgentRefusalInvalid    = "invalid"
	// PersonalAgentRefusalNoPlace: no computer the assistant may use has
	// what a new project needs (PersonalAgentNoPlace).
	PersonalAgentRefusalNoPlace = "no_place"
)

// PersonalAgentActionRecord is one write tool call, refused ones included,
// or one approved proposal applied (table pa_actions).
type PersonalAgentActionRecord struct {
	ID     string `json:"id"`
	UserID string `json:"-"`
	// AssistantID is the assistant the record belongs to (DEV-191).
	AssistantID  string `json:"-"`
	SessionID    string `json:"sessionId"`
	Tool         string `json:"tool"`
	ArgsSummary  string `json:"argsSummary"`
	WorkspaceID  string `json:"workspaceId,omitempty"`
	Decision     string `json:"decision,omitempty"`
	Outcome      string `json:"outcome"`
	Refusal      string `json:"refusal,omitempty"`
	ProposalID   string `json:"proposalId,omitempty"`
	ConfirmedVia string `json:"confirmedVia,omitempty"`
	Error        string `json:"error,omitempty"`
	CreatedAt    string `json:"createdAt"`
}

// PersonalAgentStore keeps the assistants' records. Every read and write
// is scoped to one assistant (assistantID, PersonalAgent.ID) that the caller
// resolved for its owner first; another assistant's record answers
// ErrNotFound.
type PersonalAgentStore interface {
	// GetPersonalAgent is the person's default assistant, ErrNotFound before
	// setup. Transitional (DEV-191 A1): callers that only know the person
	// use it until they carry an assistant id; it equals DefaultAssistant.
	GetPersonalAgent(ctx context.Context, userID string) (PersonalAgent, error)
	// GetAssistant is one assistant by id, whoever owns it: the caller checks
	// the owner.
	GetAssistant(ctx context.Context, assistantID string) (PersonalAgent, error)
	// ListAssistants are the owner's assistants, the default first, then by
	// creation.
	ListAssistants(ctx context.Context, ownerUserID string) ([]PersonalAgent, error)
	// DefaultAssistant is the owner's default assistant.
	DefaultAssistant(ctx context.Context, ownerUserID string) (PersonalAgent, error)
	// AssistantForWorkspace is the assistant whose home workspace this is.
	AssistantForWorkspace(ctx context.Context, workspaceID string) (PersonalAgent, error)
	// AssistantForHomeConversation is the assistant whose home conversation
	// this workspace holds: its current home workspace or one it left. It
	// never matches a message channel's workspace.
	AssistantForHomeConversation(ctx context.Context, workspaceID string) (PersonalAgent, error)
	// MarkAssistantHomeAnswer records that the home conversation got an
	// answer at at, keeping the newest time (DEV-278).
	MarkAssistantHomeAnswer(ctx context.Context, assistantID, at string) error
	// MarkAssistantHomeSeen moves the person's last view of the home
	// conversation to its newest answer, atomically: an answer recorded
	// after this call stays unseen.
	MarkAssistantHomeSeen(ctx context.Context, assistantID string) error
	// AssistantHomeUnread is whether the home conversation holds an answer
	// newer than its last seen point (DEV-278).
	AssistantHomeUnread(ctx context.Context, assistantID string) (AssistantHomeUnread, error)
	// AssistantForFeishuApp is the owner's assistant bound to the Feishu app,
	// ErrNotFound when the app has no explicit binding.
	AssistantForFeishuApp(ctx context.Context, ownerUserID, appID string) (PersonalAgent, error)
	// AssistantForSession is the assistant a session works for: the one
	// whose home (or former home) workspace the session is in, else the one
	// whose task (pa_tasks.session_id) or dispatched operation started it.
	// ErrNotFound for a session no assistant owns.
	AssistantForSession(ctx context.Context, sessionID string) (PersonalAgent, error)
	// CreatePersonalAgent stores a new assistant. The owner's first one is
	// their default with a package that reaches every workspace; a later one
	// (agent.IsDefault false) gets a package that reaches none until the
	// person adds them. ErrPersonalAgentExists when the workspace already
	// has an assistant, or agent.IsDefault and the owner already has one.
	CreatePersonalAgent(ctx context.Context, agent PersonalAgent) (PersonalAgent, error)
	// RenameAssistant sets the assistant's label.
	RenameAssistant(ctx context.Context, assistantID, name string) (PersonalAgent, error)
	// DeleteAssistant removes a non-default assistant and its own records
	// (memory, proposals, tasks, actions, routing decisions, list, inbox,
	// operations, run snapshots and controls, maintenance jobs, context
	// patches and its permission package); ErrAssistantIsDefault for the
	// default one. Its home workspace and sessions stay: the caller archives
	// the workspace.
	DeleteAssistant(ctx context.Context, assistantID string) error
	SavePersonalAgentSettings(ctx context.Context, assistantID string, settings PersonalAgentSettings) (PersonalAgent, error)
	// SetPersonalAgentConnectorLevels replaces the connector-account overrides
	// in the assistant's permission package. Omitted accounts use write.
	SetPersonalAgentConnectorLevels(ctx context.Context, assistantID string, levels []ConnectorAccountPermission) (PersonalAgent, error)
	// FillPersonalAgentTimezone sets the assistant's time zone to timezone
	// only while it has none: a zone the person chose is never replaced.
	FillPersonalAgentTimezone(ctx context.Context, assistantID, timezone string) (PersonalAgent, error)
	// SetPersonalAgentState switches active and stopped.
	SetPersonalAgentState(ctx context.Context, assistantID, state string) (PersonalAgent, error)
	// MovePersonalAgentHome makes workspaceID on deviceID the assistant's
	// workspace and home device.
	MovePersonalAgentHome(ctx context.Context, assistantID, workspaceID, deviceID string) (PersonalAgent, error)
	// PersonalAgentChatIntroduced reports whether the assistant's Feishu
	// direct chat on Connectors app appID was told that it took the chat
	// over; ClaimPersonalAgentChatIntroduction records it, false when it
	// already was.
	PersonalAgentChatIntroduced(ctx context.Context, assistantID, appID string) (bool, error)
	ClaimPersonalAgentChatIntroduction(ctx context.Context, assistantID, userID, appID string) (bool, error)

	// The legacy memory (pa_memory) stays the person's, shared by their
	// assistants, until memory layering (DEV-191 P2) moves it into the
	// vaults; each item records the assistant that wrote it (AssistantID).
	//
	// ListPersonalAgentMemory lists every item, forgotten ones without
	// content, newest first.
	ListPersonalAgentMemory(ctx context.Context, userID string) ([]PersonalAgentMemoryItem, error)
	GetPersonalAgentMemory(ctx context.Context, userID, id string) (PersonalAgentMemoryItem, error)
	AddPersonalAgentMemory(ctx context.Context, item PersonalAgentMemoryItem) (PersonalAgentMemoryItem, error)
	// SupersedePersonalAgentMemory marks oldID superseded and stores next,
	// which points back to it, in one transaction.
	SupersedePersonalAgentMemory(ctx context.Context, userID, oldID string, next PersonalAgentMemoryItem) (PersonalAgentMemoryItem, error)
	// ConfirmPersonalAgentMemory makes a pending or inferred item the
	// person's: active, origin edited, verified now.
	ConfirmPersonalAgentMemory(ctx context.Context, userID, id string) (PersonalAgentMemoryItem, error)
	// ForgetPersonalAgentMemory erases an item and every item it replaced.
	ForgetPersonalAgentMemory(ctx context.Context, userID, id string) error
	// ForgetAllPersonalAgentMemory erases every item; it answers how many.
	ForgetAllPersonalAgentMemory(ctx context.Context, userID string) (int, error)

	CreatePersonalAgentProposal(ctx context.Context, proposal PersonalAgentProposal) (PersonalAgentProposal, error)
	GetPersonalAgentProposal(ctx context.Context, assistantID, id string) (PersonalAgentProposal, error)
	// ListPersonalAgentProposals lists the person's proposals in these
	// statuses (all when none), newest first.
	ListPersonalAgentProposals(ctx context.Context, assistantID string, statuses []string) ([]PersonalAgentProposal, error)
	// SetPersonalAgentProposalStatus moves a proposal from one of from to
	// status; ErrPersonalAgentProposalSettled when it is in none of them.
	SetPersonalAgentProposalStatus(ctx context.Context, assistantID, id string, from []string, status, via, errText string) (PersonalAgentProposal, error)
	// ExpirePersonalAgentProposals expires the pending proposals that
	// expired before now, or every pending one when now is empty.
	ExpirePersonalAgentProposals(ctx context.Context, assistantID, now string) (int, error)

	// CreatePersonalAgentTask records a task for actor; a task linked to an
	// item records its helper's start on the item.
	CreatePersonalAgentTask(ctx context.Context, actor string, task PersonalAgentTask) (PersonalAgentTask, error)
	// ListPersonalAgentTasks lists tasks in these statuses (all when none),
	// newest first.
	ListPersonalAgentTasks(ctx context.Context, assistantID string, statuses []string) ([]PersonalAgentTask, error)
	// UpdatePersonalAgentTask saves a task's status, times, the conversation
	// it reports to and its item, for actor. Joining an item and reaching a
	// final status are recorded on that item.
	UpdatePersonalAgentTask(ctx context.Context, actor string, task PersonalAgentTask) error

	// RecordPersonalAgentAction appends an audit row with the call's
	// arguments (kept for the server, never sent) and drops rows older than
	// the retention.
	RecordPersonalAgentAction(ctx context.Context, record PersonalAgentActionRecord, args json.RawMessage) (PersonalAgentActionRecord, error)
	ListPersonalAgentActions(ctx context.Context, assistantID string, limit int) ([]PersonalAgentActionRecord, error)
	// GetPersonalAgentAction is one audit row of the assistant with its
	// arguments as recorded (the spec, for undoing a settings change),
	// ErrNotFound when the assistant has no such row.
	GetPersonalAgentAction(ctx context.Context, assistantID, actionID string) (PersonalAgentActionRecord, json.RawMessage, error)
	// PersonalAgentCreatedWorkspaces are the workspaces the assistant
	// created or registered, as a set.
	PersonalAgentCreatedWorkspaces(ctx context.Context, assistantID string) (map[string]bool, error)
	// PersonalAgentConnectorBoundBefore reports whether the assistant bound
	// the account to the workspace before.
	PersonalAgentConnectorBoundBefore(ctx context.Context, assistantID, workspaceID, accountID string) (bool, error)

	RecordPersonalAgentRoutingDecision(ctx context.Context, decision PersonalAgentRoutingDecision) (PersonalAgentRoutingDecision, error)
	ListPersonalAgentRoutingDecisions(ctx context.Context, assistantID string, limit int) ([]PersonalAgentRoutingDecision, error)

	// PersonalAgentActiveSessions are the sessions the stop switch cancels:
	// the assistant's own conversations and its tasks' sessions still
	// queued, running or blocked.
	PersonalAgentActiveSessions(ctx context.Context, agent PersonalAgent) ([]string, error)
}

// Personal Agent store refusals.
var (
	ErrPersonalAgentExists          = errors.New("this person already has an assistant")
	ErrAssistantIsDefault           = errors.New("the default assistant cannot be deleted")
	ErrPersonalAgentProposalSettled = errors.New("this proposal was already answered or has expired")
)

// WorkspaceComposerSkill is metadata for a skill offered in a composer.
type WorkspaceComposerSkill struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	Description string `json:"description,omitempty"`
	Draft       bool   `json:"draft,omitempty"`
	Package     string `json:"package,omitempty"`
}

// AssistantComposerProject describes one eligible workspace. In an item
// catalog only the item's home returns skills. The other labels disambiguate
// duplicate workspace names.
type AssistantComposerProject struct {
	ID          string                   `json:"id"`
	Name        string                   `json:"name"`
	DeviceLabel string                   `json:"deviceLabel,omitempty"`
	Offline     bool                     `json:"offline"`
	Skills      []WorkspaceComposerSkill `json:"skills"`
}

type AssistantComposerSkills struct {
	WorkspaceID string                     `json:"workspaceId"`
	Runtime     string                     `json:"runtime,omitempty"`
	Native      []WorkspaceComposerSkill   `json:"native"`
	Projects    []AssistantComposerProject `json:"projects"`
}
