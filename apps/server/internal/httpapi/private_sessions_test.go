package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
	"github.com/foundry-dev/foundry/apps/server/internal/workspacedigest"
	"github.com/gorilla/websocket"
)

// bobPrivateChat starts Bob's private chat in ws_bob, where Alice is a
// maintainer, as a person's create would leave it.
func bobPrivateChat(t *testing.T, f assistantFixture, prompt string) store.AgentSession {
	t.Helper()
	session, err := f.server.store.CreateAgentSession(context.Background(), store.CreateAgentSessionInput{
		CreatedByUserID: f.bobID, WorkspaceID: "ws_bob", AgentID: "agent_ws_bob", Provider: "claude",
		Prompt: prompt, Source: store.SessionSourceChat, Private: true, WorkspaceAccess: store.SessionWorkspaceAccessRead,
	})
	if err != nil {
		t.Fatal(err)
	}
	if !session.Private {
		t.Fatalf("the created session is not private: %+v", session)
	}
	f.server.privateSessions.Add(session.ID, f.bobID)
	return session
}

func bobChat(t *testing.T, f assistantFixture, prompt string) store.AgentSession {
	t.Helper()
	session, err := f.server.store.CreateAgentSession(context.Background(), store.CreateAgentSessionInput{
		CreatedByUserID: f.bobID, WorkspaceID: "ws_bob", AgentID: "agent_ws_bob", Provider: "claude",
		Prompt: prompt, Source: store.SessionSourceChat,
	})
	if err != nil {
		t.Fatal(err)
	}
	return session
}

func bearerCall(method, path, body, token string) authCall {
	return authCall{method: method, path: path, body: body, headers: map[string]string{"Authorization": "Bearer " + token}}
}

func TestPrivateChatIsItsPersonsAlone(t *testing.T) {
	t.Parallel()
	f := newAssistantFixture(t)
	ctx := context.Background()
	private := bobPrivateChat(t, f, "my private worry")
	shared := bobChat(t, f, "an ordinary chat")

	// Alice, a maintainer of ws_bob, never sees it.
	expectStatus(t, doAuthCall(t, f.handler, f.as(f.alice, http.MethodGet, "/api/agent-sessions/"+private.ID, "")), http.StatusNotFound, "alice reads bob's private chat")
	for _, path := range []string{"/api/agent-sessions?workspaceId=ws_bob", "/api/foundry-data?workspaceId=ws_bob"} {
		body := doAuthCall(t, f.handler, f.as(f.alice, http.MethodGet, path, "")).Body.String()
		if strings.Contains(body, private.ID) || strings.Contains(body, "my private worry") || !strings.Contains(body, shared.ID) {
			t.Fatalf("alice's %s = %s", path, body)
		}
		body = doAuthCall(t, f.handler, f.as(f.bob, http.MethodGet, path, "")).Body.String()
		if !strings.Contains(body, private.ID) {
			t.Fatalf("bob's own %s leaves out his private chat: %s", path, body)
		}
	}
	expectStatus(t, doAuthCall(t, f.handler, f.as(f.alice, http.MethodPost, "/api/chats/"+private.ID+"/done", "")), http.StatusNotFound, "alice ends bob's private chat")
	expectStatus(t, doAuthCall(t, f.handler, f.as(f.bob, http.MethodGet, "/api/agent-sessions/"+private.ID, "")), http.StatusOK, "bob reads his private chat")

	// Bob's other chat's agent neither lists nor reads it.
	agent := mcpToolCaller(t, f.handler, f.mint(t, shared.ID))
	if text, isError := agent("list_sessions", map[string]any{"workspaceId": "ws_bob"}); isError || strings.Contains(text, private.ID) || !strings.Contains(text, shared.ID) {
		t.Fatalf("an agent's list_sessions = %q", text)
	}
	if text, isError := agent("read_context", map[string]any{"sessionId": private.ID}); !isError || strings.Contains(text, "my private worry") {
		t.Fatalf("an agent's read_context of a private chat = %q", text)
	}
	if text, isError := agent("send_message", map[string]any{"sessionId": private.ID, "prompt": "hi"}); !isError {
		t.Fatalf("an agent messaged a private chat: %q", text)
	}

	// The private chat's own agent only reads.
	token := f.mint(t, private.ID)
	names := mcpToolNames(t, f.handler, token)
	if len(names) == 0 {
		t.Fatal("a private chat has no tools")
	}
	for _, name := range names {
		if !readOnlyMCPTool(name) || workspaceItemMCPTools[name] {
			t.Fatalf("a private chat may call %s (tools %v)", name, names)
		}
	}
	own := mcpToolCaller(t, f.handler, token)
	if text, isError := own("create_session", map[string]any{"prompt": "go"}); !isError || !strings.Contains(text, "not available in a private chat") {
		t.Fatalf("a private chat starting a session = %q", text)
	}
	if text, isError := own("read_context", map[string]any{"sessionId": shared.ID}); isError {
		t.Fatalf("a private chat reading another chat = %q", text)
	}
	expectStatus(t, doAuthCall(t, f.handler, bearerCall(http.MethodPost, "/api/agent-sessions/"+shared.ID+"/messages", `{"prompt":"hi"}`, token)), http.StatusForbidden, "a private chat writes through REST")
	expectStatus(t, doAuthCall(t, f.handler, bearerCall(http.MethodGet, "/api/agent-sessions/"+private.ID, "", token)), http.StatusOK, "a private chat reads itself")

	// No summary, index, notice, title or archive takes it in.
	source, err := digestSources{f.server}.Collect(ctx, workspacedigest.Access{UserID: f.bobID, WorkspaceID: "ws_bob"})
	if err != nil {
		t.Fatal(err)
	}
	for _, session := range source.Sessions {
		if session.ID == private.ID {
			t.Fatal("the workspace digest collects a private chat")
		}
	}
	if _, earns, _ := f.server.noticeDecision(ctx, store.PendingItem{SessionID: private.ID, State: store.PendingOpen}, nil); earns {
		t.Fatal("a private chat's pending item earns a notice")
	}
	if _, err := f.server.titles.Start(ctx, "ws_bob", private.ID, true); err == nil || !strings.Contains(err.Error(), "does not name it") {
		t.Fatalf("naming a private chat = %v", err)
	}
	archive := doAuthCall(t, f.handler, f.as(f.bob, http.MethodPost, "/api/chats/archive", `{"workspaceId":"ws_bob","chatIds":["`+private.ID+`"]}`))
	expectStatus(t, archive, http.StatusConflict, "archive a private chat")
	fork := doAuthCall(t, f.handler, f.as(f.bob, http.MethodPost, "/api/agent-sessions", `{"workspaceId":"ws_bob","prompt":"go on","forkSessionId":"`+private.ID+`"}`))
	expectStatus(t, fork, http.StatusConflict, "fork a private chat")
}

func TestPrivateChatStartsOnlyForAPersonOnAReadyDevice(t *testing.T) {
	t.Parallel()
	person := Actor{Kind: ActorAccount, Account: &store.User{ID: "user_a"}}
	if err := privateStartRefusal(person, false, store.CreateAgentSessionInput{Private: true}); err != nil {
		t.Fatalf("a person's private chat: %v", err)
	}
	agent := Actor{Kind: ActorAgent, Identity: store.SessionTokenIdentity{SessionID: "sess_x"}}
	if err := privateStartRefusal(agent, false, store.CreateAgentSessionInput{Private: true}); err == nil {
		t.Fatal("an agent started a private chat")
	}
	if err := privateStartRefusal(person, true, store.CreateAgentSessionInput{Private: true}); err == nil {
		t.Fatal("an assistant started a private chat")
	}
	for _, input := range []store.CreateAgentSessionInput{
		{Private: true, ParentSessionID: "sess_p"}, {Private: true, IssueID: "iss_1"}, {Private: true, ForkSessionID: "sess_f"},
		{Private: true, ChatID: "native_claude_x"}, {Private: true, Verification: true}, {Private: true, ChannelOrigin: &store.MessageChannelOrigin{}},
		{Private: true, TrackNewChat: &store.PersonalAgentListItem{}},
	} {
		if err := privateStartRefusal(person, false, input); err == nil {
			t.Fatalf("a private chat joined %+v", input)
		}
	}

	f := newAssistantFixture(t)
	created := doAuthCall(t, f.handler, f.as(f.bob, http.MethodPost, "/api/agent-sessions", `{"workspaceId":"ws_bob","agentId":"agent_ws_bob","provider":"claude","prompt":"x","private":true}`))
	expectStatus(t, created, http.StatusConflict, "a private chat on an offline device")
	if !strings.Contains(created.Body.String(), "private chat starts only on a connected device") {
		t.Fatalf("offline refusal = %s", created.Body.String())
	}
	joined := doAuthCall(t, f.handler, f.as(f.bob, http.MethodPost, "/api/agent-sessions", `{"workspaceId":"ws_bob","agentId":"agent_ws_bob","provider":"claude","prompt":"x","private":true,"issueId":"iss_1"}`))
	expectStatus(t, joined, http.StatusBadRequest, "a private chat in an Issue")
}

func TestPrivateChatDoneDeletesItAndQueuesTheDevice(t *testing.T) {
	t.Parallel()
	f := newAssistantFixture(t)
	ctx := context.Background()
	private := bobPrivateChat(t, f, "delete me")
	shared := bobChat(t, f, "keep me")

	expectStatus(t, doAuthCall(t, f.handler, f.as(f.bob, http.MethodPost, "/api/chats/"+shared.ID+"/done", "")), http.StatusConflict, "Done on an ordinary chat")
	done := doAuthCall(t, f.handler, f.as(f.bob, http.MethodPost, "/api/chats/"+private.ID+"/done", ""))
	expectStatus(t, done, http.StatusOK, "Done on a private chat")
	var result store.ChatDoneResult
	if err := json.Unmarshal(done.Body.Bytes(), &result); err != nil {
		t.Fatal(err)
	}
	// Bob's device is not connected: it removes its files when it is.
	if result.SessionID != private.ID || !result.DevicePending {
		t.Fatalf("Done = %+v", result)
	}
	if _, err := f.server.store.GetAgentSessionSummary(ctx, private.ID); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("the private chat outlived Done: %v", err)
	}
	if _, err := f.server.store.GetAgentSessionSummary(ctx, shared.ID); err != nil {
		t.Fatalf("Done took another chat along: %v", err)
	}
	if _, private := f.server.privateSessions.Owner(private.ID); private {
		t.Fatal("the server still remembers the private chat")
	}
	expectStatus(t, doAuthCall(t, f.handler, f.as(f.bob, http.MethodGet, "/api/agent-sessions/"+private.ID, "")), http.StatusNotFound, "read a purged chat")
	purges := doAuthCall(t, f.handler, f.as(f.bob, http.MethodGet, "/api/workspaces/ws_bob/session-purges", ""))
	expectStatus(t, purges, http.StatusOK, "session purges")
	if strings.TrimSpace(purges.Body.String()) != `{"pending":1}` {
		t.Fatalf("session purges = %s", purges.Body.String())
	}
}

func TestPrivateSessionPurgeReachesTheDevice(t *testing.T) {
	t.Parallel()
	db, _ := lineageFixture(t)
	ctx := context.Background()
	server := NewServer(db)
	shutDownAtCleanup(t, server)
	live := httptest.NewServer(server.Routes())
	defer live.Close()
	connect := func(capabilities []string) *websocket.Conn {
		t.Helper()
		conn := dialDaemonForTest(t, live)
		writeWSForTest(t, conn, "hello", lineageHello(capabilities))
		readWSTypeForTest(t, conn, "registered")
		return conn
	}
	input := store.CreateAgentSessionInput{WorkspaceID: "ws_lineage", Private: true}
	older := connect([]string{store.DaemonCapabilityVerificationSessions})
	if err := server.requirePrivateDevice(ctx, input); err == nil || !strings.Contains(err.Error(), "cannot run private chats") {
		t.Fatalf("a private chat on a worker without private_sessions = %v", err)
	}
	older.Close()
	conn := connect([]string{store.DaemonCapabilityPrivateSessions})
	if err := server.requirePrivateDevice(ctx, input); err != nil {
		t.Fatalf("a private chat on a ready worker = %v", err)
	}

	session, err := db.CreateAgentSession(ctx, store.CreateAgentSessionInput{
		WorkspaceID: "ws_lineage", AgentID: "agent_lineage", Provider: "claude", Prompt: "private", Source: "chat", Private: true,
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
	// The device's messages are read in one place; session_purge requests
	// are handed to answer.
	type envelope struct {
		ID      string          `json:"id"`
		Type    string          `json:"type"`
		Payload json.RawMessage `json:"payload"`
	}
	requests := make(chan envelope, 16)
	go func() {
		defer close(requests)
		for {
			var next envelope
			if err := conn.ReadJSON(&next); err != nil {
				return
			}
			if next.Type == wsSessionPurgeType {
				requests <- next
			}
		}
	}()
	// answer runs one purge pass, answering every session_purge it is sent
	// with purged, until the pass ends.
	answer := func(purged bool) {
		t.Helper()
		finished := make(chan struct{})
		go func() {
			server.hub.reconcileSessionPurges("dev_lineage")
			close(finished)
		}()
		timeout := time.After(30 * time.Second)
		for {
			select {
			case <-finished:
				return
			case <-timeout:
				t.Fatal("the purge pass did not end")
			case request, ok := <-requests:
				if !ok {
					t.Fatal("the device connection ended")
				}
				var payload wsSessionPurgePayload
				if err := json.Unmarshal(request.Payload, &payload); err != nil || payload.SessionID != session.ID || payload.WorkspaceID != "ws_lineage" {
					t.Fatalf("session_purge = %s (%v)", request.Payload, err)
				}
				writeWSIDForTest(t, conn, request.ID, wsSessionPurgeResultType, map[string]any{"sessionId": session.ID, "purged": purged, "removed": 3})
			}
		}
	}
	answer(false)
	if pending, err := db.SessionPurgePending(ctx, session.ID); err != nil || !pending {
		t.Fatalf("a purge the device did not finish is no longer owed: %t %v", pending, err)
	}
	answer(true)
	if pending, err := db.SessionPurgePending(ctx, session.ID); err != nil || pending {
		t.Fatalf("a purge the device finished is still owed: %t %v", pending, err)
	}
}
