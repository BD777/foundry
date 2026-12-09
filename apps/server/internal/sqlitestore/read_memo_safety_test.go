package sqlitestore

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"testing"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

func newMemoTestWorkspace(t *testing.T) (*Store, context.Context) {
	t.Helper()
	db, ctx := newTestStore(t), context.Background()
	if err := db.RegisterDaemon(ctx, store.DaemonRegistration{
		Device:    store.DeviceProjection{ID: "dev_memo", Label: "Memo"},
		Workspace: store.WorkspaceProjection{ID: "ws_memo", Name: "Memo", LocalPath: t.TempDir()},
	}); err != nil {
		t.Fatal(err)
	}
	return db, ctx
}

// A read-only request that writes through the writer outside a transaction
// (a reconcile-on-read, an assistant preparing its home) reads its own
// write afterwards: every use of the writer drops the request's memo.
func TestReadMemoIsDroppedByAnyWriterUse(t *testing.T) {
	t.Parallel()
	db, ctx := newMemoTestWorkspace(t)
	memo := store.WithReadMemo(ctx)
	if first, err := db.GetWorkspace(memo, "ws_memo"); err != nil || first.Name != "Memo" {
		t.Fatalf("first read = %q (%v)", first.Name, err)
	}
	// RenameWorkspace writes with one statement on the writer, no transaction.
	if _, err := db.RenameWorkspace(memo, "ws_memo", "Renamed"); err != nil {
		t.Fatal(err)
	}
	if again, err := db.GetWorkspace(memo, "ws_memo"); err != nil || again.Name != "Renamed" {
		t.Fatalf("read after the request's own write = %q (%v); want Renamed", again.Name, err)
	}
}

// A failed read (a canceled or timed-out request part, a busy database) is
// not replayed to the request's later reads; a missing row is.
func TestReadMemoKeepsAnswersAndNotFoundOnly(t *testing.T) {
	t.Parallel()
	db, ctx := newMemoTestWorkspace(t)
	memo := store.WithReadMemo(ctx)
	canceled, cancel := context.WithCancel(memo)
	cancel()
	if _, err := db.GetWorkspace(canceled, "ws_memo"); !errors.Is(err, context.Canceled) {
		t.Fatalf("read under a canceled context = %v; want context.Canceled", err)
	}
	if again, err := db.GetWorkspace(memo, "ws_memo"); err != nil || again.Name != "Memo" {
		t.Fatalf("read after a canceled one = %q (%v); want the workspace", again.Name, err)
	}
	if _, err := db.GetWorkspace(memo, "ws_none"); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("missing workspace = %v; want ErrNotFound", err)
	}
	if err := db.RegisterDaemon(ctx, store.DaemonRegistration{
		Device:    store.DeviceProjection{ID: "dev_memo", Label: "Memo"},
		Workspace: store.WorkspaceProjection{ID: "ws_none", Name: "Late", LocalPath: t.TempDir()},
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := db.GetWorkspace(memo, "ws_none"); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("missing workspace read again = %v; want the memo's ErrNotFound", err)
	}
}

// Goroutines sharing a request's context read and drop its memo at once
// (run under -race).
func TestReadMemoIsSafeForConcurrentReaders(t *testing.T) {
	t.Parallel()
	db, ctx := newMemoTestWorkspace(t)
	memo := store.WithReadMemo(ctx)
	var wait sync.WaitGroup
	failures := make(chan error, 64)
	for worker := range 16 {
		wait.Add(1)
		go func() {
			defer wait.Done()
			for round := range 50 {
				switch (worker + round) % 4 {
				case 0, 1:
					if workspace, err := db.GetWorkspace(memo, "ws_memo"); err != nil || workspace.ID != "ws_memo" {
						failures <- fmt.Errorf("worker %d: workspace = %+v (%v)", worker, workspace, err)
						return
					}
				case 2:
					if _, err := db.HasSecret(memo, "agent-profile:none"); err != nil {
						failures <- fmt.Errorf("worker %d: secret: %v", worker, err)
						return
					}
				default:
					store.ReadMemoFrom(memo).Forget()
				}
			}
		}()
	}
	wait.Wait()
	close(failures)
	for err := range failures {
		t.Error(err)
	}
}
