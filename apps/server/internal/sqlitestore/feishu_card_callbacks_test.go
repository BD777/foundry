package sqlitestore

import (
	"context"
	"database/sql"
	"testing"
	"time"
)

// A card callback table made before the test notice was noted gets its
// last_probe_at column on the next start, and keeps what it held.
func TestFeishuCardProbeColumnIsAddedToAnOlderTable(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	path := t.TempDir() + "/foundry.db"
	db, err := OpenTestTemplate(path, Options{})
	if err != nil {
		t.Fatal(err)
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	raw, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	for _, statement := range []string{
		`DROP TABLE feishu_card_callbacks`,
		`CREATE TABLE feishu_card_callbacks (
			client_id TEXT PRIMARY KEY,
			last_button_card_at TEXT NOT NULL DEFAULT '',
			unanswered_since TEXT NOT NULL DEFAULT '',
			last_callback_at TEXT NOT NULL DEFAULT ''
		)`,
		`INSERT INTO feishu_card_callbacks (client_id, last_callback_at) VALUES ('cli_old', '2026-12-01T00:00:00Z')`,
	} {
		if _, err := raw.ExecContext(ctx, statement); err != nil {
			t.Fatal(err)
		}
	}
	if err := raw.Close(); err != nil {
		t.Fatal(err)
	}

	db, err = Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	callbacks, err := db.FeishuCardCallbacks(ctx, "cli_old")
	if err != nil || callbacks.LastCallbackAt.IsZero() || !callbacks.LastProbeAt.IsZero() {
		t.Fatalf("after the upgrade: %+v, %v; want the press kept and no test notice", callbacks, err)
	}
	at := time.Date(2026, 12, 16, 8, 0, 0, 0, time.UTC)
	if err := db.RecordFeishuNoticeProbe(ctx, "cli_old", at); err != nil {
		t.Fatal(err)
	}
	callbacks, err = db.FeishuCardCallbacks(ctx, "cli_old")
	if err != nil || !callbacks.LastProbeAt.Equal(at) || !callbacks.LastButtonCardAt.Equal(at) || !callbacks.UnansweredSince.Equal(at) {
		t.Fatalf("after a test notice: %+v, %v; want it noted as a button card and a test notice", callbacks, err)
	}
}
