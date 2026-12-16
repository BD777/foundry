package httpapi

import (
	"context"
	"encoding/json"
	"fmt"
	"maps"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"

	"github.com/foundry-dev/foundry/apps/server/internal/sqlitestore"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// reconnectingWorker is a device's Worker as it connects again after the
// server restarted: a hello for its first workspace, workspace_ready for
// the others, a heartbeat, and answers to the connector reads the server
// asks for. What it reports is the same every time.
type reconnectingWorker struct {
	deviceID   string
	credential string
	workspaces []string

	conn       *websocket.Conn
	writeMu    sync.Mutex
	registered chan string
}

// helloLoadKinds are the device-held connectors each device has a stored
// reading of, as most dev devices do.
var helloLoadKinds = []string{"github", "aws", "tencentcloud", "alibabacloud"}

func (w *reconnectingWorker) device() map[string]any {
	return map[string]any{
		"id": w.deviceID, "label": w.deviceID, "status": "connected", "lastSeenLabel": "online",
		"worker": map[string]any{"version": "1.0.0"},
	}
}

func (w *reconnectingWorker) registration(workspaceID string) map[string]any {
	return map[string]any{
		"capabilities":     []string{},
		"activeSessionIds": []string{},
		"device":           w.device(),
		"identity":         map[string]any{"osAccountFingerprint": "acct-" + w.deviceID, "hostFingerprint": "host-" + w.deviceID},
		"workspace":        map[string]any{"id": workspaceID, "name": workspaceID, "localPath": "/work/" + workspaceID, "baseline": "main"},
		"providerHealth":   []map[string]any{{"provider": "claude", "status": "healthy", "authMode": "local_config", "secretStored": "local"}},
		"agentProfiles": []map[string]any{{
			"id": w.deviceID + "_claude", "deviceId": w.deviceID, "runtime": "claude", "connectionType": "local_login", "status": "healthy",
		}},
		"agents": []map[string]any{{
			"id": "agent_" + workspaceID, "workspaceId": workspaceID, "deviceId": w.deviceID, "profileId": w.deviceID + "_claude", "provider": "claude", "status": "healthy",
			"authMode": "local_config", "secretStored": "local", "configScope": "workspace", "configLabel": "local", "lastSeenLabel": "online",
		}},
	}
}

func (w *reconnectingWorker) runtimeState(capturedAt time.Time) store.DeviceRuntimeState {
	return store.DeviceRuntimeState{
		CapturedAt: capturedAt.UTC().Format(time.RFC3339Nano), Mode: "adaptive", Limit: 4, Running: 1,
		Signals: store.DeviceResourceSignals{CPUCount: 8, MemoryTotalBytes: 16 << 30, MemoryAvailableBytes: 8 << 30},
	}
}

func (w *reconnectingWorker) connectorState(kind string) *store.DeviceConnectorState {
	return &store.DeviceConnectorState{Kind: kind, Installed: true, InstallSource: "device", Version: "2.0.0", Status: store.DeviceConnectorSignedOut}
}

func (w *reconnectingWorker) write(envelope map[string]any) error {
	w.writeMu.Lock()
	defer w.writeMu.Unlock()
	return w.conn.WriteJSON(envelope)
}

// connect dials, says hello and sends the other workspaces, and serves the
// server's requests until the connection closes.
func (w *reconnectingWorker) connect(live *httptest.Server) error {
	headers := http.Header{}
	headers.Set(deviceCredentialHeader, w.credential)
	conn, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(live.URL, "http")+"/api/daemon/ws", headers)
	if err != nil {
		return err
	}
	w.conn = conn
	w.registered = make(chan string, len(w.workspaces)+1)
	hello := w.registration(w.workspaces[0])
	hello["servedWorkspaceIds"] = w.workspaces
	if err := w.write(map[string]any{"id": "hello_" + w.deviceID, "type": wsHelloType, "payload": hello}); err != nil {
		return err
	}
	for _, workspaceID := range w.workspaces[1:] {
		if err := w.write(map[string]any{"id": "ready_" + workspaceID, "type": wsWorkspaceReadyType,
			"payload": map[string]any{"registration": w.registration(workspaceID)}}); err != nil {
			return err
		}
	}
	go w.serve()
	return nil
}

func (w *reconnectingWorker) heartbeat(capturedAt time.Time) error {
	return w.write(map[string]any{"id": "beat_" + w.deviceID, "type": wsHeartbeatType, "payload": map[string]any{
		"activeSessionIds": []string{}, "runtimeState": w.runtimeState(capturedAt),
	}})
}

func (w *reconnectingWorker) serve() {
	for {
		var envelope wsEnvelope
		if err := w.conn.ReadJSON(&envelope); err != nil {
			return
		}
		switch envelope.Type {
		case wsRegisteredType:
			w.registered <- envelope.ID
		case wsConnectorRequestType:
			var request store.ConnectorRequestPayload
			_ = json.Unmarshal(envelope.Payload, &request)
			reply := store.ConnectorReplyPayload{Error: "unknown action"}
			if request.Action == "status" {
				reply = store.ConnectorReplyPayload{State: w.connectorState(request.Connector.Kind)}
			}
			_ = w.write(map[string]any{"id": envelope.ID, "type": wsConnectorReplyType, "payload": reply})
		case wsResourceSettingsType:
			var settings store.ResourceSourceSettings
			_ = json.Unmarshal(envelope.Payload, &settings)
			_ = w.write(map[string]any{"id": envelope.ID, "type": wsResourceSettingsAppliedType, "payload": settings})
		}
	}
}

// waitRegistered waits until every registration the worker sent was
// answered.
func (w *reconnectingWorker) waitRegistered(timeout time.Duration) error {
	deadline := time.After(timeout)
	for range w.workspaces {
		select {
		case <-w.registered:
		case <-deadline:
			return fmt.Errorf("%s: registrations not answered", w.deviceID)
		}
	}
	return nil
}

// connectAll connects the workers at once, as they do after a restart,
// sends each one heartbeat, and waits until every registration is answered.
func connectAll(t *testing.T, live *httptest.Server, workers []*reconnectingWorker, beatAt time.Time) {
	t.Helper()
	errs := make(chan error, len(workers))
	for _, worker := range workers {
		go func() {
			if err := worker.connect(live); err != nil {
				errs <- err
				return
			}
			if err := worker.waitRegistered(10 * time.Second); err != nil {
				errs <- err
				return
			}
			errs <- worker.heartbeat(beatAt)
		}()
	}
	for range workers {
		if err := <-errs; err != nil {
			t.Fatal(err)
		}
	}
}

// settledPoolUses waits until the store has taken no connection for quiet,
// at most limit, so the hello's work started beside it has run.
func settledPoolUses(db *sqlitestore.Store, quiet, limit time.Duration) {
	deadline := time.Now().Add(limit)
	lastWriter, lastRead := db.PoolUseCounts()
	stillSince := time.Now()
	for time.Now().Before(deadline) {
		time.Sleep(25 * time.Millisecond)
		writer, read := db.PoolUseCounts()
		if writer != lastWriter || read != lastRead {
			lastWriter, lastRead, stillSince = writer, read, time.Now()
			continue
		}
		if time.Since(stillSince) >= quiet {
			return
		}
	}
}

type helloLoad struct {
	writer, read int
	sites        map[string]int
}

// site counts the uses of a pool ("writer" or "read") by a store method,
// from any caller.
func (l helloLoad) site(pool, method string) int {
	prefix := pool + " (*Store)." + method + " "
	n := 0
	for site, count := range l.sites {
		if strings.HasPrefix(site, prefix) {
			n += count
		}
	}
	return n
}

func (l helloLoad) String() string {
	sites := slices.Collect(maps.Keys(l.sites))
	slices.SortFunc(sites, func(a, b string) int { return l.sites[b] - l.sites[a] })
	var text strings.Builder
	fmt.Fprintf(&text, "writer %d, read %d\n", l.writer, l.read)
	for _, site := range sites {
		fmt.Fprintf(&text, "  %4d %s\n", l.sites[site], site)
	}
	return text.String()
}

// measureReconnect builds a fresh server over db (a restart), connects the
// workers at once and measures what their hellos cost the store until the
// work they started settles.
func measureReconnect(t *testing.T, db *sqlitestore.Store, workers []*reconnectingWorker, beatAt time.Time) helloLoad {
	t.Helper()
	server := NewServer(db)
	// The burst's follow-up work takes turns, as in production, at a pace
	// the test can wait for.
	server.hub.connectSpread.step = 40 * time.Millisecond
	live := httptest.NewServer(server.Routes())
	settledPoolUses(db, 300*time.Millisecond, 5*time.Second)
	stop := db.TracePoolUses()
	connectAll(t, live, workers, beatAt)
	settledPoolUses(db, 500*time.Millisecond, 15*time.Second)
	sites := stop()
	load := helloLoad{sites: sites}
	for site, count := range sites {
		if strings.HasPrefix(site, "writer ") {
			load.writer += count
		} else {
			load.read += count
		}
	}
	for _, worker := range workers {
		_ = worker.conn.Close()
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err := server.Shutdown(ctx); err != nil {
		t.Fatal(err)
	}
	live.Close()
	return load
}

// helloLoadDevices pairs n devices with three workspaces each and stores
// a reading of helloLoadKinds for each, as earlier Workers left them.
func helloLoadDevices(t *testing.T, db *sqlitestore.Store, n int) []*reconnectingWorker {
	t.Helper()
	pairing := NewServer(db)
	shutDownAtCleanup(t, pairing)
	workers := make([]*reconnectingWorker, 0, n)
	for i := range n {
		deviceID := fmt.Sprintf("dev_load_%d", i)
		worker := &reconnectingWorker{deviceID: deviceID, credential: pairTestDevice(t, pairing, deviceID, "fp-"+deviceID)}
		for j := range 3 {
			worker.workspaces = append(worker.workspaces, fmt.Sprintf("ws_load_%d_%d", i, j))
		}
		workers = append(workers, worker)
	}
	return workers
}

// Eight devices reconnecting at once after a restart, each with three
// workspaces, four stored connector readings and a heartbeat, all of it
// what the store already has: the burst writes nothing it already holds and
// its reads stay bounded per device (CHAT-38: ~40 s of pool waits after
// every dev restart).
func TestReconnectAfterRestartWritesOnlyWhatChanged(t *testing.T) {
	t.Parallel()
	db := newTestStore(t)
	workers := helloLoadDevices(t, db, 8)
	beat := time.Now().Add(-time.Minute)
	for _, worker := range workers {
		for _, kind := range helloLoadKinds {
			// What the device's earlier Worker read: an older version.
			state := *worker.connectorState(kind)
			state.DeviceID, state.CheckedAt, state.Version = worker.deviceID, beat.UTC().Format(time.RFC3339), "1.9.0"
			if err := db.SaveDeviceConnectorState(context.Background(), state); err != nil {
				t.Fatal(err)
			}
		}
	}
	// The first connection stores everything; the second is the restart.
	first := measureReconnect(t, db, workers, beat)
	t.Logf("first connection of 8 devices: %s", first)
	again := measureReconnect(t, db, workers, beat.Add(30*time.Second))
	t.Logf("reconnect of 8 devices after a restart: %s", again)

	for _, method := range []string{
		"SaveDeviceConnectorState", "RecordDeviceAccountIdentity", "SaveDeviceRuntimeState",
		"SetDeviceServedWorkspaces", "DeleteConnectorVisibilityChecks",
	} {
		if first.site("writer", method) == 0 && method != "DeleteConnectorVisibilityChecks" && method != "SetDeviceServedWorkspaces" {
			t.Errorf("%s: the first connection did not write; the measure misses it", method)
		}
		if n := again.site("writer", method); n != 0 {
			t.Errorf("%s: %d writes of unchanged state after the restart, want 0", method, n)
		}
	}
	if n := again.site("writer", "PruneDevicePresence"); n > 1 {
		t.Errorf("presence pruned %d times for one burst, want at most once", n)
	}
	perDevice := func(n int) int { return (n + len(workers) - 1) / len(workers) }
	if writes := perDevice(again.writer); writes > helloWritesPerDevice {
		t.Errorf("reconnect writes %d per device, want at most %d", writes, helloWritesPerDevice)
	}
	if reads := perDevice(again.read); reads > helloReadsPerDevice {
		t.Errorf("reconnect reads %d per device, want at most %d", reads, helloReadsPerDevice)
	}
}

// What one device's reconnect, with three workspaces, may cost the store
// at most (TestReconnectAfterRestartWritesOnlyWhatChanged). Measured on
// 2026-12-16 for 8 devices: before CHAT-38 the writer was taken 289 times
// (36 per device: 168 reads on the writer and 88 writes of what the
// store already held), after it 33 (a registration's transaction each,
// the presence record and one prune); reads 706 before, 882 after, the
// writer's reads moved to the read pool.
const (
	helloWritesPerDevice = 5
	helloReadsPerDevice  = 130
)

// A heartbeat's sample is saved when its admission changes or the saved one
// is older than runtimeStateRefresh; one that differs only in when it was
// taken and in its resource readings is not, also on the first heartbeat
// after a restart (CHAT-38: every heartbeat wrote).
func TestHeartbeatSavesTheRuntimeStateOnlyWhenItChanged(t *testing.T) {
	t.Parallel()
	db := newTestStore(t)
	if err := db.RegisterDaemon(context.Background(), store.DaemonRegistration{Device: store.DeviceProjection{ID: "dev_beat", Label: "beat", Status: "connected"}}); err != nil {
		t.Fatal(err)
	}
	// The store's own deferred migrations may take the writer meanwhile:
	// only the saves count.
	writes := func(keep func()) uint64 {
		t.Helper()
		stop := db.TracePoolUses()
		keep()
		return uint64(helloLoad{sites: stop()}.site("writer", "SaveDeviceRuntimeState"))
	}
	at := time.Date(2026, 12, 16, 10, 0, 0, 0, time.UTC)
	sample := func(offset time.Duration, running int, memory int64) store.DeviceRuntimeState {
		return store.DeviceRuntimeState{
			CapturedAt: at.Add(offset).Format(time.RFC3339Nano), Mode: "adaptive", Limit: 4, Running: running,
			Signals: store.DeviceResourceSignals{CPUCount: 8, MemoryAvailableBytes: memory},
		}
	}
	hub := NewDaemonHub(db, daemonNotifiers{}, "")
	for _, step := range []struct {
		name   string
		sample store.DeviceRuntimeState
		writes uint64
	}{
		{"first sample", sample(0, 1, 100), 1},
		{"same admission, new readings", sample(25*time.Second, 1, 90), 0},
		{"another turn running", sample(50*time.Second, 2, 90), 1},
		{"same again", sample(75*time.Second, 2, 80), 0},
		{"saved one too old", sample(50*time.Second+runtimeStateRefresh, 2, 80), 1},
	} {
		if n := writes(func() { hub.keepRuntimeState(context.Background(), "dev_beat", step.sample) }); n != step.writes {
			t.Fatalf("%s: %d writes, want %d", step.name, n, step.writes)
		}
	}
	// A registration, which carries no sample, keeps the stored one.
	if err := db.RegisterDaemon(context.Background(), store.DaemonRegistration{Device: store.DeviceProjection{ID: "dev_beat", Label: "beat", Status: "connected"}}); err != nil {
		t.Fatal(err)
	}
	// A restarted server compares with the stored sample.
	restarted := NewDaemonHub(db, daemonNotifiers{}, "")
	if n := writes(func() {
		restarted.keepRuntimeState(context.Background(), "dev_beat", sample(70*time.Second+runtimeStateRefresh, 2, 70))
	}); n != 0 {
		t.Fatalf("first heartbeat after a restart wrote %d times an unchanged sample", n)
	}
	stored, ok, err := db.DeviceRuntimeState(context.Background(), "dev_beat")
	if err != nil || !ok || stored.Running != 2 || stored.CapturedAt != sample(50*time.Second+runtimeStateRefresh, 2, 80).CapturedAt {
		t.Fatalf("stored sample %+v %v %v", stored, ok, err)
	}
}

// Devices that connect together start their follow-up work a step apart;
// one that connects alone starts at once.
func TestConnectSpreadGivesABurstTurns(t *testing.T) {
	t.Parallel()
	spread := connectSpread{step: 2 * time.Second}
	now := time.Date(2026, 12, 16, 10, 0, 0, 0, time.UTC)
	for i, device := range []string{"a", "b", "c"} {
		if turn := spread.begin(device, now.Add(time.Duration(i)*100*time.Millisecond)); !turn.Equal(now.Add(time.Duration(i) * 2 * time.Second)) {
			t.Fatalf("device %s turn %s, want %s", device, turn, now.Add(time.Duration(i)*2*time.Second))
		}
	}
	if turn := spread.turn("b"); !turn.Equal(now.Add(2 * time.Second)) {
		t.Fatalf("b's turn %s", turn)
	}
	later := now.Add(time.Minute)
	if turn := spread.begin("d", later); !turn.Equal(later) {
		t.Fatalf("a lone device waits until %s", turn)
	}
	if turn := spread.turn("a"); !turn.IsZero() {
		t.Fatalf("a past turn is kept: %s", turn)
	}
}
