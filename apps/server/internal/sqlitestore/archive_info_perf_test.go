package sqlitestore

import (
	"context"
	"database/sql"
	"strings"
	"testing"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// Every session read looks up the session's archive targets. One OR across
// its id and its native thread scanned native_archive_targets for each read:
// 1,187 JSON rows per session on dev, a third of the Server's CPU through
// the device work poll (DEV-395). Both branches stay index lookups.
func TestNativeArchiveTargetsQueryUsesIndexes(t *testing.T) {
	t.Parallel()
	db := newTestStore(t)
	plan := []string{}
	if err := scanRows(context.Background(), db.reader(), `EXPLAIN QUERY PLAN `+nativeArchiveTargetsSQL, func(rows *sql.Rows) error {
		var id, parent, unused int
		var detail string
		if err := rows.Scan(&id, &parent, &unused, &detail); err != nil {
			return err
		}
		plan = append(plan, detail)
		return nil
	}, "ws", "sess", "codex", "native"); err != nil {
		t.Fatal(err)
	}
	for _, step := range plan {
		if strings.HasPrefix(step, "SCAN native_archive_targets") {
			t.Fatalf("archive targets are scanned: %q in %q", step, plan)
		}
	}
	joined := strings.Join(plan, "\n")
	if !strings.Contains(joined, "native_archive_targets_session") || !strings.Contains(joined, "sqlite_autoindex_native_archive_targets_1") {
		t.Fatalf("archive target lookups do not use both indexes: %q", plan)
	}
}

// A session read names who archived it. It reads from the read pool: a long
// write elsewhere (startup maintenance held the writer for 1m32s on dev)
// must not delay it (DEV-395).
func TestArchivedSessionReadDoesNotWaitForTheWriter(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	db, v := archiveFixture(t)
	if _, err := db.ArchiveChats(ctx, store.ArchiveChatsInput{WorkspaceID: v.WorkspaceID, ChatIDs: []string{v.ID}, ArchivedByUser: "user_archiver"}, false); err != nil {
		t.Fatal(err)
	}
	held, err := db.db.BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer held.Rollback()
	if _, err = held.ExecContext(ctx, `UPDATE agent_sessions SET updated_at=updated_at WHERE id=?`, v.ID); err != nil {
		t.Fatal(err)
	}
	waitCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	began := time.Now()
	session, err := db.GetAgentSessionSummary(waitCtx, v.ID)
	if waited := time.Since(began); err != nil || waited > time.Second {
		t.Fatalf("session read waited %s for the writer: %v", waited, err)
	}
	if session.ArchivedAt == "" {
		t.Fatalf("session = %+v, want archived", session)
	}
}
