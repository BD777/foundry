package httpapi

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// A device's work poll names the scopes of its controlled threads only when
// they changed since the cursor it sends (the Worker keeps the scopes it was
// told), keeps naming every stopped thread, and reads the database a fixed
// number of times however many threads the device ever controlled (dev: one
// read per thread on every poll).
func TestDeviceWorkPollSendsScopesOnlyWhenTheyChange(t *testing.T) {
	t.Parallel()
	backing := newEmptyTestStore(t)
	ctx := context.Background()
	registerQueueDevice(t, backing, "claude")
	server := NewServer(backing)
	var deviceID string
	stopThreads := func(n int) {
		t.Helper()
		for range n {
			session, err := backing.CreateAgentSession(ctx, store.CreateAgentSessionInput{WorkspaceID: "ws_queue", AgentID: "agent_queue", Provider: "claude", Prompt: "owner", Source: "chat"})
			if err != nil {
				t.Fatal(err)
			}
			deviceID = session.DeviceID
			if _, err = backing.ControlSessionWork(ctx, session.ID, session.ID, store.WorkControlInput{Action: "stop_all", IdempotencyKey: "stop-" + session.ID}); err != nil {
				t.Fatal(err)
			}
		}
	}
	poll := func(cursor string) (store.SessionWorkList, uint64) {
		t.Helper()
		_, before := backing.PoolUseCounts()
		request := httptest.NewRequest(http.MethodGet, "/api/daemon/session-work?cursor="+url.QueryEscape(cursor), nil).WithContext(actorInContext(ctx, Actor{Kind: ActorDaemon, DeviceID: deviceID}))
		response := httptest.NewRecorder()
		server.handleDeviceWork(response, request)
		_, after := backing.PoolUseCounts()
		if response.Code != http.StatusOK {
			t.Fatalf("poll: %d %s", response.Code, response.Body.String())
		}
		var list store.SessionWorkList
		if err := json.Unmarshal(response.Body.Bytes(), &list); err != nil {
			t.Fatal(err)
		}
		return list, after - before
	}

	stopThreads(3)
	first, _ := poll("")
	if len(first.Scopes) != 3 || len(first.StoppedThreads) != 3 || !strings.Contains(first.Cursor, deviceWorkScopesMark) {
		t.Fatalf("first poll: %d scopes, %d stopped, cursor %q", len(first.Scopes), len(first.StoppedThreads), first.Cursor)
	}
	idle, fewReads := poll(first.Cursor)
	if len(idle.Scopes) != 0 || len(idle.StoppedThreads) != 3 || idle.Cursor != first.Cursor {
		t.Fatalf("idle poll: %d scopes, %d stopped, cursor %q (was %q)", len(idle.Scopes), len(idle.StoppedThreads), idle.Cursor, first.Cursor)
	}
	// A cursor of a server before the scope digest still gets the scopes.
	changesOnly, _, _ := strings.Cut(first.Cursor, deviceWorkScopesMark)
	if legacy, _ := poll(changesOnly); len(legacy.Scopes) != 3 {
		t.Fatalf("a cursor without the scope digest got %d scopes", len(legacy.Scopes))
	}

	stopThreads(12)
	grown, _ := poll(idle.Cursor)
	if len(grown.Scopes) != 15 || grown.Cursor == idle.Cursor {
		t.Fatalf("new controlled threads: %d scopes, cursor %q", len(grown.Scopes), grown.Cursor)
	}
	again, manyReads := poll(grown.Cursor)
	if len(again.Scopes) != 0 || len(again.StoppedThreads) != 15 {
		t.Fatalf("idle poll after growth: %d scopes, %d stopped", len(again.Scopes), len(again.StoppedThreads))
	}
	// Two reads of slack for anything else the server reads meanwhile.
	if manyReads > fewReads+2 {
		t.Fatalf("an idle poll read %d times with 15 controlled threads, %d with 3; want the same", manyReads, fewReads)
	}
	t.Logf("idle poll reads: %d (3 threads), %d (15 threads)", fewReads, manyReads)
}
