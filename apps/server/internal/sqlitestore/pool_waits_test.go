package sqlitestore

import (
	"context"
	"database/sql"
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"
)

// A read that waits for a connection of the full read pool is logged with
// how long it waited (CHAT-9).
func TestPoolWaitsAreLogged(t *testing.T) {
	t.Parallel()
	db := newTestStore(t)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	var mu sync.Mutex
	var lines []string
	done := make(chan struct{})
	go func() {
		defer close(done)
		db.logPoolWaits(ctx, 200*time.Millisecond, func(format string, args ...any) {
			mu.Lock()
			lines = append(lines, fmt.Sprintf(format, args...))
			mu.Unlock()
		})
	}()
	held := make([]*sql.Conn, 0, readerConnections)
	for range readerConnections {
		conn, err := db.read.Conn(ctx)
		if err != nil {
			t.Fatal(err)
		}
		held = append(held, conn)
	}
	read := make(chan error, 1)
	go func() {
		var one int
		read <- db.reader().QueryRowContext(ctx, `SELECT 1`).Scan(&one)
	}()
	time.Sleep(1500 * time.Millisecond)
	for _, conn := range held {
		_ = conn.Close()
	}
	if err := <-read; err != nil {
		t.Fatal(err)
	}
	time.Sleep(500 * time.Millisecond)
	cancel()
	<-done
	mu.Lock()
	defer mu.Unlock()
	joined := strings.Join(lines, "\n")
	if !strings.Contains(joined, "read pool waited 1.") {
		t.Fatalf("logged %q; want the read that waited about 1.5 s for the read pool", joined)
	}
}

// While the pools are contended, the look names the store methods, and
// their callers, that took the connections: one in poolUseSample of them,
// so a starved host does not read the stack of every query.
func TestContendedPoolUsesAreSampled(t *testing.T) {
	t.Parallel()
	db := newTestStore(t)
	ctx := context.Background()
	if _, err := db.RemovedDeviceCredential(ctx, "before"); err != nil {
		t.Fatal(err)
	}
	if got := db.poolUses.take(true); got != "" {
		t.Fatalf("counted %q while not contended", got)
	}
	db.poolUses.seen.Store(0)
	for range 2 * poolUseSample {
		if _, err := db.RemovedDeviceCredential(ctx, "nobody"); err != nil {
			t.Fatal(err)
		}
	}
	got := db.poolUses.take(false)
	if !strings.Contains(got, "read pool taken by (1 in 16 sampled) 2 (*Store).RemovedDeviceCredential <- ") {
		t.Fatalf("counted %q; want 2 of the %d reads of RemovedDeviceCredential", got, 2*poolUseSample)
	}
	if _, err := db.RemovedDeviceCredential(ctx, "after"); err != nil {
		t.Fatal(err)
	}
	if got := db.poolUses.take(false); got != "" {
		t.Fatalf("counted %q after the contention ended", got)
	}
}
