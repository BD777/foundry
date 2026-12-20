package sqlitestore

import (
	"context"
	"errors"
	"slices"
	"testing"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// privateChatForTest starts a finished private chat in ws_archive.
func privateChatForTest(t *testing.T, db *Store, prompt string) store.AgentSession {
	t.Helper()
	ctx := context.Background()
	session, err := db.CreateAgentSession(ctx, store.CreateAgentSessionInput{
		CreatedByUserID: "usr_owner", WorkspaceID: "ws_archive", AgentID: "agent_archive", Provider: "codex", Prompt: prompt,
		Source: store.SessionSourceChat, Private: true, WorkspaceAccess: store.SessionWorkspaceAccessRead,
	})
	if err != nil {
		t.Fatal(err)
	}
	if session, err = db.CompleteAgentSession(ctx, session.ID, "answer", ""); err != nil {
		t.Fatal(err)
	}
	return session
}

// A private chat never has a child: it would read and write outside it.
func TestPrivateChatIsNoParent(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	db, shared := archiveFixture(t)
	private := privateChatForTest(t, db, "private words")
	for _, source := range []string{store.SessionSourceChat, store.SessionSourceAgent} {
		_, err := db.CreateAgentSession(ctx, store.CreateAgentSessionInput{
			WorkspaceID: "ws_archive", AgentID: "agent_archive", Provider: "codex", Prompt: "child", Source: source, ParentSessionID: private.ID,
		})
		if !errors.Is(err, store.ErrSessionParentNotFound) {
			t.Fatalf("a %s child of a private chat = %v", source, err)
		}
	}
	if _, err := db.CreateAgentSession(ctx, store.CreateAgentSessionInput{
		WorkspaceID: "ws_archive", AgentID: "agent_archive", Provider: "codex", Prompt: "child", Source: store.SessionSourceAgent, ParentSessionID: shared.ID,
	}); err != nil {
		t.Fatalf("a child of an ordinary chat: %v", err)
	}
}

// A private chat is never put in a group; one already in a group (from
// before) stays, out of it, when the group is deleted or archived.
func TestPrivateChatStaysOutOfGroups(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	db, shared := archiveFixture(t)
	private := privateChatForTest(t, db, "private words")

	layout, _ := db.GetChatLayout(ctx, "ws_archive")
	layout.Groups = []store.ChatLayoutGroup{{ID: "g", Name: "Group"}}
	layout.Positions = []store.ChatPlacement{{ChatID: shared.ID, GroupID: "g"}, {ChatID: private.ID, GroupID: "g"}}
	if _, err := db.SaveChatLayout(ctx, store.SaveChatLayoutInput{WorkspaceID: "ws_archive", ExpectedRevision: &layout.Revision, Layout: layout}); !errors.Is(err, store.ErrInvalidChatLayout) {
		t.Fatalf("moving a private chat into a group = %v", err)
	}
	layout.Positions = []store.ChatPlacement{{ChatID: shared.ID, GroupID: "g"}, {ChatID: private.ID}}
	layout = saveLayout(t, db, "ws_archive", layout)

	// A private chat already in a group, as a layout saved before the guard
	// could hold.
	grouped := func(group string) store.ChatLayout {
		t.Helper()
		other, err := db.CreateAgentSession(ctx, store.CreateAgentSessionInput{WorkspaceID: "ws_archive", AgentID: "agent_archive", Provider: "codex", Prompt: "member", Source: store.SessionSourceChat})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := db.CompleteAgentSession(ctx, other.ID, "answer", ""); err != nil {
			t.Fatal(err)
		}
		current, _ := db.GetChatLayout(ctx, "ws_archive")
		current.Groups = append(current.Groups, store.ChatLayoutGroup{ID: group, Name: group})
		current.Positions = []store.ChatPlacement{{ChatID: other.ID, GroupID: group}, {ChatID: private.ID, GroupID: group}}
		execAll(t, db, `UPDATE agent_sessions SET payload_json = json_set(payload_json, '$.private', json('false')) WHERE id = '`+private.ID+`'`)
		current = saveLayout(t, db, "ws_archive", current)
		execAll(t, db, `UPDATE agent_sessions SET payload_json = json_set(payload_json, '$.private', json('true')) WHERE id = '`+private.ID+`'`)
		// Staying in its group is no move.
		return saveLayout(t, db, "ws_archive", current)
	}
	placement := func(layout store.ChatLayout) (string, bool) {
		for _, position := range layout.Positions {
			if position.ChatID == private.ID {
				return position.GroupID, true
			}
		}
		return "", false
	}

	layout = grouped("deleted")
	after, err := db.DeleteChatGroup(ctx, store.DeleteChatGroupInput{WorkspaceID: "ws_archive", GroupID: "deleted", ExpectedRevision: &layout.Revision})
	if err != nil {
		t.Fatalf("deleting a group holding a private chat: %v", err)
	}
	if group, found := placement(after); !found || group != "" {
		t.Fatalf("the private chat after its group was deleted: %+v", after.Positions)
	}
	if kept, err := db.GetAgentSessionSummary(ctx, private.ID); err != nil || !kept.Private {
		t.Fatalf("deleting its group deleted the private chat: %+v %v", kept, err)
	}

	grouped("archived")
	ids, err := db.ArchiveChatIDs(ctx, store.ArchiveChatsInput{WorkspaceID: "ws_archive", GroupID: "archived"}, false)
	if err != nil || len(ids) != 1 || slices.Contains(ids, private.ID) {
		t.Fatalf("a group's archive takes %v (%v)", ids, err)
	}
	result, err := db.ArchiveChats(ctx, store.ArchiveChatsInput{WorkspaceID: "ws_archive", GroupID: "archived", ExpectedChatIDs: ids}, false)
	if err != nil || slices.Contains(result.Archived, private.ID) {
		t.Fatalf("archiving a group holding a private chat = %+v %v", result, err)
	}
	if kept, err := db.GetAgentSessionSummary(ctx, private.ID); err != nil || kept.ArchivedAt != "" {
		t.Fatalf("archiving its group archived the private chat: %+v %v", kept, err)
	}
	layout, _ = db.GetChatLayout(ctx, "ws_archive")
	if group, found := placement(layout); !found || group != "" {
		t.Fatalf("the private chat after its group was archived: %+v", layout.Positions)
	}
}

// ListVisiblePendingItems hides any pending item tied to a private chat.
func TestPrivateChatPendingItemsAreHiddenFromVisibleList(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	db, shared := archiveFixture(t)
	private := privateChatForTest(t, db, "private words")
	for _, session := range []store.AgentSession{shared, private} {
		if _, _, err := db.RecordPendingItem(ctx, store.PendingItem{
			UserID:      "usr_owner",
			WorkspaceID: "ws_archive",
			SessionID:   session.ID,
			Source:      store.PendingSourceTurnFailed,
			Key:         "turn_failed:test:" + session.ID,
			Title:       "failed " + session.ID,
			Excerpt:     "detail",
		}); err != nil {
			t.Fatal(err)
		}
	}
	visible, err := db.ListVisiblePendingItems(ctx, "usr_owner", []string{store.PendingOpen}, "", 100)
	if err != nil {
		t.Fatal(err)
	}
	var seen []string
	for _, item := range visible {
		seen = append(seen, item.SessionID)
	}
	if !slices.Contains(seen, shared.ID) {
		t.Fatalf("shared session missing from visible pending items: %v", seen)
	}
	if slices.Contains(seen, private.ID) {
		t.Fatalf("private session leaked into visible pending items: %v", seen)
	}
}
