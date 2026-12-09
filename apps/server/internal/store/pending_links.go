package store

import "context"

// PendingLinkStore reads what a page of Needs you entries is stuck on at
// once, instead of one item or inbox read per entry (DEV-399, CHAT-11).
type PendingLinkStore interface {
	// PersonalAgentItemsOfUser are the person's items among ids, by id, in
	// any state; a missing one, another person's or a deleted one (no text)
	// is absent.
	PersonalAgentItemsOfUser(ctx context.Context, userID string, ids []string) (map[string]PersonalAgentListItem, error)
	// PersonalAgentInboxEntriesOfUser are the inbox entries among ids that
	// belong to one of the person's assistants, by id; any other is absent.
	PersonalAgentInboxEntriesOfUser(ctx context.Context, userID string, ids []string) (map[string]PersonalAgentInboxEntry, error)
}
