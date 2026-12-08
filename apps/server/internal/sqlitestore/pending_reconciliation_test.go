package sqlitestore

import (
	"context"
	"path/filepath"
	"testing"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

func TestRecordUnchangedPendingItemDoesNotWaitForWriter(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	db, err := OpenTestTemplate(filepath.Join(t.TempDir(), "profile.db"), Options{})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	item := store.PendingItem{
		UserID: "alice", WorkspaceID: "workspace", Source: store.PendingSourceAssistantInbox,
		Key: "inbox:test", EventID: "inbox:test:session", Title: "Retry the failed message",
	}
	original, changed, err := db.RecordPendingItem(ctx, item)
	if err != nil || !changed {
		t.Fatalf("seed pending item: changed=%t err=%v", changed, err)
	}
	writer, err := db.db.Conn(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer writer.Close()
	readCtx, cancel := context.WithTimeout(ctx, time.Second)
	defer cancel()
	for range 20 {
		current, changed, err := db.RecordPendingItem(readCtx, item)
		if err != nil || changed || current.ID != original.ID {
			t.Fatalf("duplicate pending item waited for writer or changed: id=%s changed=%t err=%v", current.ID, changed, err)
		}
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	item.Context = "The latest error"
	updated, changed, err := db.RecordPendingItem(ctx, item)
	if err != nil || !changed || updated.ID != original.ID || updated.Context != item.Context {
		t.Fatalf("changed pending item did not update: %+v changed=%t err=%v", updated, changed, err)
	}
}

func TestPendingSourceItemLookupDoesNotWaitForWriter(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	db, err := OpenTestTemplate(filepath.Join(t.TempDir(), "profile.db"), Options{})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	item, err := db.AddPersonalAgentItem(ctx, store.PersonalAgentActorAssistant, store.PersonalAgentListItem{
		UserID: "alice", AssistantID: "assistant", Text: "Trace the source of this card",
	})
	if err != nil {
		t.Fatal(err)
	}
	writer, err := db.db.Conn(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer writer.Close()
	readCtx, cancel := context.WithTimeout(ctx, time.Second)
	defer cancel()
	for range 20 {
		got, err := db.GetPersonalAgentItemOfUser(readCtx, item.UserID, item.ID)
		if err != nil || got.Text != item.Text {
			t.Fatalf("source item lookup blocked or returned the wrong item: %v", err)
		}
	}
}
