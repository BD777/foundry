package httpapi

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/sessions"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// A home answer is unseen until the person looks at the home conversation
// (DEV-278); helper turns, message channels and empty answers never mark it.
func TestHomeAnswerUnreadFollowsThePersonLastView(t *testing.T) {
	t.Parallel()
	f := newNeedsYouFixture(t)
	ctx := context.Background()
	agent := defaultAssistantOf(t, f.server, f.aliceID)

	unread := func() (bool, string) {
		t.Helper()
		state, err := f.server.assistant.HomeUnread(ctx, agent)
		if err != nil {
			t.Fatal(err)
		}
		return state.Unread, state.LastAnswerAt
	}
	answer := func(response string, mutate func(*store.AgentSession)) store.AgentSession {
		t.Helper()
		session := f.conversation
		session.Status, session.Response = "completed", response
		session.CompletedAt = time.Now().UTC().Format(time.RFC3339Nano)
		if mutate != nil {
			mutate(&session)
		}
		// A fresh answer time, so a second turn is newer than the first.
		time.Sleep(time.Millisecond)
		homeAnswerReactions{f.server}.SessionChanged(ctx, sessions.Completed, session)
		return session
	}

	if seen, _ := unread(); seen {
		t.Fatal("an assistant that never answered is unread")
	}
	answer("Here is what I found.", nil)
	if seen, at := unread(); !seen || at == "" {
		t.Fatalf("a home answer is not unread: seen=%v at=%q", seen, at)
	}
	if err := f.server.assistant.MarkHomeSeen(ctx, agent); err != nil {
		t.Fatal(err)
	}
	if seen, _ := unread(); seen {
		t.Fatal("the answer the person looked at stays unseen")
	}

	// A helper's own turn is not the home conversation.
	answer("A helper's report.", func(session *store.AgentSession) {
		session.ParentSessionID = f.helper.ID
	})
	if seen, _ := unread(); seen {
		t.Fatal("a helper's answer marked the home conversation unread")
	}
	item := addConversationItem(t, f.digestFixture, agent, f.aliceID, "Draft the reply", store.PersonalAgentItemOwnerPerson)
	entry, err := f.server.assistant.CaptureInbox(ctx, agent, "web", store.PersonalAgentInboxCapture{
		MessageID: "scoped-answer", Text: "What is the draft?", ItemID: item.ID,
	})
	if err != nil {
		t.Fatal(err)
	}
	part, err := f.db.CreateAgentSession(ctx, store.CreateAgentSessionInput{
		CreatedByUserID: f.aliceID, WorkspaceID: agent.WorkspaceID, AgentID: "agent_pa", Provider: "claude",
		Source: store.SessionSourceChat, WorkspaceAccess: store.SessionWorkspaceAccessRead, Prompt: entry.Text, InputID: entry.InputID,
	})
	if err != nil {
		t.Fatal(err)
	}
	// The scope is durable even before the inbox handler saves its receipt.
	answer("A draft for this item.", func(session *store.AgentSession) {
		session.ID, session.Input, session.WorkspaceAccess = part.ID, part.Input, part.WorkspaceAccess
	})
	if seen, _ := unread(); seen {
		t.Fatal("an item answer marked the home conversation unread")
	}
	// A turn that ended without an answer changes nothing.
	answer("", nil)
	if seen, _ := unread(); seen {
		t.Fatal("an empty answer marked the home conversation unread")
	}
}

// The marker has its own pair of routes, person-only, on the current
// assistant and on any of theirs.
func TestHomeUnreadRoutesMarkSeen(t *testing.T) {
	t.Parallel()
	f := newNeedsYouFixture(t)
	agent := defaultAssistantOf(t, f.server, f.aliceID)
	answer := f.conversation
	answer.Status, answer.Response = "completed", "Finished the export."
	answer.CompletedAt = time.Now().UTC().Format(time.RFC3339Nano)
	homeAnswerReactions{f.server}.SessionChanged(context.Background(), sessions.Completed, answer)

	call := func(method, path string) (int, store.AssistantHomeUnread) {
		t.Helper()
		request := httptest.NewRequest(method, path, strings.NewReader("{}"))
		request.Header.Set("Content-Type", "application/json")
		recorder := httptest.NewRecorder()
		f.server.testActor = &Actor{Kind: ActorAccount, Account: &store.User{ID: f.aliceID}}
		defer func() { f.server.testActor = nil }()
		f.server.Routes().ServeHTTP(recorder, request)
		var state store.AssistantHomeUnread
		if recorder.Code == http.StatusOK {
			if err := json.Unmarshal(recorder.Body.Bytes(), &state); err != nil {
				t.Fatalf("%s %s: %s", method, path, recorder.Body)
			}
		}
		return recorder.Code, state
	}

	code, state := call(http.MethodGet, "/api/personal-agent/home-unread")
	if code != http.StatusOK || !state.Unread {
		t.Fatalf("home-unread = %d %+v", code, state)
	}
	code, state = call(http.MethodPost, "/api/assistants/"+agent.ID+"/home-seen")
	if code != http.StatusOK || state.Unread {
		t.Fatalf("home-seen = %d %+v", code, state)
	}
	code, state = call(http.MethodGet, "/api/personal-agent/home-unread")
	if code != http.StatusOK || state.Unread {
		t.Fatalf("home-unread after seen = %d %+v", code, state)
	}
}

// An item's own conversation keeps its own unread marker (DEV-419): its
// answer marks the item, never the home conversation, and the person's look
// at the item's conversation clears it.
func TestItemConversationAnswerIsUnreadUntilThePersonLooks(t *testing.T) {
	t.Parallel()
	f := newNeedsYouFixture(t)
	ctx := context.Background()
	agent := defaultAssistantOf(t, f.server, f.aliceID)
	item := addConversationItem(t, f.digestFixture, agent, f.aliceID, "Compare the plans", store.PersonalAgentItemOwnerAssistant)
	entry, err := f.server.assistant.CaptureInbox(ctx, agent, "web", store.PersonalAgentInboxCapture{
		MessageID: "item-answer", Text: "Where are we?", ItemID: item.ID,
	})
	if err != nil {
		t.Fatal(err)
	}
	part, err := f.db.CreateAgentSession(ctx, store.CreateAgentSessionInput{
		CreatedByUserID: f.aliceID, WorkspaceID: agent.WorkspaceID, AgentID: "agent_pa", Provider: "claude",
		Source: store.SessionSourceChat, WorkspaceAccess: store.SessionWorkspaceAccessRead, Prompt: entry.Text, InputID: entry.InputID,
	})
	if err != nil {
		t.Fatal(err)
	}
	finished := f.conversation
	finished.ID, finished.Input, finished.WorkspaceAccess = part.ID, part.Input, part.WorkspaceAccess
	finished.Status, finished.Response = "completed", "Plan B is cheaper; pick one on the card."
	finished.CompletedAt = time.Now().UTC().Format(time.RFC3339Nano)
	homeAnswerReactions{f.server}.SessionChanged(ctx, sessions.Completed, finished)

	call := func(method, path string) (int, []byte) {
		t.Helper()
		request := httptest.NewRequest(method, path, strings.NewReader("{}"))
		request.Header.Set("Content-Type", "application/json")
		recorder := httptest.NewRecorder()
		f.server.testActor = &Actor{Kind: ActorAccount, Account: &store.User{ID: f.aliceID}}
		defer func() { f.server.testActor = nil }()
		f.server.Routes().ServeHTTP(recorder, request)
		return recorder.Code, recorder.Body.Bytes()
	}
	detail := func() store.PersonalAgentItem {
		t.Helper()
		code, body := call(http.MethodGet, "/api/personal-agent/items/"+item.ID)
		var out store.PersonalAgentItemDetail
		if code != http.StatusOK || json.Unmarshal(body, &out) != nil {
			t.Fatalf("item detail = %d %s", code, body)
		}
		return out.Item
	}
	if got := detail(); !got.AnswerUnread || got.AnswerAt == "" {
		t.Fatalf("the item conversation's answer is not unread: %+v", got)
	}
	code, body := call(http.MethodGet, "/api/personal-agent/items?view=open")
	if code != http.StatusOK || !strings.Contains(string(body), `"answerUnread":true`) {
		t.Fatalf("item list lacks the unread marker: %d %s", code, body)
	}
	if home, _ := f.server.assistant.HomeUnread(ctx, agent); home.Unread {
		t.Fatal("an item answer marked the home conversation unread")
	}
	code, body = call(http.MethodPost, "/api/personal-agent/items/"+item.ID+"/seen")
	var state store.PersonalAgentItemAnswer
	if code != http.StatusOK || json.Unmarshal(body, &state) != nil || state.Unread || state.AnswerAt == "" {
		t.Fatalf("seen = %d %s", code, body)
	}
	if got := detail(); got.AnswerUnread {
		t.Fatalf("the looked-at answer stays unread: %+v", got)
	}
	// A turn a fact started (a helper's report) folds into the item's work
	// log: its reply is no answer to the person (PA-40).
	fact := finished
	fact.Input.InputSource = &store.AgentSessionInputSource{Kind: "session", SessionID: "sess_helper"}
	fact.CompletedAt = time.Now().UTC().Add(time.Second).Format(time.RFC3339Nano)
	homeAnswerReactions{f.server}.SessionChanged(ctx, sessions.Completed, fact)
	if got := detail(); got.AnswerUnread {
		t.Fatalf("a fact turn's reply made the item unread: %+v", got)
	}
	// An older answer never moves the marker back; a newer one is unread again.
	if err := f.db.MarkPersonalAgentItemAnswer(ctx, agent.ID, item.ID, "2020-01-01T00:00:00Z"); err != nil {
		t.Fatal(err)
	}
	if got := detail(); got.AnswerUnread {
		t.Fatal("an older answer made the item unread")
	}
	time.Sleep(time.Millisecond)
	if err := f.db.MarkPersonalAgentItemAnswer(ctx, agent.ID, item.ID, time.Now().UTC().Format(time.RFC3339Nano)); err != nil {
		t.Fatal(err)
	}
	if got := detail(); !got.AnswerUnread {
		t.Fatal("a newer answer is not unread")
	}
	if code, _ := call(http.MethodPost, "/api/personal-agent/items/pai_missing/seen"); code != http.StatusNotFound {
		t.Fatalf("seen on a missing item = %d", code)
	}
}
