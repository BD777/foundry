package sqlitestore

import (
	"context"
	"testing"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// Within a read-only request the assistant of a workspace is read once:
// listing sessions asks it for every row (assistant.Conversation), and after
// a restart those repeats were among the read pool's busiest callers
// (DEV-399, CHAT-9). Each reader still decodes its own copy.
func TestReadMemoAnswersRepeatedAssistantReads(t *testing.T) {
	t.Parallel()
	db, ctx := newTestStore(t), context.Background()
	created, err := db.CreatePersonalAgent(ctx, store.PersonalAgent{UserID: "person", Name: "Home", WorkspaceID: "ws_pa", HomeDeviceID: "dev_a"})
	if err != nil {
		t.Fatal(err)
	}
	memo := store.WithReadMemo(ctx)
	first, err := db.AssistantForWorkspace(memo, "ws_pa")
	if err != nil || first.ID != created.ID {
		t.Fatalf("assistant of ws_pa = %+v (%v)", first, err)
	}
	first.FormerWorkspaceIDs = append(first.FormerWorkspaceIDs, "ws_changed_by_reader")
	if _, err := db.RenameAssistant(ctx, created.ID, "Renamed"); err != nil {
		t.Fatal(err)
	}
	again, err := db.AssistantForWorkspace(memo, "ws_pa")
	if err != nil || again.Name != "Home" {
		t.Fatalf("second read in the request = %q (%v); want the memo's %q", again.Name, err, "Home")
	}
	if len(again.FormerWorkspaceIDs) != 0 {
		t.Fatalf("a reader's change reached the next reader: %v", again.FormerWorkspaceIDs)
	}
	if _, err := db.AssistantForWorkspace(memo, "ws_none"); err != store.ErrNotFound {
		t.Fatalf("assistant of an unknown workspace = %v; want ErrNotFound", err)
	}
	if fresh, err := db.AssistantForWorkspace(ctx, "ws_pa"); err != nil || fresh.Name != "Renamed" {
		t.Fatalf("a read without a memo = %q (%v); want the database's", fresh.Name, err)
	}
}
