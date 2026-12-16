package store

import "context"

// PersonalAgentItemEscalation is what Foundry did so far about one item's
// attention (personalagent/item.Escalation, table pa_item_escalations): the
// episode it acts on, keyed (item, reason, since), whom it told and when,
// and whether the person's Needs you entry for it is open. Times are RFC
// 3339, "" when unset.
type PersonalAgentItemEscalation struct {
	PersonalAgentItemRef
	UserID string
	Reason string
	Since  string
	// PreviousTier and PreviousReason are the item's activity at the last
	// look.
	PreviousTier        string
	PreviousReason      string
	SignaledAt          string
	FollowerSessionID   string
	FollowerTurnEndedAt string
	SettledAt           string
	NeedsYouOpen        bool
	Signals             int
	SignalWindowStart   string
	// IdleFactFor is the item's updated_at its last idle fact was about.
	IdleFactFor string
	UpdatedAt   string
}

// PersonalAgentItemWatch is an item the escalator looks at in its sweep.
type PersonalAgentItemWatch struct {
	PersonalAgentItemRef
	UserID string
}

// PersonalAgentItemEscalationStore keeps the escalator's state per item and
// finds the items a change concerns.
type PersonalAgentItemEscalationStore interface {
	// PersonalAgentItemEscalations reads the state of the items among refs
	// that have one.
	PersonalAgentItemEscalations(ctx context.Context, refs []PersonalAgentItemRef) (map[PersonalAgentItemRef]PersonalAgentItemEscalation, error)
	// SavePersonalAgentItemEscalation replaces an item's state.
	SavePersonalAgentItemEscalation(ctx context.Context, escalation PersonalAgentItemEscalation) error
	// NotePersonalAgentFollowerTurn records that a turn of sessionID that
	// started at startedAt ended at endedAt on each item it was told about
	// before that turn began, and names those items.
	NotePersonalAgentFollowerTurn(ctx context.Context, sessionID, startedAt, endedAt string) ([]PersonalAgentItemRef, error)
	// PersonalAgentItemsOfSessions names the items the sessions hold or help
	// with (holder, the assistant's tasks, linked helpers), each once.
	PersonalAgentItemsOfSessions(ctx context.Context, sessionIDs []string) ([]PersonalAgentItemWatch, error)
	// EscalatedPersonalAgentItems names a person's items in an open
	// escalation episode ("" userID: everyone's).
	EscalatedPersonalAgentItems(ctx context.Context, userID string) ([]PersonalAgentItemWatch, error)
	// WatchedPersonalAgentItems names the open assistant-owned items and the
	// items in an open escalation episode, for the escalator's sweep.
	WatchedPersonalAgentItems(ctx context.Context) ([]PersonalAgentItemWatch, error)
}
