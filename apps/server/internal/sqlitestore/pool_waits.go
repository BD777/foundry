package sqlitestore

import (
	"context"
	"database/sql"
	"fmt"
	"log"
	"maps"
	"runtime"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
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
		contended := writerWaited+readerWaited >= poolWaitLogFloor
		uses := s.poolUses.take(contended)
		if contended {
			// A wait counts when it starts and adds its time when it ends,
			// so the two may fall in different looks.
			logf("sqlite pool waits in %s: writer waited %s (%d new waiters); read pool waited %s (%d new waiters, %d of %d connections in use)%s",
				every, writerWaited.Round(time.Millisecond), writerWaits, readerWaited.Round(time.Millisecond), readerWaits,
				nextReader.InUse, nextReader.MaxOpenConnections, uses)
		}
		writer, reader = nextWriter, nextReader
	}
}

// The pools poolUses counts.
const (
	writerPool = 0
	readPool   = 1
)

// poolUsesTop is how many callers a contended look names per pool.
const poolUsesTop = 5

// poolUseSample: of the connections taken while the pools are contended,
// every poolUseSample-th is attributed. Reading the caller's stack costs
// CPU the starved host is short of, so only a sample pays it; the counts
// are of that sample.
const poolUseSample = 16

// poolUses counts, while the pools are contended, who takes their
// connections: the store method and the code outside the store that called
// it, for one in poolUseSample of them. It counts only from the look after
// one that found waits, so a calm server pays two atomic operations per
// query.
type poolUses struct {
	on   atomic.Bool
	seen atomic.Uint64
	// taken counts every use of each pool, contended or not (PoolUseCounts).
	taken [2]atomic.Uint64
	mu    sync.Mutex
	sites [2]map[string]int
	// traced, while set, counts every use by site (TracePoolUses).
	traced atomic.Pointer[poolTrace]
}

type poolTrace struct {
	mu    sync.Mutex
	sites map[string]int
}

func newPoolUses() *poolUses {
	return &poolUses{sites: [2]map[string]int{{}, {}}}
}

// note counts the caller of the store method that takes a connection of
// pool, while counting is on.
func (u *poolUses) note(pool int) {
	if u == nil {
		return
	}
	u.taken[pool].Add(1)
	if trace := u.traced.Load(); trace != nil {
		site := []string{"writer", "read"}[pool] + " " + poolUseSite()
		trace.mu.Lock()
		trace.sites[site]++
		trace.mu.Unlock()
	}
	if !u.on.Load() || u.seen.Add(1)%poolUseSample != 0 {
		return
	}
	site := poolUseSite()
	u.mu.Lock()
	u.sites[pool][site]++
	u.mu.Unlock()
}

// PoolUseCounts is how many times the writer and the read pool were asked
// for a connection since the store opened: a statement or transaction each,
// a read the request's memo (store.ReadMemo) answered included. Tests
// measure a request's database cost with it.
func (s *Store) PoolUseCounts() (writer, read uint64) {
	if s.poolUses == nil {
		return 0, 0
	}
	return s.poolUses.taken[writerPool].Load(), s.poolUses.taken[readPool].Load()
}

// TracePoolUses counts every use of the pools from now on by its site
// ("writer|read storeMethod <- caller") until the returned stop, which
// answers the counts. Tests measure where a flow's database cost goes.
func (s *Store) TracePoolUses() (stop func() map[string]int) {
	if s.poolUses == nil {
		return func() map[string]int { return map[string]int{} }
	}
	trace := &poolTrace{sites: map[string]int{}}
	s.poolUses.traced.Store(trace)
	return func() map[string]int {
		s.poolUses.traced.CompareAndSwap(trace, nil)
		trace.mu.Lock()
		defer trace.mu.Unlock()
		return maps.Clone(trace.sites)
	}
}

// take returns what was counted since the last look, as text for the log
// line, and counts on during the next look only if this one was contended.
func (u *poolUses) take(contended bool) string {
	if u == nil {
		return ""
	}
	u.mu.Lock()
	sites := u.sites
	u.sites = [2]map[string]int{{}, {}}
	u.mu.Unlock()
	u.on.Store(contended)
	var text strings.Builder
	for pool, label := range []string{"writer", "read pool"} {
		if len(sites[pool]) == 0 {
			continue
		}
		type count struct {
			site string
			n    int
		}
		counts := make([]count, 0, len(sites[pool]))
		for site, n := range sites[pool] {
			counts = append(counts, count{site, n})
		}
		slices.SortFunc(counts, func(a, b count) int { return b.n - a.n })
		parts := make([]string, 0, poolUsesTop)
		for _, c := range counts[:min(len(counts), poolUsesTop)] {
			parts = append(parts, fmt.Sprintf("%d %s", c.n, c.site))
		}
		fmt.Fprintf(&text, "; %s taken by (1 in %d sampled) %s", label, poolUseSample, strings.Join(parts, ", "))
	}
	return text.String()
}

// poolUseSite is "storeMethod <- caller": the outermost Store method on the
// stack, and the first frame outside the package.
func poolUseSite() string {
	pcs := make([]uintptr, 16)
	frames := runtime.CallersFrames(pcs[:runtime.Callers(3, pcs)])
	method := ""
	for {
		frame, more := frames.Next()
		name := frame.Function[strings.LastIndex(frame.Function, "/")+1:]
		if !strings.HasPrefix(name, "sqlitestore.") {
			return method + " <- " + name
		}
		if strings.HasPrefix(name, "sqlitestore.(*Store).") {
			method = strings.TrimPrefix(name, "sqlitestore.")
		}
		if !more {
			return method
		}
	}
}
