package httpapi

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

func TestWorkspaceUnreadChatsAndAssistantFacts(t *testing.T) {
	t.Parallel()
	f := newAssistantFixture(t)
	ctx := context.Background()
	agent := defaultAssistantOf(t, f.server, f.aliceID)
	complete := func(session store.AgentSession) store.AgentSession {
		t.Helper()
		result, err := f.server.store.CompleteAgentSession(ctx, session.ID, "sample answer", "")
		if err != nil {
			t.Fatal(err)
		}
		return result
	}
	a := complete(f.startSession(t, "ws_alice", "", "first sample"))
	b := complete(f.startSession(t, "ws_bob", "", "another workspace"))
	helper := complete(f.startSession(t, "ws_alice", a.ID, "helper"))
	private := complete(f.startSession(t, agent.WorkspaceID, "", "private home"))
	path := "/api/unread-workspace-chats"

	read := func() string {
		t.Helper()
		res := doAuthCall(t, f.handler, f.as(f.alice, http.MethodGet, path, ""))
		expectStatus(t, res, http.StatusOK, "list unread chats")
		return res.Body.String()
	}
	assertShown := func(body string, session store.AgentSession, want bool) {
		t.Helper()
		if strings.Contains(body, session.ID) != want {
			t.Fatalf("expected %s visibility %t in %s", session.ID, want, body)
		}
	}
	body := read()
	assertShown(body, a, true)
	assertShown(body, b, true)
	assertShown(body, helper, false)
	assertShown(body, private, false)
	bob := doAuthCall(t, f.handler, f.as(f.bob, http.MethodGet, path, ""))
	expectStatus(t, bob, http.StatusOK, "Bob's own unread chats")
	assertShown(bob.Body.String(), b, false)

	write := func(path, body string) {
		t.Helper()
		expectStatus(t, doAuthCall(t, f.handler, f.as(f.alice, http.MethodPut, path, body)), http.StatusOK, "change chat read state")
	}
	statePath := "/api/agent-sessions/" + a.ID + "/chat-read-state"
	write(statePath, `{"revision":"older-answer","open":true}`)
	assertShown(read(), a, true)
	write(statePath, `{"revision":"`+a.AnswerRevision+`","open":true}`)
	assertShown(read(), a, false)
	state := doAuthCall(t, f.handler, f.as(f.alice, http.MethodGet, "/api/workspace-chat-read-state?workspaceId=ws_alice", ""))
	expectStatus(t, state, http.StatusOK, "read with another tab")
	if !strings.Contains(state.Body.String(), a.AnswerRevision) {
		t.Fatal(state.Body.String())
	}
	write(statePath, `{"unread":true}`)
	assertShown(read(), a, true)

	text, failed := f.tool(t, f.token, "list_sessions", map[string]any{
		"unreadAnswer": true, "openedAfter": time.Now().Add(-time.Hour).Format(time.RFC3339),
		"tracked": false, "limit": 1,
	})
	if failed {
		t.Fatal(text)
	}
	assertShown(text, a, true)
	assertShown(text, b, false)
	if strings.Contains(text, "sample answer") {
		t.Fatal("the fact read exposed response text")
	}
	if _, failed := f.tool(t, f.mint(t, a.ID), "list_sessions", map[string]any{"unreadAnswer": true}); !failed {
		t.Fatal("a workspace session read assistant-only facts")
	}
	if _, _, err := f.server.store.RecordPendingItem(ctx, store.PendingItem{
		UserID: f.aliceID, WorkspaceID: a.WorkspaceID, SessionID: a.ID, Source: store.PendingSourceQuestion,
		Handler: store.PendingHandlerPerson, Key: "workspace-chat-test-question", Title: "Which fixture?",
	}); err != nil {
		t.Fatal(err)
	}
	text, failed = f.tool(t, f.token, "list_sessions", map[string]any{"waitingForPerson": true})
	if failed {
		t.Fatal(text)
	}
	assertShown(text, a, true)
	assertShown(text, b, false)
}

func TestWorkspaceChatReviewIsOptInAndDeduplicated(t *testing.T) {
	t.Parallel()
	f := newAssistantFixture(t)
	ctx := context.Background()
	agent := defaultAssistantOf(t, f.server, f.aliceID)
	conversation, err := f.server.store.CreateAgentSession(ctx, store.CreateAgentSessionInput{
		CreatedByUserID: f.aliceID, WorkspaceID: agent.WorkspaceID, AgentID: "agent_" + agent.WorkspaceID,
		Provider: "claude", Source: store.SessionSourceChat, Role: store.AgentSessionRolePersonalAgent, Prompt: "Start review fixture",
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.server.store.CompleteAgentSession(ctx, conversation.ID, "Ready.", ""); err != nil {
		t.Fatal(err)
	}
	chat := f.startSession(t, "ws_alice", "", "review fixture")
	if _, err := f.server.store.CompleteAgentSession(ctx, chat.ID, "review answer", ""); err != nil {
		t.Fatal(err)
	}
	location := f.server.assistant.PersonLocation(ctx, agent)
	due := time.Date(2026, 12, 7, 9, 0, 0, 0, location)
	review := func(when time.Time, expected int) {
		t.Helper()
		if err := f.server.assistant.SendDigests(ctx, when); err != nil {
			t.Fatal(err)
		}
		list := doAuthCall(t, f.handler, f.as(f.alice, http.MethodGet, "/api/pending-items", ""))
		expectStatus(t, list, http.StatusOK, "read review notices")
		var view struct {
			Open  int `json:"open"`
			Items []struct {
				Rule string `json:"rule"`
			} `json:"items"`
		}
		if err := json.Unmarshal(list.Body.Bytes(), &view); err != nil {
			t.Fatal(err)
		}
		var count int
		for _, item := range view.Items {
			if item.Rule == "workspace_chat_review" {
				count++
			}
		}
		if view.Open != 0 || count != 0 {
			t.Fatalf("review added a person-facing request or notice: %s", list.Body.String())
		}
		messages, err := f.server.store.SessionInboxItems(ctx, conversation.ID, time.Time{}, 10)
		if err != nil || len(messages) != expected {
			t.Fatalf("review conversation inbox: %+v (%v), wanted %d", messages, err, expected)
		}
		if expected > 0 && (messages[0].InputSource == nil || messages[0].InputSource.NoticeKind != store.NoticeKindWorkspaceChatReview ||
			strings.Contains(messages[0].Prompt, chat.ID) || strings.Contains(messages[0].Prompt, "review answer")) {
			t.Fatalf("expected a compact fact notice without the chat transcript: %+v", messages[0])
		}
	}
	review(due, 0)
	agent.Settings.WorkspaceChatReview = true
	if _, err := f.server.store.SavePersonalAgentSettings(ctx, agent.ID, agent.Settings); err != nil {
		t.Fatal(err)
	}
	review(due, 1)
	review(due.Add(time.Minute), 1)
	review(due.AddDate(0, 0, 1), 1)
	f.server.sessionService.PumpInbox(ctx)
	sent, err := f.server.store.GetAgentSessionSummary(ctx, conversation.ID)
	if err != nil || sent.Input.InputSource == nil || sent.Input.InputSource.NoticeKind != store.NoticeKindWorkspaceChatReview {
		t.Fatalf("expected a Foundry review input in the Assistant conversation: %+v (%v)", sent, err)
	}
}
