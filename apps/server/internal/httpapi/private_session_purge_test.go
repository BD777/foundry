package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/sqlitestore"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
	"github.com/gorilla/websocket"
)

// purgeDevice is dev_lineage connected to a test server: the session_purge
// requests it is sent arrive on requests.
type purgeDevice struct {
	server   *Server
	db       *sqlitestore.Store
	conn     *websocket.Conn
	requests chan purgeRequest
}

type purgeRequest struct {
	id      string
	payload wsSessionPurgePayload
	at      time.Time
}

func connectPurgeDevice(t *testing.T, capabilities []string, tune func(*Server)) purgeDevice {
	t.Helper()
	db, _ := lineageFixture(t)
	server := NewServer(db)
	if tune != nil {
		tune(server)
	}
	shutDownAtCleanup(t, server)
	live := httptest.NewServer(server.Routes())
	t.Cleanup(live.Close)
	conn := dialDaemonForTest(t, live)
	t.Cleanup(func() { conn.Close() })
	writeWSForTest(t, conn, "hello", lineageHello(capabilities))
	readWSTypeForTest(t, conn, "registered")
	device := purgeDevice{server: server, db: db, conn: conn, requests: make(chan purgeRequest, 64)}
	go func() {
		defer close(device.requests)
		for {
			var next struct {
				ID      string          `json:"id"`
				Type    string          `json:"type"`
				Payload json.RawMessage `json:"payload"`
			}
			if err := conn.ReadJSON(&next); err != nil {
				return
			}
			if next.Type != wsSessionPurgeType {
				continue
			}
			request := purgeRequest{id: next.ID, at: time.Now()}
			if json.Unmarshal(next.Payload, &request.payload) == nil {
				device.requests <- request
			}
		}
	}()
	return device
}

// next is the next session_purge the device is sent.
func (d purgeDevice) next(t *testing.T, within time.Duration) purgeRequest {
	t.Helper()
	select {
	case request, ok := <-d.requests:
		if !ok {
			t.Fatal("the device connection ended")
		}
		return request
	case <-time.After(within):
		t.Fatalf("no session_purge within %s", within)
	}
	return purgeRequest{}
}

func (d purgeDevice) answer(t *testing.T, request purgeRequest, purged bool) {
	t.Helper()
	writeWSIDForTest(t, d.conn, request.id, wsSessionPurgeResultType, map[string]any{"sessionId": request.payload.SessionID, "purged": purged})
}

// quiet fails when the device is sent a session_purge within wait.
func (d purgeDevice) quiet(t *testing.T, wait time.Duration) {
	t.Helper()
	select {
	case request, ok := <-d.requests:
		if ok {
			t.Fatalf("an unexpected session_purge: %+v", request.payload)
		}
	case <-time.After(wait):
	}
}

// purgedPrivateSession is a private session of ws_lineage, deleted with its
// device's removal queued.
func purgedPrivateSession(t *testing.T, db *sqlitestore.Store, attachments []store.ChatAttachment) store.AgentSession {
	t.Helper()
	ctx := context.Background()
	session, err := db.CreateAgentSession(ctx, store.CreateAgentSessionInput{
		WorkspaceID: "ws_lineage", AgentID: "agent_lineage", Provider: "claude", Prompt: "private", Source: "chat", Private: true,
		Attachments: attachments,
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.CompleteAgentSession(ctx, session.ID, "answer", ""); err != nil {
		t.Fatal(err)
	}
	if _, err := db.PurgeAgentSession(ctx, session.ID, store.PurgeAgentSessionOptions{QueueDevicePurge: true}); err != nil {
		t.Fatal(err)
	}
	return session
}

// A device that has not removed a purged session yet is asked again, ever
// later up to a cap, for as long as it owes it (well past the three retries
// the first version gave up after), with the shared attachments the session
// leaves behind; a device that declares only session_purge is asked too.
func TestSessionPurgeIsAskedAgainWithBackoffUntilPurged(t *testing.T) {
	t.Parallel()
	const first, longest = 20 * time.Millisecond, 80 * time.Millisecond
	device := connectPurgeDevice(t, []string{store.DaemonCapabilitySessionPurge}, func(server *Server) {
		server.hub.purgeRetryFirst, server.hub.purgeRetryMax = first, longest
	})
	ctx := context.Background()
	workspace, err := device.db.GetWorkspace(ctx, "ws_lineage")
	if err != nil {
		t.Fatal(err)
	}
	root := workspace.LocalPath + "/.foundry/attachments"
	session := purgedPrivateSession(t, device.db, []store.ChatAttachment{
		{ID: "a1", Name: "a.png", Path: root + "/a.png"},
		{ID: "a2", Name: "passwd", Path: "/etc/passwd"},
	})
	device.server.hub.work.Go(func() { device.server.hub.reconcileSessionPurges("dev_lineage") })

	const refusals = 6
	var times []time.Time
	// The hello's own reconcile runs in the background and may find the
	// purge too: a second first request right after the first is that one.
	duplicateFirst := true
	for attempt := 0; attempt <= refusals; attempt++ {
		request := device.next(t, 10*time.Second)
		if attempt == 1 && duplicateFirst && request.at.Sub(times[0]) < first {
			duplicateFirst = false
			device.answer(t, request, false)
			attempt--
			continue
		}
		if request.payload.SessionID != session.ID || request.payload.WorkspaceID != "ws_lineage" ||
			!slices.Equal(request.payload.Attachments, []string{"a.png"}) {
			t.Fatalf("session_purge %d = %+v", attempt, request.payload)
		}
		times = append(times, request.at)
		if attempt < refusals {
			device.answer(t, request, false)
			// Still owed after every refusal.
			if pending, err := device.db.SessionPurgePending(ctx, session.ID); err != nil || !pending {
				t.Fatalf("a refused purge is no longer owed: %t %v", pending, err)
			}
			continue
		}
		device.answer(t, request, true)
	}
	for index := 1; index < len(times); index++ {
		wait := min(first<<(index-1), longest)
		if gap := times[index].Sub(times[index-1]); gap < wait {
			t.Fatalf("retry %d came after %s, before its backoff of %s", index, gap, wait)
		}
	}
	deadline := time.Now().Add(5 * time.Second)
	for {
		pending, err := device.db.SessionPurgePending(ctx, session.ID)
		if err != nil {
			t.Fatal(err)
		}
		if !pending {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("a purge the device finished is still owed")
		}
		time.Sleep(10 * time.Millisecond)
	}
	// Nothing owed: the device is not asked again.
	device.quiet(t, 4*longest)
}

// The device is asked even when the person who pressed Done is gone before
// it answers, and once: the request used to end with theirs, so the device
// kept the files until the first retry 30 s later (CHAT-44).
func TestDoneAsksTheDeviceAfterItsPersonLeft(t *testing.T) {
	t.Parallel()
	const retry = 100 * time.Millisecond
	device := connectPurgeDevice(t, []string{store.DaemonCapabilityPrivateSessions, store.DaemonCapabilitySessionPurge}, func(server *Server) {
		server.hub.purgeRetryFirst, server.hub.purgeRetryMax = retry, retry
	})
	ctx := context.Background()
	// The hello's own pass over what the device owes ends first.
	device.server.hub.reconcileSessionPurges("dev_lineage")
	session := purgedPrivateSession(t, device.db, nil)
	gone, leave := context.WithCancel(ctx)
	leave()
	if device.server.deliverPurgeNow(gone, store.PurgedAgentSession{SessionID: session.ID, WorkspaceID: "ws_lineage", DeviceID: "dev_lineage"}) {
		t.Fatal("the device's answer was reported before it came")
	}
	request := device.next(t, 10*time.Second)
	if request.payload.SessionID != session.ID {
		t.Fatalf("session_purge = %+v", request.payload)
	}
	// Slow to answer: it is still asked only once.
	device.quiet(t, 3*retry)
	device.answer(t, request, true)
	deadline := time.Now().Add(5 * time.Second)
	for {
		pending, err := device.db.SessionPurgePending(ctx, session.ID)
		if err != nil {
			t.Fatal(err)
		}
		if !pending {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("a purge the device finished is still owed")
		}
		time.Sleep(10 * time.Millisecond)
	}
	device.quiet(t, 3*retry)
}

// A connected device that could not answer session_purge is asked once it
// registers again with the capability.
func TestSessionPurgeFollowsAGainedCapability(t *testing.T) {
	t.Parallel()
	device := connectPurgeDevice(t, []string{store.DaemonCapabilityVerificationSessions}, nil)
	ctx := context.Background()
	session := purgedPrivateSession(t, device.db, nil)
	device.server.hub.reconcileSessionPurges("dev_lineage")
	device.quiet(t, 150*time.Millisecond)

	writeWSIDForTest(t, device.conn, "ready_again", wsWorkspaceReadyType, map[string]any{
		"registration": lineageHello([]string{store.DaemonCapabilityVerificationSessions, store.DaemonCapabilitySessionPurge}),
	})
	request := device.next(t, 10*time.Second)
	if request.payload.SessionID != session.ID {
		t.Fatalf("session_purge = %+v", request.payload)
	}
	device.answer(t, request, true)
	deadline := time.Now().Add(5 * time.Second)
	for {
		if pending, err := device.db.SessionPurgePending(ctx, session.ID); err != nil || !pending {
			if err != nil {
				t.Fatal(err)
			}
			return
		}
		if time.Now().After(deadline) {
			t.Fatal("a purge the device finished is still owed")
		}
		time.Sleep(10 * time.Millisecond)
	}
}

// While a private chat is being deleted nothing new starts in it: its queue
// sends nothing, a message is refused and its device is sent no run.
func TestAPrivateChatBeingDeletedStartsNothing(t *testing.T) {
	t.Parallel()
	device := connectPurgeDevice(t, []string{store.DaemonCapabilityPrivateSessions, store.DaemonCapabilitySessionPurge}, nil)
	server, db, ctx := device.server, device.db, context.Background()
	session, err := db.CreateAgentSession(ctx, store.CreateAgentSessionInput{
		WorkspaceID: "ws_lineage", AgentID: "agent_lineage", Provider: "claude", Prompt: "private", Source: "chat", Private: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	if session, err = db.CompleteAgentSession(ctx, session.ID, "answer", ""); err != nil {
		t.Fatal(err)
	}
	server.privateSessions.Add(session.ID, "")
	if _, err := db.EnqueueChatMessage(ctx, "ws_lineage", session.ID, "", store.EnqueueChatMessageInput{Text: "next"}); err != nil {
		t.Fatal(err)
	}
	if !server.privateSessions.BeginPurge(session.ID) || server.privateSessions.BeginPurge(session.ID) {
		t.Fatal("a private chat's deletion did not begin exactly once")
	}

	server.dispatchChatQueue(ctx, "ws_lineage", session.ID)
	queue, err := db.ChatQueue(ctx, "ws_lineage", session.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(queue.Items) != 1 || queue.Items[0].State != store.ChatQueueStateQueued {
		t.Fatalf("the queue of a chat being deleted moved: %+v", queue.Items)
	}
	if _, err := server.sessionService.Send(ctx, session.ID, store.SendAgentSessionInput{Prompt: "more"}, nil); !errors.Is(err, errSessionPurging) || errorStatus(err) != http.StatusConflict {
		t.Fatalf("a message to a chat being deleted = %v", err)
	}
	if _, err := server.hub.connectionFor("dev_lineage").sessionLaunchSpec(ctx, session); !errors.Is(err, errSessionPurging) {
		t.Fatalf("a run of a chat being deleted = %v", err)
	}
	server.privateSessions.EndPurge(session.ID)
	if err := (sessionPolicy{server}).PurgingSession(session.ID); err != nil {
		t.Fatalf("a chat whose deletion failed still takes no message: %v", err)
	}
}

// Done freezes the chat, deletes its queued messages with it and queues the
// device's removal of every shared file the chat was handed; only its
// person learns the removal is still owed, and a viewer may ask.
func TestPrivateChatDoneTakesItsQueueAndFilesAlong(t *testing.T) {
	t.Parallel()
	f := newAssistantFixture(t)
	ctx := context.Background()
	root := "/tmp/ws_bob/.foundry/attachments"
	session, err := f.server.store.CreateAgentSession(ctx, store.CreateAgentSessionInput{
		CreatedByUserID: f.bobID, WorkspaceID: "ws_bob", AgentID: "agent_ws_bob", Provider: "claude",
		Prompt: "look", Source: store.SessionSourceChat, Private: true, WorkspaceAccess: store.SessionWorkspaceAccessRead,
		Attachments: []store.ChatAttachment{
			{ID: "a1", Name: "input.png", Path: root + "/input.png"},
			{ID: "a2", Name: "notes.md", Path: "/home/bob/notes.md"},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	f.server.privateSessions.Add(session.ID, f.bobID)
	if _, err := f.server.store.EnqueueChatMessage(ctx, "ws_bob", session.ID, f.bobID, store.EnqueueChatMessageInput{
		Text: "later", Attachments: []store.ChatAttachment{{ID: "a3", Name: "later.pdf", Path: root + "/queued/later.pdf"}},
	}); err != nil {
		t.Fatal(err)
	}

	f.server.privateSessions.BeginPurge(session.ID)
	enqueue := doAuthCall(t, f.handler, f.as(f.bob, http.MethodPost, "/api/chats/"+session.ID+"/queue", `{"text":"one more"}`))
	expectStatus(t, enqueue, http.StatusConflict, "queue a message in a chat being deleted")
	expectStatus(t, doAuthCall(t, f.handler, f.as(f.bob, http.MethodPost, "/api/chats/"+session.ID+"/done", "")), http.StatusConflict, "Done twice at once")
	f.server.privateSessions.EndPurge(session.ID)

	done := doAuthCall(t, f.handler, f.as(f.bob, http.MethodPost, "/api/chats/"+session.ID+"/done", ""))
	expectStatus(t, done, http.StatusOK, "Done")
	if queue, err := f.server.store.ChatQueue(ctx, "ws_bob", session.ID); err != nil || len(queue.Items) != 0 {
		t.Fatalf("queued messages outlived Done: %+v %v", queue.Items, err)
	}
	purges, err := f.server.store.ListSessionPurges(ctx, "dev_bob")
	if err != nil {
		t.Fatal(err)
	}
	if len(purges) != 1 || purges[0].SessionID != session.ID || purges[0].CreatedByUserID != f.bobID ||
		!slices.Equal(purges[0].Attachments, []string{"input.png", "queued/later.pdf"}) {
		t.Fatalf("purges = %+v", purges)
	}

	count := func(caller string) string {
		t.Helper()
		response := doAuthCall(t, f.handler, f.as(caller, http.MethodGet, "/api/workspaces/ws_bob/session-purges", ""))
		expectStatus(t, response, http.StatusOK, "session purges")
		return strings.TrimSpace(response.Body.String())
	}
	if got := count(f.bob); got != `{"pending":1}` {
		t.Fatalf("bob's pending purges = %s", got)
	}
	if got := count(f.alice); got != `{"pending":0}` {
		t.Fatalf("alice sees bob's pending purges: %s", got)
	}
	if err := f.server.store.SetWorkspaceMember(ctx, "ws_bob", f.aliceID, store.WorkspaceRoleViewer, f.bobID); err != nil {
		t.Fatal(err)
	}
	if got := count(f.alice); got != `{"pending":0}` {
		t.Fatalf("a viewer's pending purges = %s", got)
	}
}
