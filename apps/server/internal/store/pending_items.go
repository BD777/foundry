package store

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"strconv"
	"strings"
)

// A pending item is something that waits for the person (DEV-079): in a
// session, a question an Agent asked, an Issue's question, a turn that
// failed, or a permission its runtime refused; outside any session
// (DEV-125), a connected account to authorize again or a device's sign-in
// that expired. Foundry finds them in what it already records; it never
// asks an Agent for them.
const (
	PendingSourceQuestion      = "question"
	PendingSourceIssueQuestion = "issue_question"
	PendingSourceTurnFailed    = "turn_failed"
	PendingSourceNeedsHands    = "needs_hands"
	// PendingSourceAccount: a connected account that needs authorizing again.
	PendingSourceAccount = "account"
	// PendingSourceConnector: a device-held connector whose sign-in expired.
	PendingSourceConnector = "connector"
	// PendingSourceHelperStuck: a helper the assistant handed work to that
	// cannot reach its model service or ran past the person's stuck limit.
	PendingSourceHelperStuck = "helper_stuck"
	// PendingSourceBundleUpdate: a bundle update that stopped (DEV-154),
	// for whoever follows the repository: its rule is the rollout's state,
	// rolled_back (the canary's check failed) or failed (its install did).
	PendingSourceBundleUpdate = "bundle_update"
	// PendingSourceMessageChannel: a message channel needs the person
	// (DEV-203): messages held over its limit, or a gap in its feed.
	PendingSourceMessageChannel = "message_channel"
	// PendingSourceAssistantInbox: a message saved for the person's
	// assistant was not processed (DEV-254): its attempt failed, or it waits
	// on something only the person can fix (the computer offline, a paused
	// assistant, an account to check). Its rule is the waiting reason.
	PendingSourceAssistantInbox = "assistant_inbox"
	// PendingSourceProjectUpkeep and PendingSourceMemoryUpkeep are retired
	// (DEV-256 made them; they left Needs you): suggested file changes are
	// decided on the project's page and memory reviews in the assistant's
	// settings. Kept to read and close the rows written before.
	PendingSourceProjectUpkeep = "project_upkeep"
	PendingSourceMemoryUpkeep  = "memory_upkeep"
	// PendingSourceConnectorWrite: a connector write outside what the
	// session was granted waits for the person's answer (DEV-265). One item
	// per proposal; answering it allows or refuses that exact request.
	PendingSourceConnectorWrite = "connector_write"
	// PendingSourceNotice: something the assistant's session told the
	// person that needed no decision or answer (DEV-278, needs_you op tell).
	// Retired by item reports (PA-36): no new rows; the written ones stay
	// readable and the person dismisses them.
	PendingSourceNotice = "notice"
	// PendingSourceAssistantQuestion: a question the assistant asks the person
	// itself (needs_you ask, DEV-293). It does not wait: the person's answer
	// comes back to the asking conversation as a Foundry message.
	PendingSourceAssistantQuestion = "assistant_question"
	// PendingSourceItemWait: an open item whose plan says it waits on the
	// person (ItemWaitsOnPerson). The session that keeps the item wrote it;
	// Foundry only lists it. The person's answer goes where the item's signals
	// go, and the item's timeline records it.
	PendingSourceItemWait = "item_wait"
	// PendingSourceReminder: a scheduled reminder for one of the person's items
	// that came due (DEV-357). Surfaces in Needs you rather than injecting into
	// the assistant's home chat stream.
	PendingSourceReminder = "reminder"
	// PendingSourceDigest: the assistant's daily digest of open items and work
	// (DEV-357). Surfaces in Needs you rather than injecting into the assistant's
	// home chat stream.
	PendingSourceDigest = "digest"
	// PendingSourceItemDone: an item the assistant or a session marked done
	// (DEV-415). Retired by item reports (PA-36): its conversation reports
	// the result; the written rows stay readable and still resolve when the
	// item reopens or is deleted.
	PendingSourceItemDone = "item_done"
	// PendingSourceItemAttention: an item that needed attention, whose
	// follower was told and that still needs it after the follower's turn
	// (DEV-422, personalagent/item.Escalate). One entry per episode, keyed
	// (item, reason, since); it resolves itself once the item settles. It
	// names its item (WaitItemID) but is not a request of the item's own: the
	// item's activity stays attention while it is open.
	PendingSourceItemAttention = "item_attention"
)

// ItemAttentionPendingKey is the Needs you key of one attention episode of
// an item.
func ItemAttentionPendingKey(itemID, reason, since string) string {
	return "item_attention:" + itemID + ":" + reason + ":" + since
}

// ItemDonePendingKey is the Needs you key of an item's completion notice.
func ItemDonePendingKey(itemID string) string { return "item_done:" + itemID }

// ItemWaitingOnPerson is plan.waitingOn for an item that waits on the person.
const ItemWaitingOnPerson = "person"

// ItemWaitsOnPerson reports whether an item waits on the person: open, and its
// plan's progress waiting, waitingOn person and waitingFor saying what for.
func ItemWaitsOnPerson(item PersonalAgentListItem) bool {
	return item.Status == PersonalAgentItemOpen && item.ArchivedAt == "" && item.Plan != nil &&
		item.Plan.Progress == "waiting" && item.Plan.WaitingOn == ItemWaitingOnPerson &&
		strings.TrimSpace(item.Plan.WaitingFor) != ""
}

// ItemWaitKey is the key of an item's wait on the person: the item and what it
// waits for, so a changed question is a new request and the same question
// answered once is not asked again.
func ItemWaitKey(itemID string, plan *PersonalAgentItemPlan) string {
	prompt := []byte(strings.TrimSpace(plan.WaitingFor))
	if question := plan.WaitQuestion; question != nil {
		// Frame both fields to distinguish a structured wait from prose, including
		// when an option changes and the prompt remains the same.
		data, _ := json.Marshal(struct {
			Prompt   string
			Question *ItemWaitQuestion
		}{string(prompt), question})
		prompt = append([]byte{0}, data...)
	}
	sum := sha256.Sum256(prompt)
	return "item_wait:" + itemID + ":" + hex.EncodeToString(sum[:8])
}

func (q *ItemWaitQuestion) AllowsOther() bool {
	return q.AllowOther == nil || *q.AllowOther
}

// ItemWaitWasHandled reports whether reconciliation must keep this wait closed.
func ItemWaitWasHandled(item PendingItem) bool {
	if item.Source != PendingSourceItemWait || item.State == PendingOpen {
		return false
	}
	switch item.Outcome {
	case PendingOutcomePersonAnswered, PendingOutcomePersonDismissedNotNeeded, PendingOutcomePersonAbandoned:
		return true
	default:
		return false
	}
}

// Who handles an open item (docs/assistant-orchestration.md §h): the
// person, or their assistant, which answers or retries its own helpers'
// items and hands the rest to the person with a note.
const (
	PendingHandlerPerson    = "person"
	PendingHandlerAssistant = "assistant"
)

// Why an item the assistant handled went to the person: it handed it over,
// it was stopped, or its computer was offline when the person looked.
const (
	PendingHandedByAssistant = "assistant"
	PendingHandedStopped     = "assistant_stopped"
	PendingHandedOffline     = "assistant_offline"
	// PendingHandedTimeout is historical: the old 10-minute deadline handed
	// an item to the person; Foundry no longer makes that decision. Kept to
	// read rows written before it was removed.
	PendingHandedTimeout = "assistant_timeout"
)

// PendingRuleHandedOver marks an item the assistant made for a helper
// session that asked without a question card.
const PendingRuleHandedOver = "handed_over"

// PendingRuleHeld marks a question in the person's own chat that held its turn
// while the runtime waited (no TranscriptMessage.delivery). It stays open after
// the runtime stops waiting: the person's answer, or any message of theirs in
// the chat, is the chat's next input.
const PendingRuleHeld = "held"

// PendingRetiredSources no longer wait for the person: they are left out of
// every visible list and count, and their open rows were closed.
var PendingRetiredSources = []string{PendingSourceProjectUpkeep, PendingSourceMemoryUpkeep}

// PendingPersonal reports whether a source's items belong to the person
// rather than a workspace: they have no workspace, session or Issue.
func PendingPersonal(source string) bool {
	return source == PendingSourceAccount || source == PendingSourceConnector || source == PendingSourceBundleUpdate
}

// The states of a pending item. Open waits for the person; the others are
// resolved, and any of them may be opened again.
const (
	PendingOpen       = "open"
	PendingReplied    = "replied"
	PendingSuperseded = "superseded"
	PendingDone       = "done"
	PendingDismissed  = "dismissed"
	// PendingAbandoned: the person dropped what the item asks about; it is
	// neither settled (done) nor somebody else's (dismissed).
	PendingAbandoned = "abandoned"
)

// Why an item was resolved automatically. The detail says which condition
// made it moot; the reason is the stable value people and metrics use.
const (
	PendingResolutionAutoResolved = "auto_resolved"
	PendingResolutionMerged       = "merged"
)

// How an item ended. Outcome is the final result for the person; the
// escalation outcome is replaced if the person later answers or dismisses
// the item, while HandedReason keeps the escalation reason.
const (
	PendingOutcomeAssistantAnswered        = "assistant_answered"
	PendingOutcomeHandedOver               = "handed_over"
	PendingOutcomeEscalatedTimeout         = "escalated_timeout"
	PendingOutcomeAutoResolved             = "auto_resolved"
	PendingOutcomePersonAnswered           = "person_answered"
	PendingOutcomePersonDismissedNotNeeded = "person_dismissed_not_needed"
	PendingOutcomePersonAbandoned          = "person_abandoned"
	// PendingOutcomeWithdrawn: the assistant withdrew its own question
	// (needs_you resolve on an assistant_question item) before anyone answered.
	PendingOutcomeWithdrawn = "withdrawn"
	// PendingOutcomeAssistantClosed: the assistant closed a helper's item with
	// a reason and no answer (needs_you resolve with reason); CloseReason says why.
	PendingOutcomeAssistantClosed = "assistant_closed"
	// PendingOutcomeItemClosed: the list item the card existed for was closed
	// (done or dropped), so Foundry settled it: a rule about the item's
	// structure, not a judgement about the card's words.
	PendingOutcomeItemClosed = "item_closed"
)

// PendingFailureCategory names the root cause a turn_failed item groups by.
const (
	PendingFailureQuotaExhausted      = "quota_exhausted"
	PendingFailureRateLimited         = "rate_limited"
	PendingFailureProviderUnavailable = "provider_unavailable"
	PendingFailureProviderMismatch    = "provider_mismatch"
	PendingFailureHostStopped         = "host_stopped"
	PendingFailureOther               = "other"
)

// PendingItem is one thing waiting for the person, with the words its
// source wrote: the question, the failure, the tool's output.
type PendingItem struct {
	ID     string `json:"id"`
	UserID string `json:"-"`
	// AssistantID is the assistant the record belongs to (DEV-191).
	AssistantID string `json:"assistantId,omitempty"`
	WorkspaceID string `json:"workspaceId"`
	SessionID   string `json:"sessionId,omitempty"`
	IssueID     string `json:"issueId,omitempty"`
	// EventID and MessageID name where it was found in the session's
	// transcript; MessageID is the transcript message a link opens at.
	EventID   string `json:"eventId,omitempty"`
	MessageID string `json:"messageId,omitempty"`
	Source    string `json:"source"`
	// Rule is "permission" on a needs_hands item (rows from before the
	// tool-output rules were removed may name sudo, login, ...); on a
	// question, PendingRuleHeld when it held the turn.
	Rule string `json:"rule,omitempty"`
	// Key is the source's identity: a source that reports the same thing
	// again (the same question, another failure with the same root cause)
	// adds an occurrence to the open item instead of a second item.
	Key   string `json:"-"`
	State string `json:"state"`
	Title string `json:"title"`
	// Excerpt is the source's own words; Context, when set, is the text
	// around it (the answer that asked, the command that failed).
	Excerpt   string          `json:"excerpt"`
	Context   string          `json:"context,omitempty"`
	Questions []AgentQuestion `json:"questions,omitempty"`
	// AskedInputID is the input of the assistant's turn that asked (an
	// assistant_question): with SessionID it names the reply of that turn,
	// which the card links to (DEV-419).
	AskedInputID string `json:"askedInputId,omitempty"`
	// Refs are the documents an assistant's question points the person to
	// before they answer: the ones it named, or its item's delivered ones.
	Refs            []PersonalAgentItemDeliverableRef `json:"refs,omitempty"`
	Options         []string                          `json:"options,omitempty"`
	Recommendation  string                            `json:"recommendation,omitempty"`
	Occurrences     int                               `json:"occurrences"`
	QuestionDetails *PendingQuestionDetails           `json:"questionDetails,omitempty"`
	// Approval says a question asks for approval: its options are Approve and
	// Deny, and a reply that is neither does not decide it (DEV-294).
	Approval bool `json:"approval,omitempty"`
	// Detail is what an approval asks about, as the prompt showed it: the
	// command, or the changes (Markdown, trimmed to pendingContextLimit).
	Detail string `json:"detail,omitempty"`
	// Count is how many things waited for the person, on the retired upkeep
	// items (their undecided suggestions); kept to read those rows.
	Count int `json:"count,omitempty"`
	// FailureCategory, FailureProvider and FailureAccountID form a
	// turn_failed item's root-cause key. FailureSessions are every session
	// whose terminal failure contributed to it, and FailureResetAt is the
	// provider's own reset time when the failure named one.
	FailureCategory  string   `json:"failureCategory,omitempty"`
	FailureProvider  string   `json:"failureProvider,omitempty"`
	FailureAccountID string   `json:"failureAccountId,omitempty"`
	FailureResetAt   string   `json:"failureResetAt,omitempty"`
	FailureSessions  []string `json:"failureSessions,omitempty"`
	// WaitItemID is the list item an item_wait entry stands for.
	AnswerSessionID string            `json:"answerSessionId,omitempty"`
	WaitItemID      string            `json:"waitItemId,omitempty"`
	WaitQuestion    *ItemWaitQuestion `json:"waitQuestion,omitempty"`
	// ConnectorWrite is what a connector-write item asks the person to
	// decide (DEV-265), in structured form so the page words it locally.
	ConnectorWrite *PendingConnectorWriteDetail `json:"connectorWrite,omitempty"`
	// Handler is who handles it while open: PendingHandlerPerson (also when
	// empty) or PendingHandlerAssistant.
	Handler string `json:"handler,omitempty"`
	// Answer is the text an answered item was closed with, as the helper or
	// the person received it (trimmed to PendingAnswerLimit characters), and
	// AnsweredBy who gave it (PendingAnsweredBy*).
	AnswerReason string `json:"answerReason,omitempty"`
	Answer       string `json:"answer,omitempty"`
	AnsweredBy   string `json:"answeredBy,omitempty"`
	// CloseReason is why the assistant closed the item without an answer
	// (outcome assistant_closed), trimmed to PendingAnswerLimit characters.
	CloseReason string `json:"closeReason,omitempty"`
	// Note is what the assistant told the person when it handed the item
	// over; HandedReason why it went to the person (PendingHanded*), and
	// HandedAt when.
	Note         string `json:"note,omitempty"`
	HandedReason string `json:"handedReason,omitempty"`
	HandedAt     string `json:"handedAt,omitempty"`
	// HandedInputID is the input of the assistant's turn that handed the
	// item to the person (DEV-279): a channel message's reaction waits only
	// for the hand-overs its own turn made. Rows handed over before it was
	// recorded have none.
	HandedInputID string `json:"handedInputId,omitempty"`
	// DeadlineAt is historical: the old 10-minute hand-over time, kept for
	// rows written before Foundry stopped making that decision.
	// AcknowledgedAt records that the assistant read the item with needs_you;
	// NotifiedAt records that the arrival notice reached its conversation.
	DeadlineAt     string `json:"deadlineAt,omitempty"`
	AcknowledgedAt string `json:"acknowledgedAt,omitempty"`
	NotifiedAt     string `json:"-"`
	CreatedAt      string `json:"createdAt"`
	UpdatedAt      string `json:"updatedAt"`
	ResolvedAt     string `json:"resolvedAt,omitempty"`
	// ResolutionReason is auto_resolved for a condition that made the item
	// moot, merged when an older item was combined into a root-cause item;
	// ResolutionDetail names the concrete condition.
	ResolutionReason string `json:"resolutionReason,omitempty"`
	ResolutionDetail string `json:"resolutionDetail,omitempty"`
	Outcome          string `json:"outcome,omitempty"`
}

// PendingConnectorWriteDetail is one connector write the person may allow
// (DEV-265): what it writes, to what, and where the request came from. The
// page words it; the server sends no prose of its own.
type PendingConnectorWriteDetail struct {
	ProposalID string `json:"proposalId"`
	// Action says what the write does: message (it carries a message's
	// text), reaction, or write (anything else). Operation names it in the
	// person's words; Preview and Body show what the recorded request sends.
	Action    string `json:"action,omitempty"`
	Operation string `json:"operation,omitempty"`
	// OperationNamed says Operation came from the connector's own route or
	// write summary, not from the request line.
	OperationNamed bool `json:"operationNamed,omitempty"`
	// Purpose is the session's own one-sentence account of the write, and
	// Group the key that puts writes made for one purpose on one card.
	Purpose string `json:"purpose,omitempty"`
	// GroupHeld is set only on a list read: this write was answered by the
	// person, and the card of its group keeps it, with its outcome, while
	// the group is still being decided (DEV-412).
	GroupHeld        bool     `json:"groupHeld,omitempty"`
	Group            string   `json:"group,omitempty"`
	ExpiresAt        string   `json:"expiresAt,omitempty"`
	Preview          []string `json:"preview,omitempty"`
	Body             string   `json:"body,omitempty"`
	AccountName      string   `json:"accountName,omitempty"`
	TargetType       string   `json:"targetType,omitempty"`
	TargetID         string   `json:"targetId,omitempty"`
	TargetName       string   `json:"targetName,omitempty"`
	Text             string   `json:"text,omitempty"`
	ChannelName      string   `json:"channelName,omitempty"`
	ConversationKind string   `json:"conversationKind,omitempty"`
	ConversationName string   `json:"conversationName,omitempty"`
	// FromHelper says the request came from a session the assistant handed
	// work to, not from a person's own conversation.
	FromHelper bool `json:"fromHelper,omitempty"`
}

// QuestionIndex is the position in the native tool call. Historical rows
// already encode it in their deduplication key.
func (item PendingItem) QuestionIndex() int {
	suffix, found := strings.CutPrefix(item.Key, "question:"+item.SessionID+":"+item.MessageID+":")
	index, err := strconv.Atoi(suffix)
	if !found || err != nil || index < 0 {
		return 0
	}
	return index
}

// PendingResolution resolves the open items a filter selects: a session's
// items found before a time, an Issue's, or the item with a key.
type PendingResolution struct {
	SessionID string
	IssueID   string
	Key       string
	// Sources limits it to items of these sources; empty means all.
	Sources []string
	// Before, an RFC 3339 time, limits it to items found before it.
	Before string
	// ExceptKey keeps the open item with this key (an Issue's current question).
	ExceptKey string
	// MessageID limits it to items found in this transcript message, named
	// with or without a turn prefix ("<input>/").
	MessageID string
	// QuestionAnswers carries the complete native envelope for one message.
	QuestionAnswers map[int]string
	QuestionIndex   *int
	// Rule limits it to items with this rule.
	Rule             string
	State            string
	ResolutionReason string
	ResolutionDetail string
	Outcome          string
	AcknowledgedAt   string
	Answer           PendingAnswer
}

// PendingAnswerLimit bounds the answer text an item keeps.
const PendingAnswerLimit = 1000

// Who answered an item: the assistant, for its helper's question, or the person.
const (
	PendingAnsweredByAssistant = "assistant"
	PendingAnsweredByPerson    = "person"
)

// PendingAnswer is the text an item was answered with and who answered it. The
// zero value answers nothing.
type PendingAnswer struct {
	Text   string
	By     string
	Reason string
}

var ErrPendingQuestionNotOpen = errors.New("this question is no longer open")

const (
	PendingResolutionAnswerQueued = "answer_queued"
	PendingResolutionAnswerFailed = "answer_delivery_failed"
)

// PendingItemStore keeps pending items.
type PendingItemStore interface {
	// QueuePendingQuestionAnswer closes a Foundry question with its durable answer in one transaction.
	QueuePendingQuestionAnswer(ctx context.Context, item PendingItem, message SessionInboxItem, signal *PersonalAgentItemSignal, answer string) (PendingItem, error)
	// NativeQuestionContext reads the last assistant prose before the recorded question, within that turn.
	NativeQuestionContext(ctx context.Context, sessionID, eventID string) (string, error)
	// ListVisibleOpenPendingItems is the complete active inbox, independent of recent history.
	ListVisibleOpenPendingItems(ctx context.Context, userID string) ([]PendingItem, error)
	// ListItemWaits reads this person's active and manually closed waits for reconciliation.
	ListItemWaits(ctx context.Context, userID string) ([]PendingItem, error)
	// RecordPendingItem adds an item, or adds an occurrence to the open item
	// with its key; it reports whether anything changed.
	RecordPendingItem(ctx context.Context, item PendingItem) (PendingItem, bool, error)
	// ResolvePendingItems resolves the open items the resolution selects and
	// returns how many.
	ResolvePendingItems(ctx context.Context, resolution PendingResolution) (int, error)
	// ListPendingItems returns the person's items in the given states,
	// those resolved only if resolved since resolvedSince, newest first.
	ListPendingItems(ctx context.Context, userID string, states []string, resolvedSince string, limit int) ([]PendingItem, error)
	// ListVisiblePendingItems is ListPendingItems without the items whose
	// session was archived or deleted, and without retired sources: the one rule for what the assistant's
	// card and the Needs-you page both call "needs the person".
	ListVisiblePendingItems(ctx context.Context, userID string, states []string, resolvedSince string, limit int) ([]PendingItem, error)
	// ListOpenPendingItemsBySource returns every person's open items of one
	// source, for maintenance that must not guess which person is active.
	ListOpenPendingItemsBySource(ctx context.Context, source string) ([]PendingItem, error)
	// MergePendingItems adds the open sources into the open item with the
	// target's key, or creates it, then resolves the sources as merged. It
	// keeps the sum of occurrences and the union of failure sessions, which
	// makes a repeated migration idempotent.
	MergePendingItems(ctx context.Context, target PendingItem, sourceIDs []string) (PendingItem, bool, error)
	// SetPendingItemState changes one of the person's items by hand: done,
	// dismissed, or open again.
	SetPendingItemState(ctx context.Context, userID, id, state string) (PendingItem, error)
	// ResolvePendingItem closes one of the person's items with the outcome
	// its handler gave it.
	ResolvePendingItem(ctx context.Context, userID, id, state, outcome string, answer PendingAnswer) (PendingItem, error)
	// ClosePendingItem marks one of the person's items done by the assistant
	// without an answer, recording its reason (outcome assistant_closed).
	ClosePendingItem(ctx context.Context, userID, id, reason string) (PendingItem, error)
	// MarkPendingItemNotified records that the assistant heard about an
	// item's arrival.
	MarkPendingItemNotified(ctx context.Context, userID, id, at string) error
	// ListOpenAssistantPendingItems returns the open items whose handler is
	// an assistant, for the restart-safe notice and escalation sweep.
	ListOpenAssistantPendingItems(ctx context.Context) ([]PendingItem, error)
	// GetPendingItem is one of the person's items.
	GetPendingItem(ctx context.Context, userID, id string) (PendingItem, error)
	// HandPendingItem changes who handles one of the person's open items,
	// with the note that goes with it; an item no longer open is refused.
	// inputID is the assistant's turn that hands it to the person.
	HandPendingItem(ctx context.Context, userID, id, handler, note, reason, outcome, inputID string) (PendingItem, error)
	// OpenHandOverForInput reports whether an item the person has not
	// answered was handed to them by the assistant turn inputID (DEV-279).
	OpenHandOverForInput(ctx context.Context, inputID string) (bool, error)
}

// PendingHandledBy is who handles an item: the person unless it says the
// assistant.
func PendingHandledBy(item PendingItem) string {
	if item.Handler == PendingHandlerAssistant {
		return PendingHandlerAssistant
	}
	return PendingHandlerPerson
}
