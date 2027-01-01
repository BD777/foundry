package sqlitestore

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

var _ store.SessionPurgeStore = (*Store)(nil)

// A purged session is gone from the Server for good: PurgeAgentSession
// deletes its row, its child sessions and everything they own, lets go of
// what other records kept of them, and marks their ids deleted so a
// device's chat sync never brings them back. session_purges keeps the
// device's removal of their local files, owed until the device answers.

func (s *Store) setupSessionPurges(ctx context.Context) error {
	for _, statement := range []string{
		`CREATE TABLE IF NOT EXISTS session_purges (
			session_id TEXT PRIMARY KEY,
			workspace_id TEXT NOT NULL,
			device_id TEXT NOT NULL,
			requested_at TEXT NOT NULL,
			attempts INTEGER NOT NULL DEFAULT 0,
			last_error TEXT NOT NULL DEFAULT ''
		)`,
		`CREATE INDEX IF NOT EXISTS idx_session_purges_device ON session_purges (device_id, requested_at)`,
		`CREATE INDEX IF NOT EXISTS idx_session_purges_workspace ON session_purges (workspace_id)`,
	} {
		if _, err := s.conn().ExecContext(ctx, statement); err != nil {
			return fmt.Errorf("migrate sqlite session purges: %w", err)
		}
	}
	// Who started the session and the shared attachments it leaves behind
	// (store.SessionPurge), on rows queued before either existed.
	for _, column := range [][2]string{
		{"created_by_user_id", `TEXT NOT NULL DEFAULT ''`},
		{"attachments_json", `TEXT NOT NULL DEFAULT '[]'`},
	} {
		if _, err := s.addColumnIfMissing(ctx, "session_purges", column[0], column[1]); err != nil {
			return err
		}
	}
	return nil
}

// purgedSessions is the SQL set of the purged session ids: a JSON array
// bound to ?1.
const purgedSessions = `SELECT value FROM json_each(?1)`

// The purge holds the writer, so each of its statements finds its rows
// through an index (TestSessionPurgeReadsThroughIndexes): deleting one small
// chat read 150 MB of tables in full and held dev's writer for 92 s, every
// other write waiting (CHAT-44).

// sessionReference is a column outside a purged session's own rows that
// names it. clear empties it (the record stays, as one that never had the
// session); otherwise the row goes, as it only made sense with the session.
type sessionReference struct {
	table, column string
	clear         bool
}

// sessionPurgeReferences are let go before the sessions' own rows go. A new
// column that can hold a session id goes here, in workspaceOwnedRows (owned
// by the session), or in the schema guard's allowlist (session_purge_test).
var sessionPurgeReferences = []sessionReference{
	// No record means the person sent the input (SessionInputSender).
	{"session_input_senders", "sender_session_id", false},
	{"session_inbox", "sender_session_id", false},
	{"chat_queue_items", "sent_session_id", true},
	{"chat_titles", "generation_session_id", true},
	{"feishu_chat_threads", "latest_session_id", true},
	// A digest whose summary session is gone is due again.
	{"workspace_digests", "summary_session_id", true},
	{"pa_items", "source_session_id", true},
	{"pa_memory", "source_session_id", true},
	{"model_observations", "author_session_id", false},
	{"model_guides", "updated_by_session_id", true},
	// A task followed up for a conversation that is gone reports to no one.
	{"pa_tasks", "conversation_session_id", false},
	{"pa_item_escalations", "follower_session_id", true},
	{"pa_item_signals", "sent_session_id", true},
	{"pa_conversation_breaks", "next_session_id", true},
	{"resource_leases", "holder_session_id", false},
	// The person's records keep what they were about, not which session.
	{"pa_inbox", "session_id", true},
	{"pa_run_snapshots", "session_id", false},
	{"pa_run_controls", "session_id", true},
	{"pa_actions", "session_id", true},
	{"pa_routing_decisions", "session_id", true},
	{"message_channel_deliveries", "session_id", true},
	// Usage and cost stay, anonymous.
	{"usage_turns", "session_id", true},
	{"usage_turns", "parent_session_id", true},
	{"usage_requests", "session_id", true},
	{"usage_requests", "parent_session_id", true},
	{"model_admission_meters", "session_id", false},
	{"model_admission_attempts", "session_id", false},
	{"model_admission_signals", "session_id", false},
	// Audit logs name the session by id.
	{"external_account_events", "session_ref", true},
	{"feishu_gateway_requests", "session_ref", true},
	{"chat_archives", "archived_by_session", true},
	{"chat_archive_events", "actor_session", true},
}

// sessionPurgeChatColumns are keyed by a chat-list id, which is a purged
// session's id or the id of a native chat it ran: PurgeAgentSession deletes
// their rows by both.
var sessionPurgeChatColumns = []struct{ table, column string }{
	{"chat_transcripts", "chat_id"},
	{"chat_titles", "chat_id"},
	{"chat_queue_items", "chat_id"},
	{"chat_queue_revisions", "chat_id"},
	{"workspace_terms", "source_id"},
	{"workspace_term_sources", "source_id"},
}

var plainColumn = regexp.MustCompile(`^[a-z_]+$`)

// SessionPurgeHandledColumns lists, as table.column, every column
// PurgeAgentSession deletes or empties by a purged session's id.
func SessionPurgeHandledColumns() map[string]string {
	handled := map[string]string{
		"agent_sessions.parent_session_id":    "child sessions are purged with their parent",
		"chats.native_session_id":             "the native chats the session ran are deleted",
		"model_observations.session_ids_json": "the purged ids are dropped from the list",
		"native_archive_targets.session_id":   "owned by the session (and deleted by its native ids)",
		"session_work.thread_id":              "work of a purged thread is deleted with its runs",
		"pa_items.holder_session_id":          "the item goes back to its assistant's inbox (detachItemsFromDeleted)",
		"pa_item_signals.sender_session_id":   "owned by the sending session (workspaceOwnedRows, itemSignalOwner)",
	}
	for _, rows := range workspaceOwnedRows {
		if (rows.owner == ownerSession || rows.owner == ownerThread) && plainColumn.MatchString(rows.key) {
			handled[rows.table+"."+rows.key] = "owned by the session (workspaceOwnedRows)"
		}
	}
	for _, reference := range sessionPurgeReferences {
		action := "deleted"
		if reference.clear {
			action = "emptied"
		}
		handled[reference.table+"."+reference.column] = action
	}
	for _, chat := range sessionPurgeChatColumns {
		handled[chat.table+"."+chat.column] = "deleted by chat-list id"
	}
	return handled
}

// PurgeAgentSession deletes the session and its child sessions with
// everything they own, in one transaction (store.SessionPurgeStore). The
// writer's connection runs it with secure_delete on, so the freed pages are
// overwritten, and checkpoints the WAL afterwards so no copy of the deleted
// pages stays in it.
func (s *Store) PurgeAgentSession(ctx context.Context, sessionID string, options store.PurgeAgentSessionOptions) ([]store.PurgedAgentSession, error) {
	sessionID = strings.TrimSpace(sessionID)
	if sessionID == "" {
		return nil, store.ErrNotFound
	}
	var purged []store.PurgedAgentSession
	err := s.withSecureDeleteTx(ctx, func(tx *Store) error {
		var err error
		purged, err = tx.purgeAgentSessions(ctx, sessionID, options)
		return err
	})
	if err != nil {
		return nil, err
	}
	return purged, nil
}

// withSecureDeleteTx is withTx on the writer's connection pinned with
// PRAGMA secure_delete on for the transaction alone (then back to the
// writer's writerSecureDelete), then a TRUNCATE
// checkpoint. The writer has one connection, so the pragma set on it covers
// exactly this transaction and is set back before any other write takes the
// connection. Inside a transaction already, fn runs in it.
func (s *Store) withSecureDeleteTx(ctx context.Context, fn func(tx *Store) error) error {
	if s.exec != nil {
		return fn(s)
	}
	s.poolUses.note(writerPool)
	defer forgetReads(ctx)()
	conn, err := s.db.Conn(ctx)
	if err != nil {
		return fmt.Errorf("take the writer: %w", err)
	}
	defer conn.Close()
	if _, err := conn.ExecContext(ctx, `PRAGMA secure_delete = ON`); err != nil {
		return fmt.Errorf("secure delete: %w", err)
	}
	defer func() {
		if _, err := conn.ExecContext(context.WithoutCancel(ctx), `PRAGMA secure_delete = `+writerSecureDelete); err != nil {
			// The pool drops this connection and opens a fresh one rather
			// than keep overwriting every later delete.
			log.Printf("session purge: reset secure_delete: %v", err)
			_ = conn.Raw(func(any) error { return driver.ErrBadConn })
		}
	}()
	err = func() error {
		started := time.Now()
		tx, err := conn.BeginTx(ctx, nil)
		if err != nil {
			return fmt.Errorf("begin transaction: %w", err)
		}
		defer logSlowTransaction(started)
		defer tx.Rollback()
		committed := &liveChanges{}
		if err := fn(&Store{db: s.db, read: s.read, exec: tx, kek: s.kek, itemChanges: s.itemChanges, live: s.live, committed: committed}); err != nil {
			return err
		}
		if err := tx.Commit(); err != nil {
			return fmt.Errorf("commit transaction: %w", err)
		}
		committed.tell(s.live)
		return nil
	}()
	if err != nil {
		return err
	}
	var busy, frames, checkpointed int
	if err := conn.QueryRowContext(context.WithoutCancel(ctx), `PRAGMA wal_checkpoint(TRUNCATE)`).Scan(&busy, &frames, &checkpointed); err != nil {
		log.Printf("session purge: checkpoint: %v", err)
	} else if busy != 0 {
		log.Printf("session purge: checkpoint busy (%d of %d frames checkpointed); the WAL is truncated at a later checkpoint", checkpointed, frames)
	}
	return nil
}

func (s *Store) purgeAgentSessions(ctx context.Context, sessionID string, options store.PurgeAgentSessionOptions) ([]store.PurgedAgentSession, error) {
	targets, err := s.purgeTree(ctx, sessionID)
	if err != nil {
		return nil, err
	}
	ids := make([]string, 0, len(targets))
	natives := []nativeSession{}
	purged := make([]store.PurgedAgentSession, 0, len(targets))
	for _, target := range targets {
		ids = append(ids, target.session.SessionID)
		natives = append(natives, target.natives...)
		purged = append(purged, target.session)
	}
	idsJSON, err := json.Marshal(ids)
	if err != nil {
		return nil, err
	}
	nativesJSON, err := json.Marshal(natives)
	if err != nil {
		return nil, err
	}
	// The native chats they ran, under their own ids.
	chatIDs := []string{}
	err = scanRows(ctx, s.conn(), `SELECT id FROM chats WHERE id IN (`+purgedSessions+`)
		UNION SELECT id FROM chats WHERE (provider, native_session_id) IN (`+nativeSessions("?2")+`)`,
		func(rows *sql.Rows) error {
			var id string
			if err := rows.Scan(&id); err != nil {
				return err
			}
			chatIDs = append(chatIDs, id)
			return nil
		}, string(idsJSON), string(nativesJSON))
	if err != nil {
		return nil, fmt.Errorf("find purged chats: %w", err)
	}
	keys := slices.Clone(ids)
	for _, id := range chatIDs {
		if !slices.Contains(keys, id) {
			keys = append(keys, id)
		}
	}
	keysJSON, err := json.Marshal(keys)
	if err != nil {
		return nil, err
	}

	if options.QueueDevicePurge {
		for index := range purged {
			if purged[index].DeviceID == "" {
				continue
			}
			chats := []string{purged[index].SessionID}
			if index == 0 {
				chats = keys
			}
			if purged[index].Attachments, err = s.sharedAttachments(ctx, purged[index], chats); err != nil {
				return nil, err
			}
		}
	}
	// An item held by a purged session goes back to its assistant's inbox.
	if _, err := s.detachItemsFromDeleted(ctx, string(idsJSON), "", purgedSessions); err != nil {
		return nil, err
	}
	for _, reference := range sessionPurgeReferences {
		// <> '' holds for every purged id; it lets a partial index serve.
		where := reference.column + ` <> '' AND ` + reference.column + ` IN (` + purgedSessions + `)`
		statement := `DELETE FROM ` + reference.table + ` WHERE ` + where
		if reference.clear {
			statement = `UPDATE ` + reference.table + ` SET ` + reference.column + ` = '' WHERE ` + where
		}
		if _, err := s.conn().ExecContext(ctx, statement, string(idsJSON)); err != nil {
			return nil, fmt.Errorf("purge sessions: %s.%s: %w", reference.table, reference.column, err)
		}
	}
	if _, err := s.conn().ExecContext(ctx, `UPDATE model_observations
		SET session_ids_json = (SELECT COALESCE(json_group_array(value), '[]') FROM json_each(model_observations.session_ids_json)
			WHERE value NOT IN (`+purgedSessions+`))
		WHERE json_valid(session_ids_json) AND EXISTS (SELECT 1 FROM json_each(model_observations.session_ids_json) WHERE value IN (`+purgedSessions+`))`,
		string(idsJSON)); err != nil {
		return nil, fmt.Errorf("purge sessions: model observations: %w", err)
	}
	for _, rows := range workspaceOwnedRows {
		var owners string
		switch rows.owner {
		case ownerSession, ownerThread:
			owners = purgedSessions
		case ownerWork:
			owners = `SELECT id FROM session_work WHERE session_id IN (` + purgedSessions + `) OR thread_id IN (` + purgedSessions + `)`
		case ownerItem:
			owners = `SELECT id FROM pending_items WHERE session_id IN (` + purgedSessions + `)`
		default:
			continue
		}
		key := rows.key
		switch key {
		case sessionRequestOwner:
			key, owners = "scope", `SELECT '`+sessionRequestScope+`' || value FROM json_each(?1)`
		case itemSignalOwner:
			key = "sender_session_id"
		}
		if _, err := s.conn().ExecContext(ctx, `DELETE FROM `+rows.table+` WHERE `+key+` IN (`+owners+`)`, string(idsJSON)); err != nil {
			return nil, fmt.Errorf("purge sessions: %s: %w", rows.table, err)
		}
	}
	// Work of a purged thread that another session ran (its runs went above).
	if _, err := s.conn().ExecContext(ctx, `DELETE FROM session_work WHERE thread_id IN (`+purgedSessions+`)`, string(idsJSON)); err != nil {
		return nil, fmt.Errorf("purge sessions: session work: %w", err)
	}
	if _, err := s.conn().ExecContext(ctx, `DELETE FROM native_archive_targets WHERE (provider, native_id) IN (`+nativeSessions("?1")+`)`, string(nativesJSON)); err != nil {
		return nil, fmt.Errorf("purge sessions: native archive targets: %w", err)
	}
	// Their chats: the rows, their transcripts (chats_delete_transcript),
	// titles, queues, terms, archive markers and places in the layout.
	if _, err := s.conn().ExecContext(ctx, `DELETE FROM chats WHERE id IN (`+purgedSessions+`)`, string(keysJSON)); err != nil {
		return nil, fmt.Errorf("purge sessions: chats: %w", err)
	}
	for _, chat := range sessionPurgeChatColumns {
		where := chat.column + ` IN (` + purgedSessions + `)`
		if chat.table == "workspace_terms" {
			// Thousands of rows per source and no index by source alone:
			// its sources, deleted next, say which workspace holds them.
			where = `(workspace_id, source_id) IN (SELECT workspace_id, source_id FROM workspace_term_sources WHERE ` + where + `)`
		}
		if _, err := s.conn().ExecContext(ctx, `DELETE FROM `+chat.table+` WHERE `+where, string(keysJSON)); err != nil {
			return nil, fmt.Errorf("purge sessions: %s: %w", chat.table, err)
		}
	}
	if _, err := s.conn().ExecContext(ctx, `DELETE FROM chat_archives WHERE archive_key IN (
		SELECT 'id:' || value FROM json_each(?1) UNION ALL
		SELECT 'native:' || json_extract(value, '$.provider') || ':' || json_extract(value, '$.id') FROM json_each(?2))`,
		string(keysJSON), string(nativesJSON)); err != nil {
		return nil, fmt.Errorf("purge sessions: chat archives: %w", err)
	}
	// Recorded answers of idempotent requests (httpapi/idempotent_requests.go)
	// repeat what was asked: the created session with its prompt, a queued
	// message, a tracking request. Messages sent to a session go with its
	// owned rows (workspaceOwnedRows); these scopes name it another way.
	for _, requests := range []struct{ where, ids string }{
		{`scope = 'agent-sessions/create' AND json_valid(response_json) AND json_extract(response_json, '$.id') IN (` + purgedSessions + `)`, string(idsJSON)},
		{`scope IN (SELECT 'chat-queue/enqueue:' || value FROM json_each(?1))`, string(keysJSON)},
		{`scope GLOB 'track-chat:*' AND EXISTS (SELECT 1 FROM json_each(?1) WHERE evidence_requests.scope GLOB 'track-chat:*:' || value)`, string(idsJSON)},
	} {
		if _, err := s.conn().ExecContext(ctx, `DELETE FROM evidence_requests WHERE `+requests.where, requests.ids); err != nil {
			return nil, fmt.Errorf("purge sessions: recorded requests: %w", err)
		}
	}
	workspaces := map[string]bool{}
	for _, session := range purged {
		workspaces[session.WorkspaceID] = true
	}
	for workspaceID := range workspaces {
		if err := s.dropLayoutPositions(ctx, workspaceID, keys); err != nil {
			return nil, err
		}
	}
	// Records that carry their ids inside JSON.
	for _, table := range []string{"chat_archive_events", "issues"} {
		if err := s.scrubPurgedIDs(ctx, table, keys); err != nil {
			return nil, err
		}
	}
	if _, err := s.conn().ExecContext(ctx, `DELETE FROM agent_sessions WHERE id IN (`+purgedSessions+`)`, string(idsJSON)); err != nil {
		return nil, fmt.Errorf("purge sessions: agent sessions: %w", err)
	}
	now := formatTime(time.Now().UTC())
	for index, target := range targets {
		session := target.session
		markers := []string{"id:" + session.SessionID}
		for _, native := range target.natives {
			markers = append(markers, "native:"+native.Provider+":"+native.ID)
		}
		if session.SessionID == sessionID {
			for _, id := range chatIDs {
				markers = append(markers, "id:"+id)
			}
		}
		for _, marker := range markers {
			if _, err := s.conn().ExecContext(ctx, `INSERT OR IGNORE INTO chat_deletions (workspace_id, deletion_key) VALUES (?, ?)`,
				session.WorkspaceID, marker); err != nil {
				return nil, fmt.Errorf("purge sessions: mark deleted: %w", err)
			}
		}
		if options.QueueDevicePurge && session.DeviceID != "" {
			attachments, err := json.Marshal(purged[index].Attachments)
			if err != nil {
				return nil, err
			}
			if _, err := s.conn().ExecContext(ctx, `INSERT INTO session_purges
				(session_id, workspace_id, device_id, created_by_user_id, attachments_json, requested_at)
				VALUES (?, ?, ?, ?, ?, ?)
				ON CONFLICT (session_id) DO UPDATE SET workspace_id = excluded.workspace_id, device_id = excluded.device_id,
					created_by_user_id = excluded.created_by_user_id, attachments_json = excluded.attachments_json,
					requested_at = excluded.requested_at, attempts = 0, last_error = ''`,
				session.SessionID, session.WorkspaceID, session.DeviceID, session.CreatedByUserID, string(attachments), now); err != nil {
				return nil, fmt.Errorf("purge sessions: queue the device's removal: %w", err)
			}
		}
	}
	return purged, nil
}

// sharedAttachments are the files under its workspace's .foundry/attachments
// a purged session was handed, relative to that folder with / separators:
// its inputs, the messages of its transcript, its inbox and the queues of
// chats (its own chat-list ids). One its device never moved into the
// session's private folder (it never reached a turn) is only removed when
// the device is told of it. Paths elsewhere are never named.
func (s *Store) sharedAttachments(ctx context.Context, session store.PurgedAgentSession, chats []string) ([]string, error) {
	var workspacePath string
	err := s.conn().QueryRowContext(ctx, `SELECT local_path FROM workspaces WHERE id = ?`, session.WorkspaceID).Scan(&workspacePath)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return nil, fmt.Errorf("purge sessions: workspace folder: %w", err)
	}
	chatsJSON, err := json.Marshal(chats)
	if err != nil {
		return nil, err
	}
	var lists []string
	err = scanRows(ctx, s.conn(), `SELECT json_extract(payload_json, '$.input.attachments') FROM agent_sessions
			WHERE id = ?1 AND json_valid(payload_json) AND json_type(payload_json, '$.input.attachments') = 'array'
		UNION ALL SELECT json_extract(payload_json, '$.message.attachments') FROM agent_session_events
			WHERE session_id = ?1 AND payload_json LIKE '%"attachments"%' AND json_valid(payload_json)
				AND json_type(payload_json, '$.message.attachments') = 'array'
		UNION ALL SELECT attachments_json FROM session_inbox WHERE session_id = ?1
		UNION ALL SELECT attachments_json FROM chat_queue_items WHERE chat_id IN (SELECT value FROM json_each(?2))`,
		func(rows *sql.Rows) error {
			var list sql.NullString
			if err := rows.Scan(&list); err != nil {
				return err
			}
			lists = append(lists, list.String)
			return nil
		}, session.SessionID, string(chatsJSON))
	if err != nil {
		return nil, fmt.Errorf("purge sessions: attachments: %w", err)
	}
	paths := []string{}
	if workspacePath == "" {
		return paths, nil
	}
	root := store.JoinDevicePath(workspacePath, ".foundry", "attachments")
	prefix := strings.TrimRight(root, store.DevicePathSeparators) + store.DevicePathSeparator(root)
	for _, list := range lists {
		var attachments []store.ChatAttachment
		if json.Unmarshal([]byte(list), &attachments) != nil {
			continue
		}
		for _, attachment := range attachments {
			if !store.InsideDeviceRoot(root, attachment.Path) {
				continue
			}
			relative := strings.ReplaceAll(strings.TrimPrefix(attachment.Path, prefix), "\\", "/")
			if !slices.Contains(paths, relative) {
				paths = append(paths, relative)
			}
		}
	}
	slices.Sort(paths)
	return paths, nil
}

// purgeTarget is one session PurgeAgentSession deletes, with the native
// sessions it ran (a runtime switch may have run several runtimes).
type purgeTarget struct {
	session store.PurgedAgentSession
	natives []nativeSession
}

type nativeSession struct {
	Provider string `json:"provider"`
	ID       string `json:"id"`
}

// nativeSessions is the SQL set of (provider, native id) of a JSON array of
// nativeSession bound to parameter.
func nativeSessions(parameter string) string {
	return `SELECT json_extract(value, '$.provider'), json_extract(value, '$.id') FROM json_each(` + parameter + `)`
}

// purgeTree is the session and its child sessions, recursively, the session
// first, with the native sessions each ran.
func (s *Store) purgeTree(ctx context.Context, sessionID string) ([]purgeTarget, error) {
	var targets []purgeTarget
	index := map[string]int{}
	addNative := func(target *purgeTarget, provider, native string) {
		if provider == "" || native == "" {
			return
		}
		if ran := (nativeSession{provider, native}); !slices.Contains(target.natives, ran) {
			target.natives = append(target.natives, ran)
		}
		if !slices.Contains(target.session.NativeSessionIDs, native) {
			target.session.NativeSessionIDs = append(target.session.NativeSessionIDs, native)
		}
	}
	err := scanRows(ctx, s.conn(), `WITH RECURSIVE tree(id, depth) AS (
			SELECT id, 0 FROM agent_sessions WHERE id = ?1
			UNION SELECT child.id, tree.depth + 1 FROM agent_sessions child JOIN tree ON child.parent_session_id = tree.id
		)
		SELECT s.id, s.workspace_id, s.device_id, s.provider, COALESCE(json_extract(s.payload_json, '$.nativeSessionId'), ''),
			COALESCE(json_extract(s.payload_json, '$.createdByUserId'), '')
		FROM tree JOIN agent_sessions s ON s.id = tree.id ORDER BY tree.depth, s.id`, func(rows *sql.Rows) error {
		var target purgeTarget
		var native string
		if err := rows.Scan(&target.session.SessionID, &target.session.WorkspaceID, &target.session.DeviceID, &target.session.Provider, &native,
			&target.session.CreatedByUserID); err != nil {
			return err
		}
		if _, seen := index[target.session.SessionID]; seen {
			return nil
		}
		addNative(&target, target.session.Provider, native)
		index[target.session.SessionID] = len(targets)
		targets = append(targets, target)
		return nil
	}, sessionID)
	if err != nil {
		return nil, fmt.Errorf("find sessions to purge: %w", err)
	}
	if len(targets) == 0 {
		return nil, store.ErrNotFound
	}
	ids := make([]string, 0, len(targets))
	for _, target := range targets {
		ids = append(ids, target.session.SessionID)
	}
	idsJSON, err := json.Marshal(ids)
	if err != nil {
		return nil, err
	}
	err = scanRows(ctx, s.conn(), `SELECT session_id, provider, native_id FROM agent_session_native_ids
		WHERE session_id IN (`+purgedSessions+`) ORDER BY attached_at, native_id`, func(rows *sql.Rows) error {
		var id, provider, native string
		if err := rows.Scan(&id, &provider, &native); err != nil {
			return err
		}
		addNative(&targets[index[id]], provider, native)
		return nil
	}, string(idsJSON))
	if err != nil {
		return nil, fmt.Errorf("find purged native sessions: %w", err)
	}
	return targets, nil
}

// dropLayoutPositions takes the chats out of the workspace's layout, as a
// save of the layout would: a new revision.
func (s *Store) dropLayoutPositions(ctx context.Context, workspaceID string, chatIDs []string) error {
	var payload string
	err := s.conn().QueryRowContext(ctx, `SELECT payload_json FROM chat_layouts WHERE workspace_id = ?`, workspaceID).Scan(&payload)
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("purge sessions: read chat layout: %w", err)
	}
	var layout store.ChatLayout
	if err := json.Unmarshal([]byte(payload), &layout); err != nil {
		return fmt.Errorf("purge sessions: read chat layout: %w", err)
	}
	kept := layout.Positions[:0]
	for _, position := range layout.Positions {
		if !slices.Contains(chatIDs, position.ChatID) {
			kept = append(kept, position)
		}
	}
	if len(kept) == len(layout.Positions) {
		return nil
	}
	layout.Positions = kept
	layout.Revision++
	encoded, err := json.Marshal(layout)
	if err != nil {
		return err
	}
	if _, err := s.conn().ExecContext(ctx, `UPDATE chat_layouts SET revision = ?, payload_json = ? WHERE workspace_id = ?`,
		layout.Revision, string(encoded), workspaceID); err != nil {
		return fmt.Errorf("purge sessions: save chat layout: %w", err)
	}
	return nil
}

// scrubPurgedIDs removes the purged ids from the JSON payloads of table
// (payload_json, keyed by id) that mention them (scrubJSON).
func (s *Store) scrubPurgedIDs(ctx context.Context, table string, ids []string) error {
	type row struct{ id, payload string }
	var found []row
	for _, id := range ids {
		err := scanRows(ctx, s.conn(), `SELECT id, payload_json FROM `+table+` WHERE instr(payload_json, ?) > 0`, func(rows *sql.Rows) error {
			var r row
			if err := rows.Scan(&r.id, &r.payload); err != nil {
				return err
			}
			if !slices.ContainsFunc(found, func(f row) bool { return f.id == r.id }) {
				found = append(found, r)
			}
			return nil
		}, `"`+id+`"`)
		if err != nil {
			return fmt.Errorf("purge sessions: find %s naming them: %w", table, err)
		}
	}
	purged := map[string]bool{}
	for _, id := range ids {
		purged[id] = true
	}
	for _, r := range found {
		var value any
		if err := json.Unmarshal([]byte(r.payload), &value); err != nil {
			continue
		}
		encoded, err := json.Marshal(scrubJSON(value, purged))
		if err != nil {
			return err
		}
		if _, err := s.conn().ExecContext(ctx, `UPDATE `+table+` SET payload_json = ? WHERE id = ?`, string(encoded), r.id); err != nil {
			return fmt.Errorf("purge sessions: scrub %s: %w", table, err)
		}
	}
	return nil
}

// scrubJSON lets go of the ids in a JSON value: an object key that is one
// goes with its value; an array element that is one, or an object in an
// array that names one in any of its fields, goes; any other field naming
// one is emptied.
func scrubJSON(value any, ids map[string]bool) any {
	switch v := value.(type) {
	case map[string]any:
		for key, field := range v {
			if ids[key] {
				delete(v, key)
				continue
			}
			if text, ok := field.(string); ok && ids[text] {
				v[key] = ""
				continue
			}
			v[key] = scrubJSON(field, ids)
		}
		return v
	case []any:
		kept := make([]any, 0, len(v))
		for _, element := range v {
			if text, ok := element.(string); ok && ids[text] {
				continue
			}
			if object, ok := element.(map[string]any); ok && namesID(object, ids) {
				continue
			}
			kept = append(kept, scrubJSON(element, ids))
		}
		return kept
	default:
		return value
	}
}

func namesID(object map[string]any, ids map[string]bool) bool {
	for _, field := range object {
		if text, ok := field.(string); ok && ids[text] {
			return true
		}
	}
	return false
}

func (s *Store) ListSessionPurges(ctx context.Context, deviceID string) ([]store.SessionPurge, error) {
	purges := []store.SessionPurge{}
	err := scanRows(ctx, s.reader(), `SELECT session_id, workspace_id, device_id, created_by_user_id, attachments_json, requested_at, attempts, last_error
		FROM session_purges WHERE device_id = ? ORDER BY requested_at, session_id`, func(rows *sql.Rows) error {
		var purge store.SessionPurge
		var attachments string
		if err := rows.Scan(&purge.SessionID, &purge.WorkspaceID, &purge.DeviceID, &purge.CreatedByUserID, &attachments,
			&purge.RequestedAt, &purge.Attempts, &purge.LastError); err != nil {
			return err
		}
		if err := json.Unmarshal([]byte(attachments), &purge.Attachments); err != nil {
			return fmt.Errorf("session purge %s: attachments: %w", purge.SessionID, err)
		}
		purges = append(purges, purge)
		return nil
	}, deviceID)
	if err != nil {
		return nil, fmt.Errorf("list session purges: %w", err)
	}
	return purges, nil
}

func (s *Store) SessionPurgePending(ctx context.Context, sessionID string) (bool, error) {
	var pending bool
	err := s.conn().QueryRowContext(ctx, `SELECT EXISTS (SELECT 1 FROM session_purges WHERE session_id = ?)`, sessionID).Scan(&pending)
	return pending, err
}

func (s *Store) CountSessionPurges(ctx context.Context, workspaceID, userID string) (int, error) {
	var count int
	if userID == "" {
		return 0, nil
	}
	err := s.reader().QueryRowContext(ctx, `SELECT count(*) FROM session_purges WHERE workspace_id = ? AND created_by_user_id = ?`,
		workspaceID, userID).Scan(&count)
	return count, err
}

func (s *Store) RecordSessionPurgeAttempt(ctx context.Context, sessionID, lastError string) error {
	_, err := s.conn().ExecContext(ctx, `UPDATE session_purges SET attempts = attempts + 1, last_error = ? WHERE session_id = ?`,
		lastError, sessionID)
	return err
}

func (s *Store) CompleteSessionPurge(ctx context.Context, sessionID string) error {
	_, err := s.conn().ExecContext(ctx, `DELETE FROM session_purges WHERE session_id = ?`, sessionID)
	return err
}

func (s *Store) PrivateSessionOwners(ctx context.Context) (map[string]string, error) {
	owners := map[string]string{}
	err := scanRows(ctx, s.reader(), `SELECT id, COALESCE(json_extract(payload_json, '$.createdByUserId'), '')
		FROM agent_sessions WHERE json_extract(payload_json, '$.private') = 1`, func(rows *sql.Rows) error {
		var id, owner string
		if err := rows.Scan(&id, &owner); err != nil {
			return err
		}
		owners[id] = owner
		return nil
	})
	if err != nil {
		return nil, fmt.Errorf("list private sessions: %w", err)
	}
	return owners, nil
}
