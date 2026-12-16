package sqlitestore

import (
	"cmp"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// Signals by item (store.PersonalAgentItemSignalStore, DEV-324):
// pa_item_helpers ties a workspace session's helper to an item, and
// pa_item_signals keeps the signals waiting on an item for a session that
// follows it.

var _ store.PersonalAgentItemSignalStore = (*Store)(nil)

var itemSignalSchema = []string{
	`CREATE TABLE IF NOT EXISTS pa_item_helpers (
		session_id TEXT PRIMARY KEY,
		assistant_id TEXT NOT NULL,
		item_id TEXT NOT NULL,
		created_at TEXT NOT NULL,
		status TEXT NOT NULL DEFAULT 'running',
		ended_at TEXT NOT NULL DEFAULT ''
	)`,
	`CREATE INDEX IF NOT EXISTS idx_pa_item_helpers_item ON pa_item_helpers (assistant_id, item_id)`,
	`CREATE TABLE IF NOT EXISTS pa_item_signals (
		id TEXT PRIMARY KEY,
		assistant_id TEXT NOT NULL,
		item_id TEXT NOT NULL,
		sender_session_id TEXT NOT NULL DEFAULT '',
		prompt TEXT NOT NULL,
		delivery TEXT NOT NULL,
		source_json TEXT NOT NULL DEFAULT '',
		merge_key TEXT NOT NULL DEFAULT '',
		created_at TEXT NOT NULL,
		sent_session_id TEXT NOT NULL DEFAULT '',
		sent_at TEXT NOT NULL DEFAULT ''
	)`,
	`CREATE INDEX IF NOT EXISTS idx_pa_item_signals_waiting ON pa_item_signals (assistant_id, item_id, sent_at, created_at)`,
}

func (s *Store) LinkPersonalAgentItemHelper(ctx context.Context, actor, assistantID, itemID, sessionID string) error {
	if err := checkActor(actor); err != nil {
		return err
	}
	if assistantID == "" || itemID == "" || sessionID == "" {
		return errors.New("link item helper: assistant, item and session are required")
	}
	return s.withTx(ctx, func(tx *Store) error {
		previous, err := tx.linkedHelper(ctx, sessionID)
		if err != nil && !errors.Is(err, store.ErrNotFound) {
			return err
		}
		if previous.PersonTracked {
			if previous.AssistantID == assistantID && previous.ItemID == itemID {
				return nil
			}
			return store.ErrIdempotencyConflict
		}
		next := store.PersonalAgentTask{AssistantID: assistantID, ItemID: itemID, SessionID: sessionID, Status: store.PersonalAgentTaskRunning}
		var status string
		err = tx.reader().QueryRowContext(ctx, `SELECT workspace_id, status, COALESCE(json_extract(payload_json, '$.title'), '') FROM agent_sessions WHERE id = ?`,
			sessionID).Scan(&next.WorkspaceID, &status, &next.Title)
		switch {
		case err == nil:
			next.Status = store.PersonalAgentTaskStatusOf(status)
		case !errors.Is(err, sql.ErrNoRows):
			return fmt.Errorf("link item helper: read session: %w", err)
		}
		now := paNow()
		if helperFinished(next.Status) {
			next.EndedAt = now
		}
		if previous.AssistantID != assistantID {
			// Linked to another assistant's item, the helper joins this one afresh.
			previous = store.PersonalAgentTask{}
		}
		if _, err := tx.conn().ExecContext(ctx, `INSERT INTO pa_item_helpers (session_id, assistant_id, item_id, created_at, status, ended_at) VALUES (?, ?, ?, ?, ?, ?)
			ON CONFLICT (session_id) DO UPDATE SET assistant_id = excluded.assistant_id, item_id = excluded.item_id, status = excluded.status, ended_at = excluded.ended_at`,
			sessionID, assistantID, itemID, now, next.Status, next.EndedAt); err != nil {
			return fmt.Errorf("link item helper: %w", err)
		}
		return tx.recordHelperEvents(ctx, actor, now, previous, next)
	})
}

func (s *Store) SetPersonalAgentItemHelperStatus(ctx context.Context, sessionID, status, endedAt string) error {
	return s.withTx(ctx, func(tx *Store) error {
		previous, err := tx.linkedHelper(ctx, sessionID)
		if errors.Is(err, store.ErrNotFound) {
			return nil
		}
		if err != nil {
			return err
		}
		if previous.Status == status {
			return nil
		}
		next := previous
		next.Status, next.EndedAt = status, ""
		if helperFinished(status) {
			next.EndedAt = cmp.Or(endedAt, paNow())
		}
		if _, err := tx.conn().ExecContext(ctx, `UPDATE pa_item_helpers SET status = ?, ended_at = ? WHERE session_id = ?`,
			next.Status, next.EndedAt, sessionID); err != nil {
			return fmt.Errorf("set item helper status: %w", err)
		}
		if previous.PersonTracked {
			item, err := tx.GetPersonalAgentItem(ctx, previous.AssistantID, previous.ItemID)
			if err != nil {
				return err
			}
			tx.itemChanged(item, item.HomeWorkspaceID)
			return nil
		}
		return tx.recordHelperEvents(ctx, store.PersonalAgentActorFoundry, paNow(), previous, next)
	})
}

func (s *Store) PersonalAgentItemForVerifier(ctx context.Context, userID, sessionID string) (store.PersonalAgentListItem, error) {
	return scanItem(s.reader().QueryRowContext(ctx, `SELECT `+itemColumns+` FROM pa_items
		WHERE user_id = ? AND text != '' AND (
			EXISTS (
				SELECT 1 FROM pa_item_helpers h WHERE h.session_id = ? AND h.item_id = pa_items.id
				AND h.assistant_id = pa_items.assistant_id AND h.person_tracked = 0
			) OR EXISTS (
				SELECT 1 FROM pa_tasks t WHERE t.session_id = ? AND t.item_id = pa_items.id
				AND t.assistant_id = pa_items.assistant_id
			)
		) ORDER BY id LIMIT 1`, userID, sessionID, sessionID))
}

func (s *Store) ListPersonalAgentItemHelpers(ctx context.Context, assistantID, itemID string) ([]store.PersonalAgentTask, error) {
	if assistantID == "" || itemID == "" {
		return []store.PersonalAgentTask{}, nil
	}
	helpers, err := s.itemHelpers(ctx, assistantID, []store.PersonalAgentListItem{{AssistantID: assistantID, ID: itemID}})
	if err != nil {
		return nil, err
	}
	return append([]store.PersonalAgentTask{}, helpers[itemID]...), nil
}

// linkedHelperColumns read a pa_item_helpers row joined to its session (h, a)
// as the task scanLinkedHelper makes of it.
const linkedHelperColumns = `h.session_id, h.assistant_id, h.item_id, h.status, h.created_at, h.ended_at,
	COALESCE(a.workspace_id, ''), COALESCE(json_extract(a.payload_json, '$.title'), ''), h.person_tracked`

const linkedHelperFrom = `pa_item_helpers h LEFT JOIN agent_sessions a ON a.id = h.session_id`

// scanLinkedHelper reads a linked helper in the shape of the assistant's
// tasks, so an item lists both alike.
func scanLinkedHelper(row interface{ Scan(...any) error }) (store.PersonalAgentTask, error) {
	var helper store.PersonalAgentTask
	err := row.Scan(&helper.SessionID, &helper.AssistantID, &helper.ItemID, &helper.Status, &helper.CreatedAt, &helper.EndedAt,
		&helper.WorkspaceID, &helper.Title, &helper.PersonTracked)
	if errors.Is(err, sql.ErrNoRows) {
		return helper, store.ErrNotFound
	}
	if err != nil {
		return helper, fmt.Errorf("read item helper: %w", err)
	}
	helper.UpdatedAt = helper.CreatedAt
	return helper, nil
}

// linkedHelper is the helper linked by sessionID; ErrNotFound for none.
func (s *Store) linkedHelper(ctx context.Context, sessionID string) (store.PersonalAgentTask, error) {
	return scanLinkedHelper(s.reader().QueryRowContext(ctx, `SELECT `+linkedHelperColumns+` FROM `+linkedHelperFrom+` WHERE h.session_id = ?`, sessionID))
}

func (s *Store) PersonalAgentItemOfHelper(ctx context.Context, sessionID string) (store.PersonalAgentItemRef, error) {
	var ref store.PersonalAgentItemRef
	err := s.reader().QueryRowContext(ctx, `SELECT assistant_id, item_id FROM pa_item_helpers WHERE session_id = ?`, sessionID).Scan(&ref.AssistantID, &ref.ItemID)
	if errors.Is(err, sql.ErrNoRows) {
		return ref, store.ErrNotFound
	}
	if err != nil {
		return ref, fmt.Errorf("read item of helper: %w", err)
	}
	return ref, nil
}

const idleItemSignalKey = "item_idle:"

// Check the session too: it can have accepted its next input before its
// helper status is updated by the session observers.
// itemProgressEventKinds are the item events that move its work: Foundry's
// own bookkeeping (a claim, a release, a rehoming) moves nothing.
const itemProgressEventKinds = `('helper_started', 'helper_ended', 'status_changed', 'summary_updated', 'deliverables_updated',
	'deliverable_accepted', 'deliverable_confirmed', 'needs_you_opened', 'needs_you_answered', 'decided', 'edited')`

// An item in review has been handed to the person to look at: it waits on
// them, not on its follower.
var idleItemSQL = `i.owner = 'assistant' AND i.status = 'open' AND i.archived_at = '' AND i.text <> ''
	AND NOT (json_type(i.plan_json) = 'object' AND json_extract(i.plan_json, '$.progress') = 'review')
	AND NOT EXISTS (
		SELECT 1 FROM pa_tasks t LEFT JOIN agent_sessions a ON a.id = t.session_id
		WHERE t.assistant_id = i.assistant_id AND t.item_id = i.id
			AND (t.status IN ('queued', 'running', 'asking') OR a.status IN ` + store.ActiveSessionStatusesSQL + `)
		UNION ALL
		SELECT 1 FROM pa_item_helpers h LEFT JOIN agent_sessions a ON a.id = h.session_id
		WHERE h.assistant_id = i.assistant_id AND h.item_id = i.id
			AND (h.status IN ('queued', 'running', 'asking') OR a.status IN ` + store.ActiveSessionStatusesSQL + `)
	)
	AND NOT EXISTS (
		SELECT 1 FROM pa_item_signals n WHERE n.assistant_id = i.assistant_id AND n.item_id = i.id
			AND n.merge_key = '` + idleItemSignalKey + `' || i.updated_at
	)`

func (s *Store) ListIdlePersonalAgentItems(ctx context.Context, ref store.PersonalAgentItemRef, cutoff time.Time) ([]store.IdlePersonalAgentItem, error) {
	condition, args := "i.updated_at <= ?", []any{formatTime(cutoff)}
	if ref.ItemID != "" {
		condition, args = "i.assistant_id = ? AND i.id = ?", []any{ref.AssistantID, ref.ItemID}
	}
	rows, err := s.reader().QueryContext(ctx, `SELECT i.assistant_id, i.id, i.user_id, i.text, i.updated_at,
		COALESCE((SELECT MAX(e.at) FROM pa_item_events e WHERE e.assistant_id = i.assistant_id AND e.item_id = i.id
			AND e.kind IN `+itemProgressEventKinds+`), i.created_at)
		FROM pa_items i WHERE `+condition+` AND `+idleItemSQL+` ORDER BY i.updated_at, i.id`, args...)
	if err != nil {
		return nil, fmt.Errorf("list idle personal agent items: %w", err)
	}
	defer rows.Close()
	var items []store.IdlePersonalAgentItem
	for rows.Next() {
		var item store.IdlePersonalAgentItem
		if err := rows.Scan(&item.AssistantID, &item.ItemID, &item.UserID, &item.Text, &item.UpdatedAt, &item.LastProgressAt); err != nil {
			return nil, fmt.Errorf("read idle personal agent item: %w", err)
		}
		items = append(items, item)
	}
	return items, rows.Err()
}

func (s *Store) LatestPersonalAgentItemProgress(ctx context.Context, assistantID, itemID string) (time.Time, error) {
	var at, progressed sql.NullString
	err := s.reader().QueryRowContext(ctx, `SELECT
		(SELECT MAX(at) FROM pa_item_events WHERE assistant_id = ?1 AND item_id = ?2 AND kind IN `+itemProgressEventKinds+`),
		(SELECT progressed_at FROM pa_items WHERE assistant_id = ?1 AND id = ?2)`,
		assistantID, itemID).Scan(&at, &progressed)
	if err != nil {
		return time.Time{}, fmt.Errorf("read item progress: %w", err)
	}
	// A save that changes only the plan (progress, next action, what it waits
	// for) records no event; progressed_at holds it.
	var latest time.Time
	for _, value := range []sql.NullString{at, progressed} {
		if value.Valid && value.String != "" {
			if parsed := parseStoredTime(value.String); parsed.After(latest) {
				latest = parsed
			}
		}
	}
	return latest, nil
}

func (s *Store) QueuePersonalAgentItemSignal(ctx context.Context, signal store.PersonalAgentItemSignal) (bool, error) {
	if signal.ID == "" || signal.AssistantID == "" || signal.ItemID == "" {
		return false, errors.New("queue item signal: id, assistant and item are required")
	}
	source := ""
	if signal.Source != nil {
		encoded, err := json.Marshal(signal.Source)
		if err != nil {
			return false, fmt.Errorf("queue item signal: encode source: %w", err)
		}
		source = string(encoded)
	}
	if signal.CreatedAt.IsZero() {
		signal.CreatedAt = time.Now()
	}
	created := false
	err := s.withTx(ctx, func(tx *Store) error {
		var eligible string
		if signal.ItemUpdatedAt != "" {
			// The eligibility snapshot can change while the server counts
			// requests or another observer queues this fact. Recheck at insert.
			signal.MergeKey = idleItemSignalKey + signal.ItemUpdatedAt
			eligible = ` WHERE EXISTS (SELECT 1 FROM pa_items i WHERE i.assistant_id = ? AND i.id = ?
				AND i.updated_at = ? AND ` + idleItemSQL + `)`
		} else if signal.MergeKey != "" {
			if _, err := tx.conn().ExecContext(ctx, `DELETE FROM pa_item_signals WHERE assistant_id = ? AND item_id = ? AND merge_key = ? AND sent_at = '' AND id <> ?`,
				signal.AssistantID, signal.ItemID, signal.MergeKey, signal.ID); err != nil {
				return fmt.Errorf("merge item signal: %w", err)
			}
		}
		args := []any{signal.ID, signal.AssistantID, signal.ItemID, signal.SenderSessionID, signal.Prompt, signal.Delivery,
			source, signal.MergeKey, formatTime(signal.CreatedAt)}
		if eligible != "" {
			args = append(args, signal.AssistantID, signal.ItemID, signal.ItemUpdatedAt)
		}
		result, err := tx.conn().ExecContext(ctx, `INSERT INTO pa_item_signals (id, assistant_id, item_id, sender_session_id, prompt, delivery, source_json, merge_key, created_at)
			SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?`+eligible+` ON CONFLICT (id) DO NOTHING`, args...)
		if err != nil {
			return fmt.Errorf("queue item signal: %w", err)
		}
		changed, err := result.RowsAffected()
		created = changed == 1
		return err
	})
	return created, err
}

func (s *Store) WaitingPersonalAgentItemSignals(ctx context.Context, assistantID, itemID string) ([]store.PersonalAgentItemSignal, error) {
	rows, err := s.reader().QueryContext(ctx, `SELECT id, assistant_id, item_id, sender_session_id, prompt, delivery, source_json, merge_key, created_at
		FROM pa_item_signals WHERE assistant_id = ? AND item_id = ? AND sent_at = '' ORDER BY created_at, rowid`, assistantID, itemID)
	if err != nil {
		return nil, fmt.Errorf("list waiting item signals: %w", err)
	}
	defer rows.Close()
	var signals []store.PersonalAgentItemSignal
	for rows.Next() {
		var signal store.PersonalAgentItemSignal
		var source, createdAt string
		if err := rows.Scan(&signal.ID, &signal.AssistantID, &signal.ItemID, &signal.SenderSessionID, &signal.Prompt, &signal.Delivery, &source, &signal.MergeKey, &createdAt); err != nil {
			return nil, fmt.Errorf("read waiting item signal: %w", err)
		}
		if source != "" {
			if err := json.Unmarshal([]byte(source), &signal.Source); err != nil {
				return nil, fmt.Errorf("read waiting item signal %s source: %w", signal.ID, err)
			}
		}
		signal.CreatedAt = parseStoredTime(createdAt)
		signals = append(signals, signal)
	}
	return signals, rows.Err()
}

func (s *Store) ItemsWithWaitingSignals(ctx context.Context, limit int) ([]store.PersonalAgentItemRef, error) {
	if limit <= 0 {
		limit = 100
	}
	rows, err := s.reader().QueryContext(ctx, `SELECT assistant_id, item_id FROM pa_item_signals WHERE sent_at = ''
		GROUP BY assistant_id, item_id ORDER BY min(created_at) LIMIT ?`, limit)
	if err != nil {
		return nil, fmt.Errorf("list items with waiting signals: %w", err)
	}
	defer rows.Close()
	var refs []store.PersonalAgentItemRef
	for rows.Next() {
		var ref store.PersonalAgentItemRef
		if err := rows.Scan(&ref.AssistantID, &ref.ItemID); err != nil {
			return nil, fmt.Errorf("read item with waiting signals: %w", err)
		}
		refs = append(refs, ref)
	}
	return refs, rows.Err()
}

var errItemSignalRouteChanged = errors.New("item signal route changed")

func (s *Store) DeliverPersonalAgentItemSignal(ctx context.Context, item store.SessionInboxItem, at time.Time, handoff *store.PersonalAgentItemSignalHandoff) (store.SessionInboxAdmission, bool, error) {
	var admission store.SessionInboxAdmission
	delivered := false
	err := s.withTx(ctx, func(tx *Store) error {
		result, err := tx.conn().ExecContext(ctx, `UPDATE pa_item_signals SET sent_session_id = ?, sent_at = ? WHERE id = ? AND sent_at = ''`,
			item.SessionID, formatTime(at), item.InputID)
		if err != nil {
			return fmt.Errorf("mark item signal sent: %w", err)
		}
		changed, err := result.RowsAffected()
		if err != nil || changed == 0 {
			return err
		}
		if handoff != nil {
			if err := tx.handoffItemSignal(ctx, *handoff, item.SessionID); err != nil {
				return err
			}
		}
		admission, err = tx.AdmitSessionInboxItem(ctx, item, store.SessionInboxRules{Now: at})
		delivered = err == nil
		return err
	})
	if errors.Is(err, errItemSignalRouteChanged) {
		return admission, false, nil // Resolve the recipient again on the next pump.
	}
	return admission, delivered && err == nil, err
}

func (s *Store) MarkPersonalAgentItemSignalSent(ctx context.Context, signalID, recipientID string, at time.Time, handoff *store.PersonalAgentItemSignalHandoff) (bool, error) {
	marked := false
	err := s.withTx(ctx, func(tx *Store) error {
		result, err := tx.conn().ExecContext(ctx, `UPDATE pa_item_signals SET sent_session_id = ?, sent_at = ? WHERE id = ? AND sent_at = ''`,
			recipientID, formatTime(at), signalID)
		if err != nil {
			return fmt.Errorf("mark item signal sent: %w", err)
		}
		changed, err := result.RowsAffected()
		if err != nil || changed == 0 {
			return err
		}
		if handoff != nil {
			if err := tx.handoffItemSignal(ctx, *handoff, recipientID); err != nil {
				return err
			}
		}
		if err := tx.trackBootstrappedQuestionAnswer(ctx, signalID, recipientID, at); err != nil {
			return err
		}
		marked = true
		return nil
	})
	if errors.Is(err, errItemSignalRouteChanged) {
		return false, nil
	}
	return marked && err == nil, err
}

func (s *Store) handoffItemSignal(ctx context.Context, handoff store.PersonalAgentItemSignalHandoff, recipientID string) error {
	item, err := s.GetPersonalAgentItem(ctx, handoff.AssistantID, handoff.ItemID)
	if errors.Is(err, store.ErrNotFound) {
		return errItemSignalRouteChanged
	}
	if err != nil {
		return err
	}
	if item.HolderSessionID == recipientID {
		return nil // A preceding signal in this batch already transferred the hold.
	}
	if item.HolderSessionID != handoff.PreviousHolderID || item.Status != store.PersonalAgentItemOpen || item.ArchivedAt != "" {
		return errItemSignalRouteChanged
	}
	previous, err := s.GetAgentSessionSummary(ctx, handoff.PreviousHolderID)
	if err == nil && previous.ArchivedAt == "" && !handoff.AllowLivePrevious {
		return errItemSignalRouteChanged
	}
	if err != nil && !errors.Is(err, store.ErrNotFound) {
		return err
	}
	recipient, err := s.GetAgentSessionSummary(ctx, recipientID)
	if errors.Is(err, store.ErrNotFound) || (err == nil && (recipient.ArchivedAt != "" || recipient.Status == "canceled")) {
		return errItemSignalRouteChanged
	}
	if err != nil {
		return err
	}
	saved, _, err := s.ClaimPersonalAgentItemConversation(ctx, item.AssistantID, item.ID, recipientID, handoff.PreviousHolderID)
	if err != nil {
		return err
	}
	// A routing change alone does not rearm the idle fact for this item update.
	_, err = s.conn().ExecContext(ctx, `UPDATE pa_item_signals SET merge_key = ? WHERE assistant_id = ? AND item_id = ? AND merge_key = ?`,
		idleItemSignalKey+saved.UpdatedAt, item.AssistantID, item.ID, idleItemSignalKey+item.UpdatedAt)
	return err
}
