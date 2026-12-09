package sqlitestore

import (
	"context"
	"database/sql"
	"fmt"
	"slices"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// pendingLinkBatch bounds the ids one query names.
const pendingLinkBatch = 500

// PersonalAgentItemsOfUser reads the items a page of Needs you entries names
// in one query per batch (DEV-399, CHAT-11).
func (s *Store) PersonalAgentItemsOfUser(ctx context.Context, userID string, ids []string) (map[string]store.PersonalAgentListItem, error) {
	items := map[string]store.PersonalAgentListItem{}
	err := inPendingLinkBatches(ids, func(batch []any) error {
		return scanRows(ctx, s.reader(), `SELECT `+itemColumns+` FROM pa_items WHERE user_id = ? AND text <> '' AND id IN (`+sqlPlaceholders(len(batch))+`)`,
			func(rows *sql.Rows) error {
				item, err := scanItem(rows)
				if err != nil {
					return err
				}
				items[item.ID] = item
				return nil
			}, append([]any{userID}, batch...)...)
	})
	if err != nil {
		return nil, fmt.Errorf("read the items of pending items: %w", err)
	}
	return items, nil
}

// PersonalAgentInboxEntriesOfUser reads the inbox entries a page of Needs
// you entries names in one query per batch (DEV-399, CHAT-11).
func (s *Store) PersonalAgentInboxEntriesOfUser(ctx context.Context, userID string, ids []string) (map[string]store.PersonalAgentInboxEntry, error) {
	entries := map[string]store.PersonalAgentInboxEntry{}
	err := inPendingLinkBatches(ids, func(batch []any) error {
		return scanRows(ctx, s.reader(), `SELECT `+inboxColumns+` FROM pa_inbox WHERE id IN (`+sqlPlaceholders(len(batch))+`)
			AND assistant_id IN (SELECT id FROM assistants WHERE owner_user_id = ?)`,
			func(rows *sql.Rows) error {
				entry, err := scanInbox(rows)
				if err != nil {
					return err
				}
				entries[entry.ID] = entry
				return nil
			}, append(batch, userID)...)
	})
	if err != nil {
		return nil, fmt.Errorf("read the inbox entries of pending items: %w", err)
	}
	return entries, nil
}

func inPendingLinkBatches(ids []string, read func(batch []any) error) error {
	ids = slices.Compact(slices.Sorted(slices.Values(ids)))
	for start := 0; start < len(ids); start += pendingLinkBatch {
		batch := make([]any, 0, min(pendingLinkBatch, len(ids)-start))
		for _, id := range ids[start:min(start+pendingLinkBatch, len(ids))] {
			batch = append(batch, id)
		}
		if err := read(batch); err != nil {
			return err
		}
	}
	return nil
}
