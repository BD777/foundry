package sqlitestore

import (
	"context"
	"database/sql"
	"strings"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

const ownWorkspaceChat = `
	json_extract(agent_sessions.payload_json, '$.createdByUserId') = ? AND
	json_extract(agent_sessions.payload_json, '$.source') = '` + store.SessionSourceChat + `' AND
	NOT EXISTS (SELECT 1 FROM assistants a WHERE a.home_workspace_id = agent_sessions.workspace_id OR
		EXISTS (SELECT 1 FROM json_each(a.former_workspace_ids) WHERE value = agent_sessions.workspace_id)) AND
	agent_sessions.parent_session_id = '' AND
	COALESCE(json_extract(agent_sessions.payload_json, '$.issueId'), '') = '' AND
	COALESCE(json_extract(agent_sessions.payload_json, '$.role'), '') = '' AND
	COALESCE(json_extract(agent_sessions.payload_json, '$.channelOrigin'), '') = '' AND
	` + visibleAgentSessionSQL + ` AND ` + notPrivateAgentSessionSQL + ` AND NOT ` + archivedSessionSQL

const chatAnswerRevision = `COALESCE(json_extract(agent_sessions.payload_json, '$.answerRevision'), '')`

func (s *Store) ListWorkspaceChatFacts(ctx context.Context, query store.WorkspaceChatFactsQuery) (store.WorkspaceChatFactsPage, error) {
	page := store.WorkspaceChatFactsPage{Sessions: []store.WorkspaceChatFact{}}
	if len(query.WorkspaceIDs) == 0 || query.UserID == "" {
		return page, nil
	}
	base := []string{ownWorkspaceChat, `agent_sessions.workspace_id IN (?` + strings.Repeat(",?", len(query.WorkspaceIDs)-1) + `)`}
	args := []any{query.UserID, query.AssistantID, query.UserID}
	for _, workspaceID := range query.WorkspaceIDs {
		args = append(args, workspaceID)
	}
	if query.ActivityBefore != "" {
		base = append(base, `julianday(agent_sessions.activity_at) < julianday(?)`)
		args = append(args, query.ActivityBefore)
	}
	if query.OpenedAfter != "" {
		base = append(base, `julianday(reads.opened_at) > julianday(?)`)
		args = append(args, query.OpenedAfter)
	}
	if query.Cursor != "" {
		activity, id, err := decodeSessionListCursor(query.Cursor)
		if err != nil {
			return page, err
		}
		base = append(base, `(agent_sessions.activity_at, agent_sessions.id) < (?, ?)`)
		args = append(args, activity, id)
	}
	where := []string{"1"}
	if query.ReviewOnly {
		where = append(where, `(unread OR waiting > 0)`, `NOT EXISTS (
			SELECT 1 FROM workspace_chat_reviewed reviewed WHERE reviewed.assistant_id = ?
			AND reviewed.session_id = facts.id AND reviewed.revision = facts.review_revision)`)
		args = append(args, query.AssistantID)
	}
	for _, filter := range []struct {
		on         *bool
		expression string
	}{
		{query.UnreadAnswer, "unread"},
		{query.WaitingForPerson, "(waiting > 0)"},
		{query.Tracked, "(item_id <> '')"},
	} {
		if filter.on != nil {
			where = append(where, filter.expression+" = ?")
			args = append(args, *filter.on)
		}
	}
	limit := query.Limit
	if limit <= 0 {
		limit = 20
	}
	limit = min(limit, 50)
	args = append(args, limit+1)
	answer := `'' AS answer_at, '' AS answer_excerpt`
	total := "0"
	if query.PersonView {
		answer = `COALESCE(json_extract(agent_sessions.payload_json, '$.completedAt'), '') AS answer_at,
			substr(trim(COALESCE(json_extract(agent_sessions.payload_json, '$.response'), '')), 1, 240) AS answer_excerpt`
		total = "count(*) OVER ()"
	}
	err := scanRows(ctx, s.reader(), `SELECT id, workspace_id, title, status, activity_at, person_input, opened_at, answer_revision, unread, read_known, waiting, item_id, review_revision, answer_at, answer_excerpt, `+total+`
	FROM (
		SELECT agent_sessions.id, agent_sessions.workspace_id,
			COALESCE(NULLIF(title.title, ''), json_extract(agent_sessions.payload_json, '$.title'), '') AS title,
			agent_sessions.status, agent_sessions.activity_at,
			COALESCE((SELECT e.created_at FROM agent_session_events e WHERE e.session_id = agent_sessions.id
				AND json_extract(e.payload_json, '$.label') = '`+store.EventLabelUserMessage+`'
				AND COALESCE(json_extract(e.payload_json, '$.metadata.inputSource.kind'), 'person') = 'person'
				ORDER BY e.created_at DESC, e.id DESC LIMIT 1), '') AS person_input,
			COALESCE(reads.opened_at, '') AS opened_at,
			`+chatAnswerRevision+` AS answer_revision,
			(COALESCE(reads.forced, 0) OR (`+chatAnswerRevision+` <> '' AND `+chatAnswerRevision+` <> COALESCE(reads.revision, ''))) AS unread,
			(reads.revision IS NOT NULL AND reads.revision <> '') AS read_known,
			(SELECT count(*) FROM pending_items p WHERE p.user_id = reads_user.user_id AND p.session_id = agent_sessions.id
				AND p.state = 'open' AND p.handler = 'person' AND p.source NOT IN ('notice', 'digest')) AS waiting,
			COALESCE(helper.item_id, '') AS item_id, `+answer+`,
			`+chatAnswerRevision+` || ':' || COALESCE(reads.revision, '') || ':' || COALESCE(reads.forced, 0) || ':' ||
				COALESCE((SELECT MAX(p.updated_at) FROM pending_items p WHERE p.user_id = reads_user.user_id
					AND p.session_id = agent_sessions.id AND p.state = 'open' AND p.handler = 'person'
					AND p.source NOT IN ('notice', 'digest')), '') AS review_revision
		FROM agent_sessions
		CROSS JOIN (SELECT ? AS user_id) reads_user
		LEFT JOIN workspace_chat_reads reads ON reads.user_id = reads_user.user_id AND reads.session_id = agent_sessions.id
		LEFT JOIN chat_titles title ON title.workspace_id = agent_sessions.workspace_id AND title.chat_id = agent_sessions.id
		LEFT JOIN pa_item_helpers helper ON helper.session_id = agent_sessions.id AND helper.assistant_id = ?
		WHERE `+strings.Join(base, " AND ")+`
	) AS facts WHERE `+strings.Join(where, " AND ")+` ORDER BY activity_at DESC, id DESC LIMIT ?`, func(rows *sql.Rows) error {
		fact := store.WorkspaceChatFact{Source: store.SessionSourceChat}
		if err := rows.Scan(&fact.ID, &fact.WorkspaceID, &fact.Title, &fact.Status, &fact.ActivityAt, &fact.LastPersonInputAt, &fact.OpenedAt,
			&fact.AnswerRevision, &fact.UnreadAnswer, &fact.ReadKnown, &fact.WaitingForPerson, &fact.ItemID, &fact.ReviewRevision, &fact.AnswerAt, &fact.AnswerExcerpt, &page.Total); err != nil {
			return err
		}
		page.Sessions = append(page.Sessions, fact)
		return nil
	}, args...)
	if err != nil {
		return store.WorkspaceChatFactsPage{}, err
	}
	if len(page.Sessions) > limit {
		page.Sessions = page.Sessions[:limit]
		last := page.Sessions[limit-1]
		page.NextCursor = encodeSessionListCursor(last.ActivityAt, last.ID)
	}
	return page, nil
}

func (s *Store) WorkspaceChatReadStates(ctx context.Context, userID, workspaceID string) (map[string]store.WorkspaceChatReadState, error) {
	states := map[string]store.WorkspaceChatReadState{}
	err := scanRows(ctx, s.reader(), `SELECT session_id, revision, forced, opened_at FROM workspace_chat_reads
		WHERE user_id=? AND workspace_id=?`, func(rows *sql.Rows) error {
		var id string
		var state store.WorkspaceChatReadState
		if err := rows.Scan(&id, &state.Revision, &state.Forced, &state.OpenedAt); err != nil {
			return err
		}
		states[id] = state
		return nil
	}, userID, workspaceID)
	return states, err
}

// The caller must authorize the source workspace. Compare at the write so an
// old tab cannot acknowledge a newer answer even if they race.
func (s *Store) SetWorkspaceChatReadState(ctx context.Context, userID, sessionID, revision string, unread, open bool) (store.WorkspaceChatReadState, error) {
	var state store.WorkspaceChatReadState
	openedAt := ""
	if open {
		openedAt = paNow()
	}
	err := s.withTx(ctx, func(tx *Store) error {
		var workspaceID, answer string
		if err := tx.reader().QueryRowContext(ctx, `SELECT workspace_id, `+chatAnswerRevision+` FROM agent_sessions
			WHERE id=? AND `+ownWorkspaceChat, sessionID, userID).Scan(&workspaceID, &answer); err != nil {
			if err == sql.ErrNoRows {
				return store.ErrNotFound
			}
			return err
		}
		acknowledge := !unread && answer == revision && (open || answer != "")
		var before store.WorkspaceChatReadState
		err := tx.conn().QueryRowContext(ctx, `SELECT revision,forced,opened_at FROM workspace_chat_reads WHERE user_id=? AND session_id=?`, userID, sessionID).Scan(&before.Revision, &before.Forced, &before.OpenedAt)
		stored := err == nil
		if err != nil && err != sql.ErrNoRows {
			return err
		}
		if _, err := tx.conn().ExecContext(ctx, `INSERT INTO workspace_chat_reads(user_id,session_id,workspace_id,revision,forced,opened_at)
			VALUES(?,?,?, ?,?,?) ON CONFLICT(user_id,session_id) DO UPDATE SET
			revision=CASE WHEN ? THEN excluded.revision ELSE workspace_chat_reads.revision END,
			forced=CASE WHEN ? THEN excluded.forced WHEN excluded.forced THEN 1 ELSE workspace_chat_reads.forced END,
			opened_at=MAX(workspace_chat_reads.opened_at,excluded.opened_at)`,
			userID, sessionID, workspaceID, revisionIfCurrent(answer, revision, unread), unread, openedAt,
			acknowledge, acknowledge); err != nil {
			return err
		}
		if err := tx.reader().QueryRowContext(ctx, `SELECT revision,forced,opened_at FROM workspace_chat_reads WHERE user_id=? AND session_id=?`, userID, sessionID).Scan(&state.Revision, &state.Forced, &state.OpenedAt); err != nil {
			return err
		}
		if !stored || state != before {
			tx.accountDataChanged(userID, workspaceID, store.AccountDataChatReadState)
		}
		return nil
	})
	return state, err
}

func revisionIfCurrent(answer, revision string, unread bool) string {
	if unread || revision != answer {
		return ""
	}
	return revision
}

// RecordWorkspaceChatReview queues the notice and consumes that day's slot
// and the exact reviewed revisions in one transaction.
func (s *Store) RecordWorkspaceChatReview(ctx context.Context, assistantID, day string, notice store.SessionInboxItem, facts []store.WorkspaceChatFact) error {
	if len(facts) == 0 {
		return nil
	}
	return s.withTx(ctx, func(tx *Store) error {
		result, err := tx.conn().ExecContext(ctx, `INSERT INTO workspace_chat_review_days(assistant_id,day) VALUES(?,?)
			ON CONFLICT(assistant_id) DO UPDATE SET day=excluded.day WHERE workspace_chat_review_days.day<excluded.day`, assistantID, day)
		if err != nil {
			return err
		}
		rows, err := result.RowsAffected()
		if err != nil || rows == 0 {
			return err
		}
		if _, err := tx.AdmitSessionInboxItem(ctx, notice, store.SessionInboxRules{}); err != nil {
			return err
		}
		for _, fact := range facts {
			if _, err := tx.conn().ExecContext(ctx, `INSERT INTO workspace_chat_reviewed(assistant_id,session_id,revision) VALUES(?,?,?)
				ON CONFLICT(assistant_id,session_id) DO UPDATE SET revision=excluded.revision`, assistantID, fact.ID, fact.ReviewRevision); err != nil {
				return err
			}
		}
		return nil
	})
}
