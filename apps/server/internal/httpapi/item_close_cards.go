package httpapi

import (
	"context"
	"errors"
	"log"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// A closed item (done or dropped) has nothing left to wait for: every Needs
// you card that exists only because of it settles, whoever closed the item and
// whoever the card was handed to. These are the cards of the item's holder
// conversation and of its helpers' sessions, the item's own waits, and the
// connector writes those sessions proposed (declined: the write never runs).
// A session that also holds or helps another open item keeps its cards. Foundry
// reads only how the item, its sessions and its cards are linked, and that the
// card was raised no later than the close (sessions outlive their items), never
// their words; the card ends as superseded with outcome item_closed.

// closedCardsStartWindow bounds the start-up pass to items closed this recently.
const closedCardsStartWindow = 7 * 24 * time.Hour

// settleClosedItemCards settles the cards of the assistant's items that
// closed (itemIDs), as their save happened.
func (s *Server) settleClosedItemCards(ctx context.Context, assistantID string, itemIDs []string) {
	if len(itemIDs) == 0 {
		return
	}
	closed, err := s.store.ListClosedPersonalAgentItemSessions(ctx, assistantID, itemIDs, "")
	if err != nil {
		log.Printf("settle cards of closed items: %v", err)
		return
	}
	s.settleCardsOf(ctx, closed)
}

// settleAllClosedItemCards is the same rule applied at every start to what
// the last days left: closed items whose cards were open before they closed.
// Sessions outlive their items, so a card raised after the close is never the
// item's.
func (s *Server) settleAllClosedItemCards(ctx context.Context) {
	since := time.Now().Add(-closedCardsStartWindow).UTC().Format(time.RFC3339Nano)
	closed, err := s.store.ListClosedPersonalAgentItemSessions(ctx, "", nil, since)
	if err != nil {
		log.Printf("settle cards of closed items: %v", err)
		return
	}
	s.settleCardsOf(ctx, closed)
}

// settleCardsOf settles the open cards of closed items' sessions that were
// raised no later than the item's close, and the items' own waits.
func (s *Server) settleCardsOf(ctx context.Context, closed []store.PersonalAgentClosedItem) {
	type owner struct {
		userID   string
		closedAt time.Time
	}
	bySession, byItem, users := map[string]owner{}, map[string]bool{}, map[string]bool{}
	for _, item := range closed {
		users[item.UserID] = true
		byItem[item.AssistantID+"/"+item.ItemID] = true
		closedAt, _ := time.Parse(time.RFC3339Nano, item.ClosedAt)
		for _, sessionID := range item.SessionIDs {
			// A session of several closed items answers for the latest close.
			if previous, shared := bySession[sessionID]; !shared || closedAt.After(previous.closedAt) {
				bySession[sessionID] = owner{item.UserID, closedAt}
			}
		}
	}
	for userID := range users {
		open, err := s.store.ListPendingItems(ctx, userID, []string{store.PendingOpen}, "", -1)
		if err != nil {
			log.Printf("settle cards of closed items of %s: list open cards: %v", userID, err)
			continue
		}
		for _, card := range open {
			if card.Source == store.PendingSourceItemDone {
				continue
			}
			if card.Source == store.PendingSourceItemWait {
				if byItem[card.AssistantID+"/"+card.WaitItemID] {
					s.settleCardOfClosedItem(ctx, card)
				}
				continue
			}
			session, ofSession := bySession[card.SessionID]
			if !ofSession || card.SessionID == "" || session.userID != userID || session.closedAt.IsZero() {
				continue
			}
			raised, err := time.Parse(time.RFC3339Nano, card.CreatedAt)
			if err != nil || raised.After(session.closedAt) {
				continue
			}
			s.settleCardOfClosedItem(ctx, card)
		}
	}
}

// settleCardOfClosedItem ends one card as the closed item's. A connector write
// is declined first, so the request it holds can never be allowed later.
func (s *Server) settleCardOfClosedItem(ctx context.Context, card store.PendingItem) {
	if card.Source == store.PendingSourceConnectorWrite && card.ConnectorWrite != nil && card.ConnectorWrite.ProposalID != "" {
		proposal, err := s.store.SetPersonalAgentProposalStatus(ctx, card.AssistantID, card.ConnectorWrite.ProposalID,
			[]string{store.PersonalAgentProposalPending}, store.PersonalAgentProposalDeclined, "", "")
		switch {
		case err == nil:
			s.assistant.ProposalChanged(proposal)
		case errors.Is(err, store.ErrPersonalAgentProposalSettled), errors.Is(err, store.ErrNotFound):
		default:
			log.Printf("settle connector write %s of a closed item: %v", card.ConnectorWrite.ProposalID, err)
			return
		}
	}
	if _, err := s.store.ResolvePendingItems(ctx, store.PendingResolution{
		SessionID: card.SessionID, Key: card.Key, Sources: []string{card.Source}, State: store.PendingSuperseded,
		Outcome: store.PendingOutcomeItemClosed, ResolutionReason: store.PendingResolutionAutoResolved, ResolutionDetail: "item_closed",
	}); err != nil {
		log.Printf("settle card %s of a closed item: %v", card.ID, err)
	}
}
