package sqlitestore

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// MarkPersonalAgentItemAnswer keeps the newest answer time of an item's own
// conversation (DEV-419): an older answer never moves it back.
func (s *Store) MarkPersonalAgentItemAnswer(ctx context.Context, assistantID, itemID, at string) error {
	parsed, err := time.Parse(time.RFC3339Nano, at)
	if err != nil {
		return fmt.Errorf("item answer time %q: %w", at, err)
	}
	stamp := parsed.UTC().Format(time.RFC3339Nano)
	return s.withTx(ctx, func(tx *Store) error {
		var owner string
		err := tx.conn().QueryRowContext(ctx, `SELECT user_id FROM pa_items WHERE assistant_id = ? AND id = ?`, assistantID, itemID).Scan(&owner)
		if errors.Is(err, sql.ErrNoRows) {
			return store.ErrNotFound
		}
		if err != nil {
			return err
		}
		var current string
		err = tx.conn().QueryRowContext(ctx, `SELECT answer_at FROM pa_item_answers WHERE assistant_id = ? AND item_id = ?`, assistantID, itemID).Scan(&current)
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		if current != "" {
			if previous, err := time.Parse(time.RFC3339Nano, current); err == nil && !parsed.After(previous) {
				return nil
			}
		}
		if _, err := tx.conn().ExecContext(ctx, `INSERT INTO pa_item_answers (assistant_id, item_id, answer_at) VALUES (?, ?, ?)
			ON CONFLICT (assistant_id, item_id) DO UPDATE SET answer_at = excluded.answer_at`, assistantID, itemID, stamp); err != nil {
			return fmt.Errorf("mark item answer: %w", err)
		}
		// A new answer marks the item; it moves in no list.
		tx.itemDataChanged(owner, store.AccountDataAssistantItems, true, itemID)
		return nil
	})
}

// MarkPersonalAgentItemSeen moves the person's last look at an item's
// conversation to its newest answer (DEV-419). The update reads the answer
// time in the same statement, so an answer recorded after it stays unseen.
// An item with nothing unread is answered from the read pool: looking at it
// never waits for the writer (DEV-422). A mark tells only that the item was
// seen, not that the person's items changed.
func (s *Store) MarkPersonalAgentItemSeen(ctx context.Context, assistantID, itemID string) (store.PersonalAgentItemAnswer, error) {
	answers, err := s.PersonalAgentItemAnswers(ctx, assistantID, []string{itemID})
	if err != nil || !answers[itemID].Unread {
		return answers[itemID], err
	}
	result, err := s.conn().ExecContext(ctx, `UPDATE pa_item_answers SET seen_at = answer_at
		WHERE assistant_id = ? AND item_id = ? AND seen_at <> answer_at`, assistantID, itemID)
	if err != nil {
		return store.PersonalAgentItemAnswer{}, fmt.Errorf("mark item seen: %w", err)
	}
	if changed, _ := result.RowsAffected(); changed > 0 {
		var owner string
		if err := s.reader().QueryRowContext(ctx, `SELECT user_id FROM pa_items WHERE assistant_id = ? AND id = ?`, assistantID, itemID).Scan(&owner); err == nil {
			s.itemsSeen(owner, itemID)
		}
	}
	answers, err = s.PersonalAgentItemAnswers(ctx, assistantID, []string{itemID})
	return answers[itemID], err
}

// PersonalAgentItemAnswers reads the answer state of items of one assistant
// (empty: any of the person's assistants holding them).
func (s *Store) PersonalAgentItemAnswers(ctx context.Context, assistantID string, itemIDs []string) (map[string]store.PersonalAgentItemAnswer, error) {
	out := map[string]store.PersonalAgentItemAnswer{}
	if len(itemIDs) == 0 {
		return out, nil
	}
	args := make([]any, 0, len(itemIDs)+1)
	for _, id := range itemIDs {
		args = append(args, id)
	}
	query := `SELECT item_id, answer_at, seen_at FROM pa_item_answers WHERE item_id IN (` + strings.TrimSuffix(strings.Repeat("?,", len(itemIDs)), ",") + `)`
	if assistantID != "" {
		query += ` AND assistant_id = ?`
		args = append(args, assistantID)
	}
	rows, err := s.reader().QueryContext(ctx, query, args...)
	if err != nil {
		return nil, fmt.Errorf("read item answers: %w", err)
	}
	defer rows.Close()
	for rows.Next() {
		var id, answerAt, seenAt string
		if err := rows.Scan(&id, &answerAt, &seenAt); err != nil {
			return nil, fmt.Errorf("read item answer: %w", err)
		}
		out[id] = store.PersonalAgentItemAnswer{AnswerAt: answerAt, Unread: answerAt != "" && answerAt != seenAt}
	}
	return out, rows.Err()
}
