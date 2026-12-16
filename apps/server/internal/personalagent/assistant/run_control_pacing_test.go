package assistant

import (
	"testing"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// A control left waiting is tried again after a wait that doubles up to its
// cap; one that changed meanwhile is tried at once, and a settled or
// vanished one is forgotten.
func TestRunControlPacingBacksOff(t *testing.T) {
	t.Parallel()
	var pacing runControlPacing
	now := time.Date(2026, 12, 16, 12, 0, 0, 0, time.UTC)
	c := store.PersonalAgentRunControl{ID: "parctl_a", Revision: 3}
	if !pacing.due(c, now) {
		t.Fatal("a control never tried is not due")
	}
	var waits []time.Duration
	at := now
	for range 8 {
		pacing.tried(c, runControlRetryCap, at)
		next := at
		for !pacing.due(c, next) {
			next = next.Add(time.Second)
		}
		waits = append(waits, next.Sub(at))
		at = next
	}
	want := []time.Duration{5 * time.Second, 10 * time.Second, 20 * time.Second, 40 * time.Second, 80 * time.Second, 160 * time.Second, runControlRetryCap, runControlRetryCap}
	for i := range want {
		if waits[i] != want[i] {
			t.Fatalf("waits = %v, want %v", waits, want)
		}
	}

	stop := store.PersonalAgentRunControl{ID: "parctl_b", Revision: 1}
	for range 10 {
		pacing.tried(stop, runControlStopRetryCap, now)
	}
	if !pacing.due(stop, now.Add(runControlStopRetryCap)) {
		t.Fatal("a running stop waited past its cap")
	}
	pacing.tried(c, runControlRetryCap, at)
	if pacing.due(c, at.Add(time.Second)) {
		t.Fatal("a control waiting its back-off is due")
	}
	changed := c
	changed.Revision++
	if !pacing.due(changed, at.Add(time.Second)) {
		t.Fatal("a control that changed waits for its old back-off")
	}
	pacing.tried(c, 0, at)
	if !pacing.due(c, at) {
		t.Fatal("a settled control kept its back-off")
	}
	pacing.tried(stop, runControlStopRetryCap, now)
	pacing.keepOnly(map[string]bool{})
	if len(pacing.retries) != 0 {
		t.Fatalf("vanished controls kept: %v", pacing.retries)
	}
	if !pacing.recoveryDue(now) || pacing.recoveryDue(now.Add(time.Second)) || !pacing.recoveryDue(now.Add(runControlRecoveryEvery)) {
		t.Fatal("recovery is not paced to once a minute")
	}
}
