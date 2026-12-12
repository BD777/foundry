package httpapi

import (
	"context"
	"fmt"
	"slices"
	"strings"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// A Needs you entry is stuck on the item its session works on (DEV-324's
// ledger), found only from what Foundry recorded: a helper is tied to its item
// (the assistant's task on it, or a helper linked to it), and a session that
// holds exactly one open item is that item's. A session that holds several
// names none of them. An item_wait entry names its own item. Nothing reads the
// entry's words to decide.

// pendingItemLink is the open item a session's entries are stuck on.
type pendingItemLink struct {
	AssistantID string
	ItemID      string
	Text        string
}

// openItemsBySession maps each session tied to one of the person's open items
// to that item: its helpers first, then a holder of only that item.
func (s *Server) openItemsBySession(ctx context.Context, userID string) (map[string]pendingItemLink, error) {
	links := map[string]pendingItemLink{}
	held := map[string][]pendingItemLink{}
	filter := store.PersonalAgentItemFilter{UserID: userID, View: store.PersonalAgentItemViewOpen, Limit: store.PersonalAgentItemPageMax}
	for {
		page, err := s.store.ListPersonalAgentItemPage(ctx, "", filter)
		if err != nil {
			return nil, fmt.Errorf("list open items: %w", err)
		}
		for _, item := range page.Items {
			link := pendingItemLink{AssistantID: item.AssistantID, ItemID: item.ID, Text: item.Text}
			for _, helper := range page.Helpers[item.ID] {
				if _, seen := links[helper.SessionID]; helper.SessionID != "" && !seen {
					links[helper.SessionID] = link
				}
			}
			if item.HolderSessionID != "" {
				held[item.HolderSessionID] = append(held[item.HolderSessionID], link)
			}
		}
		if page.NextOffset == 0 {
			break
		}
		filter.Offset = page.NextOffset
	}
	for sessionID, items := range held {
		if _, seen := links[sessionID]; !seen && len(items) == 1 {
			links[sessionID] = items[0]
		}
	}
	return links, nil
}

// pendingLinks finds the open item each of a list of entries is stuck on
// from a fixed number of reads however long the list (DEV-399, CHAT-11): the
// items the entries name, the inbox entries they came from with those
// entries' items, and, only when an entry is left to its session, the
// person's open items by session.
type pendingLinks struct {
	items map[string]store.PersonalAgentListItem
	// inbox is each assistant_inbox entry's inbox entry, by the entry's id.
	inbox     map[string]store.PersonalAgentInboxEntry
	bySession map[string]pendingItemLink
}

// inboxEntryID is the inbox entry an assistant_inbox entry stands for.
func inboxEntryID(item store.PendingItem) (string, bool) {
	if item.Source != store.PendingSourceAssistantInbox || item.AssistantID == "" {
		return "", false
	}
	id, found := strings.CutPrefix(item.Key, "inbox:")
	return id, found && id != ""
}

func (s *Server) readPendingLinks(ctx context.Context, userID string, entries []store.PendingItem) (pendingLinks, error) {
	links := pendingLinks{inbox: map[string]store.PersonalAgentInboxEntry{}}
	var inboxIDs, itemIDs []string
	for _, item := range entries {
		if item.WaitItemID != "" {
			itemIDs = append(itemIDs, item.WaitItemID)
		}
		if id, ok := inboxEntryID(item); ok {
			inboxIDs = append(inboxIDs, id)
		}
	}
	if len(inboxIDs) > 0 {
		inbox, err := s.store.PersonalAgentInboxEntriesOfUser(ctx, userID, inboxIDs)
		if err != nil {
			return links, err
		}
		for _, item := range entries {
			id, _ := inboxEntryID(item)
			if entry, found := inbox[id]; found && entry.AssistantID == item.AssistantID {
				links.inbox[item.ID] = entry
				if entry.ItemID != "" {
					itemIDs = append(itemIDs, entry.ItemID)
				}
			}
		}
	}
	if len(itemIDs) > 0 {
		items, err := s.store.PersonalAgentItemsOfUser(ctx, userID, itemIDs)
		if err != nil {
			return links, err
		}
		links.items = items
	}
	for _, item := range entries {
		if item.SessionID != "" && links.leftToSession(item) {
			bySession, err := s.openItemsBySession(ctx, userID)
			if err != nil {
				return links, err
			}
			links.bySession = bySession
			break
		}
	}
	return links, nil
}

// leftToSession reports whether nothing but the entry's session names its item.
func (links pendingLinks) leftToSession(item store.PendingItem) bool {
	if item.WaitItemID != "" {
		return false
	}
	entry, found := links.inbox[item.ID]
	return !found || entry.ItemID == ""
}

// resolve is the item the entry is stuck on and, for an open item_wait entry,
// what that item waits for. An inbox entry uses its original item's scope even
// if its turn has not started or a different session has since taken over.
func (links pendingLinks) resolve(item store.PendingItem) (pendingItemLink, string) {
	if item.WaitItemID != "" {
		target, found := links.items[item.WaitItemID]
		if !found || target.ArchivedAt != "" {
			return pendingItemLink{}, ""
		}
		link := pendingItemLink{AssistantID: target.AssistantID, ItemID: target.ID, Text: target.Text}
		if item.Source == store.PendingSourceItemWait && item.State == store.PendingOpen {
			if !store.ItemWaitsOnPerson(target) || item.Key != store.ItemWaitKey(target.ID, target.Plan) {
				return pendingItemLink{}, ""
			}
			return link, target.Plan.WaitingFor
		}
		return link, ""
	}
	if !links.leftToSession(item) {
		entry := links.inbox[item.ID]
		target, found := links.items[entry.ItemID]
		if !found || target.AssistantID != entry.AssistantID || target.UserID != entry.UserID ||
			target.ArchivedAt != "" || target.Status != store.PersonalAgentItemOpen {
			return pendingItemLink{}, ""
		}
		return pendingItemLink{AssistantID: entry.AssistantID, ItemID: target.ID, Text: target.Text}, ""
	}
	return links.bySession[item.SessionID], ""
}

func showsOnItem(item store.PendingItem) bool {
	return item.State == store.PendingOpen && store.PendingHandledBy(item) == store.PendingHandlerPerson &&
		item.Source != store.PendingSourceDigest && item.Source != store.PendingSourceItemDone
}

// waitsOnPerson is a request the person has to act on now: open and theirs to
// handle, not their assistant's, and not a note that asks for nothing. Every
// count of Needs you counts these.
func waitsOnPerson(item store.PendingItem) bool {
	return item.State == store.PendingOpen && store.PendingHandledBy(item) == store.PendingHandlerPerson &&
		item.Source != store.PendingSourceNotice
}

// needsYouByItem is what waits on the person for each of their open items, by
// item id, newest first: the visible entries Needs you lists and counts. It
// only reads: item_wait entries follow their items as the items change
// (itemChangedForWaits) and in the periodic sweep (sweepItemWaits).
func (s *Server) needsYouByItem(ctx context.Context, userID string) (map[string][]store.PersonalAgentItemNeedsYou, error) {
	pending, err := s.store.ListVisibleOpenPendingItems(ctx, userID)
	if err != nil {
		return nil, fmt.Errorf("list pending items: %w", err)
	}
	byItem := map[string][]store.PersonalAgentItemNeedsYou{}
	shown := slices.DeleteFunc(pending, func(item store.PendingItem) bool { return !showsOnItem(item) })
	if len(shown) == 0 {
		return byItem, nil
	}
	links, err := s.readPendingLinks(ctx, userID, shown)
	if err != nil {
		return nil, err
	}
	for _, item := range shown {
		link, _ := links.resolve(item)
		if link.ItemID == "" {
			continue
		}
		byItem[link.ItemID] = append(byItem[link.ItemID], store.PersonalAgentItemNeedsYou{
			ID: item.ID, Source: item.Source, Title: item.Title, SessionID: item.SessionID, CreatedAt: item.CreatedAt,
		})
	}
	return byItem, nil
}
