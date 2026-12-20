package sqlitestore

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"unicode"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
	"github.com/google/uuid"
)

// Session lineage and automatic chat-layout placement for CHAT-01 (an agent
// session creating further sessions). The layout mutation is server-authority:
// it runs inside the create transaction, bumps the revision directly and never
// goes through the browser-facing expectedRevision CAS, so a concurrent open
// browser cannot make orchestrated placement 409.

// Rune-weighted budget: 12 Han runes or roughly 24 Latin characters.
const autoGroupNameBudget = 24

// Orchestration guardrails. Depth counts ancestors; fan-out counts direct
// children still occupying an execution slot.
const (
	maxAgentSessionLineageDepth     = 4
	maxActiveAgentChildrenPerParent = 20
)

// validateParentSession resolves a create request's parent: it must be a
// visible session in the same workspace, unless crossWorkspace allows an agent
// to start work in another workspace its token reaches (the caller decides).
// A private chat is never a parent: a child would read and write outside it.
func (s *Store) validateParentSession(ctx context.Context, workspaceID, parentID string, crossWorkspace bool) (store.AgentSession, error) {
	parentID = strings.TrimSpace(parentID)
	if parentID == "" {
		return store.AgentSession{}, nil
	}
	parent, err := s.GetAgentSessionSummary(ctx, parentID)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) || errors.Is(err, store.ErrNotFound) {
			return store.AgentSession{}, store.ErrSessionParentNotFound
		}
		return store.AgentSession{}, err
	}
	if parent.Private {
		return store.AgentSession{}, store.ErrSessionParentNotFound
	}
	if parent.WorkspaceID != workspaceID && !crossWorkspace {
		return store.AgentSession{}, store.ErrSessionParentMismatch
	}
	return parent, nil
}

// placeChildWithParent applies the CHAT-01 grouping rule inside the caller's
// transaction. The bool reports whether a new group was created (so callers
// can trigger asynchronous naming).
func (s *Store) placeChildWithParent(ctx context.Context, parent store.AgentSession, childID string) (string, bool, error) {
	if strings.TrimSpace(parent.ID) == "" || strings.TrimSpace(childID) == "" {
		return "", false, errors.New("parent and child session ids are required")
	}
	layout, err := s.GetChatLayout(ctx, parent.WorkspaceID)
	if err != nil {
		return "", false, err
	}
	groupIDs := map[string]bool{}
	groupNames := map[string]bool{}
	for _, group := range layout.Groups {
		groupIDs[group.ID] = true
		groupNames[group.Name] = true
	}

	parentIndex := -1
	for i, position := range layout.Positions {
		if position.ChatID == parent.ID {
			parentIndex = i
			break
		}
	}

	targetGroupID := ""
	createdGroup := false
	if parentIndex >= 0 && strings.TrimSpace(layout.Positions[parentIndex].GroupID) != "" {
		targetGroupID = layout.Positions[parentIndex].GroupID
	} else {
		createdGroup = true
		targetGroupID = uuid.NewString()
		for groupIDs[targetGroupID] {
			targetGroupID = uuid.NewString()
		}
		name := uniqueAutoGroupName(autoGroupBaseName(parent.Title), groupNames)
		layout.Groups = append(layout.Groups, store.ChatLayoutGroup{ID: targetGroupID, Name: name})
		if parentIndex >= 0 {
			layout.Positions[parentIndex].GroupID = targetGroupID
		} else {
			layout.Positions = append(layout.Positions, store.ChatPlacement{ChatID: parent.ID, GroupID: targetGroupID})
		}
		layout.Positions = append(layout.Positions, store.ChatPlacement{ChatID: childID, GroupID: targetGroupID})
	}

	exists := false
	for _, position := range layout.Positions {
		if position.ChatID == childID {
			exists = true
			break
		}
	}
	if !exists && parentIndex >= 0 {
		// Append the child right after the parent so grouped siblings stay
		// adjacent in list order.
		insertAt := parentIndex + 1
		child := store.ChatPlacement{ChatID: childID, GroupID: targetGroupID}
		layout.Positions = append(layout.Positions[:insertAt], append([]store.ChatPlacement{child}, layout.Positions[insertAt:]...)...)
	}
	if err := s.persistLayout(ctx, parent.WorkspaceID, layout); err != nil {
		return "", false, err
	}
	return targetGroupID, createdGroup, nil
}

// persistLayout bumps the revision and writes the layout as server authority.
func (s *Store) persistLayout(ctx context.Context, workspaceID string, layout store.ChatLayout) error {
	layout.Revision++
	payload, err := json.Marshal(layout)
	if err != nil {
		return err
	}
	_, err = s.conn().ExecContext(ctx, `INSERT INTO chat_layouts(workspace_id, revision, payload_json) VALUES (?, ?, ?)
		ON CONFLICT(workspace_id) DO UPDATE SET revision=excluded.revision, payload_json=excluded.payload_json`,
		workspaceID, layout.Revision, string(payload))
	if err != nil {
		return fmt.Errorf("persist orchestrated chat layout: %w", err)
	}
	return nil
}

// SessionsInGroup lists positioned chat ids of one layout group, in list order.
func (s *Store) SessionsInGroup(ctx context.Context, workspaceID, groupID string) ([]string, error) {
	layout, err := s.GetChatLayout(ctx, workspaceID)
	if err != nil {
		return nil, err
	}
	ids := []string{}
	for _, position := range layout.Positions {
		if position.GroupID == groupID {
			ids = append(ids, position.ChatID)
		}
	}
	return ids, nil
}

// ListAgentSessionChildren returns the direct child sessions of one parent.
func (s *Store) ListAgentSessionChildren(ctx context.Context, workspaceID, parentID string) ([]store.AgentSession, error) {
	return listJSON[store.AgentSession](ctx, s.conn(), `SELECT `+agentSessionSlimSQL+`
		FROM agent_sessions
		WHERE workspace_id = ? AND parent_session_id = ? AND `+visibleAgentSessionSQL+`
		ORDER BY created_at ASC, id ASC LIMIT 200`, workspaceID, parentID)
}

// OutstandingChildTurns reads direct children by the parent_session_id
// index, with the two ways a child's current turn can belong to its parent:
// the input's sentBySessionId, or an inbox message the parent sent that was
// merged into that current input as the turn.
func (s *Store) OutstandingChildTurns(ctx context.Context, parentIDs []string) (map[string][]store.OutstandingChildTurn, error) {
	parents := uniqueNonEmptyStrings(parentIDs)
	result := make(map[string][]store.OutstandingChildTurn)
	const parentsPerQuery = 400
	for start := 0; start < len(parents); start += parentsPerQuery {
		end := min(start+parentsPerQuery, len(parents))
		batch := parents[start:end]
		placeholders := strings.TrimSuffix(strings.Repeat("?,", len(batch)), ",")
		args := make([]any, len(batch))
		for index, parentID := range batch {
			args[index] = parentID
		}
		rows, err := s.reader().QueryContext(ctx, `SELECT agent_sessions.parent_session_id,
				agent_sessions.id,
				agent_sessions.status,
				CASE WHEN COALESCE(json_extract(agent_sessions.payload_json, '$.input.sentBySessionId'), '') = agent_sessions.parent_session_id
					OR EXISTS (
						SELECT 1 FROM session_inbox inbox
						WHERE inbox.session_id = agent_sessions.id
							AND inbox.sender_session_id = agent_sessions.parent_session_id
							AND inbox.delivered_as = 'turn'
							AND inbox.delivered_input_id = COALESCE(json_extract(agent_sessions.payload_json, '$.input.id'), '')
					) THEN 1 ELSE 0 END
			FROM agent_sessions
			WHERE agent_sessions.parent_session_id IN (`+placeholders+`)
				AND `+visibleAgentSessionSQL, args...)
		if err != nil {
			return nil, fmt.Errorf("read outstanding child turns: %w", err)
		}
		for rows.Next() {
			var parentID string
			var turn store.OutstandingChildTurn
			var startedByParent int
			if err := rows.Scan(&parentID, &turn.SessionID, &turn.Status, &startedByParent); err != nil {
				rows.Close()
				return nil, fmt.Errorf("scan outstanding child turn: %w", err)
			}
			turn.ParentSessionID = parentID
			turn.StartedByParent = startedByParent != 0
			result[parentID] = append(result[parentID], turn)
		}
		if err := rows.Close(); err != nil {
			return nil, fmt.Errorf("close outstanding child turns: %w", err)
		}
		if err := rows.Err(); err != nil {
			return nil, fmt.Errorf("read outstanding child turns: %w", err)
		}
	}
	return result, nil
}

func uniqueNonEmptyStrings(values []string) []string {
	seen := make(map[string]bool, len(values))
	result := make([]string, 0, len(values))
	for _, value := range values {
		if value != "" && !seen[value] {
			seen[value] = true
			result = append(result, value)
		}
	}
	return result
}

// autoGroupBaseName derives a deterministic, LLM-free group name from the
// parent title: drop leading symbols, trim by runes, fall back to the default
// group name for placeholders.
func autoGroupBaseName(title string) string {
	base := strings.TrimSpace(strings.TrimLeftFunc(strings.TrimSpace(title), func(r rune) bool {
		return r == '*' || unicode.IsSymbol(r) || unicode.IsPunct(r)
	}))
	if base == "" || isPlaceholderChatTitle(base) {
		if writtenInChinese(base) {
			return "新建分组"
		}
		return "New group"
	}
	runes := []rune(base)
	used := 0
	for i, r := range runes {
		weight := 1
		if unicode.Is(unicode.Han, r) {
			weight = 2
		}
		if used+weight > autoGroupNameBudget {
			return strings.TrimSpace(string(runes[:i]))
		}
		used += weight
	}
	return base
}

func isPlaceholderChatTitle(title string) bool {
	placeholders := map[string]bool{
		"New chat":      true,
		"新聊天":           true,
		"新的聊天":          true,
		"新建聊天":          true,
		"Untitled":      true,
		"新对话":           true,
		"Codex session": true,
	}
	return placeholders[title]
}

func uniqueAutoGroupName(base string, taken map[string]bool) string {
	if !taken[base] {
		return base
	}
	for suffix := 2; ; suffix++ {
		candidate := fmt.Sprintf("%s %d", base, suffix)
		if !taken[candidate] {
			return candidate
		}
	}
}

// SessionLineageDepth counts how many ancestors a session has (0 for a root
// session).
func (s *Store) SessionLineageDepth(ctx context.Context, sessionID string) (int, error) {
	var depth int
	err := s.conn().QueryRowContext(ctx, `WITH RECURSIVE lineage(id, depth) AS (
			SELECT ?, 0
			UNION ALL
			SELECT parent.parent_session_id, lineage.depth + 1
			FROM agent_sessions parent
			JOIN lineage ON parent.id = lineage.id
			WHERE parent.parent_session_id <> ''
		)
		SELECT MAX(depth) FROM lineage`, sessionID).Scan(&depth)
	if err != nil {
		return 0, err
	}
	return depth, nil
}

// CountActiveAgentChildren counts direct children that still occupy an
// execution slot (queued / running / blocked), in any workspace.
func (s *Store) CountActiveAgentChildren(ctx context.Context, parentID string) (int, error) {
	var count int
	err := s.conn().QueryRowContext(ctx, `SELECT COUNT(*) FROM agent_sessions
		WHERE parent_session_id = ?
			AND status IN `+store.ActiveSessionStatusesSQL,
		parentID).Scan(&count)
	return count, err
}

// CountActiveAgentDescendants counts every session below sessionID at any
// depth that still occupies an execution slot: the helpers a channel turn
// started, and theirs (DEV-268).
func (s *Store) CountActiveAgentDescendants(ctx context.Context, sessionID string) (int, error) {
	var count int
	err := s.conn().QueryRowContext(ctx, `WITH RECURSIVE lineage(id) AS (
			SELECT id FROM agent_sessions WHERE parent_session_id = ?
			UNION
			SELECT child.id FROM agent_sessions child JOIN lineage ON child.parent_session_id = lineage.id
		)
		SELECT COUNT(*) FROM agent_sessions
		WHERE id IN (SELECT id FROM lineage) AND status IN `+store.ActiveSessionStatusesSQL,
		sessionID).Scan(&count)
	return count, err
}

// OpenHandOverInLineage reports whether sessionID or a session below it, at
// any depth, has an item open that the assistant handed to the person: the
// turn is still on the request until they answer or dismiss it (DEV-279).
func (s *Store) OpenHandOverInLineage(ctx context.Context, sessionID string) (bool, error) {
	var count int
	err := s.conn().QueryRowContext(ctx, `WITH RECURSIVE lineage(id) AS (
			SELECT ?
			UNION
			SELECT child.id FROM agent_sessions child JOIN lineage ON child.parent_session_id = lineage.id
		)
		SELECT COUNT(*) FROM pending_items
		WHERE session_id IN (SELECT id FROM lineage) AND state = ? AND handler = ? AND outcome = ?`,
		sessionID, store.PendingOpen, store.PendingHandlerPerson, store.PendingOutcomeHandedOver).Scan(&count)
	return count > 0, err
}

var _ store.SessionDescendantStore = (*Store)(nil)
