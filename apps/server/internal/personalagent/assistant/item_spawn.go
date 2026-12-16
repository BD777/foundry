package assistant

import (
	"context"
	"fmt"
	"log"
	"net/http"
	"strings"

	"github.com/foundry-dev/foundry/apps/server/internal/personalagent"
	"github.com/foundry-dev/foundry/apps/server/internal/personalagent/flow"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// An item's conversation may start a new item at the person's request
// (update_list add). The new item records where it came from
// (origin.fromItemId) and both timelines name the other (spawned_item,
// spawned_from). The new item gets its own conversation, started through the
// item's signals with Foundry's fact of where it came from; the two
// conversations read each other's items but each acts only on its own.

// ItemCreatedFromNoticeKind is Foundry's fact, opening a new item's own
// conversation, that another item's conversation started the item.
const ItemCreatedFromNoticeKind = "created_from_item"

// startSpawnedItem queues the fact that parentID's conversation started
// child on child and sends it, which starts child's own conversation on the
// assistant's current coordinator run when none follows it. It names the
// session that took the fact, "" while it waits on the item. The same child
// queues the fact once.
func (s *Service) startSpawnedItem(ctx context.Context, agent store.PersonalAgent, child store.PersonalAgentListItem, parentID string) string {
	parentTitle := parentID
	if parent, err := s.store.GetPersonalAgentItem(ctx, agent.ID, parentID); err == nil && parent.Text != "" {
		parentTitle = parent.Text
	}
	var text strings.Builder
	fmt.Fprintf(&text, "Item %s %q was started by the conversation of item %s %q, at the person's request there.\n", child.ID, child.Text, parentID, parentTitle)
	if child.Quote != "" {
		fmt.Fprintf(&text, "The person's words it rests on: %q\n", child.Quote)
	}
	fmt.Fprintf(&text, "read_list with id %s reads the item it came from. This conversation follows item %s; the other follows item %s.", parentID, child.ID, parentID)
	ref := store.PersonalAgentItemRef{AssistantID: agent.ID, ItemID: child.ID}
	if _, err := s.store.QueuePersonalAgentItemSignal(ctx, store.PersonalAgentItemSignal{
		ID: flow.InputID(flow.Key(ItemCreatedFromNoticeKind, child.ID)), AssistantID: agent.ID, ItemID: child.ID,
		SenderSessionID: store.PersonalAgentItemSignalSystemSender, Prompt: personalagent.Notice(text.String()), Delivery: store.DeliveryTurnEnd,
		Source: &store.AgentSessionInputSource{Kind: "foundry_notice", NoticeKind: ItemCreatedFromNoticeKind,
			Notices: []store.AgentSessionNotice{{Kind: ItemCreatedFromNoticeKind, ItemID: parentID, Title: parentTitle}}},
	}); err != nil {
		log.Printf("item %s: keep the fact that item %s started it: %v", child.ID, parentID, err)
		return ""
	}
	if sessionID := s.SendWaitingItemSignals(ctx, s.ItemSignalTarget(ctx, ref)); sessionID != "" {
		return sessionID
	}
	// A retry: the fact went out before, to the session following the item.
	return s.ItemSignalTarget(ctx, ref).SessionID
}

// CheckItemConversationTarget refuses a message from an item's conversation
// into a session that follows another item: that item's holder or a part of
// its own conversation. Items read each other; each acts only on its own.
func (s *Service) CheckItemConversationTarget(ctx context.Context, caller, target store.AgentSession) error {
	agent, ok := s.Conversation(ctx, caller)
	if !ok {
		return nil
	}
	own, err := s.conversationItemID(ctx, agent, caller)
	if err != nil || own == "" {
		return err
	}
	held, err := s.store.PersonalAgentItemsHeldBy(ctx, agent.UserID, target.ID)
	if err != nil {
		return err
	}
	for _, item := range held {
		if item.ID != own {
			return refuseOtherItem(own, item.ID)
		}
	}
	if targetAgent, ok := s.Conversation(ctx, target); ok && targetAgent.ID == agent.ID {
		other, err := s.conversationItemID(ctx, agent, target)
		if err != nil {
			return err
		}
		if other != "" && other != own {
			return refuseOtherItem(own, other)
		}
	}
	return nil
}

func refuseOtherItem(own, other string) error {
	return refuse(store.PersonalAgentRefusalNotAllowed, http.StatusForbidden,
		"not allowed: this conversation follows item %s, and that session follows item %s; read it with read_list id %s, and the person or the assistant's main conversation acts on it", own, other, other)
}
