package sqlitestore

import (
	"cmp"
	"context"
	"database/sql"
	"fmt"
	"slices"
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
		err := scanRows(ctx, s.reader(), `SELECT id, COALESCE((SELECT MIN(a.archived_at) FROM chat_archives a WHERE a.workspace_id = agent_sessions.workspace_id AND a.archive_key IN
				('id:'||agent_sessions.id, 'native:'||agent_sessions.provider||':'||json_extract(agent_sessions.payload_json, '$.nativeSessionId'))), ''), COALESCE(json_extract(payload_json, '$.startedAt'), ''),
			status, COALESCE(json_extract(payload_json, '$.model'), ''), device_id, COALESCE(json_extract(payload_json, '$.completedAt'), ''),
			COALESCE(json_extract(payload_json, '$.provider'), ''), COALESCE(json_extract(payload_json, '$.claudeEffort'), ''),
			COALESCE(json_extract(payload_json, '$.codexReasoningEffort'), ''), COALESCE(json_extract(payload_json, '$.antigravityEffort'), '')
			FROM agent_sessions WHERE id IN (`+strings.TrimSuffix(strings.Repeat("?, ", len(batch)), ", ")+`) AND `+visibleAgentSessionSQL,
			func(rows *sql.Rows) error {
				var id, provider, claude, codex, antigravity string
				var state store.HelperSessionState
				if err := rows.Scan(&id, &state.ArchivedAt, &state.StartedAt, &state.Status, &state.Model, &state.DeviceID, &state.CompletedAt,
					&provider, &claude, &codex, &antigravity); err != nil {
					return err
				}
				state.Effort = store.RuntimeEffort(provider, claude, codex, antigravity)
				states[id] = state
				return nil
			}, args...)
		if err != nil {
			return nil, fmt.Errorf("read helper sessions: %w", err)
		}
	}
	return states, nil
}

// AgentSessionRecords reads the sessions among ids, without events, in one
// query per batch (an item's conversation, DEV-422).
func (s *Store) AgentSessionRecords(ctx context.Context, ids []string) ([]store.AgentSession, error) {
	var sessions []store.AgentSession
	for start := 0; start < len(ids); start += helperSessionBatch {
		batch := ids[start:min(start+helperSessionBatch, len(ids))]
		args := make([]any, len(batch))
		for index, id := range batch {
			args[index] = id
		}
		page, err := listJSON[store.AgentSession](ctx, s.reader(), `SELECT `+agentSessionSummarySQL+` FROM agent_sessions
			WHERE id IN (`+strings.TrimSuffix(strings.Repeat("?, ", len(batch)), ", ")+`) AND `+visibleAgentSessionSQL, args...)
		if err != nil {
			return nil, fmt.Errorf("read sessions: %w", err)
		}
		sessions = append(sessions, page...)
	}
	for index := range sessions {
		if err := s.attachArchiveSession(ctx, &sessions[index]); err != nil {
			return nil, err
		}
	}
	return sessions, nil
}

// agentSessionRefSQL names a session without reading it: its identity,
// state and where it came from, not its prompt, answer or events.
const agentSessionRefSQL = `json_object('id', id, 'workspaceId', workspace_id, 'agentId', agent_id, 'deviceId', device_id,
	'provider', provider, 'status', status, 'parentSessionId', parent_session_id,
	'createdAt', created_at, 'lastActivityAt', updated_at,
	'title', COALESCE(json_extract(payload_json, '$.title'), ''),
	'prompt', '', 'createdLabel', '', 'updatedLabel', '',
	'source', COALESCE(json_extract(payload_json, '$.source'), ''),
	'role', COALESCE(json_extract(payload_json, '$.role'), ''),
	'createdByUserId', COALESCE(json_extract(payload_json, '$.createdByUserId'), ''),
	'issueId', COALESCE(json_extract(payload_json, '$.issueId'), ''),
	'workspaceAccess', COALESCE(json_extract(payload_json, '$.workspaceAccess'), ''),
	'startedAt', COALESCE(json_extract(payload_json, '$.startedAt'), ''),
	'completedAt', COALESCE(json_extract(payload_json, '$.completedAt'), ''),
	'channelOrigin', json(json_extract(payload_json, '$.channelOrigin')),
	'input', json_object('id', COALESCE(json_extract(payload_json, '$.input.id'), ''), 'prompt', '',
		'channelOrigin', json(json_extract(payload_json, '$.input.channelOrigin'))))`

// AgentSessionRefs names the sessions query asks for, oldest first, in one
// query per batch.
func (s *Store) AgentSessionRefs(ctx context.Context, query store.AgentSessionRefQuery) ([]store.AgentSession, error) {
	column, keys, filter := "workspace_id", query.TopLevelIn, visibleAgentSessionSQL
	switch {
	case query.IDs != nil:
		column, keys = "id", query.IDs
	case query.ParentIDs != nil:
		column, keys = "parent_session_id", query.ParentIDs
	default:
		// The workspace's index finds its sessions; the parent index (the
		// unary + keeps SQLite from choosing it) would scan every top-level
		// session of every workspace.
		listed, _ := archivedSessionWhere("", "exclude")
		filter = `+parent_session_id = '' AND ` + listed
	}
	var sessions []store.AgentSession
	for start := 0; start < len(keys); start += helperSessionBatch {
		batch := keys[start:min(start+helperSessionBatch, len(keys))]
		args := make([]any, len(batch))
		for index, key := range batch {
			args[index] = key
		}
		page, err := listJSON[store.AgentSession](ctx, s.reader(), `SELECT `+agentSessionRefSQL+` FROM agent_sessions WHERE `+column+
			` IN (`+strings.TrimSuffix(strings.Repeat("?, ", len(batch)), ", ")+`) AND `+filter, args...)
		if err != nil {
			return nil, fmt.Errorf("name sessions: %w", err)
		}
		sessions = append(sessions, page...)
	}
	slices.SortFunc(sessions, func(a, b store.AgentSession) int {
		return cmp.Or(cmp.Compare(a.CreatedAt, b.CreatedAt), cmp.Compare(a.ID, b.ID))
	})
	return sessions, nil
}
