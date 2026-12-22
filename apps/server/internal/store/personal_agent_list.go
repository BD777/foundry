package store

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"
)

// The person's list (docs/personal-agent.md §6): what they told their
// assistant they plan to do, are doing or have done, in their own words,
// kept by the server beside the assistant's own tasks (pa_tasks, the work
// it handed off). The assistant writes it with update_list, grounded in
// what the person wrote; the person ticks, edits and deletes items on the
// assistant's home page. An open item with a time and Remind set is a
// reminder: at that time the server tells the assistant, which tells the
// person (personalagent/assistant's list.go). Same JSON names as
// packages/protocol/src/personal-agent-list.ts.
//
// 「事项」 (DEV-258) builds on the list: an item has an owner, a summary the
// assistant keeps, an origin, a timeline (pa_item_events) and helpers (the
// pa_tasks rows with item_id). The contract is PersonalAgentItem in
// contracts/models/personal_agent.yaml.

// List item statuses.
const (
	PersonalAgentItemOpen    = "open"
	PersonalAgentItemDone    = "done"
	PersonalAgentItemDropped = "dropped"
)

// Who an item is for: the person does it, or the assistant does it through
// its helpers (pa_items.owner).
const (
	PersonalAgentItemOwnerPerson    = "person"
	PersonalAgentItemOwnerAssistant = "assistant"
)

// Where an item started (origin.kind).
const (
	PersonalAgentItemOriginWeb      = "web"
	PersonalAgentItemOriginChannel  = "channel"
	PersonalAgentItemOriginSelfChat = "self_chat"
)

// Who caused a change that an item's timeline records. Every store call
// that records one takes it explicitly.
const (
	PersonalAgentActorPerson    = "person"
	PersonalAgentActorAssistant = "assistant"
	PersonalAgentActorFoundry   = "foundry"
	// PersonalAgentActorSession is a session the person started in a
	// workspace (not their assistant), writing an item whose home is there.
	PersonalAgentActorSession = "session"
)

// Kinds of an item's timeline events (pa_item_events.kind).
const (
	PersonalAgentItemEventDeliverablesUpdated = "deliverables_updated"
	// PersonalAgentItemEventDeliverableConfirmed is history: DEV-406 removed
	// the confirmation step, so no new event has this kind.
	PersonalAgentItemEventDeliverableConfirmed = "deliverable_confirmed"
	PersonalAgentItemEventDeliverableVerified  = "deliverable_verified"
	PersonalAgentItemEventDeliverableAccepted  = "deliverable_accepted"
	PersonalAgentItemEventDeliverableRejected  = "deliverable_rejected"
	PersonalAgentItemEventCreated              = "created"
	PersonalAgentItemEventEdited               = "edited"
	PersonalAgentItemEventOwnerChanged         = "owner_changed"
	PersonalAgentItemEventStatusChanged        = "status_changed"
	PersonalAgentItemEventSummaryUpdated       = "summary_updated"
	PersonalAgentItemEventHelperStarted        = "helper_started"
	PersonalAgentItemEventHelperEnded          = "helper_ended"
	PersonalAgentItemEventArchived             = "archived"
	PersonalAgentItemEventRestored             = "restored"
	// Claimed: a session became the item's holder (detail sessionId; from
	// names the holder it replaced). Released: the holder let it go.
	PersonalAgentItemEventClaimed  = "claimed"
	PersonalAgentItemEventReleased = "released"
	// Rehomed: the item's home workspace changed (detail from and to; empty
	// is the assistant's inbox).
	PersonalAgentItemEventRehomed = "rehomed"
	// Decided: the person decided something about the item (detail decision
	// and quote, their own words; supersedes names the decided event it
	// replaces). Decisions are only appended; a later one supersedes.
	PersonalAgentItemEventDecided = "decided"
	// NeedsYouOpened: the item began waiting on the person (detail needsYouId
	// and title, what it waits for). NeedsYouAnswered: the person answered it
	// (detail needsYouId and quote, their own words).
	PersonalAgentItemEventNeedsYouOpened   = "needs_you_opened"
	PersonalAgentItemEventNeedsYouAnswered = "needs_you_answered"
	// DispatchCancelled / DispatchFailed: a dispatched step of the item
	// stopped before it was done (detail title, its stepKey; reason; and
	// sessionId, the session it reached, if any).
	PersonalAgentItemEventDispatchCancelled = "dispatch_cancelled"
	PersonalAgentItemEventDispatchFailed    = "dispatch_failed"
	// Steered: the assistant's main conversation sent the item's
	// conversation an instruction (detail sessionId, that conversation;
	// quote, the person's words it passed on).
	PersonalAgentItemEventSteered = "steered"
	// SpawnedItem: this item's conversation started another item at the
	// person's request (detail relatedItemId and title, the new item;
	// sessionId, the conversation). SpawnedFrom: the other side, on the new
	// item (relatedItemId and title, the item it came from).
	PersonalAgentItemEventSpawnedItem = "spawned_item"
	PersonalAgentItemEventSpawnedFrom = "spawned_from"
	// Report: the item's conversation told the person something (detail
	// note, refs, sessionId and inputId of the turn, deliveredTo).
	PersonalAgentItemEventReport = "report"
)

// Where a report went (detail deliveredTo), from the item's origin.
const (
	PersonalAgentItemReportHome   = "home"
	PersonalAgentItemReportFeishu = "feishu"
	PersonalAgentItemReportItem   = "item"
)

// What a report Foundry wrote itself is (detail notice, PA-37).
const (
	PersonalAgentReportNoticeReminder      = "reminder"
	PersonalAgentReportNoticeDigest        = "digest"
	PersonalAgentReportNoticeItemAttention = "item_attention"
)

// PersonalAgentItemReportNoteMaxLength is the most characters a report says.
const PersonalAgentItemReportNoteMaxLength = 1000

// PersonalAgentReport is one report event with the text of its item.
type PersonalAgentReport struct {
	Event     PersonalAgentItemEvent
	ItemTitle string
}

// Views of the items page: open, finished (done or dropped) and archived; all
// (any status, archived ones left out unless IncludeArchived) is read_list's.
const (
	PersonalAgentItemViewOpen     = "open"
	PersonalAgentItemViewFinished = "finished"
	PersonalAgentItemViewArchived = "archived"
	PersonalAgentItemViewAll      = "all"
)

const (
	// PersonalAgentItemSummaryMaxLength is the most characters an item's
	// summary holds.
	PersonalAgentItemSummaryMaxLength = 1500
	// PersonalAgentItemDecisionMaxLength is the most characters a decision
	// holds; its quote is bounded the same way.
	PersonalAgentItemDecisionMaxLength = 500
	// PersonalAgentItemPageDefault and PersonalAgentItemPageMax bound the
	// limit of ListPersonalAgentItemPage.
	PersonalAgentItemPageDefault = 50
	PersonalAgentItemPageMax     = 200
)

var (
	// ErrPersonalAgentItemInvalid wraps each item field or query the store refuses.
	ErrPersonalAgentItemInvalid = errors.New("invalid personal agent item")
	// ErrPersonalAgentItemNotArchivable is refused archiving an item that is
	// still open or has a helper running.
	ErrPersonalAgentItemNotArchivable = errors.New("an item is archived only when it is done or dropped and no helper of it is running")
)

// PersonalAgentListItem is one thing on the person's list (table pa_items).
type PersonalAgentListItem struct {
	ID     string `json:"id"`
	UserID string `json:"-"`
	// AssistantID is the assistant the record belongs to (DEV-191).
	AssistantID    string `json:"-"`
	IntentRevision int64  `json:"intentRevision,omitempty"`
	Revision       int64  `json:"revision,omitempty"`
	SourceInputID  string `json:"sourceInputId,omitempty"`
	SourceInboxID  string `json:"sourceInboxId,omitempty"`
	CaptureKey     string `json:"-"`
	CaptureHash    string `json:"-"`
	// StatusReason is used on save for the timeline event of a status change.
	StatusReason      string                 `json:"-"`
	WritingSessionID  string                 `json:"-"`
	DeliverableAction *ItemDeliverableAction `json:"-"`
	// Plan.WorkspaceID is HomeWorkspaceID as read; the store never keeps it
	// in the plan, so home has one source.
	Plan *PersonalAgentItemPlan `json:"plan,omitempty"`
	// HomeWorkspaceID is the workspace responsible for the item; empty means
	// the assistant looks after it in its own home (the inbox).
	HomeWorkspaceID string `json:"homeWorkspaceId,omitempty"`
	// HolderSessionID is the session that claimed the item and follows it
	// now; empty when none has. SavePersonalAgentItem never changes it:
	// ClaimPersonalAgentItem and ReleasePersonalAgentItem do.
	HolderSessionID string `json:"holderSessionId,omitempty"`
	// Owner is PersonalAgentItemOwnerPerson or PersonalAgentItemOwnerAssistant.
	Owner string `json:"owner"`
	// Text is the thing, short, in the person's language.
	Text string `json:"text"`
	// When is when the person said it happens, in their words ("after
	// work", "下午"); empty when they did not say.
	When string `json:"when,omitempty"`
	// At is When as a time (RFC 3339), set only when it is known.
	At string `json:"at,omitempty"`
	// Remind: the server reminds the assistant at At while it is open.
	Remind bool   `json:"remind"`
	Status string `json:"status"`
	// Summary is the assistant's running context in Markdown; Foundry never writes it.
	Summary string `json:"summary,omitempty"`
	// Quote is the person's words the item rests on.
	Quote string `json:"quote,omitempty"`
	// Origin is where the item started and the message it rests on (origin_json).
	Origin          *PersonalAgentItemOrigin `json:"origin,omitempty"`
	SourceSessionID string                   `json:"sourceSessionId,omitempty"`
	CreatedAt       string                   `json:"createdAt"`
	UpdatedAt       string                   `json:"updatedAt"`
	// ClosedAt is when it was done or dropped.
	ClosedAt string `json:"closedAt,omitempty"`
	// ArchivedAt is when it was archived; empty while it is not.
	ArchivedAt string `json:"archivedAt,omitempty"`
	// Starred is the person's mark to keep the item in sight, read from
	// StarredAt; StarredAt is when they set it, empty while it is not set.
	// SetPersonalAgentItemStarred alone changes it.
	Starred   bool   `json:"starred,omitempty"`
	StarredAt string `json:"starredAt,omitempty"`
	// RemindedAt is when the reminder for At went out.
	RemindedAt string `json:"remindedAt,omitempty"`
}

// ItemDeliverableAction is an authorized mutation, separate from editable plan data.
type ItemDeliverableAction struct {
	Kind         string
	ID           string
	Verification *PersonalAgentItemDeliverableVerificationInput
	Rejection    string
	// Unchecked is the person's accept of the deliverable's
	// UncheckedDelivery: delivered and accepted without the check.
	Unchecked bool
	// UncheckedDelivery is Foundry's record (Kind "unchecked") of a delivery
	// it refused because it could not check the files it names.
	UncheckedDelivery *PersonalAgentItemDeliverableUncheckedDelivery
}

// PersonalAgentListItemInput is the person's edit of an item on the web;
// absent fields stay as they are.
type PersonalAgentListItemInput struct {
	Reason   string                 `json:"reason,omitempty"`
	Revision *int64                 `json:"revision,omitempty"`
	Plan     *PersonalAgentItemPlan `json:"plan,omitempty"`
	Text     *string                `json:"text,omitempty"`
	When     *string                `json:"when,omitempty"`
	Status   *string                `json:"status,omitempty"`
	Owner    *string                `json:"owner,omitempty"`
	// PlanChoice is the person's choice of route, home, dependencies, outcome
	// and deliverables, merged over the plan by the assistant's EditItem.
	PlanChoice         *PersonalAgentItemPlanChoice `json:"-"`
	LegacyDeliverables bool                         `json:"-"`
}

// PersonalAgentItemPlan supplements the person's short task without
// duplicating execution state or changing what their original words meant.
type PersonalAgentItemPlan struct {
	// LegacyDeliverables identifies acceptance criteria converted for this
	// write. They have no deliverable creation metadata.
	LegacyDeliverables bool `json:"-"`

	Route        *PersonalAgentRouteDecision `json:"route,omitempty"`
	Mode         string                      `json:"mode"`
	Progress     string                      `json:"progress"`
	NextAction   string                      `json:"nextAction,omitempty"`
	WaitingFor   string                      `json:"waitingFor,omitempty"`
	WaitQuestion *ItemWaitQuestion           `json:"waitQuestion,omitempty"`
	// WaitingOn is "person" when the item waits on the person
	// (ItemWaitingOnPerson); empty when it waits on something else or nothing.
	WaitingOn    string                            `json:"waitingOn,omitempty"`
	WorkspaceID  string                            `json:"workspaceId,omitempty"`
	Dependencies []string                          `json:"dependencies,omitempty"`
	Outcome      *string                           `json:"outcome,omitempty"`
	Deliverables []PersonalAgentItemDeliverable    `json:"deliverables,omitempty"`
	WorkRefs     []PersonalAgentWorkReference      `json:"workRefs,omitempty"`
	Evidence     []PersonalAgentCompletionEvidence `json:"evidence,omitempty"`
}

// UnmarshalJSON reads legacy acceptance criteria from plan_json and update_list.
func (plan *PersonalAgentItemPlan) UnmarshalJSON(data []byte) error {
	type wirePlan PersonalAgentItemPlan
	var input struct {
		wirePlan
		Acceptance []string `json:"acceptance"`
	}
	if err := json.Unmarshal(data, &input); err != nil {
		return err
	}
	*plan = PersonalAgentItemPlan(input.wirePlan)
	if plan.Deliverables == nil {
		plan.Deliverables = DeliverablesFromAcceptance(input.Acceptance)
		plan.LegacyDeliverables = input.Acceptance != nil
	}
	return nil
}

// DeliverablesFromAcceptance upgrades the legacy list of checkable criteria.
func DeliverablesFromAcceptance(criteria []string) []PersonalAgentItemDeliverable {
	if criteria == nil {
		return nil
	}
	deliverables := make([]PersonalAgentItemDeliverable, len(criteria))
	for i, criterion := range criteria {
		criterion = strings.TrimSpace(criterion)
		text := criterion
		if runes := []rune(text); len(runes) > 200 {
			text = string(runes[:199]) + "…"
		}
		deliverables[i] = PersonalAgentItemDeliverable{
			ID: fmt.Sprintf("d%d", i+1), Text: text, DoneWhen: criterion, State: PersonalAgentItemDeliverableStatePlanned,
		}
	}
	return deliverables
}

type PersonalAgentWorkReference struct {
	Kind        string `json:"kind"`
	ID          string `json:"id"`
	WorkspaceID string `json:"workspaceId"`
	Relation    string `json:"relation"`
}

type PersonalAgentCompletionEvidence struct {
	Kind       string `json:"kind"`
	Ref        string `json:"ref"`
	Summary    string `json:"summary"`
	ObservedAt string `json:"observedAt"`
}

// PersonalAgentItemFilter selects one page of the items page.
type PersonalAgentItemFilter struct {
	// View is PersonalAgentItemViewOpen (the default), ...Finished or ...Archived.
	View string
	// Owner is PersonalAgentItemOwnerPerson or ...Assistant; empty for both.
	Owner string
	// Status is PersonalAgentItemOpen, ...Done or ...Dropped; empty for any.
	Status string
	// From and To bound updatedAt as RFC 3339 instants, the range [From, To);
	// an empty bound is open.
	From string
	To   string
	// Query matches text and summary, case-insensitively.
	Query string
	// IncludeArchived keeps archived items in every view but the archived one.
	IncludeArchived bool
	// UserID, with an empty assistantID, lists the items of all the person's
	// assistants (the person's ledger).
	UserID string
	// WorkspaceID keeps the items whose home is the workspace or that touch it
	// (a helper of the item runs there).
	WorkspaceID string
	// Inbox keeps the items without a home workspace: those the assistant
	// looks after in its own home. It excludes WorkspaceID.
	Inbox bool
	// Starred keeps only the starred items; StarredFirst lists the starred
	// items before the others, each part newest updated first.
	Starred      bool
	StarredFirst bool
	// SourceSessionIDs keeps the items whose source message is in one of
	// those sessions.
	SourceSessionIDs []string
	Limit            int
	Offset           int
	// ClosedSince, when set, replaces View: the open items and those closed at
	// or after it, the list the older /list route answered (closed_at, not
	// updatedAt). Status and Owner still narrow it; archived items are left out
	// unless IncludeArchived.
	ClosedSince string
}

// PersonalAgentItemPage is one page of items, newest-updated first, with the
// helpers of those items.
type PersonalAgentItemPage struct {
	Items []PersonalAgentListItem
	// Helpers are the helpers (pa_tasks with item_id) of the items in Items, by item.
	Helpers map[string][]PersonalAgentTask
	Total   int
	Offset  int
	// NextOffset is the offset of the next page; 0 on the last one.
	NextOffset int
}

// PersonalAgentItemRangeReport is the deterministic review of [From, To),
// built from item timestamps, status and substantive timeline events.
type PersonalAgentItemRangeReport struct {
	From   string
	To     string
	Counts PersonalAgentItemReportCounts
	Groups []PersonalAgentItemRangeGroup
	// Helpers are the helpers of the items in Groups, by item.
	Helpers map[string][]PersonalAgentTask
}

// PersonalAgentItemRangeGroup holds the items of one report category.
type PersonalAgentItemRangeGroup struct {
	Kind  PersonalAgentItemReportKind
	Items []PersonalAgentListItem
}

// PersonalAgentArchivedItem is an item the time rule archived, with the
// sessions of its helpers.
type PersonalAgentArchivedItem struct {
	AssistantID string
	ItemID      string
	SessionIDs  []string
}

// PersonalAgentListStore keeps the person's list and the daily digest's
// mark. Every call is scoped to one assistant (assistantID) but the due scans.
type PersonalAgentListStore interface {
	PersonalAgentItemSignalStore
	PersonalAgentItemEscalationStore
	// ListPersonalAgentItems lists the person's open items and those
	// closed since closedSince ("" for none), oldest first.
	ListPersonalAgentItems(ctx context.Context, assistantID, closedSince string) ([]PersonalAgentListItem, error)
	GetPersonalAgentItem(ctx context.Context, assistantID, id string) (PersonalAgentListItem, error)
	// GetPersonalAgentItemOfUser finds an item on any of the person's
	// assistants' lists.
	GetPersonalAgentItemOfUser(ctx context.Context, userID, id string) (PersonalAgentListItem, error)
	// ClaimPersonalAgentItem makes sessionID the item's holder, replacing the
	// one before, and records claimed for actor. It returns the saved item and
	// the holder it replaced ("" for none). Claiming an item already held by
	// sessionID changes nothing.
	ClaimPersonalAgentItem(ctx context.Context, actor, assistantID, id, sessionID string) (PersonalAgentListItem, string, error)
	ClaimPersonalAgentItemConversation(ctx context.Context, assistantID, id, sessionID, previousID string) (PersonalAgentListItem, string, error)
	// DecidePersonalAgentItem appends the person's decision to the item's
	// timeline for actor (detail decision, quote, supersedes) and moves its
	// revision: a decision changes what the item is. It returns the saved
	// item and the decided event's id. supersedes, when set, must name a
	// decided event of the same item.
	DecidePersonalAgentItem(ctx context.Context, actor, assistantID, id string, decision PersonalAgentItemEventDetail) (PersonalAgentListItem, string, error)
	// ReleasePersonalAgentItem clears the holder when it is sessionID and
	// records released for actor; false when sessionID did not hold it.
	ReleasePersonalAgentItem(ctx context.Context, actor, assistantID, id, sessionID string) (PersonalAgentListItem, bool, error)
	// AddPersonalAgentItem adds an item and records its created event for actor.
	AddPersonalAgentItem(ctx context.Context, actor string, item PersonalAgentListItem) (PersonalAgentListItem, error)
	// SavePersonalAgentItem stores an item's fields as given and records
	// the changes for actor; a new At clears RemindedAt.
	SavePersonalAgentItem(ctx context.Context, actor string, item PersonalAgentListItem) (PersonalAgentListItem, error)
	DeletePersonalAgentItem(ctx context.Context, assistantID, id string) error
	// SetPersonalAgentItemArchived archives a closed item no helper of which
	// runs, or restores it, recording it for actor. It returns the sessions
	// of the item's helpers, which archive and restore with it.
	SetPersonalAgentItemArchived(ctx context.Context, actor, assistantID, id string, archived bool) ([]string, error)
	// SetPersonalAgentItemStarred stars or unstars an item, the person's
	// mark; it leaves updatedAt, the revision and the timeline as they are.
	SetPersonalAgentItemStarred(ctx context.Context, assistantID, id string, starred bool) (PersonalAgentListItem, error)
	// SavePersonalAgentItemArchive saves an item as SavePersonalAgentItem
	// does and archives or restores it as SetPersonalAgentItemArchived does,
	// in one transaction: a refusal of either writes nothing. It returns the
	// saved item and the sessions of its helpers.
	SavePersonalAgentItemArchive(ctx context.Context, actor string, item PersonalAgentListItem, archived bool) (PersonalAgentListItem, []string, error)
	// RecordPersonalAgentItemSessionEvent records that the archive or restore
	// of an item took one of its helper sessions: kind archived or restored,
	// with the session.
	RecordPersonalAgentItemSessionEvent(ctx context.Context, actor, assistantID, itemID, kind, sessionID string) error
	// RecordPersonalAgentItemNeedsYouEvent records that the item began waiting
	// on the person or that they answered it: kind needs_you_opened or
	// needs_you_answered, with its detail.
	RecordPersonalAgentItemNeedsYouEvent(ctx context.Context, actor, assistantID, itemID, kind string, detail PersonalAgentItemEventDetail) error
	// RecordPersonalAgentItemSteered records that the assistant's main
	// conversation steered the item (op steer), with detail sessionId and
	// quote.
	RecordPersonalAgentItemSteered(ctx context.Context, actor, assistantID, itemID string, detail PersonalAgentItemEventDetail) error
	// RecordPersonalAgentItemReport records a report of the item's
	// conversation to the person and answers the event.
	RecordPersonalAgentItemReport(ctx context.Context, actor, assistantID, itemID string, detail PersonalAgentItemEventDetail) (PersonalAgentItemEvent, error)
	// ListPersonalAgentReports lists the assistant's report events delivered
	// to deliveredTo made at or after since (any when empty): the newest
	// limit of them, oldest first, each with its item's text as Title.
	ListPersonalAgentReports(ctx context.Context, assistantID, deliveredTo, since string, limit int) ([]PersonalAgentReport, error)
	// PersonalAgentItemsHeldBy lists the person's items sessionID holds.
	PersonalAgentItemsHeldBy(ctx context.Context, userID, sessionID string) ([]PersonalAgentListItem, error)
	ListPersonalAgentItemPage(ctx context.Context, assistantID string, filter PersonalAgentItemFilter) (PersonalAgentItemPage, error)
	// ReportPersonalAgentItems reviews [from, to), both RFC 3339 instants.
	ReportPersonalAgentItems(ctx context.Context, assistantID, from, to string) (PersonalAgentItemRangeReport, error)
	// ListPersonalAgentItemEvents lists an item's timeline, oldest first.
	ListPersonalAgentItemEvents(ctx context.Context, assistantID, itemID string) ([]PersonalAgentItemEvent, error)
	// SweepArchiveFinishedItems archives, as Foundry, the items closed at
	// least after ago with no helper running.
	SweepArchiveFinishedItems(ctx context.Context, now time.Time, after time.Duration) ([]PersonalAgentArchivedItem, error)
	// DuePersonalAgentReminders lists open items of anyone whose reminder
	// is due by now and has not gone out.
	DuePersonalAgentReminders(ctx context.Context, now string) ([]PersonalAgentListItem, error)
	// ClaimPersonalAgentReminder marks the reminder of the item's At gone
	// out; false when it already had.
	ClaimPersonalAgentReminder(ctx context.Context, assistantID, id, at string) (bool, error)
	// ListPersonalAgents lists every person's assistant.
	ListPersonalAgents(ctx context.Context) ([]PersonalAgent, error)
	// ClaimPersonalAgentDigest marks the person's daily digest of day
	// (YYYY-MM-DD) sent; false when it already was.
	ClaimPersonalAgentDigest(ctx context.Context, assistantID, day string) (bool, error)
	// ListPersonalAgentItemsAtHome lists the person's items whose home is the
	// workspace, archived and deleted ones left out, by id, with their helpers.
	ListPersonalAgentItemsAtHome(ctx context.Context, userID, workspaceID string) ([]PersonalAgentListItem, map[string][]PersonalAgentTask, error)
	// PersonalAgentItemsWereHomedIn reports whether any item, of any person,
	// has or had the workspace as its home: one is there now (archived ones
	// too), or one was rehomed away from it.
	PersonalAgentItemsWereHomedIn(ctx context.Context, workspaceID string) (bool, error)
	// ListClosedPersonalAgentItemSessions lists the closed (done or dropped)
	// items of the assistant ("" for every assistant's), or only those named
	// by itemIDs, each with the sessions that exist for it: its holder and its
	// helpers' sessions. A session that also holds or helps an open item is
	// left out, as it still serves that item. closedSince ("" for none) leaves
	// out the items closed before it.
	ListClosedPersonalAgentItemSessions(ctx context.Context, assistantID string, itemIDs []string, closedSince string) ([]PersonalAgentClosedItem, error)
}

// PersonalAgentClosedItem is a closed item and the sessions kept for it
// alone (ListClosedPersonalAgentItemSessions).
type PersonalAgentClosedItem struct {
	UserID      string
	AssistantID string
	ItemID      string
	// ClosedAt is when the item was closed: a card of its sessions raised
	// later is not the item's.
	ClosedAt   string
	SessionIDs []string
}

// PersonalAgentItemChange says an item's timeline grew or the item was
// deleted. Workspaces are the homes it concerns: its home when the change
// was recorded and, for a rehome, the home before and after.
type PersonalAgentItemChange struct {
	AssistantID string
	ItemID      string
	Workspaces  []string
	// Closed is set when this save moved the item from open to done or
	// dropped, or between those two.
	Closed bool
}

// PersonalAgentItemChangeSource tells one observer of every item change, set
// once before the store is used. The observer runs inside the change's
// transaction: it must not touch the store, only note the change.
type PersonalAgentItemChangeSource interface {
	ObservePersonalAgentItemChanges(observer func(PersonalAgentItemChange))
}

// ItemTouches are the workspaces an item touches besides its home: where its
// helpers run, each once, in the order the helpers started. It is derived
// when read, never stored.
func ItemTouches(home string, helpers []PersonalAgentTask) []string {
	var touches []string
	seen := map[string]bool{home: true, "": true}
	for _, helper := range helpers {
		if !seen[helper.WorkspaceID] {
			seen[helper.WorkspaceID] = true
			touches = append(touches, helper.WorkspaceID)
		}
	}
	return touches
}

// Routing is an explainable decision for this intent, not an access grant.
type PersonalAgentRouteDecision struct {
	Kind               string   `json:"kind"`
	Reason             string   `json:"reason"`
	Alternatives       []string `json:"alternatives,omitempty"`
	NeedsClarification bool     `json:"needsClarification"`
}

// DeliverableVerificationStale compares instants so differing subsecond
// precision in stored timestamps does not affect the verdict's freshness.
func DeliverableVerificationStale(d PersonalAgentItemDeliverable) bool {
	if d.Verification == nil {
		return false
	}
	verified, err := time.Parse(time.RFC3339Nano, d.Verification.At)
	if err != nil {
		return true
	}
	return itemTimeAfter(d.EvidenceUpdatedAt, verified) || itemTimeAfter(d.DeliveredAt, verified)
}

func itemTimeAfter(value string, reference time.Time) bool {
	at, err := time.Parse(time.RFC3339Nano, value)
	return err == nil && at.After(reference)
}
