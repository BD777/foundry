package httpapi

import (
	"context"
	"errors"
	"fmt"
	"log"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/personalagent"
	"github.com/foundry-dev/foundry/apps/server/internal/personalagent/assistant"
	"github.com/foundry-dev/foundry/apps/server/internal/sessions"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
	"github.com/google/uuid"
)

// Signals waiting on an item (DEV-324, assistant.SignalTarget): a helper's
// signal no session following its item could take is kept on the item, and
// goes out, in order, into the inbox of the next session that follows it:
// one that claims the item (at once), or the assistant's conversation once
// one is reachable again (itemSignalPumpInterval). From the inbox on it is
// delivered like any other message.

const (
	itemSignalPumpInterval = 5 * time.Second
	itemIdleAfter          = 24 * time.Hour
	itemIdleNoticeKind     = "item_idle"
)

func (s *Server) itemHelperEnded(ctx context.Context, helper store.AgentSession) {
	ref := s.assistant.ItemOfHelper(ctx, helper)
	if ref.ItemID != "" {
		s.signalIdleItems(ctx, ref, time.Time{})
	}
}

// sweepIdleItems catches items that stayed idle without an ending to report
// or that changed since their last idle fact.
func (s *Server) sweepIdleItems(ctx context.Context, now time.Time) {
	s.signalIdleItems(ctx, store.PersonalAgentItemRef{}, now.Add(-itemIdleAfter))
}

func (s *Server) signalIdleItems(ctx context.Context, ref store.PersonalAgentItemRef, cutoff time.Time) {
	items, err := s.store.ListIdlePersonalAgentItems(ctx, ref, cutoff)
	if err != nil {
		log.Printf("item signals: list idle: %v", err)
		return
	}
	requestsByUser := map[string]map[string][]store.PersonalAgentItemNeedsYou{}
	for _, item := range items {
		requests, loaded := requestsByUser[item.UserID]
		if !loaded {
			requests, err = s.needsYouByItem(ctx, item.UserID)
			requestsByUser[item.UserID] = requests
			if err != nil {
				log.Printf("item %s: count unanswered requests: %v", item.ItemID, err)
			}
		}
		// A failed lookup leaves a nil map. The sweep requires zero open
		// requests, while a helper ending reports the actual count.
		if requests == nil {
			continue
		}
		unanswered := len(requests[item.ItemID])
		if !cutoff.IsZero() && unanswered != 0 {
			continue
		}
		s.signalIdleItem(ctx, item, unanswered)
	}
}

func (s *Server) signalIdleItem(ctx context.Context, item store.IdlePersonalAgentItem, unanswered int) {
	prompt := personalagent.Notice(fmt.Sprintf(
		"Open assistant-owned item %s: %q\nNo helper running.\nUnanswered person requests: %d.\nLast recorded progress: %s.\n"+
			"Tools, where available: dispatch_item continues authorized work. update_list records progress, marks an item done with completion evidence or dropped with a reason, and sets the time from the person's own words. needs_you can ask the person.",
		item.ItemID, item.Text, unanswered, item.LastProgressAt))
	created, err := s.store.QueuePersonalAgentItemSignal(ctx, store.PersonalAgentItemSignal{
		ID: uuid.NewString(), AssistantID: item.AssistantID, ItemID: item.ItemID, SenderSessionID: store.PersonalAgentItemSignalSystemSender,
		Prompt: prompt, Delivery: store.DeliveryTurnEnd, ItemUpdatedAt: item.UpdatedAt,
		Source: &store.AgentSessionInputSource{Kind: "foundry_notice", NoticeKind: itemIdleNoticeKind, Notices: []store.AgentSessionNotice{{Kind: "item_idle", ItemID: item.ItemID, Title: item.Text}}},
	})
	if err != nil {
		log.Printf("item %s: queue idle fact: %v", item.ItemID, err)
		return
	}
	if created {
		s.sendWaitingItemSignals(ctx, s.assistant.ItemSignalTarget(ctx, item.PersonalAgentItemRef))
	}
}

// queueItemSignal keeps item (a signal for no session yet) on the item
// target names; a newer one with the same mergeKey replaces it.
func (s *Server) queueItemSignal(ctx context.Context, target assistant.SignalTarget, item store.SessionInboxItem, mergeKey string) error {
	created, err := s.store.QueuePersonalAgentItemSignal(ctx, store.PersonalAgentItemSignal{
		ID: item.InputID, AssistantID: target.AssistantID, ItemID: target.ItemID, SenderSessionID: item.SenderSessionID,
		Prompt: item.Prompt, Delivery: item.RequestedDelivery, Source: item.InputSource, MergeKey: mergeKey,
	})
	if err != nil {
		log.Printf("signal of %s: keep on item %s: %v", item.SenderSessionID, target.ItemID, err)
		return err
	}
	if created {
		log.Printf("signal of %s waits on item %s: no session follows it (input=%s)", item.SenderSessionID, target.ItemID, item.InputID)
	}
	return nil
}

// sendWaitingItemSignals puts the signals waiting on target's item in the
// inbox of the session target names, oldest first, before a newer signal
// goes there. When an open item has no live non-home holder yet, it starts
// the item's own conversation for the first waiting signal (DEV-357).
func (s *Server) sendWaitingItemSignals(ctx context.Context, target assistant.SignalTarget) {
	if target.ItemID == "" || (target.SessionID == "" && !target.NeedsItemConversation) {
		return
	}
	signals, err := s.store.WaitingPersonalAgentItemSignals(ctx, target.AssistantID, target.ItemID)
	if err != nil {
		log.Printf("item %s: list waiting signals: %v", target.ItemID, err)
		return
	}
	eligible := signals[:0]
	for _, signal := range signals {
		if signal.Source != nil && signal.Source.NoticeKind == trackedChatNotice {
			valid, err := s.trackedChatSignalAllowed(ctx, signal)
			if err != nil {
				log.Printf("item %s: check linked chat signal: %v", signal.ItemID, err)
				return
			}
			if !valid {
				if _, err := s.store.MarkPersonalAgentItemSignalSent(ctx, signal.ID, store.PersonalAgentItemSignalSystemSender, time.Now().UTC(), nil); err != nil {
					log.Printf("item %s: discard linked chat signal: %v", signal.ItemID, err)
				}
				continue
			}
		}
		if signal.Source != nil && signal.Source.NoticeKind == itemIdleNoticeKind {
			if _, stale := s.itemIdleSignalStale(ctx, signal.AssistantID, signal.ItemID, signal.CreatedAt); stale {
				if _, err := s.store.MarkPersonalAgentItemSignalSent(ctx, signal.ID, store.PersonalAgentItemSignalSystemSender, time.Now().UTC(), nil); err != nil {
					log.Printf("item %s: discard stale idle signal: %v", signal.ItemID, err)
				}
				continue
			}
		}
		eligible = append(eligible, signal)
	}
	signals = eligible
	if len(signals) == 0 {
		return
	}
	sent := false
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
		if signal.Source != nil && signal.Source.NoticeKind == itemIdleNoticeKind {
			switch {
			case handoff != nil:
				prompt += fmt.Sprintf("\nFollowing: this session (the previous follower %s is %s).",
					target.PreviousHolderID, target.PreviousHolderState)
			case target.Via == assistant.SignalViaHolder || target.Via == assistant.SignalViaItemConversation || bootstrapped:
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
		sessionID, started, err := s.assistant.StartItemSignalSession(ctx, target, first, formatPrompt(first, true), handoff)
		if err != nil {
			log.Printf("item %s: start item conversation for signal %s: %v", target.ItemID, first.ID, err)
			return
		}
		if !started || sessionID == "" {
			return
		}
		target.SessionID = sessionID
		target.Via = assistant.SignalViaItemConversation
		handoff = nil
		startIndex = 1
	}
	for _, signal := range signals[startIndex:] {
		item := store.SessionInboxItem{
			SessionID: target.SessionID, InputID: signal.ID, SenderSessionID: signal.SenderSessionID,
			Prompt:            formatPrompt(signal, false),
			RequestedDelivery: signal.Delivery, InputSource: signal.Source,
		}
		admission, delivered, err := s.store.DeliverPersonalAgentItemSignal(ctx, item, time.Now().UTC(), handoff)
		if err != nil {
			log.Printf("item %s: send waiting signal %s to %s: %v", target.ItemID, signal.ID, target.SessionID, err)
			return
		}
		if delivered {
			sessions.LogInboxItem("admitted", admission.Item)
			sent = true
		}
	}
	if sent {
		s.sessionService.WakeInbox()
	}
}

// itemClaimed sends what waited on an item to the session that just
// claimed it.
func (s *Server) itemClaimed(assistantID, itemID string) {
	ctx := context.Background()
	s.sendWaitingItemSignals(ctx, s.assistant.ItemSignalTarget(ctx, store.PersonalAgentItemRef{AssistantID: assistantID, ItemID: itemID}))
}

// pumpItemSignals sends the signals waiting on each item whose holder or
// assistant conversation is reachable now.
func (s *Server) pumpItemSignals(ctx context.Context) {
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
		s.sendWaitingItemSignals(ctx, s.assistant.ItemSignalTarget(ctx, ref))
	}
}

// staleInboxItem drops a held item_idle notice right before it would start a
// new turn when the item has already closed, archived, started waiting on the
// person, or launched an active helper (DEV-415).
func (s *Server) staleInboxItem(ctx context.Context, session store.AgentSession, item store.SessionInboxItem) (string, bool) {
	if item.InputSource == nil || item.InputSource.Kind != "foundry_notice" || item.InputSource.NoticeKind != itemIdleNoticeKind {
		return "", false
	}
	if len(item.InputSource.Notices) == 0 || item.InputSource.Notices[0].ItemID == "" {
		return "", false
	}
	listItem, err := s.store.GetPersonalAgentItemOfUser(ctx, session.CreatedByUserID, item.InputSource.Notices[0].ItemID)
	if errors.Is(err, store.ErrNotFound) {
		return "item_deleted", true
	}
	if err != nil {
		return "", false
	}
	return s.itemIdleStateStale(ctx, listItem, item.CreatedAt)
}

func (s *Server) itemIdleSignalStale(ctx context.Context, assistantID, itemID string, since time.Time) (string, bool) {
	listItem, err := s.store.GetPersonalAgentItem(ctx, assistantID, itemID)
	if errors.Is(err, store.ErrNotFound) || (err == nil && listItem.Text == "") {
		return "item_deleted", true
	}
	if err != nil {
		return "", false
	}
	return s.itemIdleStateStale(ctx, listItem, since)
}

func (s *Server) itemIdleStateStale(ctx context.Context, listItem store.PersonalAgentListItem, since time.Time) (string, bool) {
	if listItem.Status != store.PersonalAgentItemOpen || listItem.ArchivedAt != "" {
		return "item_closed", true
	}
	if store.ItemWaitsOnPerson(listItem) {
		return "waiting_on_person", true
	}
	if !since.IsZero() && listItem.UserID != "" {
		if requests, err := s.needsYouByItem(ctx, listItem.UserID); err == nil {
			for _, req := range requests[listItem.ID] {
				if created, err := time.Parse(time.RFC3339Nano, req.CreatedAt); err == nil && created.After(since) {
					return "waiting_on_person", true
				}
			}
		}
	}
	helpers, err := s.store.ListPersonalAgentItemHelpers(ctx, listItem.AssistantID, listItem.ID)
	if err != nil {
		return "", false
	}
	for _, helper := range helpers {
		switch helper.Status {
		case "queued", "running", "asking":
			return "helper_active", true
		}
		if helper.SessionID != "" {
			if sess, err := s.store.GetAgentSessionSummary(ctx, helper.SessionID); err == nil && store.IsActiveSessionStatus(sess.Status) {
				return "helper_active", true
			}
		}
	}
	return "", false
}
