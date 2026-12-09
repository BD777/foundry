package sqlitestore

import (
	"context"
	"testing"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// Within a read-only request, a read repeated on the read pool is answered
// from the request's memo; without a memo, or once the request writes,
// each read goes to the database (DEV-399, CHAT-9).
func TestReadMemoAnswersRepeatedReads(t *testing.T) {
	t.Parallel()
	db := newTestStore(t)
	ctx := context.Background()
	if err := db.RegisterDaemon(ctx, store.DaemonRegistration{
		Device:    store.DeviceProjection{ID: "dev_memo", Label: "Memo"},
		Workspace: store.WorkspaceProjection{ID: "ws_memo", Name: "Memo", LocalPath: t.TempDir()},
	}); err != nil {
		t.Fatal(err)
	}
	memo := store.WithReadMemo(ctx)
	first, err := db.GetWorkspace(memo, "ws_memo")
	if err != nil {
		t.Fatal(err)
	}
	// Changed underneath: the memo still answers what the request read.
	if _, err := db.RenameWorkspace(ctx, "ws_memo", "Renamed"); err != nil {
		t.Fatal(err)
	}
	again, err := db.GetWorkspace(memo, "ws_memo")
	if err != nil || again.Name != first.Name {
		t.Fatalf("second read in the request = %q (%v); want the memo's %q", again.Name, err, first.Name)
	}
	if fresh, err := db.GetWorkspace(ctx, "ws_memo"); err != nil || fresh.Name == first.Name {
		t.Fatalf("a read without a memo = %q (%v); want the database's", fresh.Name, err)
	}
	// A write transaction in the request drops the memo.
	if err := db.withTx(memo, func(*Store) error { return nil }); err != nil {
		t.Fatal(err)
	}
	if after, err := db.GetWorkspace(memo, "ws_memo"); err != nil || after.Name == first.Name {
		t.Fatalf("a read after the request wrote = %q (%v); want the database's", after.Name, err)
	}
}
