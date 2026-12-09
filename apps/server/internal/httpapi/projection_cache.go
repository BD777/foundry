package httpapi

import (
	"context"
	"fmt"
	"log"
	"sort"
	"strings"
	"sync"
	"time"
)

type projectionCacheEntry struct {
	ready    chan struct{}
	revision uint64
	expires  time.Time
	body     []byte
	err      error
}

type projectionCache struct {
	mu      sync.Mutex
	entries map[string]*projectionCacheEntry
	stats   projectionCacheStats
	// causes, when set, says what changed the data during a window
	// (eventstream.Hub.TakeRevisionCauses).
	causes func() map[string]int
}

// projectionCacheStats counts, per window, how snapshots were answered,
// for a log line when many were built: after a restart every tab asks at
// once while devices reconnect and the data changes under them (DEV-399).
type projectionCacheStats struct {
	since                           time.Time
	revision                        uint64
	cached, shared, built, outdated int
}

// topCauses names the five message kinds that changed the data most.
func topCauses(causes map[string]int) string {
	if len(causes) == 0 {
		return ""
	}
	kinds := make([]string, 0, len(causes))
	for kind := range causes {
		kinds = append(kinds, kind)
	}
	sort.Slice(kinds, func(i, j int) bool {
		if causes[kinds[i]] != causes[kinds[j]] {
			return causes[kinds[i]] > causes[kinds[j]]
		}
		return kinds[i] < kinds[j]
	})
	parts := make([]string, 0, 5)
	for _, kind := range kinds[:min(5, len(kinds))] {
		parts = append(parts, fmt.Sprintf("%s %d", kind, causes[kind]))
	}
	return ", most by " + strings.Join(parts, ", ")
}

// projectionStatsWindow is how long one stats line covers.
const projectionStatsWindow = 10 * time.Second

// projectionStatsNotable is how many builds in a window are worth a line.
const projectionStatsNotable = 5

// count adds one answer to the window; callers hold c.mu.
func (c *projectionCache) count(now time.Time, revision uint64, add func(*projectionCacheStats)) {
	stats := &c.stats
	if stats.since.IsZero() {
		stats.since, stats.revision = now, revision
	}
	if now.Sub(stats.since) >= projectionStatsWindow {
		var causes map[string]int
		if c.causes != nil {
			causes = c.causes()
		}
		if stats.built >= projectionStatsNotable {
			log.Printf("projection snapshots in %s: %d built (%d after the data changed since the last), %d served cached, %d shared a build; data changed %d times%s",
				now.Sub(stats.since).Round(time.Second), stats.built, stats.outdated, stats.cached, stats.shared, revision-stats.revision, topCauses(causes))
		}
		*stats = projectionCacheStats{since: now, revision: revision}
	}
	add(stats)
}

// Events invalidate immediately. The short TTL also bounds staleness for
// changes made outside the HTTP/event path and time-dependent recovery checks.
//
// Requests that arrive while a snapshot of the same revision is being built
// share that build, whether or not it may be cached: answering them one
// after another made N concurrent readers wait N builds.
func (c *projectionCache) load(ctx context.Context, key string, revision func() uint64, build func() ([]byte, bool, error)) ([]byte, error) {
	for {
		current := revision()
		c.mu.Lock()
		if c.entries == nil {
			c.entries = make(map[string]*projectionCacheEntry)
		}
		now := time.Now()
		existing := c.entries[key]
		if entry := existing; entry != nil && entry.revision == current {
			select {
			case <-entry.ready:
				if entry.err == nil && now.Before(entry.expires) {
					c.count(now, current, func(stats *projectionCacheStats) { stats.cached++ })
					c.mu.Unlock()
					return entry.body, nil
				}
			default:
				c.count(now, current, func(stats *projectionCacheStats) { stats.shared++ })
				c.mu.Unlock()
				select {
				case <-ctx.Done():
					return nil, ctx.Err()
				case <-entry.ready:
				}
				// A write may have arrived while the first request built its
				// snapshot; a failed build (its request may have gone) is
				// built again.
				if entry.err == nil && revision() == entry.revision {
					return entry.body, nil
				}
				continue
			}
		}
		c.count(now, current, func(stats *projectionCacheStats) {
			stats.built++
			if existing != nil && existing.revision != current {
				stats.outdated++
			}
		})
		entry := &projectionCacheEntry{ready: make(chan struct{}), revision: current}
		if len(c.entries) >= 32 {
			for oldKey := range c.entries {
				delete(c.entries, oldKey)
				break
			}
		}
		c.entries[key] = entry
		c.mu.Unlock()
		body, cacheable, err := build()
		c.mu.Lock()
		entry.body, entry.err = body, err
		if cacheable && err == nil {
			entry.expires = time.Now().Add(time.Second)
		}
		close(entry.ready)
		c.mu.Unlock()
		return body, err
	}
}
