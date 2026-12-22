package sqlitestore

import (
	"context"
	"database/sql"
	"errors"
	"strings"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// Conversation breaks (DEV-336): one row per part of the assistant's
// conversation that ended, keyed by that part's session. A row with no next
// session is a break asked for and not yet taken by a message.

func (s *Store) setupConversationBreaks(ctx context.Context) error {
	for _, statement := range []string{
		`CREATE TABLE IF NOT EXISTS pa_conversation_breaks (
			session_id TEXT PRIMARY KEY, assistant_id TEXT NOT NULL, reason TEXT NOT NULL,
			note TEXT NOT NULL DEFAULT '', requested_at TEXT NOT NULL DEFAULT '',
			next_session_id TEXT NOT NULL DEFAULT '', idle_seconds INTEGER NOT NULL DEFAULT 0,
			context_tokens INTEGER NOT NULL DEFAULT 0, at TEXT NOT NULL DEFAULT '')`,
		`CREATE INDEX IF NOT EXISTS idx_pa_conversation_breaks_assistant ON pa_conversation_breaks(assistant_id, at DESC)`,
		`CREATE INDEX IF NOT EXISTS idx_pa_conversation_breaks_next ON pa_conversation_breaks(next_session_id) WHERE next_session_id <> ''`,
	} {
		if _, err := s.conn().ExecContext(ctx, statement); err != nil {
			return err
		}
	}
	return nil
}

const conversationBreakColumns = `session_id, assistant_id, reason, note, requested_at, next_session_id, idle_seconds, context_tokens, at`

func scanConversationBreak(row interface{ Scan(...any) error }) (store.ConversationBreak, error) {
	var b store.ConversationBreak
	err := row.Scan(&b.SessionID, &b.AssistantID, &b.Reason, &b.Note, &b.RequestedAt, &b.NextSessionID, &b.IdleSeconds, &b.ContextTokens, &b.At)
	if errors.Is(err, sql.ErrNoRows) {
		return b, store.ErrNotFound
	}
	return b, err
}

// RequestConversationBreak asks that the session's conversation go on in a
// new session with its next message. A later request replaces an earlier
// one; a break already taken is not changed.
func (s *Store) RequestConversationBreak(ctx context.Context, b store.ConversationBreak) (store.ConversationBreak, error) {
	if b.RequestedAt == "" {
		b.RequestedAt = time.Now().UTC().Format(time.RFC3339Nano)
	}
	_, err := s.conn().ExecContext(ctx, `INSERT INTO pa_conversation_breaks (session_id, assistant_id, reason, note, requested_at)
		VALUES (?, ?, ?, ?, ?)
		ON CONFLICT(session_id) DO UPDATE SET reason = excluded.reason, note = excluded.note, requested_at = excluded.requested_at
		WHERE pa_conversation_breaks.next_session_id = ''`,
		b.SessionID, b.AssistantID, b.Reason, b.Note, b.RequestedAt)
	if err != nil {
		return b, err
	}
	return scanConversationBreak(s.reader().QueryRowContext(ctx, `SELECT `+conversationBreakColumns+` FROM pa_conversation_breaks WHERE session_id = ?`, b.SessionID))
}

// PendingConversationBreak is the break asked for on the session and not yet
// taken.
func (s *Store) PendingConversationBreak(ctx context.Context, sessionID string) (store.ConversationBreak, error) {
	return scanConversationBreak(s.reader().QueryRowContext(ctx, `SELECT `+conversationBreakColumns+`
		FROM pa_conversation_breaks WHERE session_id = ? AND next_session_id = ''`, sessionID))
}

// RecordConversationBreak records that the conversation went on in
// b.NextSessionID. A requested break keeps its reason and note.
func (s *Store) RecordConversationBreak(ctx context.Context, b store.ConversationBreak) (store.ConversationBreak, error) {
	if b.At == "" {
		b.At = time.Now().UTC().Format(time.RFC3339Nano)
	}
	_, err := s.conn().ExecContext(ctx, `INSERT INTO pa_conversation_breaks (session_id, assistant_id, reason, note, next_session_id, idle_seconds, context_tokens, at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(session_id) DO UPDATE SET
			reason = CASE WHEN pa_conversation_breaks.requested_at <> '' AND pa_conversation_breaks.next_session_id = '' THEN pa_conversation_breaks.reason ELSE excluded.reason END,
			note = CASE WHEN pa_conversation_breaks.requested_at <> '' AND pa_conversation_breaks.next_session_id = '' THEN pa_conversation_breaks.note ELSE excluded.note END,
			next_session_id = excluded.next_session_id, idle_seconds = excluded.idle_seconds,
			context_tokens = excluded.context_tokens, at = excluded.at`,
		b.SessionID, b.AssistantID, b.Reason, b.Note, b.NextSessionID, b.IdleSeconds, b.ContextTokens, b.At)
	if err != nil {
		return b, err
	}
	return scanConversationBreak(s.reader().QueryRowContext(ctx, `SELECT `+conversationBreakColumns+` FROM pa_conversation_breaks WHERE session_id = ?`, b.SessionID))
}

// ConversationBreakBefore is the break that started the session.
func (s *Store) ConversationBreakBefore(ctx context.Context, nextSessionID string) (store.ConversationBreak, error) {
	if nextSessionID == "" {
		return store.ConversationBreak{}, store.ErrNotFound
	}
	return scanConversationBreak(s.reader().QueryRowContext(ctx, `SELECT `+conversationBreakColumns+`
		FROM pa_conversation_breaks WHERE next_session_id = ? ORDER BY at DESC LIMIT 1`, nextSessionID))
}

// ConversationBreakAfter is the break that ended the session, once a later
// part took it.
func (s *Store) ConversationBreakAfter(ctx context.Context, sessionID string) (store.ConversationBreak, error) {
	return scanConversationBreak(s.reader().QueryRowContext(ctx, `SELECT `+conversationBreakColumns+`
		FROM pa_conversation_breaks WHERE session_id = ? AND next_session_id <> ''`, sessionID))
}

// ListConversationBreaks lists the assistant's breaks, newest first, the
// ones asked for and not yet taken among them.
func (s *Store) ListConversationBreaks(ctx context.Context, assistantID string, limit int) ([]store.ConversationBreak, error) {
	if limit <= 0 || limit > 500 {
		limit = 500
	}
	breaks := []store.ConversationBreak{}
	err := scanRows(ctx, s.reader(), `SELECT `+conversationBreakColumns+` FROM pa_conversation_breaks
		WHERE assistant_id = ? ORDER BY CASE WHEN at = '' THEN requested_at ELSE at END DESC LIMIT ?`, func(rows *sql.Rows) error {
		b, err := scanConversationBreak(rows)
		if err == nil {
			breaks = append(breaks, b)
		}
		return err
	}, assistantID, limit)
	return breaks, err
}

// AgentSessionContextSize is the session's context after its latest model
// request or compaction, with its model's window, from the state index
// (store.SessionContextSize). Zero values when unknown.
func (s *Store) AgentSessionContextSize(ctx context.Context, sessionID string) (store.AgentSessionContextSize, error) {
	newest, err := s.newestContextUsage(ctx, sessionID, store.SessionStateContext, store.SessionStateContextWindow)
	if err != nil || newest == nil {
		return store.AgentSessionContextSize{}, err
	}
	// The newest report may name no window (only reports that do are keyed
	// context:window): the newest one that does says it.
	window, err := s.newestContextUsage(ctx, sessionID, store.SessionStateContextWindow)
	if err != nil {
		return store.AgentSessionContextSize{}, err
	}
	return store.SessionContextSize(newest, window), nil
}

func (s *Store) newestContextUsage(ctx context.Context, sessionID string, keys ...string) (*store.AgentContextUsage, error) {
	query := `SELECT ` + sessionEventColumns + ` FROM agent_session_events
		WHERE session_id = ? AND state_key <> '' AND state_key IN (?` + strings.Repeat(", ?", len(keys)-1) + `) ORDER BY created_at DESC, rowid DESC LIMIT 1`
	args := []any{sessionID}
	for _, key := range keys {
		args = append(args, key)
	}
	var row sessionEventRow
	err := scanSessionEventRow(s.reader().QueryRowContext(ctx, query, args...), &row)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	event, err := row.decode()
	if err != nil || event.Metadata == nil {
		return nil, err
	}
	return event.Metadata.ContextUsage, nil
}
