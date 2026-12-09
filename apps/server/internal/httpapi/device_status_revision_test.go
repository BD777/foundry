package httpapi

import (
	"context"
	"testing"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

type oneDeviceForTest struct{ id string }

func (d oneDeviceForTest) deviceForEvent(context.Context, string) (store.DeviceProjection, bool) {
	return store.DeviceProjection{ID: d.id, Label: "Device", Status: "connected"}, true
}

// One status change of a device on several workspaces goes to each of
// them but makes cached snapshots out of date once (DEV-399: per copy, a
// reconnect wave left no foundry-data snapshot alive).
func TestDeviceStatusChangeOutdatesSnapshotsOnce(t *testing.T) {
	t.Parallel()
	db := newEmptyTestStore(t)
	ctx := context.Background()
	for _, workspaceID := range []string{"ws_one", "ws_two", "ws_three"} {
		if err := db.RegisterDaemon(ctx, store.DaemonRegistration{
			Device:    store.DeviceProjection{ID: "dev_many", Label: "Device", Status: "connected"},
			Workspace: store.WorkspaceProjection{ID: workspaceID, Name: workspaceID, LocalPath: t.TempDir()},
		}); err != nil {
			t.Fatal(err)
		}
	}
	stream := newBrowserStream()
	events := newDeviceEvents(stream, db, newDataChanges(stream), oneDeviceForTest{id: "dev_many"})
	before := stream.Revision()
	if !events.changed(ctx, "dev_many") {
		t.Fatal("no device event went out")
	}
	if got := stream.Revision() - before; got != 1 {
		t.Fatalf("one status change on 3 workspaces raised the snapshot revision %d times; want once", got)
	}
}
