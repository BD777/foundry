package assistant

import (
	"context"
	"fmt"
	"strings"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// A Needs you entry is stuck on the item its session works on (DEV-324's
// ledger), found only from what Foundry recorded: a helper is tied to its item
// (the assistant's task on it, or a helper linked to it), and a session that
// holds exactly one open item is that item's. A session that holds several
// names none of them. An item_wait entry names its own item. Nothing reads the
// entry's words to decide. This is the one rule: the items page, Needs you,
// item activity and an item's close check all link entries through it.

// PendingItemLink is the open item a session's entries are stuck on.
type PendingItemLink struct {
	AssistantID string
	ItemID      string
	Text        string
}

// openItemsBySession maps each session tied to one of the person's open items
// to that item: its helpers first, then a holder of only that item.
func (s *Service) openItemsBySession(ctx context.Context, userID string) (map[string]PendingItemLink, error) {
	links := map[string]PendingItemLink{}
	held := map[string][]PendingItemLink{}
	filter := store.PersonalAgentItemFilter{UserID: userID, View: store.PersonalAgentItemViewOpen, Limit: store.PersonalAgentItemPageMax}
	for {
		page, err := s.store.ListPersonalAgentItemPage(ctx, "", filter)
		if err != nil {
			return nil, fmt.Errorf("list open items: %w", err)
		}
		for _, item := range page.Items {
			link := PendingItemLink{AssistantID: item.AssistantID, ItemID: item.ID, Text: item.Text}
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

// PendingLinks finds the open item each of a list of entries is stuck on
// from a fixed number of reads however long the list (DEV-399, CHAT-11): the
// items the entries name, the inbox entries they came from with those
// entries' items, and, only when an entry is left to its session, the
// person's open items by session.
type PendingLinks struct {
	items map[string]store.PersonalAgentListItem
	// inbox is each assistant_inbox entry's inbox entry, by the entry's id.
	inbox     map[string]store.PersonalAgentInboxEntry
	bySession map[string]PendingItemLink
}

// inboxEntryID is the inbox entry an assistant_inbox entry stands for.
func inboxEntryID(item store.PendingItem) (string, bool) {
	if item.Source != store.PendingSourceAssistantInbox || item.AssistantID == "" {
		return "", false
	}
	id, found := strings.CutPrefix(item.Key, "inbox:")
	return id, found && id != ""
}

// ReadPendingLinks reads what links each of entries to its item.
func (s *Service) ReadPendingLinks(ctx context.Context, userID string, entries []store.PendingItem) (PendingLinks, error) {
	links := PendingLinks{inbox: map[string]store.PersonalAgentInboxEntry{}}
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

// InboxEntry is the inbox entry an assistant_inbox entry came from.
func (links PendingLinks) InboxEntry(pendingID string) (store.PersonalAgentInboxEntry, bool) {
	entry, found := links.inbox[pendingID]
	return entry, found
}

// leftToSession reports whether nothing but the entry's session names its item.
func (links PendingLinks) leftToSession(item store.PendingItem) bool {
	if item.WaitItemID != "" {
		return false
	}
	entry, found := links.inbox[item.ID]
	return !found || entry.ItemID == ""
}

// Resolve is the item the entry is stuck on and, for an open item_wait entry,
// what that item waits for. An inbox entry uses its original item's scope even
// if its turn has not started or a different session has since taken over.
func (links PendingLinks) Resolve(item store.PendingItem) (PendingItemLink, string) {
	if item.WaitItemID != "" {
		target, found := links.items[item.WaitItemID]
		if !found || target.ArchivedAt != "" {
			return PendingItemLink{}, ""
		}
		link := PendingItemLink{AssistantID: target.AssistantID, ItemID: target.ID, Text: target.Text}
		if item.Source == store.PendingSourceItemWait && item.State == store.PendingOpen {
			if !store.ItemWaitsOnPerson(target) || item.Key != store.ItemWaitKey(target.ID, target.Plan) {
				return PendingItemLink{}, ""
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
			return PendingItemLink{}, ""
		}
		return PendingItemLink{AssistantID: entry.AssistantID, ItemID: target.ID, Text: target.Text}, ""
	}
	return links.bySession[item.SessionID], ""
}

// showsOnItem: an open entry the person handles that the item lists.
func showsOnItem(item store.PendingItem) bool {
	return item.State == store.PendingOpen && store.PendingHandledBy(item) == store.PendingHandlerPerson &&
		item.Source != store.PendingSourceDigest && item.Source != store.PendingSourceItemDone
}

// WaitsOnPerson is a request the person has to act on now: open and theirs to
// handle, not their assistant's, and not a note that asks for nothing. Every
// count of Needs you counts these.
func WaitsOnPerson(item store.PendingItem) bool {
	return item.State == store.PendingOpen && store.PendingHandledBy(item) == store.PendingHandlerPerson &&
		item.Source != store.PendingSourceNotice
}

// ItemRequests are the open Needs you entries stuck on one item.
type ItemRequests struct {
	// NeedsYou are the entries the item lists for the person, newest first.
	NeedsYou []store.PersonalAgentItemNeedsYou
	// ForPerson counts those that ask the person to act (not notes);
	// ForPersonSince is when the oldest of them was asked.
	ForPerson      int
	ForPersonSince string
	// ForAssistant counts the open entries the assistant answers.
	ForAssistant int
}

// ItemRequests is what waits on the person, and on their assistant, for
// each of the person's open items, by item id. It only reads: item_wait
// entries follow their items as the items change and in the periodic sweep.
func (s *Service) ItemRequests(ctx context.Context, userID string) (map[string]ItemRequests, error) {
	pending, err := s.store.ListVisibleOpenPendingItems(ctx, userID)
	if err != nil {
		return nil, fmt.Errorf("list pending items: %w", err)
	}
	byItem := map[string]ItemRequests{}
	var linked []store.PendingItem
	for _, entry := range pending {
		if showsOnItem(entry) || (entry.State == store.PendingOpen && store.PendingHandledBy(entry) == store.PendingHandlerAssistant) {
			linked = append(linked, entry)
		}
	}
	if len(linked) == 0 {
		return byItem, nil
	}
	links, err := s.ReadPendingLinks(ctx, userID, linked)
	if err != nil {
		return nil, err
	}
	for _, entry := range linked {
		link, _ := links.Resolve(entry)
		if link.ItemID == "" {
			continue
		}
		requests := byItem[link.ItemID]
		switch {
		case store.PendingHandledBy(entry) == store.PendingHandlerAssistant:
			requests.ForAssistant++
		default:
			requests.NeedsYou = append(requests.NeedsYou, store.PersonalAgentItemNeedsYou{
				ID: entry.ID, Source: entry.Source, Title: entry.Title, SessionID: entry.SessionID, CreatedAt: entry.CreatedAt,
			})
			// An item_attention entry is about the item's attention, not a
			// request that makes the item the person's turn.
			if WaitsOnPerson(entry) && entry.Source != store.PendingSourceItemAttention {
				requests.ForPerson++
				if requests.ForPersonSince == "" || entry.CreatedAt < requests.ForPersonSince {
					requests.ForPersonSince = entry.CreatedAt
				}
			}
		}
		byItem[link.ItemID] = requests
	}
	return byItem, nil
}
