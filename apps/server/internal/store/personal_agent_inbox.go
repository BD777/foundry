package store

import (
	"context"
	"errors"
)

var ErrPersonalAgentRevision = errors.New("personal agent record changed; read its current revision")

// ErrInboxRetryNotSettled: a message's last attempt is not confirmed finished
// on its device, so it cannot be retried yet (DEV-254).
var ErrInboxRetryNotSettled = errors.New("the last attempt is not confirmed finished yet")

// ErrInboxNotRetryable: a message is no longer in a state a retry starts from
// (DEV-254).
var ErrInboxNotRetryable = errors.New("this message cannot be retried in its current state")

// PersonalAgentInboxEntry is an authenticated input received independently of
// the assistant's device or model. Text and source identity never change.
// Delivered means its input exists in a session, not that its intent is done.
type PersonalAgentInboxEntry struct {
	ID       string `json:"id"`
	RootID   string `json:"rootId"`
	Timezone string `json:"timezone,omitempty"`
	UserID   string `json:"-"`
	// AssistantID is the assistant the record belongs to (DEV-191).
	AssistantID         string                    `json:"-"`
	Origin              *PersonalAgentInboxOrigin `json:"-"`
	Channel             string                    `json:"channel"`
	MessageID           string                    `json:"messageId"`
	Text                string                    `json:"text"`
	Status              string                    `json:"status"`
	Revision            int64                     `json:"revision"`
	InputID             string                    `json:"inputId"`
	SessionID           string                    `json:"sessionId,omitempty"`
	WaitingReason       string                    `json:"waitingReason,omitempty"`
	LeaseUntil          string                    `json:"-"`
	CreatedAt           string                    `json:"createdAt"`
	UpdatedAt           string                    `json:"updatedAt"`
	ResultStatus        string                    `json:"resultStatus,omitempty"`
	ResultText          string                    `json:"resultText,omitempty"`
	ResultError         string                    `json:"resultError,omitempty"`
	ResultTruncated     bool                      `json:"resultTruncated,omitempty"`
	NotificationPending bool                      `json:"-"`
	// DismissedBy and DismissedAt record the person who gave up on the
	// message ("不再处理"): its state is cancelled, and it no longer counts
	// as unprocessed. Empty until then.
	DismissedBy string `json:"dismissedBy,omitempty"`
	DismissedAt string `json:"dismissedAt,omitempty"`
	// Attachments uploaded for a web message, delivered with its turn and
	// kept across retries. A channel message's files come from its origin.
	Attachments []ChatAttachment `json:"attachments,omitempty"`
	// Annotations are the answer passages a web message annotates; its text
	// already carries their wrapper, so they are display structure only.
	Annotations []SessionInputAnnotation `json:"annotations,omitempty"`
	// ItemID is the item a message in the item's conversation is about
	// (DEV-340); empty for the assistant's home. Its conversation continues
	// only with the messages of the same item.
	ItemID string `json:"itemId,omitempty"`
	// WorkspaceRef records the person's selection in the home composer.
	// The visible message is the input the Assistant reads.
	WorkspaceRef string `json:"workspaceRef,omitempty"`
}

// Channel routing and resource references are server-owned provenance, never
// parameters accepted from the Web or a model. No attachment bytes or secrets.
type PersonalAgentInboxOrigin struct {
	AppID           string                       `json:"appId"`
	ChatID          string                       `json:"chatId"`
	MessageID       string                       `json:"messageId"`
	RootMessageID   string                       `json:"rootMessageId,omitempty"`
	ThreadSessionID string                       `json:"threadSessionId,omitempty"`
	Resources       []PersonalAgentInboxResource `json:"resources,omitempty"`
}

type PersonalAgentInboxResource struct {
	Key   string `json:"key"`
	Type  string `json:"type"`
	Name  string `json:"name,omitempty"`
	Label string `json:"label,omitempty"`
}

type PersonalAgentInboxCapture struct {
	MessageID   string                   `json:"messageId"`
	Text        string                   `json:"text"`
	Attachments []ChatAttachment         `json:"attachments,omitempty"`
	Annotations []SessionInputAnnotation `json:"annotations,omitempty"`
	// ItemID makes the message one for an item's conversation (DEV-340).
	ItemID       string `json:"itemId,omitempty"`
	WorkspaceRef string `json:"workspaceRef,omitempty"`
}

type PersonalAgentInboxAction struct {
	Action    string `json:"action"`
	Revision  int64  `json:"revision"`
	RequestID string `json:"requestId"`
}

// PersonalAgentInboxStore is a module-scoped contract; it does not enlarge the
// core Store interface. A capture and all subsequent updates are durable.
type PersonalAgentInboxStore interface {
	CapturePersonalAgentInbox(context.Context, PersonalAgentInboxEntry) (PersonalAgentInboxEntry, error)
	GetPersonalAgentInbox(context.Context, string, string) (PersonalAgentInboxEntry, error)
	ListPersonalAgentInbox(context.Context, string, int) ([]PersonalAgentInboxEntry, error)
	ListPersonalAgentConversationInbox(ctx context.Context, assistantID, itemID string, limit int) ([]PersonalAgentInboxEntry, error)
	DuePersonalAgentInbox(context.Context, string, int) ([]PersonalAgentInboxEntry, error)
	PersonalAgentInboxAwaitsTurn(ctx context.Context, assistantID, itemID string) (bool, error)
	ReleasePersonalAgentInboxBusy(ctx context.Context, assistantID, itemID string) error
	SavePersonalAgentInbox(context.Context, PersonalAgentInboxEntry) (PersonalAgentInboxEntry, error)
	PersonalAgentInboxSession(context.Context, string, string) (string, error)
	// PersonalAgentItemInboxSession is the session an item's conversation
	// continues in: keyed by assistant, channel and item (DEV-340).
	PersonalAgentItemInboxSession(ctx context.Context, assistantID, channel, itemID string) (string, error)
	// PersonalAgentItemConversationSessions are the sessions any part of an
	// item's conversation ran in, keyed by assistant (DEV-340).
	PersonalAgentItemConversationSessions(ctx context.Context, assistantID, userID, itemID string) (map[string]bool, error)
	// PersonalAgentConversationItem returns the item binding from a session's
	// receipts or its current input, including before the first receipt.
	PersonalAgentConversationItem(ctx context.Context, assistantID, sessionID, inputID string) (string, error)
	PersonalAgentInboxByInput(context.Context, string, string) (PersonalAgentInboxEntry, error)
	PendingPersonalAgentInboxNotifications(context.Context, string, int) ([]PersonalAgentInboxEntry, error)
	UnresolvedPersonalAgentInboxResults(context.Context, int) ([]PersonalAgentInboxEntry, error)
	RetryPersonalAgentInbox(context.Context, string, string, int64, PersonalAgentInboxEntry) (PersonalAgentInboxEntry, error)
	DismissPersonalAgentInbox(context.Context, string, string, int64, string) (PersonalAgentInboxEntry, error)
	// Conversation breaks (DEV-336).
	RequestConversationBreak(context.Context, ConversationBreak) (ConversationBreak, error)
	PendingConversationBreak(context.Context, string) (ConversationBreak, error)
	RecordConversationBreak(context.Context, ConversationBreak) (ConversationBreak, error)
	ConversationBreakBefore(context.Context, string) (ConversationBreak, error)
	ConversationBreakAfter(context.Context, string) (ConversationBreak, error)
	ListConversationBreaks(context.Context, string, int) ([]ConversationBreak, error)
	AgentSessionContextSize(context.Context, string) (AgentSessionContextSize, error)
	AgentSessionConversationTail(context.Context, string) (string, error)
}

// ConversationBreak is where the assistant's conversation went on in a new
// session (DEV-336): SessionID is the part it ended, NextSessionID the one
// it started (empty while it is only asked for), and why.
type ConversationBreak struct {
	SessionID   string `json:"sessionId"`
	AssistantID string `json:"-"`
	// Reason is a rollover reason (idle, context_full, assistant, person,
	// model_changed, restarted).
	Reason string `json:"reason"`
	// Note is the assistant's handoff for the next part (reason assistant).
	Note          string `json:"note,omitempty"`
	RequestedAt   string `json:"requestedAt,omitempty"`
	NextSessionID string `json:"nextSessionId,omitempty"`
	// IdleSeconds is how long the conversation was quiet before the next
	// part; ContextTokens the ended part's context size.
	IdleSeconds   int64  `json:"idleSeconds,omitempty"`
	ContextTokens int64  `json:"contextTokens,omitempty"`
	At            string `json:"at,omitempty"`
}
