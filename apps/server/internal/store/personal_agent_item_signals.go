package store

import (
	"context"
	"time"
)

// PersonalAgentItemSignalSystemSender identifies Foundry notices in the inbox.
// It is a sender label with no corresponding session row.
const PersonalAgentItemSignalSystemSender = "foundry"

// Signals by item (DEV-324). A helper tied to an item sends its signals (the
// report of an ended turn, a question, an alert, a supervision fact) to
// whoever follows the item: its holder, the session that handed the helper
// its work, or the assistant's conversation. When none of them is reachable,
// the signal waits on the item (PersonalAgentItemSignal) until a session
// claims the item or the assistant's conversation is reachable again; it then
// enters that session's inbox like any other message.

// PersonalAgentItemSignal is a signal waiting on an item for a session that
// follows it.
type PersonalAgentItemSignal struct {
	// ID is the inbox input id the signal is admitted under once it goes out.
	ID          string
	AssistantID string
	ItemID      string
	// SenderSessionID is the sending session or the system sender label.
	SenderSessionID string
	Prompt          string
	// Delivery is the inbox delivery it asks for (DeliveryTurnEnd, ...).
	Delivery string
	Source   *AgentSessionInputSource
	// MergeKey, when set, makes a newer waiting signal with the same key
	// replace this one: an alert repeated while it waits is one signal.
	MergeKey  string
	CreatedAt time.Time
	// ItemUpdatedAt is set for an idle-item fact. The queue checks that the
	// item is still idle at this update and keeps one fact per update.
	ItemUpdatedAt string
}

// PersonalAgentItemRef names an item: the assistant whose list holds it and
// its id.
type PersonalAgentItemRef struct {
	AssistantID string
	ItemID      string
}

// PersonalAgentItemSignalHandoff names the holder a fallback may replace.
type PersonalAgentItemSignalHandoff struct {
	PersonalAgentItemRef
	PreviousHolderID  string
	AllowLivePrevious bool
}

// IdlePersonalAgentItem is an open assistant-owned item with no live helper
// and no idle fact recorded for its current update.
type IdlePersonalAgentItem struct {
	PersonalAgentItemRef
	UserID         string
	Text           string
	UpdatedAt      string
	LastProgressAt string
}

// PersonalAgentItemSignalStore keeps the items the helpers of sessions other
// than the assistant work on, and the signals waiting on items.
type PersonalAgentItemSignalStore interface {
	// PersonalAgentItemForVerifier resolves the item tracked for one helper session.
	PersonalAgentItemForVerifier(ctx context.Context, userID, sessionID string) (PersonalAgentListItem, error)
	TrackPersonalAgentSession(ctx context.Context, sessionID string, item PersonalAgentListItem, signal PersonalAgentItemSignal) (PersonalAgentListItem, error)
	UntrackPersonalAgentSession(ctx context.Context, userID, sessionID, itemID string) error
	PersonalAgentSessionTracking(ctx context.Context, sessionID string) (PersonalAgentItemRef, error)
	// LinkPersonalAgentItemHelper ties a helper a session the person started
	// in a workspace created to an item (create_session or send_message
	// itemId), recording helper_started on the item it joins for actor. The
	// assistant's own helpers are tied through their task (pa_tasks.item_id)
	// instead, which also counts them as its work.
	LinkPersonalAgentItemHelper(ctx context.Context, actor, assistantID, itemID, sessionID string) error
	// PersonalAgentItemOfHelper is the item a helper is tied to by
	// LinkPersonalAgentItemHelper; ErrNotFound for none.
	PersonalAgentItemOfHelper(ctx context.Context, sessionID string) (PersonalAgentItemRef, error)
	// SetPersonalAgentItemHelperStatus follows a linked helper's session: its
	// status (queued, running, asking or final, as the assistant's tasks) and,
	// once final, when it ended. Reaching a final status records helper_ended
	// on its item, as Foundry; any other change only tells its item. A session
	// that is no linked helper changes nothing.
	SetPersonalAgentItemHelperStatus(ctx context.Context, sessionID, status, endedAt string) error
	// ListPersonalAgentItemHelpers lists the helpers of an item, oldest first:
	// the assistant's tasks on it (pa_tasks.item_id) and the helpers linked to
	// it (pa_item_helpers), a session once.
	ListPersonalAgentItemHelpers(ctx context.Context, assistantID, itemID string) ([]PersonalAgentTask, error)
	// ListIdlePersonalAgentItems takes either an item ref to check after a
	// helper ends, or an empty ref and a cutoff for the idle sweep.
	ListIdlePersonalAgentItems(ctx context.Context, ref PersonalAgentItemRef, cutoff time.Time) ([]IdlePersonalAgentItem, error)
	// MarkPersonalAgentItemAnswer keeps the newest answer time of an
	// item's own conversation; MarkPersonalAgentItemSeen moves the person's
	// last look at it to that answer; PersonalAgentItemAnswers reads both
	// (DEV-419).
	MarkPersonalAgentItemAnswer(ctx context.Context, assistantID, itemID, at string) error
	MarkPersonalAgentItemSeen(ctx context.Context, assistantID, itemID string) (PersonalAgentItemAnswer, error)
	PersonalAgentItemAnswers(ctx context.Context, assistantID string, itemIDs []string) (map[string]PersonalAgentItemAnswer, error)
	// LatestPersonalAgentItemProgress is when the item's work last moved:
	// its latest helper, status, summary, deliverable, decision, edit or
	// Needs you event, or a save by the assistant or the person (a plan
	// change included); not Foundry's claims, releases or rehoming. Zero
	// when none.
	LatestPersonalAgentItemProgress(ctx context.Context, assistantID, itemID string) (time.Time, error)
	// QueuePersonalAgentItemSignal keeps a signal on its item. One with an id
	// already kept changes nothing; one with a merge key replaces the waiting
	// signals with that key. It reports whether it was kept anew.
	QueuePersonalAgentItemSignal(ctx context.Context, signal PersonalAgentItemSignal) (bool, error)
	// WaitingPersonalAgentItemSignals lists an item's waiting signals, oldest
	// first.
	WaitingPersonalAgentItemSignals(ctx context.Context, assistantID, itemID string) ([]PersonalAgentItemSignal, error)
	// ItemsWithWaitingSignals lists the items that have waiting signals.
	ItemsWithWaitingSignals(ctx context.Context, limit int) ([]PersonalAgentItemRef, error)
	// DeliverPersonalAgentItemSignal admits a waiting signal (named by its
	// inbox input ID) and records the recipient in the same transaction.
	// Only one recipient can take the signal.
	// A fallback handoff replaces the unavailable holder in that transaction.
	DeliverPersonalAgentItemSignal(ctx context.Context, item SessionInboxItem, at time.Time, handoff *PersonalAgentItemSignalHandoff) (SessionInboxAdmission, bool, error)
	// MarkPersonalAgentItemSignalSent marks a waiting signal delivered to
	// recipientID (when recipientID ran the signal directly as its opening
	// turn) and applies any fallback holder handoff in the same transaction.
	MarkPersonalAgentItemSignalSent(ctx context.Context, signalID, recipientID string, at time.Time, handoff *PersonalAgentItemSignalHandoff) (bool, error)
}

// PersonalAgentItemAnswer is whether an item's own conversation holds an
// answer the person has not looked at (DEV-419): state, not a judgement of
// the answer.
type PersonalAgentItemAnswer struct {
	AnswerAt string `json:"answerAt,omitempty"`
	Unread   bool   `json:"answerUnread"`
}
