package assistant

import (
	"context"
	"errors"
	"log"
	"strings"

	"github.com/google/uuid"

	"github.com/foundry-dev/foundry/apps/server/internal/personalagent"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// Signals by item (DEV-324, DEV-357, DEV-427). Every signal a session sends
// the side that sent it work (the report of an ended turn, a relayed question,
// an alert, a supervision fact) goes where SignalTarget says.
//
// Control between the assistant's home conversation and items is strictly
// one-way (DEV-357): the home can create and steer items, while an item's
// signals never fall back to or wake the assistant's home conversation. A
// turn the home itself sent is the home's, not the item's: itemId ties the
// helper to the item (its timeline, helpers and activity), it does not
// readdress the answer the home asked for (DEV-427).
// A session tied to an item (its task's item, or a workspace session's helper
// link) reports to whoever follows the item, in this order:
//
//  0. for a signal of its current turn (its report, or a question, approval
//     or alert raised in it), the current part of the assistant's home
//     conversation that sent that turn (turnSenderHome), while live (not
//     archived, canceled, failed or deleted); that home alone, and it takes
//     none of the signals waiting on the item;
//  1. the item's holder (its own item conversation or a workspace session),
//     while live (not archived, canceled or failed, never the assistant's
//     home);
//  2. the non-home conversation following its task (if live);
//  3. the non-home follower session the signal's own rule names (if live);
//  4. the item's own latest item conversation (if live);
//  5. else the signal waits on the item (store.PersonalAgentItemSignal) until
//     an item conversation starts for it (NeedsItemConversation) or a session
//     claims the item.
//
// A session tied to no item keeps the rule of its signal, but for step 2.
// Facts of no turn (supervision's idle and stuck facts) skip step 0, as do
// turns the item's conversation, a workspace session, the person, a timer or
// another helper started: the home is never woken by those.

// Steps of SignalTarget, in SignalTarget.Via.
const (
	// SignalViaSender: the assistant's home that sent the turn (step 0).
	SignalViaSender           = "sender"
	SignalViaHolder           = "holder"
	SignalViaTask             = "task"
	SignalViaFollower         = "follower"
	SignalViaItemConversation = "item_conversation"
	// SignalViaAssistant is kept for historical references; item signals never
	// fall back to the assistant's home conversation (DEV-357).
	SignalViaAssistant = "assistant"
)

// SignalTarget is where a session's signal goes.
type SignalTarget struct {
	// SessionID takes the signal now. "" with an item set: the signal waits
	// on the item. "" without: the signal's own rule names no one.
	SessionID string
	// Via is the step that chose SessionID.
	Via string
	// AssistantID and ItemID name the item the session works on, if any.
	AssistantID string
	ItemID      string
	// TookOver: SessionID is a later part of the conversation than the one
	// the rule named (DEV-336).
	TookOver bool
	// NeedsItemConversation: the item is open and has no live non-home holder
	// yet, so the signal pump may start the item's own conversation (DEV-357).
	NeedsItemConversation bool
	// A fallback handoff can replace an archived, deleted or legacy-home holder.
	PreviousHolderID    string
	PreviousHolderState string
}

// Queued reports whether the signal waits on its item.
func (t SignalTarget) Queued() bool { return t.SessionID == "" && t.ItemID != "" }

// SignalTarget is where a signal of session goes; follower is the session
// the signal's own rule names (step 3), which the caller checks itself when
// the session works on no item. ofTurn says the signal is of the session's
// current turn (session.Input: its report, or a question, approval or alert
// raised in it), which step 0 may route to the home that sent that turn.
func (s *Service) SignalTarget(ctx context.Context, session store.AgentSession, follower string, ofTurn bool) SignalTarget {
	_, task, isTask := s.TaskOf(ctx, session)
	ref := s.helperItem(ctx, session.ID, task)
	item, onItem := s.liveItem(ctx, ref)
	if onItem && ofTurn {
		if home, sender := s.turnSenderHome(ctx, item.AssistantID, session); home != "" {
			return SignalTarget{SessionID: home, Via: SignalViaSender, AssistantID: item.AssistantID, ItemID: item.ID, TookOver: home != sender}
		}
	}
	if !onItem {
		target := SignalTarget{}
		switch {
		case isTask && task.ConversationSessionID != "" && s.liveFollower(ctx, task.ConversationSessionID, session.ID):
			target.SessionID, target.Via = task.ConversationSessionID, SignalViaTask
		default:
			target.SessionID, target.Via = follower, SignalViaFollower
		}
		if current := s.CurrentPart(ctx, target.SessionID); current != target.SessionID && current != session.ID {
			target.SessionID, target.TookOver = current, true
		}
		return target
	}
	if holder := s.CurrentPart(ctx, item.HolderSessionID); s.liveItemFollower(ctx, item.AssistantID, holder, session.ID) {
		return SignalTarget{SessionID: holder, Via: SignalViaHolder, AssistantID: item.AssistantID, ItemID: item.ID,
			TookOver: holder != item.HolderSessionID}
	}
	target := SignalTarget{AssistantID: item.AssistantID, ItemID: item.ID}
	switch {
	case isTask && task.ConversationSessionID != "" && s.liveItemFollower(ctx, item.AssistantID, task.ConversationSessionID, session.ID):
		target.SessionID, target.Via = task.ConversationSessionID, SignalViaTask
	case s.liveItemFollower(ctx, item.AssistantID, follower, session.ID):
		target.SessionID, target.Via = follower, SignalViaFollower
	default:
		if conversation := s.itemOwnConversation(ctx, item.AssistantID, item.ID, session.ID); conversation != "" {
			target.SessionID, target.Via = conversation, SignalViaItemConversation
		}
	}
	if current := s.CurrentPart(ctx, target.SessionID); current != target.SessionID && current != session.ID {
		if s.liveItemFollower(ctx, item.AssistantID, current, session.ID) {
			target.SessionID, target.TookOver = current, true
		}
	}
	s.describeReplacedHolder(ctx, item, &target)
	if target.SessionID == "" && item.Status == store.PersonalAgentItemOpen && item.ArchivedAt == "" {
		target.NeedsItemConversation = true
	}
	return target
}

// turnSenderHome is the live current part of the assistant's home
// conversation that sent session's current turn (step 0), and the part that
// sent it; "" when the person, a timer, Foundry or any other session (the
// item's conversation, a workspace session, another helper) sent it, or when
// that home is archived, stopped, failed or deleted.
//
// A turn's sender is its input's recorded sentBySessionId: the session whose
// message started the turn (create_session's first message, send_message),
// for a turn of several held messages the first of them (as
// sessions.TurnInitiator reads it). Messages steered into the running turn do
// not change it: a steer never readdresses the turn's report.
func (s *Service) turnSenderHome(ctx context.Context, assistantID string, session store.AgentSession) (string, string) {
	sender := strings.TrimSpace(session.Input.SentBySessionID)
	if sender == "" || sender == session.ID || assistantID == "" {
		return "", ""
	}
	agent, err := s.store.GetAssistant(ctx, assistantID)
	if err != nil {
		return "", ""
	}
	sent, err := s.store.GetAgentSessionSummary(ctx, sender)
	if err != nil || !s.isHomeConversation(ctx, agent, sent) {
		return "", ""
	}
	home := s.CurrentPart(ctx, sender)
	if home == session.ID {
		return "", ""
	}
	current, err := s.store.GetAgentSessionSummary(ctx, home)
	if err != nil || current.ArchivedAt != "" || current.Status == "canceled" || current.Status == "failed" {
		return "", ""
	}
	return home, sender
}

// ItemOfHelper names the item a helper works on through an assistant task or
// a workspace helper link.
func (s *Service) ItemOfHelper(ctx context.Context, session store.AgentSession) store.PersonalAgentItemRef {
	_, task, _ := s.TaskOf(ctx, session)
	return s.helperItem(ctx, session.ID, task)
}

func (s *Service) helperItem(ctx context.Context, sessionID string, task store.PersonalAgentTask) store.PersonalAgentItemRef {
	if task.ItemID != "" {
		return store.PersonalAgentItemRef{AssistantID: task.AssistantID, ItemID: task.ItemID}
	}
	ref, err := s.store.PersonalAgentItemOfHelper(ctx, sessionID)
	if err != nil && !errors.Is(err, store.ErrNotFound) {
		log.Printf("signal of %s: read its item: %v", sessionID, err)
	}
	return ref
}

// ItemSignalTarget is where an item's waiting signals go: its live non-home
// holder, else the item's own live conversation; "" while neither exists
// (with NeedsItemConversation set when the item is open so the signal pump can
// start the item's own conversation without ever waking the assistant's home).
func (s *Service) ItemSignalTarget(ctx context.Context, ref store.PersonalAgentItemRef) SignalTarget {
	target := SignalTarget{AssistantID: ref.AssistantID, ItemID: ref.ItemID}
	item, err := s.store.GetPersonalAgentItem(ctx, ref.AssistantID, ref.ItemID)
	if err != nil {
		return target
	}
	holder := s.CurrentPart(ctx, item.HolderSessionID)
	if tracked, err := s.store.PersonalAgentSessionTracking(ctx, holder); err == nil && tracked == ref {
		holder = ""
	}
	if s.liveItemFollower(ctx, item.AssistantID, holder, "") {
		target.SessionID, target.Via = holder, SignalViaHolder
		target.TookOver = holder != item.HolderSessionID
		return target
	}
	if conversation := s.itemOwnConversation(ctx, item.AssistantID, item.ID, ""); conversation != "" {
		target.SessionID, target.Via = conversation, SignalViaItemConversation
	}
	s.describeReplacedHolder(ctx, item, &target)
	if target.SessionID == "" && item.Status == store.PersonalAgentItemOpen && item.ArchivedAt == "" {
		target.NeedsItemConversation = true
	}
	return target
}

func (s *Service) describeReplacedHolder(ctx context.Context, item store.PersonalAgentListItem, target *SignalTarget) {
	if item.HolderSessionID == "" || item.Status != store.PersonalAgentItemOpen || item.ArchivedAt != "" {
		return
	}
	previous, err := s.store.GetAgentSessionSummary(ctx, item.HolderSessionID)
	switch {
	case errors.Is(err, store.ErrNotFound):
		target.PreviousHolderID, target.PreviousHolderState = item.HolderSessionID, "deleted"
	case err == nil && previous.ArchivedAt != "":
		target.PreviousHolderID, target.PreviousHolderState = item.HolderSessionID, "archived"
	case err == nil:
		if agent, e := s.store.GetAssistant(ctx, item.AssistantID); e == nil && s.isHomeConversation(ctx, agent, previous) {
			target.PreviousHolderID, target.PreviousHolderState = item.HolderSessionID, "home"
		}
	}
}

// liveItem is the item ref names, unless it was deleted.
func (s *Service) liveItem(ctx context.Context, ref store.PersonalAgentItemRef) (store.PersonalAgentListItem, bool) {
	if ref.ItemID == "" {
		return store.PersonalAgentListItem{}, false
	}
	item, err := s.store.GetPersonalAgentItem(ctx, ref.AssistantID, ref.ItemID)
	if err != nil {
		if !errors.Is(err, store.ErrNotFound) {
			log.Printf("signal: read item %s: %v", ref.ItemID, err)
		}
		return item, false
	}
	return item, item.Text != ""
}

// liveFollower reports whether sessionID can take a signal from another
// session (not self): it exists, is not archived or stopped, and no Issue
// controls it.
func (s *Service) liveFollower(ctx context.Context, sessionID, self string) bool {
	if sessionID == "" || sessionID == self {
		return false
	}
	session, err := s.store.GetAgentSessionSummary(ctx, sessionID)
	if err != nil {
		return false
	}
	return session.ArchivedAt == "" && session.Status != "canceled" &&
		(session.Role == "" || session.Role == store.AgentSessionRolePersonalAgent)
}

// liveItemFollower is liveFollower for an item signal: the assistant's home
// conversation is never a valid item follower (DEV-357), nor one whose last
// turn failed: its model may fail the same way again, so the item's signals
// start a new item conversation on the current coordinator instead (DEV-422).
func (s *Service) liveItemFollower(ctx context.Context, assistantID, sessionID, self string) bool {
	if sessionID == "" || sessionID == self {
		return false
	}
	session, err := s.store.GetAgentSessionSummary(ctx, sessionID)
	if err != nil {
		return false
	}
	if session.ArchivedAt != "" || session.Status == "canceled" || session.Status == "failed" ||
		(session.Role != "" && session.Role != store.AgentSessionRolePersonalAgent) {
		return false
	}
	if assistantID != "" {
		if agent, err := s.store.GetAssistant(ctx, assistantID); err == nil && s.isHomeConversation(ctx, agent, session) {
			return false
		}
	}
	return true
}

// itemOwnConversation is the current live part of the item's own conversation
// (DEV-340, DEV-357), never the assistant's home conversation.
func (s *Service) itemOwnConversation(ctx context.Context, assistantID, itemID, self string) string {
	if assistantID == "" || itemID == "" {
		return ""
	}
	sessionID, err := s.store.PersonalAgentItemInboxSession(ctx, assistantID, HomeInboxChannel, itemID)
	if err != nil || sessionID == "" {
		return ""
	}
	current := s.CurrentPart(ctx, sessionID)
	if s.liveItemFollower(ctx, assistantID, current, self) {
		return current
	}
	return ""
}

// queueNotice keeps a Foundry notice of sender's on the item target names,
// for the session that follows the item next; a newer notice with the same
// key replaces it. It reports whether the notice is kept.
func (s *Service) queueNotice(ctx context.Context, target SignalTarget, sender, noticeKind, text, key string, notice store.AgentSessionNotice) bool {
	_, err := s.store.QueuePersonalAgentItemSignal(ctx, store.PersonalAgentItemSignal{
		ID: uuid.NewString(), AssistantID: target.AssistantID, ItemID: target.ItemID, SenderSessionID: sender,
		Prompt: personalagent.Notice(text), Delivery: store.DeliveryTurnEnd, MergeKey: key,
		Source: &store.AgentSessionInputSource{Kind: "foundry_notice", NoticeKind: noticeKind, Notices: []store.AgentSessionNotice{notice}},
	})
	if err != nil {
		log.Printf("signal of %s: keep %s notice on item %s: %v", sender, noticeKind, target.ItemID, err)
		return false
	}
	log.Printf("signal of %s: %s notice waits on item %s: no session follows it", sender, noticeKind, target.ItemID)
	return true
}
