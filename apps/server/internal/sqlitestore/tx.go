package sqlitestore

import (
	"context"
	"database/sql"
	"fmt"
	"log"
	"runtime"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// slowTransactionThreshold is when a transaction is worth a log line: the
// writer has one connection, so every other write waits for it meanwhile.
const slowTransactionThreshold = time.Second

func logSlowTransaction(started time.Time) {
	elapsed := time.Since(started)
	if elapsed < slowTransactionThreshold {
		return
	}
	caller := "unknown"
	if pc, _, _, ok := runtime.Caller(2); ok {
		if fn := runtime.FuncForPC(pc); fn != nil {
			caller = fn.Name()
		}
	}
	log.Printf("slow database transaction: %s held the connection for %s", caller, elapsed.Round(time.Millisecond))
}

// dbExecutor is the shared subset of *sql.DB and *sql.Tx used by Store
// helpers, so one helper can run standalone or inside a scoped transaction.
type dbExecutor interface {
	ExecContext(ctx context.Context, query string, args ...any) (sql.Result, error)
	QueryContext(ctx context.Context, query string, args ...any) (*sql.Rows, error)
	QueryRowContext(ctx context.Context, query string, args ...any) *sql.Row
}

// conn returns the executor for the current scope: the scoped transaction when
// the Store is a transaction clone, otherwise the pooled database handle.
func (s *Store) conn() dbExecutor {
	if s.exec != nil {
		return s.exec
	}
	s.poolUses.note(writerPool)
	return writerConn{s.db}
}

// reader returns the executor for a read that takes no write decision of
// its own: inside a transaction the transaction (it must see its own
// writes), otherwise the read-only pool, so the read neither waits for nor
// delays the writer. A read in WAL mode sees every committed write; one
// that ran while a transaction was open sees the state before it, as it
// would have had it run a moment earlier. Reads whose result decides a
// write outside a transaction stay on conn.
func (s *Store) reader() dbExecutor {
	if s.exec != nil {
		return s.exec
	}
	if s.read != nil {
		s.poolUses.note(readPool)
		return pooledReads{s.read}
	}
	s.poolUses.note(writerPool)
	return writerConn{s.db}
}

// readSnapshot runs fn's reads, which take no write decision of their own,
// against one state of the database: the current transaction's, or else a
// read transaction on the read pool, so reads made in several statements
// see the same commits.
func (s *Store) readSnapshot(ctx context.Context, fn func(db dbExecutor) error) error {
	if s.exec != nil {
		return fn(s.exec)
	}
	pool := s.read
	if pool == nil {
		pool = s.db
		s.poolUses.note(writerPool)
	} else {
		s.poolUses.note(readPool)
	}
	tx, err := pool.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("begin read transaction: %w", err)
	}
	defer tx.Rollback()
	return fn(tx)
}

// withTx runs fn against a Store clone bound to a single transaction. Every
// helper reached through that clone uses the transaction, which matters because
// the pool is limited to one connection: a stray s.db call inside fn would
// block on the connection the transaction already holds.
func (s *Store) withTx(ctx context.Context, fn func(tx *Store) error) error {
	if s.exec != nil {
		return fn(s)
	}
	s.poolUses.note(writerPool)
	// What the request read before it writes may change now.
	defer forgetReads(ctx)()
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("begin transaction: %w", err)
	}
	defer logSlowTransaction(time.Now())
	defer tx.Rollback()

	committed := &liveChanges{}
	if err := fn(&Store{db: s.db, read: s.read, exec: tx, kek: s.kek, itemChanges: s.itemChanges, live: s.live, committed: committed}); err != nil {
		return err
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("commit transaction: %w", err)
	}
	committed.tell(s.live)
	return nil
}

// writerConn is the writer as conn and reader return it. Any use of it may
// write what the request read, so it drops the request's read memo
// (store.ReadMemo) before and after; a read the request ran meanwhile on
// the read pool goes with it.
type writerConn struct{ db *sql.DB }

func (w writerConn) ExecContext(ctx context.Context, query string, args ...any) (sql.Result, error) {
	defer forgetReads(ctx)()
	return w.db.ExecContext(ctx, query, args...)
}

func (w writerConn) QueryContext(ctx context.Context, query string, args ...any) (*sql.Rows, error) {
	defer forgetReads(ctx)()
	return w.db.QueryContext(ctx, query, args...)
}

func (w writerConn) QueryRowContext(ctx context.Context, query string, args ...any) *sql.Row {
	defer forgetReads(ctx)()
	return w.db.QueryRowContext(ctx, query, args...)
}

// forgetReads drops ctx's read memo now, and again when the returned func
// runs once the writer is done.
func forgetReads(ctx context.Context) func() {
	memo := store.ReadMemoFrom(ctx)
	memo.Forget()
	return memo.Forget
}
