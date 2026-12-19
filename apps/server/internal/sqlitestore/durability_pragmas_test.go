package sqlitestore

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"path/filepath"
	"testing"
)

// CHAT-13: every connection the store opens, the writer's and each of the
// read pool's, runs with synchronous=NORMAL and a 64 MiB journal size
// limit, including a writer connection opened again after one was lost.
func TestDurabilityPragmasApplyToEveryConnection(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	s, err := Open(filepath.Join(t.TempDir(), "foundry.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = s.Close() })
	check := func(label string, conn *sql.Conn) {
		t.Helper()
		var mode string
		var synchronous, limit int64
		if err := conn.QueryRowContext(ctx, `PRAGMA journal_mode`).Scan(&mode); err != nil {
			t.Fatal(err)
		}
		if err := conn.QueryRowContext(ctx, `PRAGMA synchronous`).Scan(&synchronous); err != nil {
			t.Fatal(err)
		}
		if err := conn.QueryRowContext(ctx, `PRAGMA journal_size_limit`).Scan(&limit); err != nil {
			t.Fatal(err)
		}
		if mode != "wal" || synchronous != 1 || limit != 64<<20 {
			t.Fatalf("%s: journal_mode=%s synchronous=%d journal_size_limit=%d, want wal, 1 (NORMAL), %d", label, mode, synchronous, limit, 64<<20)
		}
	}
	writer, err := s.db.Conn(ctx)
	if err != nil {
		t.Fatal(err)
	}
	check("writer", writer)
	// Lose the writer's connection: database/sql opens a new one.
	_ = writer.Raw(func(any) error { return driver.ErrBadConn })
	_ = writer.Close()
	reopened, err := s.db.Conn(ctx)
	if err != nil {
		t.Fatal(err)
	}
	check("reopened writer", reopened)
	_ = reopened.Close()
	// Hold every reader at once so each is a distinct connection.
	readers := make([]*sql.Conn, 0, readerConnections)
	for range readerConnections {
		conn, err := s.read.Conn(ctx)
		if err != nil {
			t.Fatal(err)
		}
		readers = append(readers, conn)
	}
	for _, conn := range readers {
		check("reader", conn)
		_ = conn.Close()
	}
}

// DEV-423: the writer zeroes what deletes and updates free (secure_delete
// FAST, 2), including a writer connection opened again after one was lost,
// so a purged private chat leaves no old copies in pages still in use.
func TestWriterRunsWithFastSecureDelete(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	s, err := Open(filepath.Join(t.TempDir(), "foundry.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = s.Close() })
	for _, label := range []string{"writer", "reopened writer"} {
		conn, err := s.db.Conn(ctx)
		if err != nil {
			t.Fatal(err)
		}
		var mode int64
		if err := conn.QueryRowContext(ctx, `PRAGMA secure_delete`).Scan(&mode); err != nil {
			t.Fatal(err)
		}
		if mode != 2 {
			t.Fatalf("%s: secure_delete=%d, want 2 (FAST)", label, mode)
		}
		_ = conn.Raw(func(any) error { return driver.ErrBadConn })
		_ = conn.Close()
	}
}
