package httpapi

import "testing"

func announceDevicesForTest(d *dataChanges) { d.changed("", fieldDevices) }

// The projection stats name who made cached snapshots out of date, past
// projectionsChanged, so a reconnect wave's rebuilds can be traced to their
// writers (DEV-399: 83 bare "invalidate" in the first 16 s of s25).
func TestSnapshotInvalidationsNameTheirCaller(t *testing.T) {
	t.Parallel()
	stream := newBrowserStream()
	data := newDataChanges(stream)
	server := &Server{dataChanges: data}
	stream.TakeRevisionCauses()
	announceDevicesForTest(data)
	server.projectionsChanged("", fieldDevices)
	causes := stream.TakeRevisionCauses()
	if causes["invalidate announceDevicesForTest"] != 1 {
		t.Fatalf("causes = %v; want one invalidation named announceDevicesForTest", causes)
	}
	if causes["invalidate TestSnapshotInvalidationsNameTheirCaller"] != 1 {
		t.Fatalf("causes = %v; want projectionsChanged's caller named", causes)
	}
}
