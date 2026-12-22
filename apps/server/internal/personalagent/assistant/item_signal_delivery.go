package assistant

import (
	"context"
	"errors"
	"fmt"
	"log"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/permission"
	"github.com/foundry-dev/foundry/apps/server/internal/personalagent"
	"github.com/foundry-dev/foundry/apps/server/internal/sessions"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// Signals waiting on an item (DEV-324, SignalTarget): a signal no session
// following its item could take is kept on the item, and goes out, in order,
// into the inbox of the next session that follows it: one that claims the
// item (at once), or the item's own conversation once one is reachable again
// (PumpItemSignals). An open item with no live non-home holder starts its own
// conversation for the first waiting signal (DEV-357). From the inbox on it is
// delivered like any other message.

// QueueItemSignal keeps inbox (a signal for no session yet) on the item
// target names; a newer one with the same mergeKey replaces it.
func (s *Service) QueueItemSignal(ctx context.Context, target SignalTarget, inbox store.SessionInboxItem, mergeKey string) error {
	created, err := s.store.QueuePersonalAgentItemSignal(ctx, store.PersonalAgentItemSignal{
		ID: inbox.InputID, AssistantID: target.AssistantID, ItemID: target.ItemID, SenderSessionID: inbox.SenderSessionID,
		Prompt: inbox.Prompt, Delivery: inbox.RequestedDelivery, Source: inbox.InputSource, MergeKey: mergeKey,
	})
	if err != nil {
		log.Printf("signal of %s: keep on item %s: %v", inbox.SenderSessionID, target.ItemID, err)
		return err
	}
	if created {
		log.Printf("signal of %s waits on item %s: no session follows it (input=%s)", inbox.SenderSessionID, target.ItemID, inbox.InputID)
	}
	return nil
}

// SendWaitingItemSignals puts the signals waiting on target's item in the
// inbox of the session target names, oldest first, before a newer signal goes
// there; with none, it starts the item's own conversation for the first one
// when target allows. It names the session that took them, "" for none. The
// home that sent a turn (SignalViaSender) takes that turn's signals only: what
// waits on the item stays for the item's followers (DEV-357).
func (s *Service) SendWaitingItemSignals(ctx context.Context, target SignalTarget) string {
	if target.ItemID == "" || target.Via == SignalViaSender || (target.SessionID == "" && !target.NeedsItemConversation) {
		return ""
	}
	signals, err := s.store.WaitingPersonalAgentItemSignals(ctx, target.AssistantID, target.ItemID)
	if err != nil {
		log.Printf("item %s: list waiting signals: %v", target.ItemID, err)
		return ""
	}
	eligible := signals[:0]
	for _, signal := range signals {
		valid, reason, err := s.itemSignalValid(ctx, signal)
		if err != nil {
			log.Printf("item %s: check signal %s: %v", signal.ItemID, signal.ID, err)
			return ""
		}
		if !valid {
			if _, err := s.store.MarkPersonalAgentItemSignalSent(ctx, signal.ID, store.PersonalAgentItemSignalSystemSender, time.Now().UTC(), nil); err != nil {
				log.Printf("item %s: discard signal %s (%s): %v", signal.ItemID, signal.ID, reason, err)
			}
			continue
		}
		eligible = append(eligible, signal)
	}
	signals = eligible
	if len(signals) == 0 {
		return ""
	}
	var handoff *store.PersonalAgentItemSignalHandoff
	if target.PreviousHolderID != "" {
		handoff = &store.PersonalAgentItemSignalHandoff{
			PersonalAgentItemRef: store.PersonalAgentItemRef{AssistantID: target.AssistantID, ItemID: target.ItemID},
			PreviousHolderID:     target.PreviousHolderID,
			AllowLivePrevious:    target.PreviousHolderState == "home",
		}
	}
	formatPrompt := func(signal store.PersonalAgentItemSignal, bootstrapped bool) string {
		prompt := sessions.FoundryAnswerPrompt(signal.Prompt, signal.Source)
		if itemFactNotice(signal.Source) {
			switch {
			case handoff != nil:
				prompt += fmt.Sprintf("\nFollowing: this session (the previous follower %s is %s).",
					target.PreviousHolderID, target.PreviousHolderState)
			case target.Via == SignalViaHolder || target.Via == SignalViaItemConversation || bootstrapped:
				prompt += "\nFollowing: this session."
			default:
				prompt += "\nFollowing: this item has no reachable holder."
			}
		} else {
			prompt += fmt.Sprintf("\n(Foundry kept this on item %s from %s, while no session followed the item.)",
				signal.ItemID, signal.CreatedAt.UTC().Format(time.RFC3339))
		}
		return prompt
	}
	startIndex := 0
	if target.SessionID == "" && target.NeedsItemConversation {
		first := signals[0]
		sessionID, started, err := s.StartItemSignalSession(ctx, target, first, formatPrompt(first, true), handoff)
		if err != nil {
			log.Printf("item %s: start item conversation for signal %s: %v", target.ItemID, first.ID, err)
			return ""
		}
		if !started || sessionID == "" {
			return ""
		}
		target.SessionID = sessionID
		target.Via = SignalViaItemConversation
		handoff = nil
		startIndex = 1
	}
	sent := false
	for _, signal := range signals[startIndex:] {
		inbox := store.SessionInboxItem{
			SessionID: target.SessionID, InputID: signal.ID, SenderSessionID: signal.SenderSessionID,
			Prompt:            formatPrompt(signal, false),
			RequestedDelivery: signal.Delivery, InputSource: signal.Source,
		}
		admission, delivered, err := s.store.DeliverPersonalAgentItemSignal(ctx, inbox, time.Now().UTC(), handoff)
		if err != nil {
			log.Printf("item %s: send waiting signal %s to %s: %v", target.ItemID, signal.ID, target.SessionID, err)
			return ""
		}
		if delivered {
			sessions.LogInboxItem("admitted", admission.Item)
			sent = true
		}
	}
	if sent {
		s.sessions.WakeInbox()
	}
	return target.SessionID
}

// itemFactNotice: a fact Foundry states about the item itself (its attention,
// its idle work, or the item it was started from), which says who follows
// the item now.
func itemFactNotice(source *store.AgentSessionInputSource) bool {
	return source != nil && (source.NoticeKind == ItemAttentionNoticeKind || source.NoticeKind == ItemIdleNoticeKind ||
		source.NoticeKind == ItemCreatedFromNoticeKind)
}

// itemSignalValid reports whether a waiting signal still holds: a linked
// chat's turn while the chat is still linked and followable; an item fact
// while the item stands as it stated.
func (s *Service) itemSignalValid(ctx context.Context, signal store.PersonalAgentItemSignal) (bool, string, error) {
	switch {
	case signal.Source != nil && signal.Source.NoticeKind == personalagent.TrackedChatNotice:
		valid, err := s.trackedChatSignalAllowed(ctx, signal)
		return valid, "chat_unlinked", err
	case itemFactNotice(signal.Source):
		reason, stale := s.staleItemFact(ctx, signal.AssistantID, signal.ItemID, signal.Source.NoticeKind, signal.CreatedAt)
		return !stale, reason, nil
	}
	return true, "", nil
}

// ClaimedItem sends what waited on an item to the session that just claimed
// it.
func (s *Service) ClaimedItem(ctx context.Context, ref store.PersonalAgentItemRef) {
	s.SendWaitingItemSignals(ctx, s.ItemSignalTarget(ctx, ref))
	s.watch.ItemsChanged(ref)
}

// PumpItemSignals sends the signals waiting on each item whose holder or own
// conversation is reachable now.
func (s *Service) PumpItemSignals(ctx context.Context) {
	refs, err := s.store.ItemsWithWaitingSignals(ctx, 100)
	if err != nil {
		if ctx.Err() == nil {
			log.Printf("item signals: list waiting: %v", err)
		}
		return
	}
	for _, ref := range refs {
		if ctx.Err() != nil {
			return
		}
		s.SendWaitingItemSignals(ctx, s.ItemSignalTarget(ctx, ref))
	}
}

func (s *Service) trackedChatSignalAllowed(ctx context.Context, signal store.PersonalAgentItemSignal) (bool, error) {
	session, err := s.store.GetAgentSessionSummary(ctx, signal.Source.SessionID)
	if errors.Is(err, store.ErrNotFound) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	ref, err := s.store.PersonalAgentSessionTracking(ctx, session.ID)
	if errors.Is(err, store.ErrNotFound) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if ref.ItemID != signal.ItemID || ref.AssistantID != signal.AssistantID {
		return false, nil
	}
	agent, err := s.store.GetAssistant(ctx, signal.AssistantID)
	if err != nil {
		return false, err
	}
	return s.CanFollowChat(ctx, agent, session)
}

// CanFollowChat reports whether the assistant may follow the person's chat:
// it is the person's, in a workspace the assistant may follow.
func (s *Service) CanFollowChat(ctx context.Context, agent store.PersonalAgent, session store.AgentSession) (bool, error) {
	if agent.UserID != session.CreatedByUserID {
		return false, nil
	}
	return s.CanFollowWorkspace(ctx, agent, session.WorkspaceID, "")
}

// CanFollowWorkspace reports whether the person has the workspace (at least
// minimumRole, when set) and the assistant's permission package allows it.
func (s *Service) CanFollowWorkspace(ctx context.Context, agent store.PersonalAgent, workspaceID, minimumRole string) (bool, error) {
	roles, err := s.store.WorkspaceRolesForUser(ctx, agent.UserID)
	if err != nil || roles[workspaceID] == "" || (minimumRole != "" && !store.WorkspaceRoleAtLeast(roles[workspaceID], minimumRole)) {
		return false, err
	}
	pkg, err := s.store.GetPermissionPackage(ctx, agent.UserID, agent.PermissionPackageID)
	return err == nil && (permission.Access{Applicable: true, Agent: agent, Package: pkg}).WorkspaceAllowed(workspaceID), err
}
