package sqlitestore

import (
	"context"
	"database/sql"
	"fmt"
	"log"
	"slices"
	"strings"
	"time"
)

// cleanupRowsSQL finds the rows deleteInBatches deletes.
func cleanupRowsSQL(table, where string) string {
	return `SELECT rowid FROM ` + table + ` WHERE ` + where
}

// cleanupBatch bounds the rows one cleanup write deletes (deleteInBatches).
const cleanupBatch = 500

// deleteInBatches deletes table's rows that match where (with args) beside
// requests: the rows are found on the read pool, then deleted cleanupBatch
// at a time, each batch its own short write that checks where again, so a
// request waiting for the writer goes between two batches. The writer has
// one connection: one statement over a large table held it for every
// request at once (DEV-399). Inside a transaction it deletes in one
// statement, as part of that transaction. It returns how many it deleted.
func (s *Store) deleteInBatches(ctx context.Context, table, where string, args ...any) (int64, error) {
	report, err := s.cleanUp(ctx, table, where, args...)
	if report.elapsed >= slowTransactionThreshold {
		log.Printf("cleanup of %s: %d rows in %s, in writes of at most %d; slowest write %s, paused for others %s",
			table, report.deleted, report.elapsed.Round(time.Millisecond), cleanupBatch, report.slowest.Round(time.Millisecond), report.paused.Round(time.Millisecond))
	}
	return report.deleted, err
}

// cleanupReport is what one deleteInBatches did.
type cleanupReport struct {
	deleted                  int64
	elapsed, slowest, paused time.Duration
}

func (s *Store) cleanUp(ctx context.Context, table, where string, args ...any) (report cleanupReport, err error) {
	if s.exec != nil {
		result, err := s.exec.ExecContext(ctx, `DELETE FROM `+table+` WHERE `+where, args...)
		if err != nil {
			return report, fmt.Errorf("delete from %s: %w", table, err)
		}
		report.deleted, err = result.RowsAffected()
		return report, err
	}
	started := time.Now()
	var rowIDs []any
	if err := scanRows(ctx, s.reader(), cleanupRowsSQL(table, where), func(rows *sql.Rows) error {
		var rowID int64
		if err := rows.Scan(&rowID); err != nil {
			return err
		}
		rowIDs = append(rowIDs, rowID)
		return nil
	}, args...); err != nil {
		return report, fmt.Errorf("find rows to delete from %s: %w", table, err)
	}
	// A large cleanup (the first after a retention change: 186k rows on
	// dev, 78 s of writes during a start) waits for a long quiet writer,
	// as a large deferred migration does.
	if timing := s.timing(); int64(len(rowIDs)) >= timing.largeRows {
		log.Printf("cleanup of %s: %d rows to delete; it waits for %s of quiet writer, however long that takes", table, len(rowIDs), timing.largeQuietFor)
		waited, _ := s.waitForQuietWriter(ctx, timing.largeQuietFor, timing.sample, 0)
		if err := ctx.Err(); err != nil {
			return report, err
		}
		log.Printf("cleanup of %s: the writer was quiet after %s", table, waited.Round(time.Second))
		started = time.Now()
	}
	defer func() { report.elapsed = time.Since(started) }()
	for len(rowIDs) > 0 {
		batch := rowIDs[:min(len(rowIDs), cleanupBatch)]
		rowIDs = rowIDs[len(batch):]
		waiters := s.db.Stats().WaitCount
		began := time.Now()
		result, err := s.conn().ExecContext(ctx, `DELETE FROM `+table+
			` WHERE rowid IN (?`+strings.Repeat(`, ?`, len(batch)-1)+`) AND (`+where+`)`, slices.Concat(batch, args)...)
		if err != nil {
			return report, fmt.Errorf("delete from %s: %w", table, err)
		}
		held := time.Since(began)
		report.slowest = max(report.slowest, held)
		count, _ := result.RowsAffected()
		report.deleted += count
		// Others waited for the writer during this batch: give it to them
		// for as long as the batch took before the next one.
		if len(rowIDs) > 0 && s.db.Stats().WaitCount != waiters {
			pause := max(held, cleanupPauseFloor)
			report.paused += pause
			select {
			case <-ctx.Done():
				return report, ctx.Err()
			case <-time.After(pause):
			}
		}
	}
	return report, nil
}

// cleanupPauseFloor is the least a cleanup pauses after a batch others
// waited behind.
const cleanupPauseFloor = 20 * time.Millisecond
