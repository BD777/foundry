package httpapi

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/browserevent"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

type devicesNowForTest map[string]string

func (d devicesNowForTest) deviceForEvent(_ context.Context, deviceID string) (store.DeviceProjection, bool) {
	status, ok := d[deviceID]
	return store.DeviceProjection{ID: deviceID, Status: status}, ok
}

// A reconnect wave registers every workspace of every device: the burst
// puts cached snapshots out of date once more after the first, not once per
// registration, and each device event goes out once with the device as it
// is when announced (DEV-399: device registration made 39 of 89 snapshot
// revisions in the first 11 s of s28).
func TestARegistrationBurstInvalidatesSnapshotsOnce(t *testing.T) {
	t.Parallel()
	stream := newBrowserStream()
	devices := devicesNowForTest{"dev_a": "connected", "dev_b": "connected"}
	events := newDeviceEvents(stream, nil, nil, devices)
	events.registrationInterval = time.Second
	viewer := subscribeForTest(stream)
	register := func(deviceID, workspaceID, status string) {
		events.registrationChanged(store.DaemonRegistration{
			Device:    store.DeviceProjection{ID: deviceID, Status: status},
			Workspace: store.WorkspaceProjection{ID: workspaceID},
		})
	}
	pushed := func() []browserevent.DeviceStatusChangedPayload {
		var found []browserevent.DeviceStatusChangedPayload
		for _, event := range drainForTest(t, viewer) {
			if event.kind != browserevent.DeviceStatusChanged {
				continue
			}
			var payload browserevent.DeviceStatusChangedPayload
			if err := json.Unmarshal(event.payload, &payload); err != nil {
				t.Fatal(err)
			}
			found = append(found, payload)
		}
		return found
	}

	before := stream.Revision()
	register("dev_a", "ws_1", "connected")
	if got := pushed(); len(got) != 1 || got[0].DeviceID != "dev_a" || got[0].WorkspaceID != "ws_1" {
		t.Fatalf("a lone registration pushed %+v, want its device event at once", got)
	}
	if got := stream.Revision() - before; got != 1 {
		t.Fatalf("a lone registration made %d revisions, want 1", got)
	}

	register("dev_a", "ws_2", "reconnecting")
	register("dev_b", "ws_3", "connected")
	register("dev_b", "ws_4", "connected")
	register("dev_a", "ws_2", "connected")
	register("dev_b", "ws_3", "connected")
	if got := stream.Revision() - before; got != 1 {
		t.Fatalf("a burst made %d revisions before its window ended, want none", got-1)
	}
	deadline := time.Now().Add(5 * time.Second)
	for stream.Revision()-before < 2 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	time.Sleep(50 * time.Millisecond)
	if got := stream.Revision() - before; got != 2 {
		t.Fatalf("a registration and a burst of five made %d revisions, want 2", got)
	}
	got := pushed()
	want := []string{"dev_a ws_2 connected", "dev_b ws_3 connected", "dev_b ws_4 connected"}
	if len(got) != len(want) {
		t.Fatalf("the burst pushed %+v, want %v", got, want)
	}
	for i, event := range got {
		if line := event.DeviceID + " " + event.WorkspaceID + " " + event.Status; line != want[i] || event.Device == nil || event.Device.Status != event.Status {
			t.Fatalf("the burst pushed %+v, want %v with each device", got, want)
		}
	}
}
