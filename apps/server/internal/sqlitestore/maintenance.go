package sqlitestore

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"log"
	"time"
)

// orphanPruneEvery is how often the orphan prune runs (RunMaintenance).
const orphanPruneEvery = 24 * time.Hour

// PrepareSessionEventCompaction makes sure the compaction's bookkeeping
// exists, for an operator command (OpenAdmin runs no migrations).
func (s *Store) PrepareSessionEventCompaction(ctx context.Context) error {
	return s.setupSessionEventCompaction(ctx)
}

// FileStats is the database file's pages: how many, how big, and how many
// of them hold nothing (what VACUUM gives back).
type FileStats struct {
	PageSize  int64
	Pages     int64
	FreePages int64
}

func (s *Store) FileStats(ctx context.Context) (FileStats, error) {
	var stats FileStats
	for _, pragma := range []struct {
		name  string
		value *int64
	}{{"page_size", &stats.PageSize}, {"page_count", &stats.Pages}, {"freelist_count", &stats.FreePages}} {
		if err := s.db.QueryRowContext(ctx, `PRAGMA `+pragma.name).Scan(pragma.value); err != nil {
			return stats, fmt.Errorf("read %s: %w", pragma.name, err)
		}
	}
	return stats, nil
}

// Vacuum rebuilds the database file without its free pages. It holds the
// database for as long as that takes (about 20 s per GB) and needs free
// disk of about twice the rebuilt size meanwhile (a temporary copy, then
// the write-ahead log), so it runs only from an operator command while no
// server serves the database.
func (s *Store) Vacuum(ctx context.Context) error {
	for _, statement := range []string{`PRAGMA wal_checkpoint(TRUNCATE)`, `VACUUM`, `PRAGMA wal_checkpoint(TRUNCATE)`} {
		if _, err := s.db.ExecContext(ctx, statement); err != nil {
			return fmt.Errorf("%s: %w", statement, err)
		}
	}
	return nil
}

// RunMaintenance runs the recurring cleanup each start does once the server
// answers: removed devices that still own rows are purged, then orphaned
// rows are pruned. Each step writes in short statements or transactions, so
// requests keep being served meanwhile; on a large database
// the steps take seconds that would otherwise delay every start (DEV-062).
//
// The orphan prune scans every owned table (1m32s on dev's 3.2 GB database,
// beside the requests of a 2-core host) though deletions cascade and it
// finds nothing on most starts; it runs at most once per orphanPruneEvery,
// however often the server restarts (DEV-395).
func (s *Store) RunMaintenance(ctx context.Context) error {
	steps := []struct {
		name  string
		run   func(context.Context) error
		every time.Duration
	}{
		{"purge removed devices", s.PurgeRemovedDevices, 0},
		{"prune orphaned rows", s.pruneOrphanedRows, orphanPruneEvery},
		{"rekey session states", s.rekeySessionStates, 0},
	}
	if _, err := s.conn().ExecContext(ctx, `CREATE TABLE IF NOT EXISTS maintenance_runs (step TEXT PRIMARY KEY, finished_at TEXT NOT NULL)`); err != nil {
		return fmt.Errorf("prepare maintenance: %w", err)
	}
	for _, step := range steps {
		started := time.Now()
		if step.every > 0 {
			var finished string
			err := s.reader().QueryRowContext(ctx, `SELECT finished_at FROM maintenance_runs WHERE step = ?`, step.name).Scan(&finished)
			if err != nil && !errors.Is(err, sql.ErrNoRows) {
				return fmt.Errorf("read %s's last run: %w", step.name, err)
			}
			if last := parseStoredTime(finished); !last.IsZero() && started.Sub(last) < step.every {
				continue
			}
		}
		if err := step.run(ctx); err != nil {
			return err
		}
		if step.every > 0 {
			if _, err := s.conn().ExecContext(ctx, `INSERT INTO maintenance_runs (step, finished_at) VALUES (?, ?)
				ON CONFLICT(step) DO UPDATE SET finished_at = excluded.finished_at`, step.name, formatTime(time.Now())); err != nil {
				return fmt.Errorf("record %s: %w", step.name, err)
			}
		}
		if elapsed := time.Since(started); elapsed >= slowMigrationThreshold {
			log.Printf("startup maintenance: %s took %s", step.name, elapsed.Round(time.Millisecond))
		}
	}
	return nil
}
