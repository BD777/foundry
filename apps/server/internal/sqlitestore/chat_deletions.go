package sqlitestore

import (
	"context"
	"encoding/json"
	"strings"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// Filter before LIMIT so deleted turns do not crowd out visible conversations.
const visibleAgentSessionSQL = `NOT EXISTS (SELECT 1 FROM chat_deletions d
	WHERE d.workspace_id = agent_sessions.workspace_id AND d.deletion_key IN (
		'id:' || agent_sessions.id,
		'native:' || agent_sessions.provider || ':' || json_extract(agent_sessions.payload_json, '$.nativeSessionId')))`

// notPrivateAgentSessionSQL keeps a person's private chats
// (store.AgentSession.Private) out of what any other session, agent,
// summary, index or notice reads.
const notPrivateAgentSessionSQL = `COALESCE(json_extract(agent_sessions.payload_json, '$.private'), 0) = 0`

// privateAgentSessionVisibleSQL also keeps the private chats of the person
// its one argument names ("" names nobody): what that person's own lists
// show.
const privateAgentSessionVisibleSQL = `(` + notPrivateAgentSessionSQL + ` OR json_extract(agent_sessions.payload_json, '$.createdByUserId') = NULLIF(?, ''))`

// visibleChatSQL reads the columns writeChat keeps equal to the payload's
// workspaceId, provider and nativeSessionId (empty where the payload omits
// one), so a list does not parse every chat's JSON. An empty provider or
// native id makes no native key, as a missing JSON field did.
const visibleChatSQL = `NOT EXISTS (SELECT 1 FROM chat_deletions d
	WHERE d.workspace_id = chats.workspace_id AND d.deletion_key IN (
		'id:' || chats.id,
		'native:' || NULLIF(chats.provider, '') || ':' || NULLIF(chats.native_session_id, '')))`

func (s *Store) chatDeleted(ctx context.Context, workspaceID, id, provider, nativeID string) (bool, error) {
	var deleted bool
	nativeKey := ""
	if provider != "" && nativeID != "" {
		nativeKey = "native:" + provider + ":" + nativeID
	}
	err := s.conn().QueryRowContext(ctx, `SELECT EXISTS (SELECT 1 FROM chat_deletions WHERE workspace_id = ? AND deletion_key IN (?, ?))`, workspaceID, "id:"+id, nativeKey).Scan(&deleted)
	return deleted, err
}

// Membership, deletion markers and layout revision commit together. The client
// sends a group ID and revision, never its filtered or paginated list of chats.
func (s *Store) DeleteChatGroup(ctx context.Context, input store.DeleteChatGroupInput) (store.ChatLayout, error) {
	var result store.ChatLayout
	if strings.TrimSpace(input.WorkspaceID) == "" || strings.TrimSpace(input.GroupID) == "" || input.ExpectedRevision == nil || *input.ExpectedRevision < 0 {
		return result, store.ErrInvalidChatLayout
	}
	err := s.withTx(ctx, func(tx *Store) error {
		layout, err := tx.GetChatLayout(ctx, input.WorkspaceID)
		if err != nil {
			return err
		}
		if layout.Revision != *input.ExpectedRevision {
			return store.ErrChatLayoutConflict
		}
		found := false
		groups := []store.ChatLayoutGroup{}
		for _, group := range layout.Groups {
			if group.ID == input.GroupID {
				found = true
			} else {
				groups = append(groups, group)
			}
		}
		if !found {
			return store.ErrNotFound
		}
		members := []string{}
		for _, position := range layout.Positions {
			if position.GroupID == input.GroupID {
				members = append(members, position.ChatID)
			}
		}
		private, err := tx.privateChatIDs(ctx, input.WorkspaceID, members)
		if err != nil {
			return err
		}
		positions := []store.ChatPlacement{}
		for _, position := range layout.Positions {
			if position.GroupID != input.GroupID {
				positions = append(positions, position)
				continue
			}
			// A private chat is only ever deleted by its person's Done: it
			// stays, out of the group.
			if private[position.ChatID] {
				positions = append(positions, store.ChatPlacement{ChatID: position.ChatID})
				continue
			}
			if err := tx.softDeleteChat(ctx, input.WorkspaceID, position.ChatID); err != nil {
				return err
			}
		}
		layout.Groups, layout.Positions = groups, positions
		result, err = tx.SaveChatLayout(ctx, store.SaveChatLayoutInput{WorkspaceID: input.WorkspaceID, ExpectedRevision: input.ExpectedRevision, Layout: layout})
		return err
	})
	return result, err
}

// privateChatIDs are the private chats (store.AgentSession.Private) among
// ids in a workspace.
func (s *Store) privateChatIDs(ctx context.Context, workspaceID string, ids []string) (map[string]bool, error) {
	private := map[string]bool{}
	if len(ids) == 0 {
		return private, nil
	}
	listed, err := json.Marshal(ids)
	if err != nil {
		return nil, err
	}
	found, err := listStrings(ctx, s.conn(), `SELECT id FROM agent_sessions
		WHERE workspace_id = ? AND id IN (SELECT value FROM json_each(?)) AND NOT `+notPrivateAgentSessionSQL, workspaceID, string(listed))
	if err != nil {
		return nil, err
	}
	for _, id := range found {
		private[id] = true
	}
	return private, nil
}

func (s *Store) softDeleteChat(ctx context.Context, workspaceID, chatID string) error {
	sessions, err := listJSON[store.AgentSession](ctx, s.conn(), `SELECT payload_json FROM agent_sessions WHERE workspace_id = ? AND id = ?`, workspaceID, chatID)
	if err != nil {
		return err
	}
	chats, err := listJSON[store.ChatThread](ctx, s.conn(), `SELECT payload_json FROM chats WHERE id = ? AND COALESCE(json_extract(payload_json, '$.workspaceId'), '') = ?`, chatID, workspaceID)
	if err != nil {
		return err
	}
	keys := map[string]bool{"id:" + chatID: true}
	add := func(id, provider, nativeID string) {
		if id != "" {
			keys["id:"+id] = true
		}
		if provider != "" && nativeID != "" {
			keys["native:"+provider+":"+nativeID] = true
		}
	}
	for _, session := range sessions {
		if store.IsActiveSessionStatus(session.Status) {
			return store.ErrChatDeletionBusy
		}
		add(session.ID, session.Provider, session.NativeSessionID)
	}
	for _, chat := range chats {
		if store.IsActiveSessionStatus(chat.Status) {
			return store.ErrChatDeletionBusy
		}
		add(chat.ID, chat.Provider, chat.NativeSessionID)
	}
	sessionIDs := make([]string, 0, len(sessions))
	for _, session := range sessions {
		sessionIDs = append(sessionIDs, session.ID)
	}
	owned, err := s.nativeDeletionKeys(ctx, sessionIDs)
	if err != nil {
		return err
	}
	for _, key := range owned {
		keys[key] = true
	}
	for key := range keys {
		if _, err := s.conn().ExecContext(ctx, `INSERT OR IGNORE INTO chat_deletions(workspace_id, deletion_key) VALUES (?, ?)`, workspaceID, key); err != nil {
			return err
		}
	}
	queued := []string{chatID}
	for _, session := range sessions {
		queued = append(queued, session.ID)
	}
	if err := s.deleteChatQueues(ctx, workspaceID, queued); err != nil {
		return err
	}
	// A native identity may also be referenced by a different local thread.
	// Never hide an active execution through one of those aliases.
	var busy bool
	if err := s.conn().QueryRowContext(ctx, `SELECT EXISTS (SELECT 1 FROM agent_sessions WHERE workspace_id = ? AND status IN `+store.ActiveSessionStatusesSQL+` AND NOT `+visibleAgentSessionSQL+`)`, workspaceID).Scan(&busy); err != nil {
		return err
	}
	if busy {
		return store.ErrChatDeletionBusy
	}
	return nil
}
