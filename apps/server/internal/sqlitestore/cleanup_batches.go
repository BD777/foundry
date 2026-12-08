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
	if s.exec != nil {
		result, err := s.exec.ExecContext(ctx, `DELETE FROM `+table+` WHERE `+where, args...)
		if err != nil {
			return 0, fmt.Errorf("delete from %s: %w", table, err)
		}
		return result.RowsAffected()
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
		return 0, fmt.Errorf("find rows to delete from %s: %w", table, err)
	}
	var deleted int64
	for len(rowIDs) > 0 {
		batch := rowIDs[:min(len(rowIDs), cleanupBatch)]
		rowIDs = rowIDs[len(batch):]
		result, err := s.conn().ExecContext(ctx, `DELETE FROM `+table+
			` WHERE rowid IN (?`+strings.Repeat(`, ?`, len(batch)-1)+`) AND (`+where+`)`, slices.Concat(batch, args)...)
		if err != nil {
			return deleted, fmt.Errorf("delete from %s: %w", table, err)
		}
		count, _ := result.RowsAffected()
		deleted += count
	}
	if elapsed := time.Since(started); elapsed >= slowTransactionThreshold {
		log.Printf("cleanup of %s: %d rows in %s, in writes of at most %d", table, deleted, elapsed.Round(time.Millisecond), cleanupBatch)
	}
	return deleted, nil
}
