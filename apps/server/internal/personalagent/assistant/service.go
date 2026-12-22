// Package assistant is the person's assistant at work
// (docs/personal-agent.md): who it is and what it may do
// (conversation admission, the stop switch, proposals), what its runs are
// given (its prompt and each turn's context), where it lives (setup,
// moving home), the writes its tools make (one propose-or-apply pipeline,
// RunTool, audited in pa_actions), and its work loops: the durable inbox,
// dispatched operations, maintenance reviews and the context patches they
// propose, supervision of the sessions it handed work to, the person's
// list with its reminders and daily digest, run controls, and what waited
// for a computer that comes back. Its rules and prompts are personalagent's;
// its knowledge is personalagent/knowledge; how its runs execute is
// personalagent/run.
//
// It does not know HTTP, MCP or the device wire: httpapi resolves who asks
// (Scope from the caller's session), decodes and encodes, and implements
// the ports (Ports) over its device hub, Feishu, the workspace lifecycle,
// accounts and digests. A refusal is a personalagent.Refusal, which httpapi
// answers with its status.
//
//	svc := assistant.New(st, events, assistant.Ports{…}) // one per server
//	svc.Jobs()                                       // its background loops, for the server to run
//	svc.Observers()                                  // its reactions to sessions
//	svc.ScopeFor(ctx, agent, sessionID, turn)        // what one conversation may manage
//	svc.RunTool(ctx, scope, tool, args)              // a write tool: refused, proposed or applied
//	svc.AdmitSession(ctx, input)                     // the stop switch and devices
//	svc.RunFor(ctx, session)                         // a run's instructions and turn context
//	svc.Stop(ctx, agent); svc.Resume(ctx, agent)     // one assistant's stop switch
//	svc.DecideProposal(ctx, agent, id, accept, via) // the person's answer
//
// Dependencies: store, sessions, workspacedigest, redact, personalagent and
// its flow, run and knowledge packages. It must not import httpapi.
package assistant

import (
	"bytes"
	"context"
	"encoding/json"
	"strings"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/dispatchtiming"
	"github.com/foundry-dev/foundry/apps/server/internal/personalagent"
	"github.com/foundry-dev/foundry/apps/server/internal/personalagent/assistant/itemwatch"
	"github.com/foundry-dev/foundry/apps/server/internal/personalagent/knowledge"
	"github.com/foundry-dev/foundry/apps/server/internal/personalagent/run"
	"github.com/foundry-dev/foundry/apps/server/internal/sessions"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
	"github.com/foundry-dev/foundry/apps/server/internal/workspacedigest"
)

// Store is what the assistant keeps and reads.
type Store interface {
	store.Store
	store.PendingItemStore
	store.WorkspaceChatFactsStore
	store.AccountStore
	store.OwnershipStore
	store.WorkspaceLifecycleStore
	store.ExternalAccountStore
	store.DeviceSharingStore
	store.DeviceCredentialStore
	store.DeviceRemovalStore
	store.DeviceSessionStore
	store.ActiveAgentSessionStore
	store.SessionEventWindowStore
	store.SessionRecordStore
	store.WorkStore
	store.PersonalAgentStore
	GetModelPreference(context.Context, string) (string, error)
	UpdateModelPreferenceIfCurrent(context.Context, string, string, string) (bool, error)
	store.PermissionPackageStore
	store.SessionConnectorGrantStore
	store.PersonalAgentListStore
	store.PersonalAgentInboxStore
	store.SessionInboxStore
	store.PersonalAgentRuntimeStore
	store.PersonalAgentRunControlStore
	store.PersonalAgentOperationStore
	store.HelperSessionStore
	store.PendingLinkStore
	store.PersonalAgentMaintenanceStore
	store.PersonalAgentContextPatchStore
	store.WorkspaceDigestStore
	store.KnowledgeVaultStore
	store.KnowledgeEntryStore
	store.KnowledgeLegacyTransferStore
	store.KnowledgePublicationStore
	store.FeishuIssueThreads
}

// Sessions is the session lifecycle the assistant starts, messages and
// dispatches through; *sessions.Service implements it.
type Sessions interface {
	Send(ctx context.Context, sessionID string, input store.SendAgentSessionInput, beforeDelivery func(context.Context, store.AgentSession) error) (store.AgentSession, error)
	ResolveDevice(ctx context.Context, input *store.CreateAgentSessionInput) error
	PickDevice(ctx context.Context, input *store.CreateAgentSessionInput, anyAgent bool) error
	CreateAndDispatch(ctx context.Context, input store.CreateAgentSessionInput, opts sessions.StartOptions) (store.AgentSession, error)
	DispatchOrFail(ctx context.Context, session store.AgentSession, failure func(error) string) (store.AgentSession, error)
	WaitsForDevice(session store.AgentSession) bool
	// WakeInbox tries held inbox messages again soon.
	WakeInbox()
}

// Connection is a device's registered connection as the hub holds it
// (possibly closing).
type Connection interface {
	HasCapability(capability string) bool
	// RunsSession reports whether the device says it runs the session now
	// (its hello and heartbeats, its session starts and ends).
	RunsSession(sessionID string) bool
}

// Devices is what the assistant reaches on the person's devices and knows
// of them; httpapi implements it over its device hub.
type Devices interface {
	// Connected reports whether the device is connected now.
	Connected(deviceID string) bool
	// RemoveDevice removes it and everything it owned through the same server
	// path as DELETE /api/devices/{deviceId}.
	RemoveDevice(ctx context.Context, deviceID string, stopRunningTurns bool) (store.DeviceProjection, error)
	// Connection is the device's registered connection, nil without one.
	Connection(deviceID string) Connection
	// Label is the device's name as people know it; Labels by device id.
	Label(ctx context.Context, deviceID string) string
	Labels(ctx context.Context) map[string]string
	// SharedAccounts lists, by device id, who else uses its system account.
	SharedAccounts(ctx context.Context) map[string][]string
	// Placements are the devices' labels and detected facts.
	Placements(ctx context.Context, devices []store.DeviceProjection, now time.Time) (map[string]store.DevicePlacement, error)
	// ManagedRootFolders names the folders in the device's first managed
	// root; none while it is offline.
	ManagedRootFolders(ctx context.Context, deviceID string) []string
	ReadWorkspaceFile(ctx context.Context, workspace store.WorkspaceProjection, path string) (store.WorkspaceFileRead, error)
	// WriteWorkspaceFile replaces one text file on the workspace's device;
	// DeleteWorkspaceFile removes one. They write Foundry's own files: the
	// assistant's in its home, and in a project only its .foundry/items.
	WriteWorkspaceFile(ctx context.Context, workspace store.WorkspaceProjection, path, content string) error
	DeleteWorkspaceFile(ctx context.Context, workspace store.WorkspaceProjection, path string) error
	ListWorkspaceTree(ctx context.Context, workspace store.WorkspaceProjection, path string) ([]store.WorkspaceTreeEntry, error)
	// WorkspaceGit is the git state the workspace's device inspects, when
	// it answers.
	WorkspaceGit(ctx context.Context, workspace store.WorkspaceProjection) (json.RawMessage, bool)
	// ContextPatch reads or applies a context patch on the workspace's
	// device.
	ContextPatch(ctx context.Context, workspace store.WorkspaceProjection, command store.ContextPatchCommand) (store.ContextPatchReply, error)
	// CancelExactInput stops the session's run of its current input only;
	// stopped says the device confirmed it for inputID.
	CancelExactInput(ctx context.Context, session store.AgentSession) (inputID string, stopped bool, err error)
	// AwayFor is how long the device was away before its current
	// connection; dropID tells one absence from another.
	AwayFor(deviceID string, now time.Time) (away time.Duration, dropID string, ok bool)
}

// Channel is the person's Feishu direct chat as the assistant uses it:
// proposal cards and inbox messages that came from it.
type Channel interface {
	// PersonalAgentProposalCreated posts the proposal's card in the
	// background, which shutdown waits for.
	PersonalAgentProposalCreated(proposal store.PersonalAgentProposal)
	PersonalAgentProposalChanged(proposal store.PersonalAgentProposal)
	PrepareAssistantInbox(ctx context.Context, entry store.PersonalAgentInboxEntry, workspaceID string) (string, []store.ChatAttachment, error)
	FollowAssistantInbox(ctx context.Context, entry store.PersonalAgentInboxEntry, workspaceID, sessionID string) error
	DeliverAssistantInboxResult(ctx context.Context, entry store.PersonalAgentInboxEntry, workspaceID, sessionURL string) error
	// TellPerson posts one note to the person's Feishu direct chat when
	// their settings pair one (DEV-278), titled title (the assistant's
	// generic title when empty) with a link; it answers the posted
	// message's id, "" when it posted nothing.
	TellPerson(ctx context.Context, agent store.PersonalAgent, title, note, link string) (string, error)
	// NoticeAboutItem queues the person's notice of a Needs you entry that
	// just opened, as the person's notice settings say (DEV-294).
	NoticeAboutItem(ctx context.Context, item store.PendingItem)
}

// Accounts are the accounts a workspace offers.
type Accounts interface {
	run.Accounts
	// Answer is the accounts of the workspace as a tool answers them.
	Answer(ctx context.Context, workspace store.WorkspaceProjection, userID string) map[string]any
}

// Digests are the person's workspace and device digests
// (workspacedigest.Service, built per call).
type Digests interface {
	Sync(ctx context.Context, userID string) ([]store.WorkspaceDigestRecord, error)
	// Stored are the person's digests as last refreshed, for the
	// workspaces they can read (workspacedigest.Service.Stored).
	Stored(ctx context.Context, userID string) ([]store.WorkspaceDigestRecord, error)
	// Devices are the person's computers, with the logins allows lets their
	// sessions use.
	Devices(ctx context.Context, userID string, allows func(accountID string) bool) ([]store.DeviceDigest, error)
	Digest(ctx context.Context, userID, workspaceID string) (store.WorkspaceDigest, error)
	// Refresh recomputes the digests of a workspace whose content changed.
	Refresh(ctx context.Context, workspaceID string)
	// Prime starts computing, in the background, which shutdown waits
	// for, the digests of every project the person can read.
	Prime(userID string)
	// Mentions are the terms each workspace's project file names
	// (workspacedigest.Service.Mentions).
	Mentions(ctx context.Context, workspaceIDs []string) (map[string][]workspacedigest.Mention, error)
	// Find looks a query's names up in the projects' terms
	// (workspacedigest.Service.Find).
	Find(ctx context.Context, projects []store.WorkspaceDigest, query string, offset, limit int) (workspacedigest.FindResult, error)
}

// Server is the rest of the server the assistant asks: access rules,
// built-in skills and the workspace viewers.
type Server interface {
	CanReadSession(ctx context.Context, user store.User, session store.AgentSession) bool
	CanControlSession(ctx context.Context, user store.User, session store.AgentSession) bool
	// BuiltinSkills names Foundry's built-in skills.
	BuiltinSkills() []string
	// WorkspacesChanged tells the viewers the workspace list changed.
	WorkspacesChanged()
}

// Ports are what the assistant reaches outside its domain.
type Ports struct {
	Timing     *dispatchtiming.Recorder
	Sessions   Sessions
	Devices    Devices
	Channel    Channel
	Workspaces personalagent.Workspaces
	Accounts   Accounts
	Digests    Digests
	Server     Server
	Runs       *run.Resolver
	Knowledge  *knowledge.Service
	// ArchiveSessions plans archive_session for the assistant: archiving
	// chats is the chat list's, not the assistant's.
	ArchiveSessions Planner
	// Origin is the web app's origin, for the links the assistant passes
	// on; FileTimeout bounds one device file read.
	Origin      string
	FileTimeout time.Duration
	// MessageChannels, ChannelTitle and ChannelSkills are the assistant's
	// message channels (DEV-203): their sessions, the title a channel
	// conversation's new session gets, and the channel skills written into
	// the assistant's home before each run. All optional.
	MessageChannels store.MessageChannelStore
	// ChannelTarget is where a channel conversation's turn runs; ChannelOf
	// the assistant a channel session belongs to.
	ChannelTarget func(ctx context.Context, entry store.PersonalAgentInboxEntry) (ChannelTarget, error)
	ChannelOf     func(ctx context.Context, sessionID string) (assistantID string, ok bool)
	// ArchiveItemSessions archives the helper sessions an item's archive took
	// (「事项」 DEV-258) through the session archive path, as the person, and
	// records each on the item for recordAs; it returns an error naming each
	// session it could not archive.
	ArchiveItemSessions func(ctx context.Context, recordAs, assistantID, itemID string, sessionIDs []string) error
	// RestoreItemSessions restores exactly the helper sessions the item's last
	// archive took (cascaded: its archived events, oldest first), recording
	// each for recordAs; a session the person archived since stays archived.
	RestoreItemSessions func(ctx context.Context, recordAs, assistantID, itemID string, cascaded []store.PersonalAgentItemEvent) error
}

// ChannelTarget is where a message channel's turn runs (DEV-203): the
// channel's workspace, read-only for the session, the session's title, the
// files to attach, and what to record once the session exists.
type ChannelTarget struct {
	WorkspaceID string
	Title       string
	Attachments []store.ChatAttachment
	OnSession   func(ctx context.Context, sessionID string) error
}

// Service is the person's assistant at work. Its state is what it gathers
// in memory for its conversations: task notices being coalesced and what
// waited for an offline computer (lost on restart).
type Service struct {
	timing          *dispatchtiming.Recorder
	store           Store
	messageChannels store.MessageChannelStore
	channelTarget   func(ctx context.Context, entry store.PersonalAgentInboxEntry) (ChannelTarget, error)
	channelOf       func(ctx context.Context, sessionID string) (string, bool)
	// inboxKick drains the inbox at once: a conversation's turn ended.
	inboxKick       chan struct{}
	events          sessions.ChangeNotifier
	sessions        Sessions
	devices         Devices
	channel         Channel
	workspaces      personalagent.Workspaces
	accounts        Accounts
	digests         Digests
	server          Server
	runs            *run.Resolver
	knowledge       *knowledge.Service
	archiveSessions Planner
	origin          string
	fileTimeout     time.Duration

	// OwnerWaitLimit bounds how long a dispatched step waits on a session
	// that holds its item (existing_owner_conflict, existing_owner_busy)
	// before it fails; DispatchStallNoticeAfter is how long a step waits
	// before its item's conversation is told. Zero: the defaults.
	OwnerWaitLimit           time.Duration
	DispatchStallNoticeAfter time.Duration

	// ConnectorReplay sends an accepted connector write through Foundry and
	// reports a factual detail (a created message id, say); nil when no
	// connector gateway is wired (DEV-265).
	ConnectorReplay func(ctx context.Context, proposal store.PersonalAgentProposal) (string, error)

	// SaveSettingsChecked saves a whole settings value after the checks the
	// save needs outside this package (the notice connector, DEV-298); the
	// settings handler and assistant_settings both save through it.
	SaveSettingsChecked func(ctx context.Context, agent store.PersonalAgent, settings store.PersonalAgentSettings) (store.PersonalAgent, error)

	// SaveChannel saves a message channel as the person's channel route does
	// (empty id creates one), with the same checks; ChannelInputOf reads a
	// channel's input for a patch (assistant_channels, DEV-298 S3).
	SaveChannel    func(ctx context.Context, agent store.PersonalAgent, id string, input store.MessageChannelInput, resumeFromNow bool) (store.MessageChannelView, error)
	ChannelInputOf func(ctx context.Context, agent store.PersonalAgent, id string) (store.MessageChannelInput, error)

	// archiveItemSessions and restoreItemSessions are the item ports (Ports).
	archiveItemSessions func(ctx context.Context, recordAs, assistantID, itemID string, sessionIDs []string) error
	restoreItemSessions func(ctx context.Context, recordAs, assistantID, itemID string, cascaded []store.PersonalAgentItemEvent) error

	// watch is the item escalator (item_escalation.go).
	watch *itemwatch.Watcher

	// notices gathers the events of the assistant's tasks for its
	// conversations (supervision.go).
	notices notices
	// deviceWaits keeps what the assistant could not do while a computer
	// was offline, for when it is back (device_back.go).
	deviceWaits deviceWaits
	// projectFileWrites serializes each assistant's foundry files (the index
	// and project summaries) so a stale snapshot cannot prune a newer write.
	projectFileWrites keyedMutex
	// itemFiles writes items into their homes' .foundry/items (itemfiles.go).
	itemFiles itemFileProjector
	// Upkeep sweeps and announcements are cheap but not per-drain; these
	// throttle them (maintenance.go).
	lastUpkeepSweep  time.Time
	lastUpkeepNotice time.Time
	// runControls paces the reconcile of controls still waiting
	// (run_control.go).
	runControls runControlPacing
}

// New is the assistant over st, telling events what it changes of sessions.
func New(st Store, events sessions.ChangeNotifier, ports Ports) *Service {
	s := &Service{
		timing: ports.Timing,
		store:  st, events: events, sessions: ports.Sessions, devices: ports.Devices, channel: ports.Channel,
		workspaces: ports.Workspaces, accounts: ports.Accounts, digests: ports.Digests, server: ports.Server,
		runs: ports.Runs, knowledge: ports.Knowledge, archiveSessions: ports.ArchiveSessions,
		origin: ports.Origin, fileTimeout: ports.FileTimeout,
		messageChannels: ports.MessageChannels, channelTarget: ports.ChannelTarget, channelOf: ports.ChannelOf,
		archiveItemSessions: ports.ArchiveItemSessions, restoreItemSessions: ports.RestoreItemSessions,
		inboxKick: make(chan struct{}, 1),
	}
	s.watch = itemwatch.New(st, itemLooks{s}, itemEscalations{s})
	return s
}

// Job is background work the server runs for the assistant: Run every
// Interval, the first time at once when AtStart, and at once when Kick fires.
type Job struct {
	Name     string
	Interval time.Duration
	AtStart  bool
	Run      func(ctx context.Context)
	Kick     <-chan struct{}
	OnKick   func(context.Context)
}

// Jobs are the assistant's background loops, in the order the server
// starts them; each drains its durable queue or looks for what is due.
func (s *Service) Jobs() []Job {
	return []Job{
		{"personal-agent-inbox", 2 * time.Second, true, s.DrainInbox, s.inboxKick, s.DrainInboxOnKick},
		{"personal-agent-operations", 2 * time.Second, true, s.drainOperations, nil, nil},
		{"personal-agent-run-controls", 5 * time.Second, true, s.drainRunControls, nil, nil},
		{"personal-agent-maintenance", 30 * time.Second, true, s.drainMaintenance, nil, nil},
		{"personal-agent-supervision", supervisionInterval, false, s.superviseNow, nil, nil},
		{"personal-agent-reminders", reminderInterval, false, s.sendDueReminders, nil, nil},
		{"knowledge-operations", 3 * time.Second, true, s.knowledge.Drain, nil, nil},
	}
}

// Observers are the assistant's reactions to sessions, in order: it
// follows the tasks it handed off, records its inbox's answers and keeps
// its runs' controls.
func (s *Service) Observers() []sessions.ChangeObserver {
	return []sessions.ChangeObserver{taskReactions{s}, inboxReactions{s}, runControlReactions{s}, itemWatchReactions{s}}
}

func invalid(format string, args ...any) error { return personalagent.Invalid(format, args...) }

func refuse(kind string, status int, format string, args ...any) error {
	return personalagent.Refuse(kind, status, format, args...)
}

// WebURL is path in the web app.
func (s *Service) WebURL(path string) string {
	return strings.TrimRight(s.origin, "/") + path
}

// DefaultAccount is the account the person chose for this assistant;
// "" without one.
func (s *Service) DefaultAccount(ctx context.Context, assistantID string) string {
	if assistantID == "" {
		return ""
	}
	agent, err := s.store.GetAssistant(ctx, assistantID)
	if err != nil {
		return ""
	}
	return agent.Settings.AssistantProfileID
}

func formatPATime(value time.Time) string { return value.UTC().Format(time.RFC3339Nano) }

func parsePATime(value string) (time.Time, bool) {
	parsed, err := time.Parse(time.RFC3339Nano, value)
	return parsed, err == nil
}

// encodeJSON is a tool's answer: indented, and with <, > and & as they are
// (an agent reads it, not a browser).
func encodeJSON(value any) (string, error) {
	var buffer bytes.Buffer
	encoder := json.NewEncoder(&buffer)
	encoder.SetEscapeHTML(false)
	encoder.SetIndent("", "  ")
	if err := encoder.Encode(value); err != nil {
		return "", err
	}
	return strings.TrimSuffix(buffer.String(), "\n"), nil
}
