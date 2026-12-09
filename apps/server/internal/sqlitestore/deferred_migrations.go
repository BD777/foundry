package sqlitestore

import (
	"context"
	"fmt"
	"log"
	"time"
)

// deferredMigration is a schema step that may hold the writer for long on
// a large database: an index on a table that grows without bound, or a
// backfill. migrate leaves it out. During a restart handoff the server
// being replaced keeps writing while the new one migrates, and a step that
// holds the write lock past the busy timeout fails its writes with
// SQLITE_BUSY (CHAT-16: an index over 235k rows took 15 s). The server runs
// these steps once it is the only process using the database, when its
// writer is quiet (RunDeferredMigrationsWhenQuiet).
//
// A step still holds the writer for as long as it runs: the server's own
// writes queue behind it (they wait for the connection, they do not fail),
// and SQLite builds an index in one statement, so a big index freezes
// writes for its whole build. A deferred step never changes what a query
// returns (a non-unique index; a backfill queries do without until done),
// and a large backfill is a step that writes in short batches, never one
// statement.
type deferredMigration struct {
	name string
	run  func(ctx context.Context, s *Store) error
	// table and columns name a deferred index (deferredIndex); it is
	// pending while no index has its name.
	table, columns string
}

// deferredIndex is a deferred step that creates a non-unique index.
func deferredIndex(name, table, columns string) deferredMigration {
	statement := `CREATE INDEX IF NOT EXISTS ` + name + ` ON ` + table + ` (` + columns + `)`
	return deferredMigration{name: name, table: table, columns: columns, run: func(ctx context.Context, s *Store) error {
		_, err := s.conn().ExecContext(ctx, statement)
		return err
	}}
}

// deferredMigrations are run in this order; each is idempotent.
var deferredMigrations = []deferredMigration{
	// The hourly resource sweep finds expired operations by start time
	// (resourceOperationsExpired); without it the sweep read all 235k
	// rows on dev, 9 s each time (DEV-399).
	deferredIndex("idx_resource_operations_started", "resource_operations", "started_at"),
}

// When the server runs the deferred steps (RunDeferredMigrationsWhenQuiet):
// once its writer has been quiet for deferredQuietFor, looked at every
// deferredQuietSample, or after deferredMaxWait whatever the load.
const (
	deferredQuietFor    = 30 * time.Second
	deferredQuietSample = 200 * time.Millisecond
	deferredMaxWait     = 30 * time.Minute
)

func (s *Store) deferredSteps() []deferredMigration {
	return append(deferredMigrations[:len(deferredMigrations):len(deferredMigrations)], s.extraDeferred...)
}

// pendingDeferred are the deferred steps still to run: an index that does
// not exist yet, and every other step.
func (s *Store) pendingDeferred(ctx context.Context) ([]deferredMigration, error) {
	var pending []deferredMigration
	for _, step := range s.deferredSteps() {
		if step.table != "" {
			var exists int
			if err := s.reader().QueryRowContext(ctx, `SELECT count(*) FROM sqlite_master WHERE type = 'index' AND name = ?`, step.name).Scan(&exists); err != nil {
				return nil, fmt.Errorf("deferred migration %s: %w", step.name, err)
			}
			if exists > 0 {
				continue
			}
		}
		pending = append(pending, step)
	}
	return pending, nil
}

// RunDeferredMigrations runs every deferred step now (tests, and the test
// template, which need the whole schema).
func (s *Store) RunDeferredMigrations(ctx context.Context) error {
	return s.runDeferred(ctx, s.deferredSteps())
}

// RunDeferredMigrationsWhenQuiet runs the deferred steps that are still
// pending, once the writer is quiet (waitForQuietWriter). The server calls
// it once the server it replaced has exited; until the steps ran, their
// queries run without them.
func (s *Store) RunDeferredMigrationsWhenQuiet(ctx context.Context) error {
	pending, err := s.pendingDeferred(ctx)
	if err != nil || len(pending) == 0 {
		return err
	}
	waited, quiet := s.waitForQuietWriter(ctx, deferredQuietFor, deferredQuietSample, deferredMaxWait)
	if err := ctx.Err(); err != nil {
		return err
	}
	if quiet {
		log.Printf("deferred migrations: %d to run, the writer was quiet after %s", len(pending), waited.Round(time.Second))
	} else {
		log.Printf("deferred migrations: %d to run, the writer was not quiet within %s; running them anyway", len(pending), waited.Round(time.Second))
	}
	return s.runDeferred(ctx, pending)
}

func (s *Store) runDeferred(ctx context.Context, steps []deferredMigration) error {
	for _, step := range steps {
		started := time.Now()
		if err := step.run(ctx, s); err != nil {
			return fmt.Errorf("deferred migration %s: %w", step.name, err)
		}
		// The step held the writer's one connection while it ran.
		log.Printf("deferred migration %s held the writer for %s", step.name, time.Since(started).Round(time.Millisecond))
	}
	return nil
}

// waitForQuietWriter returns once the writer has been quiet for quietFor:
// at every look, every sample, its connection was free and no caller had
// waited for it since the look before. It gives up after maxWait (quiet
// false), or when ctx ends.
func (s *Store) waitForQuietWriter(ctx context.Context, quietFor, sample, maxWait time.Duration) (waited time.Duration, quiet bool) {
	started := time.Now()
	deadline := started.Add(maxWait)
	ticker := time.NewTicker(sample)
	defer ticker.Stop()
	quietSince := started
	waits := s.db.Stats().WaitCount
	for {
		select {
		case <-ctx.Done():
			return time.Since(started), false
		case now := <-ticker.C:
			stats := s.db.Stats()
			if stats.InUse > 0 || stats.WaitCount != waits {
				quietSince = now
			}
			waits = stats.WaitCount
			if now.Sub(quietSince) >= quietFor {
				return now.Sub(started), true
			}
			if !now.Before(deadline) {
				return now.Sub(started), false
			}
		}
	}
}
