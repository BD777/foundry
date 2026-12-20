package sqlitestore

import (
	"context"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"strconv"
	"strings"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

var _ store.SessionInspectionStore = (*Store)(nil)

func (s *Store) AgentSessionCreatedAt(ctx context.Context, sessionID string) (string, error) {
	var createdAt string
	err := s.conn().QueryRowContext(ctx, `SELECT created_at FROM agent_sessions WHERE id = ? AND `+visibleAgentSessionSQL, sessionID).Scan(&createdAt)
	if errors.Is(err, sql.ErrNoRows) {
		return "", store.ErrNotFound
	}
	return createdAt, err
}

func (s *Store) NativeSessionOwner(ctx context.Context, provider, nativeID string) (string, error) {
	return s.nativeSessionOwner(ctx, provider, nativeID)
}

const (
	defaultSessionListLimit = 30
	maxSessionListLimit     = 100
)

// ListSessionPage reads only the columns a list shows. Every filter applies
// in SQL before the limit, so a page is never short because of what a later
// filter would drop; the cursor is the last row's (activity_at, id), the
// list's own order.
func (s *Store) ListSessionPage(ctx context.Context, query store.SessionListQuery) (store.SessionListPage, error) {
	var page store.SessionListPage
	where := []string{`agent_sessions.workspace_id = ?`,
		`COALESCE(json_extract(agent_sessions.payload_json, '$.source'), '') NOT IN ` + store.PromptOnlySessionSourcesSQL,
		visibleAgentSessionSQL, archiveFilter(archivedSessionSQL, query.Archived), privateAgentSessionVisibleSQL}
	args := []any{strings.TrimSpace(query.WorkspaceID), strings.TrimSpace(query.PrivateViewer)}
	if parent := strings.TrimSpace(query.ParentSessionID); parent != "" {
		where = append(where, `agent_sessions.parent_session_id = ?`)
		args = append(args, parent)
	}
	columns, joins := "", ""
	const fileLimit = 8
	if query.ActiveOnly {
		where = append(where, "agent_sessions.status IN "+store.ActiveSessionStatusesSQL)
		joins = ` LEFT JOIN pa_item_helpers AS helper ON helper.session_id=agent_sessions.id
			LEFT JOIN pa_items AS item ON item.id=COALESCE(helper.item_id, (
				SELECT task.item_id FROM pa_tasks AS task
				WHERE task.session_id=agent_sessions.id AND task.item_id<>''
				ORDER BY task.created_at DESC, task.id DESC LIMIT 1
			)) AND item.user_id=? AND item.text<>'' `
		args = append([]any{query.ItemUserID}, args...)
		columns = `, COALESCE(NULLIF(json_extract(agent_sessions.payload_json, '$.startedAt'), ''), json_extract(agent_sessions.payload_json, '$.input.at'), agent_sessions.created_at),
			COALESCE(json_extract(agent_sessions.payload_json, '$.input.id'), ''),
			COALESCE(item.id, ''), COALESCE(substr(item.text, 1, 160), ''),
			(SELECT json_group_array(path) FROM (
				SELECT DISTINCT COALESCE(NULLIF(json_extract(e.payload_json, '$.metadata.sessionFile.workspacePath'), ''), json_extract(e.payload_json, '$.metadata.sessionFile.path')) AS path
				FROM agent_session_events AS e
				WHERE e.session_id=agent_sessions.id AND e.state_key<>'' AND e.state_key LIKE 'file:%'
					AND json_extract(e.payload_json, '$.metadata.sessionFile.inputId')=json_extract(agent_sessions.payload_json, '$.input.id')
					AND COALESCE(json_extract(e.payload_json, '$.metadata.sessionFile.origin'), '')<>'reference'
					AND COALESCE(json_extract(e.payload_json, '$.metadata.sessionFile.op'), '')<>'referenced'
					AND path<>''
				ORDER BY path LIMIT ` + strconv.Itoa(fileLimit+1) + `
			))`
	}
	limit := query.Limit
	if query.IDs != nil {
		if len(query.IDs) == 0 {
			page.Sessions = []store.SessionListItem{}
			return page, nil
		}
		where = append(where, `agent_sessions.id IN (?`+strings.Repeat(",?", len(query.IDs)-1)+`)`)
		for _, id := range query.IDs {
			args = append(args, id)
		}
		limit = len(query.IDs)
	} else {
		if limit <= 0 {
			limit = defaultSessionListLimit
		}
		limit = min(limit, maxSessionListLimit)
		if cursor := strings.TrimSpace(query.Cursor); cursor != "" {
			activity, id, err := decodeSessionListCursor(cursor)
			if err != nil {
				return page, err
			}
			where = append(where, `(agent_sessions.activity_at < ? OR (agent_sessions.activity_at = ? AND agent_sessions.id < ?))`)
			args = append(args, activity, activity, id)
		}
	}
	args = append(args, limit+1)
	page.Sessions = []store.SessionListItem{}
	err := scanRows(ctx, s.reader(), `SELECT agent_sessions.id, agent_sessions.workspace_id, agent_sessions.device_id,
			agent_sessions.provider, agent_sessions.status, agent_sessions.parent_session_id, agent_sessions.activity_at,
			COALESCE(NULLIF(title.title, ''), json_extract(agent_sessions.payload_json, '$.title'), ''),
			COALESCE(json_extract(agent_sessions.payload_json, '$.profileId'), ''),
			COALESCE(json_extract(agent_sessions.payload_json, '$.profileLabel'), ''),
			COALESCE(json_extract(agent_sessions.payload_json, '$.issueId'), ''),
			COALESCE(json_extract(agent_sessions.payload_json, '$.role'), ''),
			COALESCE(json_extract(agent_sessions.payload_json, '$.source'), ''),
            COALESCE((SELECT archived_at FROM chat_archives WHERE workspace_id=agent_sessions.workspace_id AND archive_key='id:'||agent_sessions.id),'')`+columns+`
        FROM agent_sessions
		LEFT JOIN chat_titles AS title ON title.workspace_id = agent_sessions.workspace_id AND title.chat_id = agent_sessions.id
		`+joins+` WHERE `+strings.Join(where, " AND ")+`
		ORDER BY agent_sessions.activity_at DESC, agent_sessions.id DESC LIMIT ?`, func(rows *sql.Rows) error {
		var item store.SessionListItem
		dest := []any{&item.ID, &item.WorkspaceID, &item.DeviceID, &item.Provider, &item.Status, &item.ParentSessionID,
			&item.ActivityAt, &item.Title, &item.ProfileID, &item.ProfileLabel, &item.IssueID, &item.Role, &item.Source, &item.ArchivedAt}
		var turn store.SessionActiveTurn
		var rawFiles string
		if query.ActiveOnly {
			dest = append(dest, &turn.StartedAt, &turn.InputID, &turn.ItemID, &turn.ItemTitle, &rawFiles)
		}
		if err := rows.Scan(dest...); err != nil {
			return err
		}
		if query.ActiveOnly {
			if err := json.Unmarshal([]byte(rawFiles), &turn.FilesWritten); err != nil {
				return err
			}
			turn.MoreFiles = len(turn.FilesWritten) > fileLimit
			turn.FilesWritten = turn.FilesWritten[:min(len(turn.FilesWritten), fileLimit)]
			item.ActiveTurn = &turn
		}
		page.Sessions = append(page.Sessions, item)
		return nil
	}, args...)
	if err != nil {
		return store.SessionListPage{}, err
	}
	if len(page.Sessions) > limit {
		page.Sessions = page.Sessions[:limit]
		last := page.Sessions[limit-1]
		page.NextCursor = encodeSessionListCursor(last.ActivityAt, last.ID)
	}
	return page, nil
}

func encodeSessionListCursor(activity, id string) string {
	return base64.RawURLEncoding.EncodeToString([]byte(activity + "\n" + id))
}

func decodeSessionListCursor(cursor string) (string, string, error) {
	raw, err := base64.RawURLEncoding.DecodeString(cursor)
	if err != nil {
		return "", "", store.ErrSessionListCursor
	}
	activity, id, ok := strings.Cut(string(raw), "\n")
	if !ok || id == "" {
		return "", "", store.ErrSessionListCursor
	}
	return activity, id, nil
}
