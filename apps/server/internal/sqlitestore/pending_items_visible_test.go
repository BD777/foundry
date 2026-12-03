package sqlitestore

import (
	"context"
	"slices"
	"testing"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

func TestPendingQuestionDetailsBackfill(t *testing.T) {
	db, ctx := newTestStore(t), context.Background()
	event := store.AgentSessionEvent{
		ID: "evt_question", SessionID: "sess_questions", Label: "Response stream", Level: "info",
		Message: &store.TranscriptMessage{
			ID: "msg_questions", Questions: []store.AgentQuestion{
				{Title: "Continue?", Header: "Build"},
				{Title: "Continue?", Header: "Deploy", Options: []string{"Yes", "No"}, Descriptions: []string{"Ship the build.", "Keep the live version."}},
			},
		},
	}
	if err := db.saveAgentSessionEvent(ctx, event, time.Now()); err != nil {
		t.Fatal(err)
	}
	item, _, err := db.RecordPendingItem(ctx, store.PendingItem{
		UserID: "user_questions", WorkspaceID: "ws_questions", SessionID: event.SessionID,
		Source: store.PendingSourceQuestion, Key: "question:sess_questions:msg_questions:1",
		EventID: event.ID, MessageID: event.Message.ID, Title: "Continue?", Options: []string{"Yes", "No"},
	})
	if err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if err := db.setupPendingItems(ctx); err != nil {
			t.Fatal(err)
		}
	}
	got, err := db.GetPendingItem(ctx, item.UserID, item.ID)
	if err != nil {
		t.Fatal(err)
	}
	details := got.QuestionDetails
	if details == nil || details.Header != "Deploy" ||
		!slices.Equal(details.Descriptions, []string{"Ship the build.", "Keep the live version."}) ||
		got.UpdatedAt != item.UpdatedAt || got.State != item.State {
		t.Fatalf("backfilled question = %+v, details = %+v", got, details)
	}
}

// ListVisiblePendingItems is the one rule both the assistant's card and the
// Needs-you page read: an item whose session was archived is in neither,
// while ListPendingItems still has the row.
func TestVisiblePendingItemsHidesArchivedSessions(t *testing.T) {
	t.Parallel()
	db, ctx := newTestStore(t), context.Background()
	const ws, sessionID, user = "ws_visible", "sess_archived", "user_visible"
	now := "2026-11-16T00:00:00Z"
	if _, err := db.conn().ExecContext(ctx, `INSERT INTO agent_sessions
		(id, workspace_id, agent_id, device_id, provider, status, payload_json, created_at, updated_at)
		VALUES (?,?,?,?,?,?,?,?,?)`,
		sessionID, ws, "agent_visible", "dev_visible", "codex", "completed",
		`{"id":"`+sessionID+`","nativeSessionId":"native-visible"}`, now, now); err != nil {
		t.Fatal(err)
	}
	if _, err := db.conn().ExecContext(ctx, `INSERT INTO chat_archives
		(workspace_id, archive_key, archived_at, batch_id) VALUES (?,?,?,?)`,
		ws, "id:"+sessionID, now, "batch_visible"); err != nil {
		t.Fatal(err)
	}
	record := func(item store.PendingItem) {
		t.Helper()
		item.UserID = user
		item.Handler = store.PendingHandlerPerson
		if _, _, err := db.RecordPendingItem(ctx, item); err != nil {
			t.Fatal(err)
		}
	}
	record(store.PendingItem{WorkspaceID: ws, SessionID: sessionID,
		Source: store.PendingSourceQuestion, Key: "question:archived:0",
		Title: "archived question", Excerpt: "archived question"})
	record(store.PendingItem{Source: store.PendingSourceAccount, Key: "account:a",
		Title: "account", Excerpt: "account"})

	raw, err := db.ListPendingItems(ctx, user, []string{store.PendingOpen}, "", 10)
	if err != nil || len(raw) != 2 {
		t.Fatalf("raw list = %+v (%v), want both rows", raw, err)
	}
	visible, err := db.ListVisiblePendingItems(ctx, user, []string{store.PendingOpen}, "", 10)
	if err != nil {
		t.Fatal(err)
	}
	if len(visible) != 1 || visible[0].Title != "account" {
		t.Fatalf("visible list = %+v, want only the item without a session", visible)
	}
}
