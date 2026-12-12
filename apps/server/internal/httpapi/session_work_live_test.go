package httpapi

import (
	"context"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/sessions"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

func instantLiveChangesForTest(t *testing.T) {
	t.Helper()
	interval := liveChangeInterval
	liveChangeInterval = 0
	t.Cleanup(func() { liveChangeInterval = interval })
}

// What a session's work list imports when read tells its viewers when it
// changes: a timer or task inventory or a subagent's start in its
// transcript, a new native session, and a child's start, new input or end
// (to its parent). Other events and changes tell nothing.
func TestWorkSourcesTellTheSessionsListingThem(t *testing.T) {
	instantLiveChangesForTest(t)
	db := newTestStore(t)
	ctx := context.Background()
	registerEventsWorkspaceForTest(t, db, "ws_src")
	server := NewServer(db)
	person := subscribeReachForTest(server.stream, personReachForTest("usr_src", "ws_src"))
	session, err := db.CreateAgentSession(ctx, store.CreateAgentSessionInput{WorkspaceID: "ws_src", AgentID: "agent_ws_src", Provider: "codex", Prompt: "work", Source: "chat"})
	if err != nil {
		t.Fatal(err)
	}
	drainForTest(t, person)
	reactions := workSourceReactions{server}
	told := func(why string, want ...string) {
		t.Helper()
		if want == nil {
			want = []string{}
		}
		if got := sessionWorkForTest(t, drainForTest(t, person)); !reflect.DeepEqual(got, want) {
			t.Fatalf("%s: told %v, want %v", why, got, want)
		}
	}

	event := func(label string, metadata *store.AgentSessionEventMetadata) store.AgentSessionEvent {
		return store.AgentSessionEvent{ID: "evt", SessionID: session.ID, Label: label, Metadata: metadata}
	}
	reactions.SessionEventRecorded(ctx, event("Timers", &store.AgentSessionEventMetadata{TimerSnapshot: &[]store.AgentScheduledTask{}}))
	told("timer inventory", "ws_src/"+session.ID)
	reactions.SessionEventRecorded(ctx, event("Tasks", &store.AgentSessionEventMetadata{BackgroundTaskSnapshot: &[]store.AgentBackgroundTask{}}))
	told("task inventory", "ws_src/"+session.ID)
	reactions.SessionEventRecorded(ctx, event(store.ProcessLabelStartingSubtask, &store.AgentSessionEventMetadata{TaskID: "task_1", TaskType: store.SubagentTaskType}))
	told("subagent start", "ws_src/"+session.ID)
	reactions.SessionEventRecorded(ctx, event(store.ProcessLabelSubtaskRunning, &store.AgentSessionEventMetadata{TaskID: "task_1", TaskType: store.SubagentTaskType}))
	reactions.SessionEventRecorded(ctx, event(store.ProcessLabelStartingSubtask, &store.AgentSessionEventMetadata{TaskID: "cmd_1"}))
	reactions.SessionEventRecorded(ctx, event("Message", nil))
	reactions.SessionEventRecorded(ctx, event("Message", &store.AgentSessionEventMetadata{}))
	told("an event of no work")

	reactions.SessionChanged(ctx, sessions.NativeSessionID, session)
	told("a new native session", "ws_src/"+session.ID)
	child := store.AgentSession{ID: "sess_child", WorkspaceID: "ws_src", ParentSessionID: session.ID}
	for _, change := range []sessions.Change{sessions.Created, sessions.Queued, sessions.Completed} {
		reactions.SessionChanged(ctx, change, child)
		told("a child's change", "ws_src/"+session.ID)
	}
	for _, change := range []sessions.Change{sessions.Started, sessions.Blocked, sessions.Resumed} {
		reactions.SessionChanged(ctx, change, child)
	}
	reactions.SessionChanged(ctx, sessions.Completed, session)
	told("a running child's other changes, a parentless session's end")
}

// A device's scheduler heartbeat tells, once it ages past the heartbeat
// with no newer one, and only then; a newer heartbeat moves the moment.
func TestWorkSchedulerTellsWhenItsHeartbeatAges(t *testing.T) {
	t.Parallel()
	var mu sync.Mutex
	var expired []string
	schedulers := newWorkSchedulers(func(deviceID string) {
		mu.Lock()
		defer mu.Unlock()
		expired = append(expired, deviceID)
	})
	took := func() []string {
		mu.Lock()
		defer mu.Unlock()
		got := expired
		expired = nil
		return got
	}
	observedAt := func(left time.Duration) string {
		return time.Now().Add(left - store.WorkSchedulerHeartbeat).UTC().Format(time.RFC3339Nano)
	}
	schedulers.observed("dev_a", observedAt(100*time.Millisecond))
	schedulers.observed("dev_a", observedAt(300*time.Millisecond))
	schedulers.observed("dev_b", observedAt(-time.Second))
	schedulers.observed("dev_c", "")
	time.Sleep(200 * time.Millisecond)
	if got := took(); len(got) != 0 {
		t.Fatalf("expired %v before the newer heartbeat aged", got)
	}
	time.Sleep(300 * time.Millisecond)
	if got := took(); !reflect.DeepEqual(got, []string{"dev_a"}) {
		t.Fatalf("expired %v, want dev_a once", got)
	}
}

// A stale scheduler is told to the sessions listing a schedule or an agent
// on its device.
func TestWorkSchedulerExpiryTellsTheSessionsShowingIt(t *testing.T) {
	instantLiveChangesForTest(t)
	db := newTestStore(t)
	ctx := context.Background()
	registerEventsWorkspaceForTest(t, db, "ws_sched")
	server := NewServer(db)
	person := subscribeReachForTest(server.stream, personReachForTest("usr_sched", "ws_sched"))
	session, err := db.CreateAgentSession(ctx, store.CreateAgentSessionInput{WorkspaceID: "ws_sched", AgentID: "agent_ws_sched", Provider: "codex", Prompt: "work", Source: "chat"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.SaveSessionWork(ctx, store.SessionWork{ID: "work_sched", SessionID: session.ID, ThreadID: session.ID, WorkspaceID: "ws_sched", DeviceID: session.DeviceID,
		Kind: "agent", Source: "foundry", SourceID: "child", Management: "observed", DesiredState: "enabled", AllowedActions: []string{},
		Observation: store.WorkObservation{Status: "running", At: time.Now().UTC().Format(time.RFC3339Nano)}}); err != nil {
		t.Fatal(err)
	}
	drainForTest(t, person)
	server.workSchedulerExpired(session.DeviceID)
	if got := sessionWorkForTest(t, drainForTest(t, person)); !reflect.DeepEqual(got, []string{"ws_sched/" + session.ID}) {
		t.Fatalf("told %v", got)
	}
}

// Turning a device's outside-files switch is announced to its owner only,
// the one whose device projection carries it.
func TestOutsideFilesSwitchIsAnnouncedToTheOwner(t *testing.T) {
	interval := foundryDataChangeInterval
	foundryDataChangeInterval = 0
	defer func() { foundryDataChangeInterval = interval }()
	db := newTestStore(t)
	ctx := context.Background()
	registerEventsWorkspaceForTest(t, db, "ws_files")
	server := NewServer(db)
	pairTestDevice(t, server, "dev_files", "files-machine")
	owner, err := db.DeviceOwner(ctx, "dev_files")
	if err != nil || owner == "" {
		t.Fatalf("owner = %q, %v", owner, err)
	}
	ownerStream := subscribeReachForTest(server.stream, personReachForTest(owner))
	member := subscribeReachForTest(server.stream, personReachForTest("usr_member", "ws_files"))
	time.Sleep(50 * time.Millisecond)
	drainForTest(t, ownerStream)
	drainForTest(t, member)

	request := httptest.NewRequest(http.MethodPut, "/api/devices/dev_files/outside-files", strings.NewReader(`{"enabled":false}`))
	request.SetPathValue("deviceId", "dev_files")
	request = request.WithContext(actorInContext(ctx, Actor{Kind: ActorAccount, Account: &store.User{ID: owner}}))
	recorder := httptest.NewRecorder()
	server.handleSetDeviceOutsideFiles(recorder, request)
	if recorder.Code != http.StatusOK {
		t.Fatalf("switch: %d %s", recorder.Code, recorder.Body.String())
	}
	if got := dataChangesForTest(t, drainForTest(t, ownerStream)); !reflect.DeepEqual(got, []string{""}) {
		t.Fatalf("owner got %v", got)
	}
	if got := dataChangesForTest(t, drainForTest(t, member)); len(got) != 0 {
		t.Fatalf("another person got %v", got)
	}
}
