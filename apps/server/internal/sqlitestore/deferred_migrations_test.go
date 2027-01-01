package sqlitestore

import (
	"context"
	"path/filepath"
	"sync"
	"testing"
	"time"
)

func indexExists(t *testing.T, db *Store, name string) bool {
	t.Helper()
	var count int
	if err := db.db.QueryRow(`SELECT count(*) FROM sqlite_master WHERE type = 'index' AND name = ?`, name).Scan(&count); err != nil {
		t.Fatal(err)
	}
	return count > 0
}

// CHAT-16: an index on a table that grows without bound is not built while
// a starting server migrates, since the server it replaces still writes
// then; it is built once that server has gone.
func TestOpenLeavesLargeTableIndexesToTheServer(t *testing.T) {
	t.Parallel()
	db, err := Open(filepath.Join(t.TempDir(), "foundry.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	if indexExists(t, db, "idx_resource_operations_started") {
		t.Fatal("opening the store built idx_resource_operations_started while migrating")
	}
	if err := db.RunDeferredMigrations(context.Background()); err != nil {
		t.Fatal(err)
	}
	if !indexExists(t, db, "idx_resource_operations_started") {
		t.Fatal("the deferred migrations did not build idx_resource_operations_started")
	}
}

// handoffWriter writes through old, as the server being replaced does,
// until stopped; it reports how many writes it made, the slowest, and the
// failures.
type handoffWriter struct {
	stop     chan struct{}
	wait     sync.WaitGroup
	mu       sync.Mutex
	writes   int
	worst    time.Duration
	failures []error
}

func startHandoffWriter(old *Store) *handoffWriter {
	w := &handoffWriter{stop: make(chan struct{})}
	w.wait.Add(1)
	go func() {
		defer w.wait.Done()
		for {
			select {
			case <-w.stop:
				return
			default:
			}
			started := time.Now()
			_, err := old.db.Exec(`INSERT INTO handoff_writes (at) VALUES (?)`, started.Format(time.RFC3339Nano))
			w.mu.Lock()
			w.writes++
			w.worst = max(w.worst, time.Since(started))
			if err != nil {
				w.failures = append(w.failures, err)
			}
			w.mu.Unlock()
			time.Sleep(20 * time.Millisecond)
		}
	}()
	return w
}

func (w *handoffWriter) finish() (writes int, worst time.Duration, failures []error) {
	close(w.stop)
	w.wait.Wait()
	return w.writes, w.worst, w.failures
}

// During a restart handoff the server being replaced keeps writing while
// the new one opens the store. A schema step that holds the writer past
// the busy timeout (here 6 s, against the 5 s timeout) fails those writes
// with SQLITE_BUSY, as the control at the end shows; as a deferred
// migration it runs only once the old server has gone, so every write of
// the old server goes through.
func TestOldServerWritesThroughTheNewServersMigration(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "foundry.db")
	old, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := old.db.Exec(`CREATE TABLE handoff_writes (at TEXT NOT NULL)`); err != nil {
		t.Fatal(err)
	}
	slow := deferredMigration{name: "slow_step", run: func(ctx context.Context, s *Store) error {
		return s.withTx(ctx, func(tx *Store) error {
			if _, err := tx.conn().ExecContext(ctx, `CREATE TABLE IF NOT EXISTS slow_step_done (at TEXT)`); err != nil {
				return err
			}
			time.Sleep(time.Duration(busyTimeoutMillis+1000) * time.Millisecond)
			return nil
		})
	}}
	slowDone := func(db *Store) int {
		t.Helper()
		var done int
		if err := db.db.QueryRow(`SELECT count(*) FROM sqlite_master WHERE name = 'slow_step_done'`).Scan(&done); err != nil {
			t.Fatal(err)
		}
		return done
	}

	writer := startHandoffWriter(old)
	next, err := OpenWithOptions(path, Options{extraDeferred: []deferredMigration{slow}})
	if err == nil {
		// The old server writes on for a moment after the new one is ready.
		time.Sleep(300 * time.Millisecond)
	}
	writes, worst, failures := writer.finish()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = next.Close() })
	if len(failures) > 0 || writes == 0 || worst >= time.Duration(busyTimeoutMillis)*time.Millisecond {
		t.Fatalf("the old server's writes while the new server opened the store: %d, slowest %s, failed %v", writes, worst, failures)
	}
	if slowDone(next) != 0 {
		t.Fatal("the slow step ran while the new server opened the store")
	}

	// Control: the same step run while the old server writes fails its
	// writes, as a migration step did (CHAT-16).
	writer = startHandoffWriter(old)
	if err := slow.run(ctx, next); err != nil {
		t.Fatal(err)
	}
	_, _, failures = writer.finish()
	if len(failures) == 0 {
		t.Fatal("control: a 6 s write lock did not fail the old server's writes; the test cannot tell a deferred step from one in the migration")
	}
	if _, err := next.db.Exec(`DROP TABLE slow_step_done`); err != nil {
		t.Fatal(err)
	}

	// Once the old server has gone, the deferred migrations run it.
	if err := old.Close(); err != nil {
		t.Fatal(err)
	}
	if err := next.RunDeferredMigrations(ctx); err != nil {
		t.Fatal(err)
	}
	if slowDone(next) != 1 {
		t.Fatal("the slow step did not run with the deferred migrations")
	}
}

// slowDeferred holds the writer for hold, as a big index build does.
func slowDeferred(name string, hold time.Duration) deferredMigration {
	return deferredMigration{name: name, run: func(ctx context.Context, s *Store) error {
		return s.withTx(ctx, func(tx *Store) error {
			if _, err := tx.conn().ExecContext(ctx, `CREATE TABLE IF NOT EXISTS `+name+` (at TEXT)`); err != nil {
				return err
			}
			time.Sleep(hold)
			return nil
		})
	}}
}

// While a deferred step holds the writer, the server's own writes wait for
// the connection and then go through: none fails with SQLITE_BUSY, and none
// waits longer than the step.
func TestServerWritesQueueBehindADeferredStep(t *testing.T) {
	t.Parallel()
	hold := time.Duration(busyTimeoutMillis+1000) * time.Millisecond
	db, err := OpenWithOptions(filepath.Join(t.TempDir(), "foundry.db"), Options{extraDeferred: []deferredMigration{slowDeferred("slow_hold", hold)}})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	if _, err := db.db.Exec(`CREATE TABLE handoff_writes (at TEXT NOT NULL)`); err != nil {
		t.Fatal(err)
	}
	stepped := make(chan error, 1)
	go func() { stepped <- db.RunDeferredMigrations(context.Background()) }()
	time.Sleep(300 * time.Millisecond)
	writer := startHandoffWriter(db)
	if err := <-stepped; err != nil {
		t.Fatal(err)
	}
	time.Sleep(200 * time.Millisecond)
	writes, worst, failures := writer.finish()
	if len(failures) > 0 || writes < 2 {
		t.Fatalf("the server's writes behind the deferred step: %d, failed %v", writes, failures)
	}
	if worst < time.Second || worst > hold+time.Second {
		t.Fatalf("the slowest write waited %s; want it to have queued behind the %s step, and no longer", worst, hold)
	}
}

// The deferred steps wait while the writer is busy and run once it has
// been quiet for a while, or after the longest wait whatever the load.
func TestDeferredMigrationsWaitForAQuietWriter(t *testing.T) {
	t.Parallel()
	db := newTestStore(t)
	stop := make(chan struct{})
	busy := make(chan struct{})
	go func() {
		defer close(busy)
		for {
			select {
			case <-stop:
				return
			default:
			}
			_ = db.withTx(context.Background(), func(*Store) error { time.Sleep(40 * time.Millisecond); return nil })
		}
	}()
	type result struct {
		waited time.Duration
		quiet  bool
	}
	done := make(chan result, 1)
	go func() {
		waited, quiet := db.waitForQuietWriter(context.Background(), 300*time.Millisecond, 10*time.Millisecond, time.Minute)
		done <- result{waited, quiet}
	}()
	select {
	case got := <-done:
		close(stop)
		t.Fatalf("returned after %s while the writer was busy", got.waited)
	case <-time.After(time.Second):
	}
	close(stop)
	<-busy
	select {
	case got := <-done:
		if !got.quiet {
			t.Fatalf("not quiet after the writer stopped: %+v", got)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("still waiting after the writer had been quiet")
	}

	stop, busy = make(chan struct{}), make(chan struct{})
	go func() {
		defer close(busy)
		for {
			select {
			case <-stop:
				return
			default:
			}
			_ = db.withTx(context.Background(), func(*Store) error { time.Sleep(40 * time.Millisecond); return nil })
		}
	}()
	waited, quiet := db.waitForQuietWriter(context.Background(), time.Minute, 10*time.Millisecond, 500*time.Millisecond)
	close(stop)
	<-busy
	if quiet || waited < 500*time.Millisecond || waited > 2*time.Second {
		t.Fatalf("under constant load: waited %s quiet %v; want the longest wait, then run", waited, quiet)
	}
}

// buildServerDeferred runs the server's own deferred steps, so that a test
// that times its extra steps waits for those alone, however many the server
// has.
func buildServerDeferred(t *testing.T, db *Store) {
	t.Helper()
	if err := db.runDeferred(context.Background(), deferredMigrations); err != nil {
		t.Fatal(err)
	}
}

// With every deferred index built, as on a server that ran them before,
// nothing waits for the writer to be quiet.
func TestBuiltDeferredIndexesAreNotPending(t *testing.T) {
	t.Parallel()
	db := newTestStore(t)
	pending, err := db.pendingDeferred(context.Background())
	if err != nil || len(pending) != 0 {
		t.Fatalf("pending %v, %v; want none on a migrated store", pending, err)
	}
	started := time.Now()
	if err := db.RunDeferredMigrationsWhenQuiet(context.Background()); err != nil {
		t.Fatal(err)
	}
	if elapsed := time.Since(started); elapsed > time.Second {
		t.Fatalf("waited %s with nothing pending", elapsed)
	}
}

// A deferred step on a large table (its row count is the estimate) is never
// forced by the longest wait: it waits for a long quiet writer, however
// long that takes, while small steps go at the longest wait. Each large
// step logs its estimate (DEV-399: a forced index over 237k rows held the
// writer for 46 s).
func TestLargeDeferredStepsWaitForALongQuietWriter(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	timing := &deferredTiming{quietFor: 100 * time.Millisecond, sample: 10 * time.Millisecond, maxWait: 300 * time.Millisecond, largeRows: 100, largeQuietFor: 800 * time.Millisecond}
	db, err := OpenWithOptions(filepath.Join(t.TempDir(), "foundry.db"), Options{deferredTiming: timing, extraDeferred: []deferredMigration{
		deferredIndex("idx_large_rows_n", "large_rows", "n"),
		deferredIndex("idx_small_rows_n", "small_rows", "n"),
	}})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	for table, rows := range map[string]int{"large_rows": 200, "small_rows": 10} {
		if _, err := db.db.Exec(`CREATE TABLE ` + table + ` (n INTEGER)`); err != nil {
			t.Fatal(err)
		}
		if _, err := db.db.Exec(`WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c WHERE n < ?) INSERT INTO `+table+` SELECT n FROM c`, rows); err != nil {
			t.Fatal(err)
		}
	}
	buildServerDeferred(t, db)
	pending, err := db.pendingDeferred(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if len(pending) != 2 {
		t.Fatalf("pending %v; want the test's two steps", pending)
	}
	for _, step := range pending {
		if step.name == "idx_large_rows_n" && step.rows != 200 {
			t.Fatalf("estimate for %s = %d rows, want 200", step.name, step.rows)
		}
	}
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
	ran := make(chan error, 1)
	go func() { ran <- db.RunDeferredMigrationsWhenQuiet(ctx) }()
	deadline := time.Now().Add(5 * time.Second)
	for !indexExists(t, db, "idx_small_rows_n") {
		if time.Now().After(deadline) {
			close(stop)
			t.Fatal("the small step did not run at the longest wait")
		}
		time.Sleep(20 * time.Millisecond)
	}
	time.Sleep(time.Second)
	if indexExists(t, db, "idx_large_rows_n") {
		close(stop)
		t.Fatal("the large step ran while the writer was busy")
	}
	close(stop)
	<-busy
	select {
	case err := <-ran:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the large step did not run once the writer was quiet")
	}
	if !indexExists(t, db, "idx_large_rows_n") {
		t.Fatal("the large index is missing after its pass")
	}
}
