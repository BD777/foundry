package sqlitestore

import (
	"context"
	"database/sql"
	"fmt"
	"strings"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// helperSessionBatch bounds the ids one query names.
const helperSessionBatch = 500

// HelperSessionStates reads the sessions of a page of item helpers in one
// query per batch instead of one per helper (DEV-399, CHAT-19).
func (s *Store) HelperSessionStates(ctx context.Context, ids []string) (map[string]store.HelperSessionState, error) {
	states := map[string]store.HelperSessionState{}
	for start := 0; start < len(ids); start += helperSessionBatch {
		batch := ids[start:min(start+helperSessionBatch, len(ids))]
		args := make([]any, len(batch))
		for index, id := range batch {
			args[index] = id
		}
		err := scanRows(ctx, s.reader(), `SELECT id, COALESCE(json_extract(payload_json, '$.archivedAt'), ''), COALESCE(json_extract(payload_json, '$.startedAt'), '')
			FROM agent_sessions WHERE id IN (`+strings.TrimSuffix(strings.Repeat("?, ", len(batch)), ", ")+`) AND `+visibleAgentSessionSQL,
			func(rows *sql.Rows) error {
				var id string
				var state store.HelperSessionState
				if err := rows.Scan(&id, &state.ArchivedAt, &state.StartedAt); err != nil {
					return err
				}
				states[id] = state
				return nil
			}, args...)
		if err != nil {
			return nil, fmt.Errorf("read helper sessions: %w", err)
		}
	}
	return states, nil
}
