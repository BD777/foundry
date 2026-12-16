package httpapi

import (
	"context"
	"encoding/json"
	"reflect"
	"slices"
	"testing"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/browserevent"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// accountDataForTest keeps the account_data_changed messages, as
// "workspaceId:resource,resource".
func accountDataForTest(t *testing.T, events []streamedForTest) []string {
	t.Helper()
	found := []string{}
	for _, event := range events {
		if event.kind != browserevent.AccountDataChanged {
			continue
		}
		var payload browserevent.AccountDataChangedPayload
		if err := json.Unmarshal(event.payload, &payload); err != nil {
			t.Fatal(err)
		}
		names := ""
		for i, name := range payload.Resources {
			if i > 0 {
				names += ","
			}
			names += string(name)
		}
		found = append(found, payload.WorkspaceID+":"+names)
	}
	return found
}

// sessionWorkForTest keeps the session_work_changed messages, as
// "workspaceId/sessionId".
func sessionWorkForTest(t *testing.T, events []streamedForTest) []string {
	t.Helper()
	found := []string{}
	for _, event := range events {
		if event.kind != browserevent.SessionWorkChanged {
			continue
		}
		var payload browserevent.SessionWorkChangedPayload
		if err := json.Unmarshal(event.payload, &payload); err != nil {
			t.Fatal(err)
		}
		found = append(found, payload.WorkspaceID+"/"+payload.SessionID)
	}
	return found
}

func personReachForTest(userID string, workspaces ...string) streamReach {
	roles := map[string]string{}
	for _, workspace := range workspaces {
		roles[workspace] = store.WorkspaceRoleViewer
	}
	return streamReach{scope: &accessScope{userID: userID, roles: roles}}
}

// A person's own data reaches that person's streams only: not another
// person's in the same workspace, not an agent acting for them. It keeps
// cached snapshots, as foundry-data does not serve it.
func TestAccountDataChangesReachOnlyThePerson(t *testing.T) {
	interval := liveChangeInterval
	liveChangeInterval = 0
	defer func() { liveChangeInterval = interval }()
	stream := newBrowserStream()
	changes := newAccountChanges(stream)
	alice := subscribeReachForTest(stream, personReachForTest("usr_alice", "ws_a"))
	bob := subscribeReachForTest(stream, personReachForTest("usr_bob", "ws_a"))
	agentReach := personReachForTest("usr_alice", "ws_a")
	agentReach.workspace, agentReach.agent = "ws_a", true
	agent := subscribeReachForTest(stream, agentReach)
	revision := stream.Revision()

	changes.changed("usr_alice", "ws_a", store.AccountDataPendingItems)
	changes.changed("usr_alice", "", store.AccountDataAssistantUnread)
	if got := accountDataForTest(t, drainForTest(t, alice)); !reflect.DeepEqual(got, []string{"ws_a:pendingItems", ":assistantUnread"}) {
		t.Fatalf("alice got %v", got)
	}
	if got := drainForTest(t, bob); len(got) != 0 {
		t.Fatalf("bob got %v", got)
	}
	if got := drainForTest(t, agent); len(got) != 0 {
		t.Fatalf("alice's agent got %v", got)
	}
	if stream.Revision() != revision {
		t.Fatal("a change of a person's own data put snapshots out of date")
	}
}

// A burst of one person's changes in one workspace goes out at once and
// once more at the end of the interval with every resource it named;
// workspaces and sessions are throttled separately.
func TestLiveChangesAreThrottledWithATrailingEdge(t *testing.T) {
	interval := liveChangeInterval
	liveChangeInterval = 150 * time.Millisecond
	defer func() { liveChangeInterval = interval }()
	stream := newBrowserStream()
	accounts, work := newAccountChanges(stream), newSessionWorkChanges(stream)
	alice := subscribeReachForTest(stream, personReachForTest("usr_alice", "ws_a"))

	accounts.changed("usr_alice", "ws_a", store.AccountDataPendingItems)
	for range 10 {
		accounts.changed("usr_alice", "ws_a", store.AccountDataPendingItems)
		accounts.changed("usr_alice", "ws_a", store.AccountDataChatReadState)
	}
	accounts.changed("usr_alice", "ws_b", store.AccountDataChatReadState)
	for range 10 {
		work.changed("ws_a", "sess_1")
	}
	work.changed("ws_a", "sess_2")
	first := drainForTest(t, alice)
	if got := accountDataForTest(t, first); !reflect.DeepEqual(got, []string{"ws_a:pendingItems", "ws_b:chatReadState"}) {
		t.Fatalf("first of the burst = %v", got)
	}
	if got := sessionWorkForTest(t, first); !reflect.DeepEqual(got, []string{"ws_a/sess_1", "ws_a/sess_2"}) {
		t.Fatalf("first work of the burst = %v", got)
	}
	time.Sleep(300 * time.Millisecond)
	trailing := drainForTest(t, alice)
	if got := accountDataForTest(t, trailing); !reflect.DeepEqual(got, []string{"ws_a:chatReadState,pendingItems"}) {
		t.Fatalf("end of the burst = %v, want one with both resources", got)
	}
	if got := sessionWorkForTest(t, trailing); !reflect.DeepEqual(got, []string{"ws_a/sess_1"}) {
		t.Fatalf("end of the work burst = %v", got)
	}
}

// A session's work reaches its workspace's viewers only.
func TestSessionWorkChangesFollowWorkspaceAccess(t *testing.T) {
	interval := liveChangeInterval
	liveChangeInterval = 0
	defer func() { liveChangeInterval = interval }()
	stream := newBrowserStream()
	work := newSessionWorkChanges(stream)
	member := subscribeReachForTest(stream, personReachForTest("usr_alice", "ws_a"))
	outsider := subscribeReachForTest(stream, personReachForTest("usr_bob", "ws_b"))
	work.changed("ws_a", "sess_1")
	if got := sessionWorkForTest(t, drainForTest(t, member)); !reflect.DeepEqual(got, []string{"ws_a/sess_1"}) {
		t.Fatalf("member got %v", got)
	}
	if got := drainForTest(t, outsider); len(got) != 0 {
		t.Fatalf("outsider got %v", got)
	}
}

// The server announces what its store tells: a pending item to its person,
// session work to its workspace.
func TestServerAnnouncesStoreLiveChanges(t *testing.T) {
	interval := liveChangeInterval
	liveChangeInterval = 0
	defer func() { liveChangeInterval = interval }()
	db := newTestStore(t)
	ctx := context.Background()
	registerEventsWorkspaceForTest(t, db, "ws_live")
	server := NewServer(db)
	person := subscribeReachForTest(server.stream, personReachForTest("usr_live", "ws_live"))

	if _, _, err := db.RecordPendingItem(ctx, store.PendingItem{UserID: "usr_live", WorkspaceID: "ws_live", SessionID: "sess_live",
		Source: store.PendingSourceQuestion, Key: "question:live", Title: "Which branch?", Excerpt: "Which branch?"}); err != nil {
		t.Fatal(err)
	}
	if got := accountDataForTest(t, drainForTest(t, person)); !reflect.DeepEqual(got, []string{"ws_live:pendingItems"}) {
		t.Fatalf("pending item: %v", got)
	}

	session, err := db.CreateAgentSession(ctx, store.CreateAgentSessionInput{WorkspaceID: "ws_live", AgentID: "agent_ws_live", Provider: "codex", Prompt: "work", Source: "chat"})
	if err != nil {
		t.Fatal(err)
	}
	drainForTest(t, person)
	if _, err := db.SaveSessionWork(ctx, store.SessionWork{ID: "work_live", SessionID: session.ID, ThreadID: session.ID, WorkspaceID: "ws_live", DeviceID: "dev_ws_live",
		Kind: "service", Source: "process", SourceID: "srv", Management: "managed", DesiredState: "enabled", AllowedActions: []string{"stop"},
		Observation: store.WorkObservation{Status: "running", At: time.Now().UTC().Format(time.RFC3339Nano)}}); err != nil {
		t.Fatal(err)
	}
	if got := sessionWorkForTest(t, drainForTest(t, person)); !reflect.DeepEqual(got, []string{"ws_live/" + session.ID}) {
		t.Fatalf("session work: %v", got)
	}
}

// A device on no workspace is seen only by its owner, so its devices data
// is announced to the owner's streams; one without a known owner to every
// stream, as before. A native archive's results are announced to the
// device's workspaces, not to every stream.
func TestDeviceDataChangesNameWhoSeesThem(t *testing.T) {
	interval := foundryDataChangeInterval
	foundryDataChangeInterval = 0
	defer func() { foundryDataChangeInterval = interval }()
	db := newTestStore(t)
	ctx := context.Background()
	registerEventsWorkspaceForTest(t, db, "ws_device")
	registerEventsWorkspaceForTest(t, db, "ws_elsewhere")
	server := NewServer(db)
	pairTestDevice(t, server, "dev_alone", "alone-machine")
	owner, err := db.DeviceOwner(ctx, "dev_alone")
	if err != nil || owner == "" {
		t.Fatalf("owner = %q, %v", owner, err)
	}
	ownerStream := subscribeReachForTest(server.stream, personReachForTest(owner))
	member := subscribeReachForTest(server.stream, personReachForTest("usr_member", "ws_device"))
	outsider := subscribeReachForTest(server.stream, personReachForTest("usr_outsider", "ws_elsewhere"))
	time.Sleep(50 * time.Millisecond)
	drainForTest(t, ownerStream)
	drainForTest(t, member)
	drainForTest(t, outsider)

	server.hub.workspacelessDeviceChanged("dev_alone")
	if got := dataChangesForTest(t, drainForTest(t, ownerStream)); !reflect.DeepEqual(got, []string{""}) {
		t.Fatalf("owner got %v", got)
	}
	if got := dataChangesForTest(t, drainForTest(t, member)); len(got) != 0 {
		t.Fatalf("another person got %v", got)
	}
	drainForTest(t, outsider)

	server.hub.workspacelessDeviceChanged("dev_unknown")
	for name, viewer := range map[string][]streamedForTest{"member": drainForTest(t, member), "outsider": drainForTest(t, outsider)} {
		if got := dataChangesForTest(t, viewer); !reflect.DeepEqual(got, []string{""}) {
			t.Fatalf("%s got %v for a device of no known owner", name, got)
		}
	}
	drainForTest(t, ownerStream)

	server.hub.nativeArchivesChanged("dev_ws_device", nil)
	memberEvents := drainForTest(t, member)
	if got := dataChangesForTest(t, memberEvents); !reflect.DeepEqual(got, []string{"ws_device"}) {
		t.Fatalf("member got %v", got)
	}
	var payload browserevent.FoundryDataChangedPayload
	for _, event := range memberEvents {
		if event.kind == browserevent.FoundryDataChanged {
			_ = json.Unmarshal(event.payload, &payload)
		}
	}
	if !slices.Equal(payload.Resources, []string{fieldAgentSessions, fieldChats}) {
		t.Fatalf("native archive announced %v", payload.Resources)
	}
	if got := dataChangesForTest(t, drainForTest(t, outsider)); len(got) != 0 {
		t.Fatalf("outsider got %v", got)
	}
}

// Items the person looked at go out as assistantItemSeen naming them, a
// burst of looks as one with every item, never as a change of the list
// (DEV-422).
func TestItemSeenChangesNameTheirItems(t *testing.T) {
	interval := liveChangeInterval
	liveChangeInterval = 150 * time.Millisecond
	defer func() { liveChangeInterval = interval }()
	stream := newBrowserStream()
	accounts := newAccountChanges(stream)
	alice := subscribeReachForTest(stream, personReachForTest("usr_alice", "ws_a"))
	payloads := func(events []streamedForTest) []browserevent.AccountDataChangedPayload {
		t.Helper()
		var out []browserevent.AccountDataChangedPayload
		for _, event := range events {
			if event.kind != browserevent.AccountDataChanged {
				continue
			}
			var payload browserevent.AccountDataChangedPayload
			if err := json.Unmarshal(event.payload, &payload); err != nil {
				t.Fatal(err)
			}
			out = append(out, payload)
		}
		return out
	}
	accounts.seen("usr_alice", "pai_b")
	accounts.seen("usr_alice", "pai_c")
	accounts.seen("usr_alice", "pai_a", "pai_c")
	first := payloads(drainForTest(t, alice))
	if !reflect.DeepEqual(first, []browserevent.AccountDataChangedPayload{{Resources: []store.AccountData{store.AccountDataAssistantItemSeen}, ItemIDs: []string{"pai_b"}}}) {
		t.Fatalf("first look = %+v", first)
	}
	time.Sleep(300 * time.Millisecond)
	trailing := payloads(drainForTest(t, alice))
	if !reflect.DeepEqual(trailing, []browserevent.AccountDataChangedPayload{{Resources: []store.AccountData{store.AccountDataAssistantItemSeen}, ItemIDs: []string{"pai_a", "pai_c"}}}) {
		t.Fatalf("end of the looks = %+v", trailing)
	}
}

// Changes of item data name their items while every change of a burst did:
// an answer leaves items in place, an edit may move one, and a change that
// named none makes the whole announcement name none.
func TestItemDataChangesNameTheirItems(t *testing.T) {
	interval := liveChangeInterval
	liveChangeInterval = 150 * time.Millisecond
	defer func() { liveChangeInterval = interval }()
	stream := newBrowserStream()
	accounts := newAccountChanges(stream)
	alice := subscribeReachForTest(stream, personReachForTest("usr_alice", "ws_a"))
	payloads := func() []browserevent.AccountDataChangedPayload {
		t.Helper()
		var out []browserevent.AccountDataChangedPayload
		for _, event := range drainForTest(t, alice) {
			if event.kind != browserevent.AccountDataChanged {
				continue
			}
			var payload browserevent.AccountDataChangedPayload
			if err := json.Unmarshal(event.payload, &payload); err != nil {
				t.Fatal(err)
			}
			out = append(out, payload)
		}
		return out
	}
	items := []store.AccountData{store.AccountDataAssistantItems}
	accounts.itemData("usr_alice", store.AccountDataAssistantItems, true, "pai_b")
	if got := payloads(); !reflect.DeepEqual(got, []browserevent.AccountDataChangedPayload{{Resources: items, ChangedItemIDs: []string{"pai_b"}, ItemsInPlace: true}}) {
		t.Fatalf("answer = %+v", got)
	}
	time.Sleep(300 * time.Millisecond)
	accounts.itemData("usr_alice", store.AccountDataAssistantItems, true, "pai_c")
	accounts.itemData("usr_alice", store.AccountDataAssistantItems, false, "pai_a")
	accounts.itemData("usr_alice", store.AccountDataAssistantOperations, true, "pai_a")
	payloads()
	time.Sleep(300 * time.Millisecond)
	if got := payloads(); !reflect.DeepEqual(got, []browserevent.AccountDataChangedPayload{{
		Resources:      []store.AccountData{store.AccountDataAssistantItems, store.AccountDataAssistantOperations},
		ChangedItemIDs: []string{"pai_a"},
	}}) {
		t.Fatalf("edit and operation = %+v", got)
	}
	time.Sleep(300 * time.Millisecond)
	accounts.itemData("usr_alice", store.AccountDataAssistantItems, true, "pai_d")
	accounts.itemData("usr_alice", store.AccountDataAssistantItems, true, "pai_e")
	accounts.changed("usr_alice", "", store.AccountDataAssistantItems)
	payloads()
	time.Sleep(300 * time.Millisecond)
	if got := payloads(); !reflect.DeepEqual(got, []browserevent.AccountDataChangedPayload{{Resources: items}}) {
		t.Fatalf("a change naming no item = %+v", got)
	}
}
