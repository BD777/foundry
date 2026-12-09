package httpapi

import (
	"strings"
	"testing"
	"time"
)

// A window with many snapshot builds logs how they were answered and how
// often, and by what, the data changed under them; a quiet window logs nothing (DEV-399:
// after a restart every tab asked at once while the data kept changing).
func TestProjectionCacheLogsBusyWindows(t *testing.T) {
	t.Parallel()
	cache := projectionCache{causes: func() map[string]int {
		return map[string]int{"agent_session_event": 20, "invalidate": 9, "foundry_data_changed": 1}
	}}
	start := time.Date(2026, 12, 9, 9, 41, 14, 0, time.UTC)
	built := func(stats *projectionCacheStats) { stats.built++ }
	outdated := func(stats *projectionCacheStats) { stats.built++; stats.outdated++ }
	cached := func(stats *projectionCacheStats) { stats.cached++ }
	logged := captureLog(func() {
		cache.count(start, 100, built)
		for i := range 5 {
			cache.count(start.Add(time.Duration(i)*time.Second), uint64(101+i), outdated)
		}
		cache.count(start.Add(9*time.Second), 120, cached)
		cache.count(start.Add(10*time.Second), 130, cached)
	})
	want := "projection snapshots in 10s: 6 built (5 after the data changed since the last), 1 served cached, 0 shared a build; data changed 30 times, most by agent_session_event 20, invalidate 9, foundry_data_changed 1"
	if !strings.Contains(logged, want) {
		t.Fatalf("busy window logged %q; want %q", logged, want)
	}
	quiet := captureLog(func() {
		cache.count(start.Add(11*time.Second), 131, built)
		cache.count(start.Add(21*time.Second), 132, built)
	})
	if strings.Contains(quiet, "projection snapshots") {
		t.Fatalf("a quiet window logged %q", quiet)
	}
}
