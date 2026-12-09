package sqlitestore

import (
	"context"
	"database/sql"
	"fmt"
	"strings"
)

// RunningChatIDs is the ids of the chats ListChats shows for workspaceID
// with a native session and status running, in its order. Every device asks
// for them when it reconnects; the chats are filtered in SQLite on their
// columns, never reading a payload or a transcript of a split chat
// (DEV-399, CHAT-9).
func (s *Store) RunningChatIDs(ctx context.Context, workspaceID string) ([]string, error) {
	ids := []string{}
	err := scanRows(ctx, s.reader(), `SELECT id FROM chats
		WHERE workspace_id IN (?, '') AND native_session_id <> '' AND `+chatStatusSQL+` = 'running'
			AND `+visibleChatSQL+` AND NOT `+nativeClaimedSQL+` AND `+archiveFilter(archivedChatSQL, "exclude")+`
		ORDER BY activity_at DESC, id`, func(rows *sql.Rows) error {
		var id string
		if err := rows.Scan(&id); err != nil {
			return err
		}
		ids = append(ids, id)
		return nil
	}, strings.TrimSpace(workspaceID))
	if err != nil {
		return nil, fmt.Errorf("list running chats: %w", err)
	}
	return ids, nil
}
