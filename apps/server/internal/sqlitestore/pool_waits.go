package sqlitestore

import (
	"context"
	"database/sql"
	"log"
	"time"
)

// poolWaitLogEvery is how often LogPoolWaits looks at the connection pools.
const poolWaitLogEvery = 10 * time.Second

// poolWaitLogFloor is the total wait in one look worth a log line.
const poolWaitLogFloor = time.Second

// LogPoolWaits logs, until ctx ends, how long callers waited for the
// writer's one connection and for a connection of the read pool, whenever
// they waited at least poolWaitLogFloor in total within poolWaitLogEvery.
// Slow requests that end together point at a shared resource (CHAT-9);
// this says whether it is one of these pools.
func (s *Store) LogPoolWaits(ctx context.Context) {
	s.logPoolWaits(ctx, poolWaitLogEvery, log.Printf)
}

func (s *Store) logPoolWaits(ctx context.Context, every time.Duration, logf func(string, ...any)) {
	ticker := time.NewTicker(every)
	defer ticker.Stop()
	writer := s.db.Stats()
	var reader sql.DBStats
	if s.read != nil {
		reader = s.read.Stats()
	}
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
		nextWriter := s.db.Stats()
		var nextReader sql.DBStats
		if s.read != nil {
			nextReader = s.read.Stats()
		}
		writerWaits, writerWaited := nextWriter.WaitCount-writer.WaitCount, nextWriter.WaitDuration-writer.WaitDuration
		readerWaits, readerWaited := nextReader.WaitCount-reader.WaitCount, nextReader.WaitDuration-reader.WaitDuration
		if writerWaited+readerWaited >= poolWaitLogFloor {
			// A wait counts when it starts and adds its time when it ends,
			// so the two may fall in different looks.
			logf("sqlite pool waits in %s: writer waited %s (%d new waiters); read pool waited %s (%d new waiters, %d of %d connections in use)",
				every, writerWaited.Round(time.Millisecond), writerWaits, readerWaited.Round(time.Millisecond), readerWaits,
				nextReader.InUse, nextReader.MaxOpenConnections)
		}
		writer, reader = nextWriter, nextReader
	}
}
