package sqlitestore

import (
	"context"
	"fmt"
	"strings"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// The escalator's state per item (store.PersonalAgentItemEscalationStore,
// DEV-422): one row per item it ever acted on.

var _ store.PersonalAgentItemEscalationStore = (*Store)(nil)

var itemEscalationSchema = []string{
	`CREATE TABLE IF NOT EXISTS pa_item_escalations (
		assistant_id TEXT NOT NULL,
		item_id TEXT NOT NULL,
		user_id TEXT NOT NULL,
		reason TEXT NOT NULL DEFAULT '',
		since TEXT NOT NULL DEFAULT '',
		previous_tier TEXT NOT NULL DEFAULT '',
		previous_reason TEXT NOT NULL DEFAULT '',
		signaled_at TEXT NOT NULL DEFAULT '',
		follower_session_id TEXT NOT NULL DEFAULT '',
		follower_turn_ended_at TEXT NOT NULL DEFAULT '',
		settled_at TEXT NOT NULL DEFAULT '',
		needs_you_open INTEGER NOT NULL DEFAULT 0,
		signals INTEGER NOT NULL DEFAULT 0,
		signal_window_start TEXT NOT NULL DEFAULT '',
		idle_fact_for TEXT NOT NULL DEFAULT '',
		updated_at TEXT NOT NULL,
		PRIMARY KEY (assistant_id, item_id)
	)`,
	`CREATE INDEX IF NOT EXISTS idx_pa_item_escalations_follower ON pa_item_escalations (follower_session_id)`,
	`CREATE INDEX IF NOT EXISTS idx_pa_item_escalations_user ON pa_item_escalations (user_id)`,
}

const itemEscalationColumns = `assistant_id, item_id, user_id, reason, since, previous_tier, previous_reason, signaled_at,
	follower_session_id, follower_turn_ended_at, settled_at, needs_you_open, signals, signal_window_start, idle_fact_for, updated_at`

// openEpisodeSQL: a row whose episode still needs a look (not settled, or
// its Needs you entry open).
const openEpisodeSQL = `reason <> '' AND (settled_at = '' OR needs_you_open = 1)`

func (s *Store) PersonalAgentItemEscalations(ctx context.Context, refs []store.PersonalAgentItemRef) (map[store.PersonalAgentItemRef]store.PersonalAgentItemEscalation, error) {
	found := map[store.PersonalAgentItemRef]store.PersonalAgentItemEscalation{}
	for start := 0; start < len(refs); start += 200 {
		batch := refs[start:min(start+200, len(refs))]
		conditions := make([]string, 0, len(batch))
		args := make([]any, 0, 2*len(batch))
		for _, ref := range batch {
			conditions = append(conditions, "(assistant_id = ? AND item_id = ?)")
			args = append(args, ref.AssistantID, ref.ItemID)
		}
		rows, err := s.reader().QueryContext(ctx, `SELECT `+itemEscalationColumns+` FROM pa_item_escalations WHERE `+strings.Join(conditions, " OR "), args...)
		if err != nil {
			return nil, fmt.Errorf("read item escalations: %w", err)
		}
		for rows.Next() {
			var e store.PersonalAgentItemEscalation
			if err := rows.Scan(&e.AssistantID, &e.ItemID, &e.UserID, &e.Reason, &e.Since, &e.PreviousTier, &e.PreviousReason, &e.SignaledAt,
				&e.FollowerSessionID, &e.FollowerTurnEndedAt, &e.SettledAt, &e.NeedsYouOpen, &e.Signals, &e.SignalWindowStart, &e.IdleFactFor, &e.UpdatedAt); err != nil {
				rows.Close()
				return nil, fmt.Errorf("read item escalation: %w", err)
			}
			found[e.PersonalAgentItemRef] = e
		}
		err = rows.Err()
		rows.Close()
		if err != nil {
			return nil, fmt.Errorf("read item escalations: %w", err)
		}
	}
	return found, nil
}

func (s *Store) SavePersonalAgentItemEscalation(ctx context.Context, e store.PersonalAgentItemEscalation) error {
	if e.AssistantID == "" || e.ItemID == "" {
		return fmt.Errorf("save item escalation: assistant and item are required")
	}
	_, err := s.conn().ExecContext(ctx, `INSERT INTO pa_item_escalations (`+itemEscalationColumns+`)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT (assistant_id, item_id) DO UPDATE SET user_id = excluded.user_id, reason = excluded.reason, since = excluded.since,
			previous_tier = excluded.previous_tier, previous_reason = excluded.previous_reason, signaled_at = excluded.signaled_at,
			follower_session_id = excluded.follower_session_id, follower_turn_ended_at = excluded.follower_turn_ended_at,
			settled_at = excluded.settled_at, needs_you_open = excluded.needs_you_open, signals = excluded.signals,
			signal_window_start = excluded.signal_window_start, idle_fact_for = excluded.idle_fact_for, updated_at = excluded.updated_at`,
		e.AssistantID, e.ItemID, e.UserID, e.Reason, e.Since, e.PreviousTier, e.PreviousReason, e.SignaledAt,
		e.FollowerSessionID, e.FollowerTurnEndedAt, e.SettledAt, e.NeedsYouOpen, e.Signals, e.SignalWindowStart, e.IdleFactFor, paNow())
	if err != nil {
		return fmt.Errorf("save item escalation: %w", err)
	}
	return nil
}

func (s *Store) NotePersonalAgentFollowerTurn(ctx context.Context, sessionID, startedAt, endedAt string) ([]store.PersonalAgentItemRef, error) {
	if sessionID == "" || startedAt == "" || endedAt == "" {
		return nil, nil
	}
	rows, err := s.conn().QueryContext(ctx, `UPDATE pa_item_escalations SET follower_turn_ended_at = ?
		WHERE follower_session_id = ? AND signaled_at <> '' AND julianday(signaled_at) <= julianday(?)
			AND (follower_turn_ended_at = '' OR julianday(follower_turn_ended_at) < julianday(?))
		RETURNING assistant_id, item_id`, endedAt, sessionID, startedAt, endedAt)
	if err != nil {
		return nil, fmt.Errorf("note follower turn: %w", err)
	}
	defer rows.Close()
	var refs []store.PersonalAgentItemRef
	for rows.Next() {
		var ref store.PersonalAgentItemRef
		if err := rows.Scan(&ref.AssistantID, &ref.ItemID); err != nil {
			return nil, fmt.Errorf("note follower turn: %w", err)
		}
		refs = append(refs, ref)
	}
	return refs, rows.Err()
}

func (s *Store) PersonalAgentItemsOfSessions(ctx context.Context, sessionIDs []string) ([]store.PersonalAgentItemWatch, error) {
	var watched []store.PersonalAgentItemWatch
	seen := map[store.PersonalAgentItemRef]bool{}
	for start := 0; start < len(sessionIDs); start += 300 {
		batch := sessionIDs[start:min(start+300, len(sessionIDs))]
		marks := strings.TrimSuffix(strings.Repeat("?,", len(batch)), ",")
		args := make([]any, 0, 3*len(batch))
		for range 3 {
			for _, id := range batch {
				args = append(args, id)
			}
		}
		rows, err := s.reader().QueryContext(ctx, `SELECT i.assistant_id, i.id, i.user_id FROM pa_items i WHERE i.text <> '' AND (
				i.holder_session_id IN (`+marks+`)
				OR EXISTS (SELECT 1 FROM pa_tasks t WHERE t.assistant_id = i.assistant_id AND t.item_id = i.id AND t.session_id IN (`+marks+`))
				OR EXISTS (SELECT 1 FROM pa_item_helpers h WHERE h.assistant_id = i.assistant_id AND h.item_id = i.id AND h.session_id IN (`+marks+`)))`, args...)
		if err != nil {
			return nil, fmt.Errorf("items of sessions: %w", err)
		}
		watched, err = scanItemWatches(rows, watched, seen)
		if err != nil {
			return nil, err
		}
	}
	return watched, nil
}

func (s *Store) EscalatedPersonalAgentItems(ctx context.Context, userID string) ([]store.PersonalAgentItemWatch, error) {
	query, args := `SELECT assistant_id, item_id, user_id FROM pa_item_escalations WHERE `+openEpisodeSQL, []any{}
	if userID != "" {
		query, args = query+` AND user_id = ?`, append(args, userID)
	}
	rows, err := s.reader().QueryContext(ctx, query, args...)
	if err != nil {
		return nil, fmt.Errorf("escalated items: %w", err)
	}
	return scanItemWatches(rows, nil, map[store.PersonalAgentItemRef]bool{})
}

func (s *Store) WatchedPersonalAgentItems(ctx context.Context) ([]store.PersonalAgentItemWatch, error) {
	rows, err := s.reader().QueryContext(ctx, `SELECT assistant_id, id, user_id FROM pa_items
		WHERE owner = 'assistant' AND status = 'open' AND archived_at = '' AND text <> ''
		UNION SELECT assistant_id, item_id, user_id FROM pa_item_escalations WHERE `+openEpisodeSQL)
	if err != nil {
		return nil, fmt.Errorf("watched items: %w", err)
	}
	return scanItemWatches(rows, nil, map[store.PersonalAgentItemRef]bool{})
}

type itemWatchRows interface {
	Next() bool
	Scan(...any) error
	Err() error
	Close() error
}

func scanItemWatches(rows itemWatchRows, watched []store.PersonalAgentItemWatch, seen map[store.PersonalAgentItemRef]bool) ([]store.PersonalAgentItemWatch, error) {
	defer rows.Close()
	for rows.Next() {
		var w store.PersonalAgentItemWatch
		if err := rows.Scan(&w.AssistantID, &w.ItemID, &w.UserID); err != nil {
			return nil, fmt.Errorf("read watched item: %w", err)
		}
		if !seen[w.PersonalAgentItemRef] {
			seen[w.PersonalAgentItemRef] = true
			watched = append(watched, w)
		}
	}
	return watched, rows.Err()
}
