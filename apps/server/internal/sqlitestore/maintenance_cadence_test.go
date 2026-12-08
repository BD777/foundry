package sqlitestore

import (
	"context"
	"testing"
)

// The orphan prune scans every owned table. A restart within a day of its
// last run does not scan again; one after that does (DEV-395).
func TestOrphanPruneRunsAtMostDaily(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	db := newTestStore(t)
	orphan := `INSERT INTO session_tokens (token_hash, session_id, created_at, last_used_at, expires_at) VALUES ('hash_gone', 'sess_gone', '', '', '')`
	if err := db.RunMaintenance(ctx); err != nil {
		t.Fatal(err)
	}
	execAll(t, db, orphan)
	if err := db.RunMaintenance(ctx); err != nil {
		t.Fatal(err)
	}
	if got := countRows(t, db, `SELECT count(*) FROM session_tokens WHERE session_id = 'sess_gone'`); got != 1 {
		t.Fatalf("a restart within a day pruned again: %d orphaned tokens left, want 1", got)
	}
	execAll(t, db, `UPDATE maintenance_runs SET finished_at = '2026-01-01T00:00:00Z' WHERE step = 'prune orphaned rows'`)
	if err := db.RunMaintenance(ctx); err != nil {
		t.Fatal(err)
	}
	if got := countRows(t, db, `SELECT count(*) FROM session_tokens WHERE session_id = 'sess_gone'`); got != 0 {
		t.Fatalf("a restart a day later did not prune: %d orphaned tokens left", got)
	}
}
