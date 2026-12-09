package httpapi

import (
	"context"
	"sync/atomic"
	"testing"
	"time"
)

// A burst of asks for one job (a device's registrations, one per
// workspace, each asking for a claim pass) runs it twice at most: once,
// and once more for the asks that came while it ran.
func TestCoalescedJobRunsOnceMoreForABurst(t *testing.T) {
	t.Parallel()
	hub := NewDaemonHub(nil, daemonNotifiers{}, "")
	t.Cleanup(func() { _ = hub.work.Stop(context.Background()) })
	var runs atomic.Int32
	release := make(chan struct{})
	var job coalesced
	run := func() {
		if runs.Add(1) == 1 {
			<-release
		}
	}
	for range 20 {
		job.trigger(hub, run)
	}
	close(release)
	deadline := time.Now().Add(5 * time.Second)
	for {
		job.mu.Lock()
		idle := !job.running
		job.mu.Unlock()
		if idle {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("the coalesced job never finished")
		}
		time.Sleep(10 * time.Millisecond)
	}
	if got := runs.Load(); got != 2 {
		t.Fatalf("20 asks ran the job %d times; want 2", got)
	}
	job.trigger(hub, run)
	waitFor(t, "a later ask runs the job again", func() bool { return runs.Load() == 3 })
}

// A device's slow job (a claim pass, or work waiting on its device) never
// delays another device's queued send, nor its own: coalesced jobs share
// nothing but the work group (DEV-399 review of the first version, whose
// shared slots let a slow job hold up latency-sensitive sends).
func TestSlowReconnectJobDoesNotDelayQueuedSends(t *testing.T) {
	t.Parallel()
	hub := NewDaemonHub(nil, daemonNotifiers{}, "")
	t.Cleanup(func() { _ = hub.work.Stop(context.Background()) })
	release := make(chan struct{})
	defer close(release)
	var slowClaims [3]coalesced
	for index := range slowClaims {
		slowClaims[index].trigger(hub, func() { <-release })
	}
	for _, label := range []string{"another device", "the slow device itself"} {
		var queued coalesced
		sent := make(chan struct{})
		started := time.Now()
		queued.trigger(hub, func() { close(sent) })
		select {
		case <-sent:
		case <-time.After(time.Second):
			t.Fatalf("a queued send for %s waited behind slow reconnect jobs", label)
		}
		if waited := time.Since(started); waited > 500*time.Millisecond {
			t.Fatalf("a queued send for %s took %s", label, waited)
		}
	}
}
