package sqlitestore

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"reflect"
	"slices"
	"strings"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

var _ store.PersonalAgentInboxStore = (*Store)(nil)

func (s *Store) setupPersonalAgentInbox(ctx context.Context) error {
	for _, statement := range []string{
		`CREATE TABLE IF NOT EXISTS pa_inbox (
			id TEXT PRIMARY KEY, user_id TEXT NOT NULL,assistant_id TEXT NOT NULL DEFAULT '', channel TEXT NOT NULL,
			message_id TEXT NOT NULL, text TEXT NOT NULL, status TEXT NOT NULL,
			revision INTEGER NOT NULL, input_id TEXT NOT NULL UNIQUE,
			session_id TEXT NOT NULL DEFAULT '', waiting_reason TEXT NOT NULL DEFAULT '',
			lease_until TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
			origin_json TEXT NOT NULL DEFAULT 'null',
			root_id TEXT NOT NULL DEFAULT '',
			timezone TEXT NOT NULL DEFAULT '',
			result_status TEXT NOT NULL DEFAULT '',
			result_text TEXT NOT NULL DEFAULT '',
			result_error TEXT NOT NULL DEFAULT '',
			result_truncated INTEGER NOT NULL DEFAULT 0,
			notify_pending INTEGER NOT NULL DEFAULT 0,
			dismissed_by TEXT NOT NULL DEFAULT '',
			dismissed_at TEXT NOT NULL DEFAULT '',
			attachments_json TEXT NOT NULL DEFAULT '[]',
			UNIQUE(user_id, channel, message_id))`,
		`CREATE INDEX IF NOT EXISTS idx_pa_inbox_user ON pa_inbox(user_id, created_at DESC)`,
		`CREATE INDEX IF NOT EXISTS idx_pa_inbox_due ON pa_inbox(status, lease_until, created_at)`,
		// A message the person gave up on keeps who dismissed it and when.
		`ALTER TABLE pa_inbox ADD COLUMN dismissed_by TEXT NOT NULL DEFAULT ''`,
		`ALTER TABLE pa_inbox ADD COLUMN dismissed_at TEXT NOT NULL DEFAULT ''`,
		// A web message keeps the files uploaded for it across retries.
		`ALTER TABLE pa_inbox ADD COLUMN attachments_json TEXT NOT NULL DEFAULT '[]'`,
		`ALTER TABLE pa_inbox ADD COLUMN annotations_json TEXT NOT NULL DEFAULT '[]'`,
		// An item's conversation keys its messages by item (DEV-340); the home has ''.
		`ALTER TABLE pa_inbox ADD COLUMN item_id TEXT NOT NULL DEFAULT ''`,
		`ALTER TABLE pa_inbox ADD COLUMN workspace_ref TEXT NOT NULL DEFAULT ''`,
		`CREATE INDEX IF NOT EXISTS idx_pa_inbox_conversation ON pa_inbox(assistant_id, item_id, created_at DESC, id)`,
	} {
		if _, err := s.conn().ExecContext(ctx, statement); err != nil && !strings.Contains(err.Error(), "duplicate column name") {
			return fmt.Errorf("migrate personal agent inbox: %w", err)
		}
	}
	return nil
}

const inboxColumns = `id,user_id,assistant_id,channel,message_id,text,status,revision,input_id,session_id,waiting_reason,lease_until,created_at,updated_at,origin_json,root_id,result_status,result_text,result_error,result_truncated,notify_pending,timezone,dismissed_by,dismissed_at,attachments_json,annotations_json,item_id,workspace_ref`

func scanInbox(row interface{ Scan(...any) error }) (store.PersonalAgentInboxEntry, error) {
	var entry store.PersonalAgentInboxEntry
	var origin, attachments, annotations string
	err := row.Scan(&entry.ID, &entry.UserID, &entry.AssistantID, &entry.Channel, &entry.MessageID, &entry.Text,
		&entry.Status, &entry.Revision, &entry.InputID, &entry.SessionID, &entry.WaitingReason,
		&entry.LeaseUntil, &entry.CreatedAt, &entry.UpdatedAt, &origin, &entry.RootID,
		&entry.ResultStatus, &entry.ResultText, &entry.ResultError, &entry.ResultTruncated, &entry.NotificationPending, &entry.Timezone,
		&entry.DismissedBy, &entry.DismissedAt, &attachments, &annotations, &entry.ItemID, &entry.WorkspaceRef)
	if errors.Is(err, sql.ErrNoRows) {
		err = store.ErrNotFound
	}
	if err == nil {
		err = json.Unmarshal([]byte(origin), &entry.Origin)
	}
	if err == nil && attachments != "" && attachments != "[]" {
		err = json.Unmarshal([]byte(attachments), &entry.Attachments)
	}
	if err == nil && annotations != "" && annotations != "[]" {
		err = json.Unmarshal([]byte(annotations), &entry.Annotations)
	}
	return entry, err
}

func (s *Store) CapturePersonalAgentInbox(ctx context.Context, entry store.PersonalAgentInboxEntry) (store.PersonalAgentInboxEntry, error) {
	entry.Attachments = store.NormalizeChatAttachments(entry.Attachments)
	entry.Annotations = store.NormalizeSessionInputAnnotations(entry.Annotations)
	if entry.ID == "" || entry.UserID == "" || entry.AssistantID == "" || entry.MessageID == "" ||
		(entry.Text == "" && len(entry.Attachments) == 0) ||
		!(slices.Contains([]string{"web", "feishu"}, entry.Channel) || strings.HasPrefix(entry.Channel, "mc:")) || !store.ValidSessionInputID(entry.InputID) {
		return entry, errors.New("inbox requires a source, person, text or files, and native input identity")
	}
	var saved store.PersonalAgentInboxEntry
	err := s.withTx(ctx, func(tx *Store) error {
		existing, err := scanInbox(tx.conn().QueryRowContext(ctx, `SELECT `+inboxColumns+` FROM pa_inbox
			WHERE user_id=? AND channel=? AND message_id=?`, entry.UserID, entry.Channel, entry.MessageID))
		if err == nil {
			if existing.Text != entry.Text || existing.InputID != entry.InputID || !reflect.DeepEqual(existing.Origin, entry.Origin) ||
				!slices.Equal(existing.Attachments, entry.Attachments) || !reflect.DeepEqual(existing.Annotations, entry.Annotations) ||
				existing.ItemID != entry.ItemID || existing.WorkspaceRef != entry.WorkspaceRef {
				return store.ErrIdempotencyConflict
			}
			saved = existing
			return nil
		}
		if !errors.Is(err, store.ErrNotFound) {
			return err
		}
		entry.Status, entry.Revision = "pending", 1
		if entry.RootID == "" {
			entry.RootID = entry.ID
		}
		entry.ResultStatus, entry.ResultText, entry.ResultError, entry.ResultTruncated, entry.NotificationPending = "", "", "", false, false
		entry.SessionID, entry.WaitingReason, entry.LeaseUntil = "", "", ""
		entry.DismissedBy, entry.DismissedAt = "", ""
		entry.CreatedAt, entry.UpdatedAt = paNow(), paNow()
		origin, err := json.Marshal(entry.Origin)
		if err != nil {
			return err
		}
		attachments, err := json.Marshal(entry.Attachments)
		if err != nil {
			return err
		}
		annotations, err := json.Marshal(entry.Annotations)
		if err != nil {
			return err
		}
		_, err = tx.conn().ExecContext(ctx, `INSERT INTO pa_inbox (`+inboxColumns+`) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
			entry.ID, entry.UserID, entry.AssistantID, entry.Channel, entry.MessageID, entry.Text, entry.Status, entry.Revision,
			entry.InputID, entry.SessionID, entry.WaitingReason, entry.LeaseUntil, entry.CreatedAt, entry.UpdatedAt, string(origin),
			entry.RootID, "", "", "", false, false, entry.Timezone, entry.DismissedBy, entry.DismissedAt, string(attachments), string(annotations), entry.ItemID, entry.WorkspaceRef)
		if err != nil {
			return err
		}
		saved = entry
		tx.accountDataChanged(entry.UserID, "", store.AccountDataAssistantInbox)
		return nil
	})
	return saved, err
}

func (s *Store) PersonalAgentInboxByInput(ctx context.Context, assistantID, inputID string) (store.PersonalAgentInboxEntry, error) {
	return scanInbox(s.reader().QueryRowContext(ctx, `SELECT `+inboxColumns+` FROM pa_inbox WHERE assistant_id=? AND input_id=?`, assistantID, inputID))
}

func (s *Store) PendingPersonalAgentInboxNotifications(ctx context.Context, now string, limit int) ([]store.PersonalAgentInboxEntry, error) {
	return s.queryInbox(ctx, `notify_pending=1 AND result_status<>'' AND (lease_until='' OR julianday(lease_until)<=julianday(?)) ORDER BY updated_at LIMIT ?`, now, min(max(limit, 1), 100))
}

// UnresolvedPersonalAgentInboxResults lists the entries whose attempt ended
// without their receipt: no result recorded yet, or a canceled one still
// marked delivered by an older server (DEV-279).
func (s *Store) UnresolvedPersonalAgentInboxResults(ctx context.Context, limit int) ([]store.PersonalAgentInboxEntry, error) {
	return s.queryInbox(ctx, `status='delivered' AND session_id<>'' AND (result_status='' OR result_status='canceled') ORDER BY created_at LIMIT ?`, min(max(limit, 1), 100))
}

// PersonalAgentInboxSession is the session the home conversation continues in.
func (s *Store) PersonalAgentInboxSession(ctx context.Context, assistantID, channel string) (string, error) {
	return s.inboxChainSession(ctx, assistantID, channel, "")
}

func (s *Store) PersonalAgentItemInboxSession(ctx context.Context, assistantID, channel, itemID string) (string, error) {
	if itemID == "" {
		return "", store.ErrNotFound
	}
	return s.inboxChainSession(ctx, assistantID, channel, itemID)
}

// PersonalAgentItemConversationSessions reads the sessions of every item's
// conversation of the assistant, each part of it (DEV-340).
func (s *Store) PersonalAgentItemConversationSessions(ctx context.Context, assistantID, userID, itemID string) (map[string]bool, error) {
	// The input event is committed with the session, before the creation
	// event is published or the inbox dispatcher saves its receipt.
	query := `SELECT DISTINCT COALESCE(NULLIF(inbox.session_id,''), event.session_id)
		FROM pa_inbox AS inbox LEFT JOIN agent_session_events AS event
			ON inbox.session_id='' AND event.id=? || inbox.input_id
		WHERE inbox.assistant_id=? AND inbox.user_id=? AND inbox.item_id<>''
			AND (inbox.session_id<>'' OR event.session_id IS NOT NULL)`
	args := []any{store.SessionInputEventID(""), assistantID, userID}
	if itemID != "" {
		query += ` AND item_id=?`
		args = append(args, itemID)
	}
	rows, err := s.reader().QueryContext(ctx, query, args...)
	if err != nil {
		return nil, fmt.Errorf("list item conversation sessions: %w", err)
	}
	defer rows.Close()
	sessionIDs := map[string]bool{}
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, fmt.Errorf("scan item conversation session: %w", err)
		}
		sessionIDs[id] = true
	}
	return sessionIDs, rows.Err()
}

func (s *Store) PersonalAgentConversationItem(ctx context.Context, assistantID, sessionID, inputID string) (string, error) {
	var itemID string
	err := s.reader().QueryRowContext(ctx, `SELECT item_id FROM pa_inbox
		WHERE assistant_id=? AND item_id<>'' AND ((session_id<>'' AND session_id=?) OR input_id=?) LIMIT 1`,
		assistantID, sessionID, inputID).Scan(&itemID)
	if errors.Is(err, sql.ErrNoRows) {
		err = store.ErrNotFound
	}
	return itemID, err
}

// inboxChainSession is the latest session of one conversation: the home
// (itemID "") or one item's.
func (s *Store) inboxChainSession(ctx context.Context, assistantID, channel, itemID string) (string, error) {
	rowID, found, err := timeEdgeRowID(ctx, s.reader(), "pa_inbox", "created_at", "assistant_id=? AND channel=? AND item_id=? AND session_id<>''", []any{assistantID, channel, itemID}, true)
	if err != nil {
		return "", err
	}
	if !found {
		return "", store.ErrNotFound
	}
	var id string
	err = s.reader().QueryRowContext(ctx, `SELECT session_id FROM pa_inbox WHERE rowid = ?`, rowID).Scan(&id)
	return id, err
}

func (s *Store) GetPersonalAgentInbox(ctx context.Context, assistantID, id string) (store.PersonalAgentInboxEntry, error) {
	return scanInbox(s.reader().QueryRowContext(ctx, `SELECT `+inboxColumns+` FROM pa_inbox WHERE assistant_id=? AND id=?`, assistantID, id))
}

func (s *Store) queryInbox(ctx context.Context, where string, args ...any) ([]store.PersonalAgentInboxEntry, error) {
	rows, err := s.reader().QueryContext(ctx, `SELECT `+inboxColumns+` FROM pa_inbox WHERE `+where, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	items := []store.PersonalAgentInboxEntry{}
	for rows.Next() {
		item, err := scanInbox(rows)
		if err != nil {
			return nil, err
		}
		items = append(items, item)
	}
	return items, rows.Err()
}

func (s *Store) ListPersonalAgentInbox(ctx context.Context, assistantID string, limit int) ([]store.PersonalAgentInboxEntry, error) {
	// The person's aggregate inbox feeds Needs You across all conversations.
	return s.queryInbox(ctx, `assistant_id=? AND channel NOT LIKE 'mc:%' ORDER BY created_at DESC,id LIMIT ?`, assistantID, min(max(limit, 1), 200))
}

func (s *Store) ListPersonalAgentConversationInbox(ctx context.Context, assistantID, itemID string, limit int) ([]store.PersonalAgentInboxEntry, error) {
	// Message channel entries (DEV-203) are the channel's own record, not
	// the person's conversation; an item's messages belong to its item (DEV-340).
	return s.queryInbox(ctx, `assistant_id=? AND channel NOT LIKE 'mc:%' AND item_id=? ORDER BY created_at DESC,id LIMIT ?`, assistantID, itemID, min(max(limit, 1), 200))
}

func (s *Store) DuePersonalAgentInbox(ctx context.Context, now string, limit int) ([]store.PersonalAgentInboxEntry, error) {
	return s.queryInbox(ctx, `status IN ('pending','waiting','dispatching')
		AND (lease_until='' OR julianday(lease_until)<=julianday(?))
		AND NOT EXISTS (SELECT 1 FROM pa_inbox AS earlier
			WHERE earlier.assistant_id=pa_inbox.assistant_id AND earlier.status IN ('pending','waiting','dispatching')
			-- One at a time per conversation: an item's messages keep their own
			-- order (DEV-340); one at a time per message channel conversation
			-- (mc:…, DEV-203), and among the person's own messages.
			AND earlier.item_id=pa_inbox.item_id
			AND (earlier.channel=pa_inbox.channel OR (earlier.channel NOT LIKE 'mc:%' AND pa_inbox.channel NOT LIKE 'mc:%'))
			AND (earlier.created_at<pa_inbox.created_at OR
				(earlier.created_at=pa_inbox.created_at AND earlier.rowid<pa_inbox.rowid)))
		ORDER BY lease_until,created_at,id LIMIT ?`, now, min(max(limit, 1), 200))
}

// PersonalAgentInboxAwaitsTurn reports whether one of the person's own
// messages to the assistant (not a message channel's, DEV-203) waits only
// for its conversation's next turn: not tried yet, being delivered, or
// waiting because the assistant was busy.
func (s *Store) PersonalAgentInboxAwaitsTurn(ctx context.Context, assistantID, itemID string) (bool, error) {
	var waiting bool
	err := s.reader().QueryRowContext(ctx, `SELECT EXISTS (SELECT 1 FROM pa_inbox WHERE assistant_id=? AND channel NOT LIKE 'mc:%' AND item_id=?
		AND (status IN ('pending','dispatching') OR (status='waiting' AND waiting_reason='assistant_busy')))`, assistantID, itemID).Scan(&waiting)
	return waiting, err
}

// ReleasePersonalAgentInboxBusy makes the person's messages that waited for
// the busy assistant due at once. The lease only schedules the next try, so
// the revision a dispatcher may hold stays as it is.
func (s *Store) ReleasePersonalAgentInboxBusy(ctx context.Context, assistantID, itemID string) error {
	return s.withTx(ctx, func(tx *Store) error {
		return scanRows(ctx, tx.conn(), `UPDATE pa_inbox SET lease_until='' WHERE assistant_id=? AND item_id=? AND status='waiting' AND waiting_reason='assistant_busy' AND lease_until<>''
			RETURNING user_id`, func(rows *sql.Rows) error {
			var userID string
			if err := rows.Scan(&userID); err != nil {
				return err
			}
			tx.accountDataChanged(userID, "", store.AccountDataAssistantInbox)
			return nil
		}, assistantID, itemID)
	})
}

func (s *Store) SavePersonalAgentInbox(ctx context.Context, entry store.PersonalAgentInboxEntry) (store.PersonalAgentInboxEntry, error) {
	if entry.Revision < 1 || !slices.Contains([]string{"pending", "waiting", "dispatching", "delivered", "resolved", "cancelled"}, entry.Status) {
		return entry, errors.New("invalid inbox update")
	}
	if entry.LeaseUntil != "" {
		if _, err := time.Parse(time.RFC3339Nano, entry.LeaseUntil); err != nil {
			return entry, errors.New("invalid inbox lease deadline")
		}
	}
	var saved store.PersonalAgentInboxEntry
	err := s.withTx(ctx, func(tx *Store) error {
		current, err := tx.GetPersonalAgentInbox(ctx, entry.AssistantID, entry.ID)
		if err != nil {
			return err
		}
		if current.Revision != entry.Revision {
			return store.ErrPersonalAgentRevision
		}
		if (current.Status == "resolved" || current.Status == "cancelled") && current.Status != entry.Status {
			return errors.New("closed inbox input cannot be redispatched")
		}
		if current.SessionID != "" && entry.SessionID != current.SessionID {
			return errors.New("an inbox receipt cannot change its execution")
		}
		if entry.Status == "delivered" && entry.SessionID == "" {
			return errors.New("delivered requires a session receipt")
		}
		_, err = tx.conn().ExecContext(ctx, `UPDATE pa_inbox SET status=?,revision=revision+1,session_id=?,waiting_reason=?,lease_until=?,updated_at=?,
			result_status=?,result_text=?,result_error=?,result_truncated=?,notify_pending=?
			WHERE assistant_id=? AND id=? AND revision=?`,
			entry.Status, entry.SessionID, entry.WaitingReason, entry.LeaseUntil, paNow(),
			entry.ResultStatus, entry.ResultText, entry.ResultError, entry.ResultTruncated, entry.NotificationPending,
			entry.AssistantID, entry.ID, entry.Revision)
		if err != nil {
			return err
		}
		tx.accountDataChanged(current.UserID, "", store.AccountDataAssistantInbox)
		saved, err = tx.GetPersonalAgentInbox(ctx, entry.AssistantID, entry.ID)
		return err
	})
	return saved, err
}

// Retry preserves the root source while giving the explicitly requested new
// attempt its own input fence. It never races an unknown/in-flight dispatch.
func (s *Store) RetryPersonalAgentInbox(ctx context.Context, assistantID, id string, revision int64, next store.PersonalAgentInboxEntry) (store.PersonalAgentInboxEntry, error) {
	var result store.PersonalAgentInboxEntry
	err := s.withTx(ctx, func(tx *Store) error {
		if existing, err := tx.GetPersonalAgentInbox(ctx, assistantID, next.ID); err == nil {
			result = existing
			return nil
		} else if !errors.Is(err, store.ErrNotFound) {
			return err
		}
		current, err := tx.GetPersonalAgentInbox(ctx, assistantID, id)
		if err != nil {
			return err
		}
		if current.Revision != revision {
			return store.ErrPersonalAgentRevision
		}
		if current.Status == "dispatching" || current.Status == "cancelled" || (current.Status == "resolved" && current.ResultStatus != "failed" && current.ResultStatus != "canceled") {
			return store.ErrInboxNotRetryable
		}
		if current.SessionID != "" {
			if current.ResultStatus != "failed" && current.ResultStatus != "canceled" {
				return store.ErrInboxRetryNotSettled
			}
			// ResultStatus is the durable result of this exact input, not
			// the session's newer input, which may already be running.

		} else if recorded, err := tx.WorkRunInputSession(ctx, current.InputID); err == nil && recorded != "" {
			return store.ErrInboxRetryNotSettled
		} else if err != nil && !errors.Is(err, store.ErrNotFound) {
			return err
		}
		if current.SessionID == "" {
			accepted, e := tx.personalAgentInputAccepted(ctx, assistantID, current.InputID)
			if e != nil {
				return e
			}
			if accepted {
				return store.ErrInboxRetryNotSettled
			}
		}
		next.UserID, next.AssistantID, next.Channel, next.Text, next.Origin, next.RootID = current.UserID, assistantID, current.Channel, current.Text, current.Origin, current.RootID
		next.Attachments, next.Annotations, next.Timezone, next.ItemID = current.Attachments, current.Annotations, current.Timezone, current.ItemID
		next.WorkspaceRef = current.WorkspaceRef
		if current.SessionID != "" {
			control, e := scanPARunControl(tx.reader().QueryRowContext(ctx, `SELECT user_id,assistant_id,payload_json FROM pa_run_controls WHERE assistant_id=? AND input_id=?`, assistantID, current.InputID))
			if e != nil {
				return store.ErrInboxRetryNotSettled
			}
			if control.DispatchAttempted && control.NativeEndedAt == "" {
				return store.ErrInboxRetryNotSettled
			}
		}
		if _, err := tx.conn().ExecContext(ctx, `UPDATE pa_inbox SET status='cancelled',revision=revision+1,lease_until='',notify_pending=0,updated_at=? WHERE assistant_id=? AND id=? AND revision=?`, paNow(), assistantID, current.ID, current.Revision); err != nil {
			return err
		}
		tx.accountDataChanged(current.UserID, "", store.AccountDataAssistantInbox)
		result, err = tx.CapturePersonalAgentInbox(ctx, next)
		return err
	})
	return result, err
}

// DismissPersonalAgentInbox abandons one held message: the person will not
// process it ("不再处理"). It records who dismissed it and when, and moves it
// to the same cancelled state a retry leaves the old attempt in, so the
// queue does not redeliver it and the home card stops showing it.
func (s *Store) DismissPersonalAgentInbox(ctx context.Context, assistantID, id string, revision int64, userID string) (store.PersonalAgentInboxEntry, error) {
	var result store.PersonalAgentInboxEntry
	err := s.withTx(ctx, func(tx *Store) error {
		current, err := tx.GetPersonalAgentInbox(ctx, assistantID, id)
		if err != nil {
			return err
		}
		if current.Revision != revision {
			return store.ErrPersonalAgentRevision
		}
		if current.Status == "cancelled" {
			result = current
			return nil
		}
		switch {
		case current.Status == "dispatching":
			return errors.New("this message is being dispatched; wait for its attempt to end")
		case current.SessionID != "" && current.ResultStatus != "failed" && current.ResultStatus != "canceled":
			return errors.New("only a message that failed or was never dispatched can be dismissed")
		}
		now := paNow()
		_, err = tx.conn().ExecContext(ctx, `UPDATE pa_inbox SET status='cancelled',revision=revision+1,lease_until='',notify_pending=0,dismissed_by=?,dismissed_at=?,updated_at=? WHERE assistant_id=? AND id=? AND revision=?`,
			userID, now, now, assistantID, current.ID, current.Revision)
		if err != nil {
			return err
		}
		tx.accountDataChanged(current.UserID, "", store.AccountDataAssistantInbox)
		result, err = tx.GetPersonalAgentInbox(ctx, assistantID, id)
		return err
	})
	return result, err
}
