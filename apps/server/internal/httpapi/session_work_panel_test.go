package httpapi

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"testing"

	"github.com/foundry-dev/foundry/apps/server/internal/sessionwork"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// The chat's work panel asks for view=panel: only the items it draws, and an
// unchanged list answers 304. The default read keeps the whole thread.
func TestSessionWorkPanelViewListsOnlyWhatThePanelDraws(t *testing.T) {
	t.Parallel()
	backing := newEmptyTestStore(t)
	ctx := context.Background()
	registerQueueDevice(t, backing, "claude")
	root, err := backing.CreateAgentSession(ctx, store.CreateAgentSessionInput{WorkspaceID: "ws_queue", AgentID: "agent_queue", Provider: "claude", Prompt: "root", Title: "root"})
	if err != nil {
		t.Fatal(err)
	}
	child, err := backing.CreateAgentSession(ctx, store.CreateAgentSessionInput{WorkspaceID: "ws_queue", AgentID: "agent_queue", Provider: "claude", Prompt: "child", Title: "child", ParentSessionID: root.ID})
	if err != nil {
		t.Fatal(err)
	}
	server := NewServer(backing)
	timer, err := server.createWork(ctx, root, createWorkInput{Title: "inspection", IdempotencyKey: "panel-timer", Kind: "schedule", Spec: store.WorkSpec{Schedule: "0 9 * * *", Prompt: "inspect"}})
	if err != nil {
		t.Fatal(err)
	}
	service := sessionwork.Base(root, "process", "foundry", "panel-service", "background service")
	service.Observation.Status = "running"
	service.Observation.ProcessRole = "background"
	if _, err = backing.SaveSessionWork(ctx, service); err != nil {
		t.Fatal(err)
	}
	command := sessionwork.Base(root, "process", "claude", "panel-command", "npm test")
	command.Observation.Status = "completed"
	command.Observation.ProcessRole = "background"
	if _, err = backing.SaveSessionWork(ctx, command); err != nil {
		t.Fatal(err)
	}
	live := serveForTest(t, server)
	get := func(path, etag string) (int, string, []byte) {
		t.Helper()
		request, err := http.NewRequest(http.MethodGet, live.URL+path, nil)
		if err != nil {
			t.Fatal(err)
		}
		if etag != "" {
			request.Header.Set("If-None-Match", etag)
		}
		response, err := http.DefaultClient.Do(request)
		if err != nil {
			t.Fatal(err)
		}
		defer response.Body.Close()
		raw, _ := io.ReadAll(response.Body)
		return response.StatusCode, response.Header.Get("ETag"), raw
	}
	sourceIDs := func(raw []byte) []string {
		t.Helper()
		var list store.SessionWorkList
		if err := json.Unmarshal(raw, &list); err != nil {
			t.Fatalf("%v: %s", err, raw)
		}
		ids := []string{}
		for _, item := range list.Items {
			ids = append(ids, item.Kind+"/"+item.SourceID)
		}
		return ids
	}
	path := "/api/agent-sessions/" + root.ID + "/work"

	status, _, full := get(path, "")
	if status != 200 || len(sourceIDs(full)) != 4 {
		t.Fatalf("default read: %d %v", status, sourceIDs(full))
	}
	status, etag, panel := get(path+"?view=panel", "")
	if status != 200 || etag == "" {
		t.Fatalf("panel read: %d etag %q %s", status, etag, panel)
	}
	want := map[string]bool{"schedule/" + timer.SourceID: true, "agent/" + child.ID: true}
	got := sourceIDs(panel)
	if len(got) != len(want) {
		t.Fatalf("panel items %v, want %v", got, want)
	}
	for _, id := range got {
		if !want[id] {
			t.Fatalf("panel item %s is not drawn by the panel: %v", id, got)
		}
	}
	if status, _, body := get(path+"?view=panel", etag); status != http.StatusNotModified || len(body) != 0 {
		t.Fatalf("repeat read: %d %s", status, body)
	}
	if status, _, _ := get(path+"?view=everything", ""); status != http.StatusBadRequest {
		t.Fatalf("unknown view answered %d", status)
	}
}
