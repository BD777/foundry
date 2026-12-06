package dispatchtiming

import (
	"slices"
	"testing"
	"time"
)

func TestDispatchTimingKeepsRetryIdentityAndDeviceScope(t *testing.T) {
	t.Parallel()
	r := New(16)
	r.Record("alice", Link{InputID: "first", InboxID: "original"}, Mark("inbox.receipt"), true)
	r.Record("alice", Link{InputID: "retry", SourceInputID: "first", InboxID: "retried"}, Mark("inbox.retry"), true)
	if !r.BindDevice("alice", "retry", "reused-session", "attempt-1", "device", Mark("device.payload")) ||
		!r.BindDevice("alice", "retry", "reused-session", "attempt-2", "device", Mark("device.payload")) {
		t.Fatal("retry did not get separate dispatch bindings")
	}
	r.End("reused-session", "retry", "attempt-1")
	if _, link := r.Active("reused-session"); link.DispatchID != "attempt-2" {
		t.Fatal("a late completion cleared the current dispatch")
	}
	points := []Point{Mark("worker.accepted")}
	now := time.Now()
	r.Worker("another-device", "reused-session", "retry", "attempt-1", "", "", now, now, []Point{Mark("foreign-device")})
	r.Worker("device", "reused-session", "retry", "attempt-1", "", "", now, now, points)
	r.Worker("device", "reused-session", "retry", "attempt-2", "", "", now, now, points)
	r.Record("alice", Link{InputID: "unrelated", SessionID: "reused-session"}, Mark("unrelated"), true)
	r.Record("bob", Link{InputID: "retry", InboxID: "original"}, Mark("foreign-account"), true)

	spans := r.Timeline("alice", "original", "", "")
	phases := make(map[string]int)
	for _, span := range spans {
		phases[span.Phase]++
	}
	if phases["worker.accepted"] != 2 || phases["inbox.retry"] != 1 ||
		phases["foreign-device"] != 0 || phases["foreign-account"] != 0 || phases["unrelated"] != 0 {
		t.Fatalf("incorrectly joined retry timeline: %v", phases)
	}
	for range 16 {
		r.Record("alice", Link{InputID: "unrelated"}, Mark("unrelated"), false)
	}
	if got := r.Timeline("alice", "original", "", ""); len(got) != 0 {
		t.Fatalf("observations escaped ring retention: %v", got)
	}
	if slices.ContainsFunc(r.ring, func(e source) bool { return e.bound }) || len(r.devices) != 0 {
		t.Fatal("eviction left a device binding")
	}
}
