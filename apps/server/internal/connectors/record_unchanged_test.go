package connectors

import (
	"context"
	"testing"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// countingStore counts the connector readings saved.
type countingStore struct {
	*memoryStore
	saves int
}

func (c *countingStore) SaveDeviceConnectorState(ctx context.Context, state store.DeviceConnectorState) error {
	c.saves++
	return c.memoryStore.SaveDeviceConnectorState(ctx, state)
}

// A reading that says what the stored one says is not written again
// (every reconnect reads each connector, CHAT-38); the listing shows it
// checked at the later time, and a reading that changes anything is
// written.
func TestRecordWritesOnlyAChangedReading(t *testing.T) {
	t.Parallel()
	st := &countingStore{memoryStore: newMemoryStore()}
	devices := NewDeviceHeld(st, DefaultCatalog())
	ctx := context.Background()
	now := time.Date(2026, 12, 16, 10, 0, 0, 0, time.UTC)
	devices.Now = func() time.Time { return now }
	reading := store.DeviceConnectorState{Kind: "github", Installed: true, Version: "2.0.0", InstallSource: "device", Status: store.DeviceConnectorSignedOut}

	if _, changed, err := devices.RecordReading(ctx, "mac", reading); err != nil || !changed || st.saves != 1 {
		t.Fatalf("first reading: changed=%v saves=%d err=%v", changed, st.saves, err)
	}
	now = now.Add(10 * time.Minute)
	state, changed, err := devices.RecordReading(ctx, "mac", reading)
	if err != nil || changed || st.saves != 1 {
		t.Fatalf("same reading: changed=%v saves=%d err=%v", changed, st.saves, err)
	}
	if state.CheckedAt != now.Format(time.RFC3339) {
		t.Fatalf("same reading answered checked at %q", state.CheckedAt)
	}
	states, err := devices.States(ctx, []string{"mac"})
	if err != nil || len(states) != 1 || states[0].CheckedAt != now.Format(time.RFC3339) {
		t.Fatalf("listing after a confirmed reading: %+v %v", states, err)
	}

	reading.Version = "2.1.0"
	now = now.Add(time.Minute)
	if _, changed, err := devices.RecordReading(ctx, "mac", reading); err != nil || !changed || st.saves != 2 {
		t.Fatalf("changed reading: changed=%v saves=%d err=%v", changed, st.saves, err)
	}
	states, _ = devices.States(ctx, []string{"mac"})
	if len(states) != 1 || states[0].Version != "2.1.0" || states[0].CheckedAt != now.Format(time.RFC3339) {
		t.Fatalf("listing after a changed reading: %+v", states)
	}
}
