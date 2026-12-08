package httpapi

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"testing"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// A link to a session names its chat as the list shows it, for whoever may
// view it; to anyone else the session does not exist.
func TestSessionLinkNamesTheChatOnlyForItsViewers(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	ctx := context.Background()
	db := f.server.store
	if err := db.RegisterDaemon(ctx, store.DaemonRegistration{
		Device:    store.DeviceProjection{ID: "dev_alice", Label: "Device", Status: "connected", LastSeenLabel: "online"},
		Workspace: store.WorkspaceProjection{ID: "ws_alice", Name: "W", LocalPath: "/tmp/w"},
		Agents: []store.AgentProjection{{
			ID: "agent_alice", WorkspaceID: "ws_alice", DeviceID: "dev_alice", Provider: "claude", Status: "healthy",
			AuthMode: "local_config", SecretStored: "local", ConfigScope: "workspace", ConfigLabel: "local", LastSeenLabel: "online",
		}},
	}); err != nil {
		t.Fatal(err)
	}
	session, err := db.CreateAgentSession(ctx, store.CreateAgentSessionInput{
		CreatedByUserID: f.aliceID, WorkspaceID: "ws_alice", AgentID: "agent_alice", Provider: "claude", Prompt: "research the scheduler",
	})
	if err != nil {
		t.Fatal(err)
	}
	path := "/api/agent-sessions/" + session.ID + "/link"
	read := func(as string) store.SessionLink {
		t.Helper()
		recorder := doAuthCall(t, f.handler, f.as(as, http.MethodGet, path, ""))
		expectStatus(t, recorder, http.StatusOK, "read link")
		var link store.SessionLink
		if err := json.Unmarshal(recorder.Body.Bytes(), &link); err != nil {
			t.Fatal(err)
		}
		return link
	}
	if link := read(f.alice); link != (store.SessionLink{ID: session.ID, WorkspaceID: "ws_alice", Title: session.Title}) {
		t.Fatalf("link = %+v, want the session's own title before its chat is named", link)
	}
	if _, err := db.RenameChat(ctx, session.ID, store.RenameChatInput{WorkspaceID: "ws_alice", Title: "Scheduler research"}); err != nil {
		t.Fatal(err)
	}
	if link := read(f.alice); link.Title != "Scheduler research" {
		t.Fatalf("link = %+v, want the chat's title", link)
	}
	denied := doAuthCall(t, f.handler, f.as(f.bob, http.MethodGet, path, ""))
	if denied.Code == http.StatusOK || strings.Contains(denied.Body.String(), "Scheduler") {
		t.Fatalf("a stranger reads the link: %d %s", denied.Code, denied.Body.String())
	}
}

// A message one session sends another names the sender on its transcript
// event; the person's own messages name nobody.
func TestSendMessageNamesTheSendingSession(t *testing.T) {
	t.Parallel()
	db, parent := lineageFixture(t)
	ctx := context.Background()
	child, err := db.CreateAgentSession(ctx, store.CreateAgentSessionInput{
		WorkspaceID: "ws_lineage", AgentID: "agent_lineage", Provider: "claude", Prompt: "child", Source: "agent", ParentSessionID: parent.ID,
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.CompleteAgentSession(ctx, child.ID, "done", ""); err != nil {
		t.Fatal(err)
	}
	token, err := db.MintAgentSessionToken(ctx, parent.ID)
	if err != nil {
		t.Fatal(err)
	}
	call := mcpToolCaller(t, NewServer(db).Routes(), token)
	if text, isError := call("send_message", map[string]any{"sessionId": child.ID, "prompt": "Also check the docs."}); isError {
		t.Fatalf("send_message = %q", text)
	}
	sent, err := db.GetAgentSession(ctx, child.ID)
	if err != nil {
		t.Fatal(err)
	}
	if sent.Input.SentBySessionID != parent.ID {
		t.Fatalf("input = %+v, want it sent by %s", sent.Input, parent.ID)
	}
	for _, event := range sent.Events {
		if event.ID == "evt_"+sent.Input.ID {
			if event.Metadata == nil || event.Metadata.SentBySessionID != parent.ID {
				t.Fatalf("input event = %+v, want it to name %s", event, parent.ID)
			}
			return
		}
	}
	t.Fatalf("no event for the input in %+v", sent.Events)
}

// A message steered into a running turn is written by its device; the
// server names its sender on the event when it arrives.
func TestSteeredMessageNamesTheSendingSession(t *testing.T) {
	t.Parallel()
	db, parent := lineageFixture(t)
	ctx := context.Background()
	server := NewServer(db)
	input := store.SendAgentSessionInput{Prompt: "Also check the docs.", SentBySessionID: parent.ID}
	if err := server.sessionService.RecordSteerSender(ctx, "sess_running", &input); err != nil {
		t.Fatal(err)
	}
	if !store.ValidSessionInputID(input.InputID) {
		t.Fatalf("steer input id = %q, want one the device names its event by", input.InputID)
	}
	steered := store.AgentSessionEvent{ID: "evt_" + input.InputID, SessionID: "sess_running", Label: store.EventLabelSteeredIntoTurn, Detail: input.Prompt, Level: "info"}
	named := server.hub.withSteerSender(ctx, steered)
	if named.Metadata == nil || named.Metadata.SentBySessionID != parent.ID {
		t.Fatalf("steered event = %+v, want it to name %s", named, parent.ID)
	}
	for _, event := range []store.AgentSessionEvent{
		{ID: "evt_typed", SessionID: "sess_running", Label: store.EventLabelSteeredIntoTurn, Detail: "typed", Level: "info"},
		{ID: "evt_" + input.InputID, SessionID: "sess_running", Label: "Response stream", Detail: "answer", Level: "info"},
	} {
		if got := server.hub.withSteerSender(ctx, event); got.Metadata != nil {
			t.Fatalf("event %+v named a sender: %+v", event, got.Metadata)
		}
	}
	typed := store.SendAgentSessionInput{Prompt: "from the person"}
	if err := server.sessionService.RecordSteerSender(ctx, "sess_running", &typed); err != nil || !store.ValidSessionInputID(typed.InputID) {
		t.Fatalf("person's steer: id %q, %v; want stable input identity", typed.InputID, err)
	}
	if got := server.hub.withSteerSender(ctx, store.AgentSessionEvent{ID: "evt_" + typed.InputID, SessionID: "sess_running", Label: store.EventLabelSteeredIntoTurn}); got.Metadata != nil {
		t.Fatalf("person's steer unexpectedly named a session sender: %+v", got.Metadata)
	}
}

// The batch names each session the caller may view, and reports the rest
// (another person's, or absent) as missing, in one request.
func TestSessionLinksBatchNamesOnlyViewableSessions(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	ctx := context.Background()
	db := f.server.store
	if err := db.RegisterDaemon(ctx, store.DaemonRegistration{
		Device:    store.DeviceProjection{ID: "dev_alice", Label: "Device", Status: "connected", LastSeenLabel: "online"},
		Workspace: store.WorkspaceProjection{ID: "ws_alice", Name: "W", LocalPath: "/tmp/w"},
		Agents: []store.AgentProjection{{
			ID: "agent_alice", WorkspaceID: "ws_alice", DeviceID: "dev_alice", Provider: "claude", Status: "healthy",
			AuthMode: "local_config", SecretStored: "local", ConfigScope: "workspace", ConfigLabel: "local", LastSeenLabel: "online",
		}},
	}); err != nil {
		t.Fatal(err)
	}
	session, err := db.CreateAgentSession(ctx, store.CreateAgentSessionInput{
		CreatedByUserID: f.aliceID, WorkspaceID: "ws_alice", AgentID: "agent_alice", Provider: "claude", Prompt: "batch me",
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.RenameChat(ctx, session.ID, store.RenameChatInput{WorkspaceID: "ws_alice", Title: "Batch named"}); err != nil {
		t.Fatal(err)
	}
	path := "/api/agent-sessions/links?ids=" + session.ID + ",sess_absent," + session.ID
	read := func(as string) sessionLinkBatch {
		t.Helper()
		recorder := doAuthCall(t, f.handler, f.as(as, http.MethodGet, path, ""))
		expectStatus(t, recorder, http.StatusOK, "read links")
		var batch sessionLinkBatch
		if err := json.Unmarshal(recorder.Body.Bytes(), &batch); err != nil {
			t.Fatal(err)
		}
		return batch
	}
	alice := read(f.alice)
	if got := alice.Links[session.ID]; got.Title != "Batch named" || got.WorkspaceID != "ws_alice" || len(alice.Links) != 1 {
		t.Fatalf("alice's links = %+v, want the one named session", alice)
	}
	if len(alice.Missing) != 1 || alice.Missing[0] != "sess_absent" {
		t.Fatalf("alice's missing = %v, want only the absent id", alice.Missing)
	}
	bob := read(f.bob)
	if len(bob.Links) != 0 || len(bob.Missing) != 2 {
		t.Fatalf("a stranger reads links: %+v", bob)
	}
	if strings.Contains(fmt.Sprint(bob), "Batch named") {
		t.Fatalf("a stranger sees the title: %+v", bob)
	}
	tooMany := make([]string, maxSessionLinkBatch+1)
	for i := range tooMany {
		tooMany[i] = fmt.Sprintf("sess_%03d", i)
	}
	over := doAuthCall(t, f.handler, f.as(f.alice, http.MethodGet, "/api/agent-sessions/links?ids="+strings.Join(tooMany, ","), ""))
	expectStatus(t, over, http.StatusBadRequest, "batch over the limit")
}
