package sqlitestore

import (
	"context"
	"database/sql"
	"fmt"
	"maps"
	"path/filepath"
	"testing"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// holdWriter takes the writer's one connection in a transaction, as a long
// write elsewhere would.
func holdWriter(t *testing.T, db *Store) *sql.Tx {
	t.Helper()
	held, err := db.db.BeginTx(context.Background(), nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = held.Rollback() })
	return held
}

// waitForWriterWaiter returns once a call waits for the writer's connection
// after waits calls had.
func waitForWriterWaiter(t *testing.T, db *Store, waits int64) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for db.db.Stats().WaitCount == waits {
		if time.Now().After(deadline) {
			t.Fatal("nothing waited for the writer")
		}
		time.Sleep(time.Millisecond)
	}
}

// The hourly and startup audit cleanup deleted 235k-row scans in one
// statement on the writer: every request's write waited 10-20 s for it
// (DEV-399). A write that arrives while it runs goes between two batches.
func TestResourceCleanupLetsWritesInBetweenBatches(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	db := newTestStore(t)
	old := 20*cleanupBatch + 7
	if _, err := db.db.ExecContext(ctx, `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
		INSERT INTO resource_operations (id, lease_id, resource_id, source_id, session_id, op, status, started_at)
		SELECT 'op_' || i, 'lease', 'res', 'src', 'sess', 'exec', 'ok', '2026-01-01T00:00:00Z' FROM n`, old); err != nil {
		t.Fatal(err)
	}
	if _, err := db.db.ExecContext(ctx, `INSERT INTO resource_operations (id, lease_id, resource_id, source_id, session_id, op, status, started_at)
		VALUES ('op_recent', 'lease', 'res', 'src', 'sess', 'exec', 'ok', '2026-12-01T00:00:00Z')`); err != nil {
		t.Fatal(err)
	}

	held := holdWriter(t, db)
	waits := db.db.Stats().WaitCount
	type outcome struct {
		deleted int64
		err     error
	}
	cleaned := make(chan outcome, 1)
	go func() {
		deleted, err := db.DeleteResourceOperations(ctx, time.Date(2026, 6, 1, 0, 0, 0, 0, time.UTC))
		cleaned <- outcome{deleted, err}
	}()
	waitForWriterWaiter(t, db, waits)
	// The released connection goes to the waiting cleanup; this write waits
	// behind it.
	_ = held.Rollback()
	write, err := db.db.BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	var left int
	if err := write.QueryRowContext(ctx, `SELECT COUNT(*) FROM resource_operations WHERE id <> 'op_recent'`).Scan(&left); err != nil {
		t.Fatal(err)
	}
	if err := write.Commit(); err != nil {
		t.Fatal(err)
	}
	result := <-cleaned
	if result.err != nil || result.deleted != int64(old) {
		t.Fatalf("cleanup deleted %d, %v; want %d", result.deleted, result.err, old)
	}
	if left == 0 || left == old {
		t.Fatalf("a write waiting for the cleanup saw %d of %d old rows left: it waited for the whole cleanup", left, old)
	}
	var kept int
	if err := db.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM resource_operations`).Scan(&kept); err != nil || kept != 1 {
		t.Fatalf("operations left = %d, %v; want the recent one", kept, err)
	}
}

// Ended leases and waits are deleted by the same cutoff, in batches; live
// ones stay.
func TestDeleteEndedResourceLeasesKeepsLiveOnes(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	db := newTestStore(t)
	if _, err := db.db.ExecContext(ctx, `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
		INSERT INTO resource_leases (id, resource_id, source_id, generation, holder_session_id, state, acquired_at, ended_at)
		SELECT 'lease_' || i, 'res', 'src', i, 'sess', 'released', '2026-01-01T00:00:00Z', '2026-01-02T00:00:00Z' FROM n`, cleanupBatch+3); err != nil {
		t.Fatal(err)
	}
	if _, err := db.db.ExecContext(ctx, `INSERT INTO resource_leases (id, resource_id, source_id, generation, holder_session_id, state, acquired_at, ended_at) VALUES
		('lease_active', 'res', 'src', 1000, 'sess', 'active', '2026-01-01T00:00:00Z', ''),
		('lease_recent', 'res', 'src', 1001, 'sess', 'released', '2026-01-01T00:00:00Z', '2026-12-01T00:00:00Z')`); err != nil {
		t.Fatal(err)
	}
	if _, err := db.db.ExecContext(ctx, `INSERT INTO resource_waits (id, session_id, resource_ids_json, enqueued_at, retain_until, state) VALUES
		('wait_done', 'sess', '[]', '2026-01-01T00:00:00Z', '2026-01-02T00:00:00Z', 'granted'),
		('wait_waiting', 'sess', '[]', '2026-01-01T00:00:00Z', '2026-01-02T00:00:00Z', 'waiting')`); err != nil {
		t.Fatal(err)
	}
	deleted, err := db.DeleteEndedResourceLeases(ctx, time.Date(2026, 6, 1, 0, 0, 0, 0, time.UTC))
	if err != nil || deleted != int64(cleanupBatch+3) {
		t.Fatalf("deleted %d, %v; want %d", deleted, err, cleanupBatch+3)
	}
	for table, want := range map[string]string{"resource_leases": "lease_active,lease_recent", "resource_waits": "wait_waiting"} {
		var got string
		if err := db.db.QueryRowContext(ctx, `SELECT group_concat(id, ',') FROM (SELECT id FROM `+table+` ORDER BY id)`).Scan(&got); err != nil || got != want {
			t.Fatalf("%s left = %q, %v; want %q", table, got, err, want)
		}
	}
}

// Startup maintenance looks for removed devices on the read pool: on dev
// the lookup on the writer took 6.2 s while requests waited (DEV-399).
func TestPurgeRemovedDevicesDoesNotWaitForTheWriter(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	db := newTestStore(t)
	if _, err := db.db.ExecContext(ctx, `INSERT INTO removed_devices (device_id, label, removed_at) VALUES ('dev_gone', 'gone', '2026-01-01T00:00:00Z')`); err != nil {
		t.Fatal(err)
	}
	holdWriter(t, db)
	waitCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	began := time.Now()
	if err := db.PurgeRemovedDevices(waitCtx); err != nil || time.Since(began) > time.Second {
		t.Fatalf("purge with nothing to purge waited %s for the writer: %v", time.Since(began), err)
	}
}

// A recount writes only the terms that changed: the ones it keeps stay as
// stored, and the result is the new count either way.
func TestWorkspaceTermRecountWritesOnlyTheDifference(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	db := newTestStore(t)
	source := store.WorkspaceTermSource{WorkspaceID: "ws_a", SourceID: "chat_1", Kind: store.WorkspaceTermChat, Rev: "1", Title: "chat", At: "2026-11-01T00:00:00Z"}
	first := map[string]int{}
	for i := range 3 * termWriteBatch {
		first[fmt.Sprintf("term-%04d", i)] = 1
	}
	if err := db.SaveWorkspaceTermSource(ctx, source, first); err != nil {
		t.Fatal(err)
	}
	// Another source's later rows: a deleted and inserted term gets a new rowid.
	if err := db.SaveWorkspaceTermSource(ctx, store.WorkspaceTermSource{WorkspaceID: "ws_a", SourceID: "chat_2", Kind: store.WorkspaceTermChat, Rev: "1", At: source.At}, map[string]int{"other": 1}); err != nil {
		t.Fatal(err)
	}
	rowIDs := func() map[string]int64 {
		ids := map[string]int64{}
		if err := scanRows(ctx, db.reader(), `SELECT term, rowid FROM workspace_terms WHERE workspace_id = 'ws_a' AND source_id = 'chat_1'`, func(rows *sql.Rows) error {
			var term string
			var id int64
			if err := rows.Scan(&term, &id); err != nil {
				return err
			}
			ids[term] = id
			return nil
		}); err != nil {
			t.Fatal(err)
		}
		return ids
	}
	before := rowIDs()
	second := maps.Clone(first)
	for i := range termWriteBatch {
		delete(second, fmt.Sprintf("term-%04d", i))
		second[fmt.Sprintf("term-%04d", termWriteBatch+i)] = 5
		second[fmt.Sprintf("new-%04d", i)] = 2
	}
	source.Rev = "2"
	if err := db.SaveWorkspaceTermSource(ctx, source, second); err != nil {
		t.Fatal(err)
	}
	stored := map[string]int{}
	if err := scanRows(ctx, db.reader(), `SELECT term, count FROM workspace_terms WHERE workspace_id = 'ws_a' AND source_id = 'chat_1'`, func(rows *sql.Rows) error {
		var term string
		var count int
		if err := rows.Scan(&term, &count); err != nil {
			return err
		}
		stored[term] = count
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	if !maps.Equal(stored, second) {
		t.Fatalf("stored %d terms, want %d (%v)", len(stored), len(second), stored["term-0000"])
	}
	after := rowIDs()
	for i := 2 * termWriteBatch; i < 3*termWriteBatch; i++ {
		term := fmt.Sprintf("term-%04d", i)
		if after[term] != before[term] {
			t.Fatalf("unchanged term %s was rewritten (rowid %d -> %d)", term, before[term], after[term])
		}
	}
	sources, err := db.WorkspaceTermSources(ctx, "ws_a")
	if err != nil || len(sources) != 2 || sources[0].Rev != "2" && sources[1].Rev != "2" {
		t.Fatalf("sources = %+v, %v", sources, err)
	}
}

// cleanupRowsForTest fills table with n rows.
func cleanupRowsForTest(t *testing.T, db *Store, table string, n int) {
	t.Helper()
	if _, err := db.db.Exec(`CREATE TABLE ` + table + ` (n INTEGER)`); err != nil {
		t.Fatal(err)
	}
	if _, err := db.db.Exec(`WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c WHERE n < ?) INSERT INTO `+table+` SELECT n FROM c`, n); err != nil {
		t.Fatal(err)
	}
}

// A large cleanup (the first after a retention change deleted 186k rows on
// dev while devices reconnected) waits for a long quiet writer before its
// first write, as a large deferred migration does.
func TestLargeCleanupWaitsForAQuietWriter(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	db, err := OpenWithOptions(filepath.Join(t.TempDir(), "foundry.db"), Options{deferredTiming: &deferredTiming{
		quietFor: 100 * time.Millisecond, sample: 10 * time.Millisecond, maxWait: 300 * time.Millisecond,
		largeRows: 100, largeQuietFor: 500 * time.Millisecond,
	}})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	cleanupRowsForTest(t, db, "expiring", 300)
	stop, busy := make(chan struct{}), make(chan struct{})
	go func() {
		defer close(busy)
		for {
			select {
			case <-stop:
				return
			default:
			}
			_ = db.withTx(ctx, func(*Store) error { time.Sleep(40 * time.Millisecond); return nil })
		}
	}()
	done := make(chan int64, 1)
	go func() {
		deleted, err := db.deleteInBatches(ctx, "expiring", `n > 0`)
		if err != nil {
			t.Error(err)
		}
		done <- deleted
	}()
	time.Sleep(1500 * time.Millisecond)
	var left int
	if err := db.read.QueryRow(`SELECT count(*) FROM expiring`).Scan(&left); err != nil {
		close(stop)
		t.Fatal(err)
	}
	close(stop)
	<-busy
	if left != 300 {
		t.Fatalf("%d of 300 rows left while the writer was busy; the large cleanup should not have started", left)
	}
	select {
	case deleted := <-done:
		if deleted != 300 {
			t.Fatalf("deleted %d rows once quiet, want 300", deleted)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the large cleanup did not run once the writer was quiet")
	}
}

// A cleanup that others wait behind pauses after each batch they waited
// for, as long as the batch held the writer, and reports its slowest write.
func TestCleanupPausesForWaitingWriters(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	db := newTestStore(t)
	cleanupRowsForTest(t, db, "expiring", 6*cleanupBatch)
	if _, err := db.db.Exec(`CREATE TABLE beside (at TEXT)`); err != nil {
		t.Fatal(err)
	}
	stop, writing := make(chan struct{}), make(chan struct{})
	go func() {
		defer close(writing)
		for {
			select {
			case <-stop:
				return
			default:
			}
			_, _ = db.db.Exec(`INSERT INTO beside (at) VALUES ('x')`)
		}
	}()
	report, err := db.cleanUp(ctx, "expiring", `n > 0`)
	close(stop)
	<-writing
	if err != nil {
		t.Fatal(err)
	}
	if report.deleted != 6*cleanupBatch || report.slowest <= 0 || report.paused <= 0 {
		t.Fatalf("report %+v; want every row deleted, the slowest write, and pauses for the waiting writer", report)
	}
}
