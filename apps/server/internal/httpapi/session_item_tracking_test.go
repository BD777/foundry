package httpapi

import (
	"context"
	"net/http"
	"strings"
	"testing"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

func TestAssistantFastDispatchRoutes(t *testing.T) {
	t.Parallel()
	f := newAssistantFixture(t)
	ctx := context.Background()
	agent := defaultAssistantOf(t, f.server, f.aliceID)
	inbox := "/api/assistants/" + agent.ID + "/inbox"
	capture := `{"workspaceRef":"ws_alice","text":"@ws_alice Check sample figures","messageId":"fast-route"}`
	reply := doAuthCall(t, f.handler, f.as(f.alice, http.MethodPost, inbox, capture))
	expectStatus(t, reply, http.StatusAccepted, "capture explicit route")
	record := decodeItemBody(t, reply)
	if record["workspaceRef"] != "ws_alice" || record["text"] != "@ws_alice Check sample figures" {
		t.Fatalf("unexpected capture: %+v", record)
	}
	replayed := doAuthCall(t, f.handler, f.as(f.alice, http.MethodGet, inbox, ""))
	expectStatus(t, replayed, http.StatusOK, "read back explicit route")
	if !strings.Contains(replayed.Body.String(), `"workspaceRef":"ws_alice"`) {
		t.Fatal("the workspace choice was not persisted")
	}
	expectStatus(t, doAuthCall(t, f.handler, f.as(f.alice, http.MethodPost, inbox, strings.Replace(capture, "ws_alice", "ws_bob", 1))), http.StatusConflict, "cannot change the reference on replay")

	path := "/api/assistants/" + agent.ID + "/tracked-chat"
	const key = "0196453e-2030-7220-b4c0-000000000001"
	start := `{"workspaceId":"ws_alice","inputId":"` + key + `","prompt":"Check sample figures","title":"Review sample figures"}`
	expectStatus(t, doAuthCall(t, f.handler, f.as(f.bob, http.MethodPost, path, start)), http.StatusNotFound, "private assistant route")
	first := doAuthCall(t, f.handler, f.as(f.alice, http.MethodPost, path, start))
	expectStatus(t, first, http.StatusCreated, "start and track")
	receipt := decodeItemBody(t, first)
	itemID, _ := receipt["itemId"].(string)
	sessionID, _ := receipt["sessionId"].(string)
	ref, err := f.server.store.PersonalAgentSessionTracking(ctx, sessionID)
	if err != nil || ref.AssistantID != agent.ID || ref.ItemID == "" || ref.ItemID != itemID {
		t.Fatalf("receipt does not identify the tracked chat: %+v, error %v", receipt, err)
	}
	session, err := f.server.store.GetAgentSessionRecord(ctx, sessionID)
	if err != nil || session.Input.ID != key || session.ParentSessionID != "" || session.Source != store.SessionSourceChat {
		t.Fatalf("expected an ordinary chat with its first input, got %+v, error %v", session, err)
	}
	signals, err := f.server.store.WaitingPersonalAgentItemSignals(ctx, agent.ID, itemID)
	if err != nil || len(signals) != 1 || signals[0].Source == nil || len(signals[0].Source.Notices) != 1 {
		t.Fatalf("expected one structured tracking notice, got %+v, error %v", signals, err)
	}
	notice := signals[0].Source.Notices[0]
	if notice.Kind != "tracked_chat_linked" || notice.SessionID != sessionID || notice.WorkspaceID != "ws_alice" || notice.Title != session.Title {
		t.Fatalf("notice does not identify the tracked chat: %+v", notice)
	}

	retry := doAuthCall(t, f.handler, f.as(f.alice, http.MethodPost, path, start))
	expectStatus(t, retry, http.StatusCreated, "replay start")
	retryReceipt := decodeItemBody(t, retry)
	if retryReceipt["itemId"] != itemID || retryReceipt["sessionId"] != sessionID {
		t.Fatalf("replay returned a different start: %+v", retryReceipt)
	}
	expectStatus(t, doAuthCall(t, f.handler, f.as(f.alice, http.MethodPost, path, strings.Replace(start, "Review sample figures", "Other title", 1))), http.StatusConflict, "changed request")
}

func TestAssistantTrackedChatUsesExplicitModel(t *testing.T) {
	t.Parallel()
	f := newAssistantFixture(t)
	ctx := context.Background()
	registerHelperAccounts(t, f)
	assistant := defaultAssistantOf(t, f.server, f.aliceID)
	path := "/api/assistants/" + assistant.ID + "/tracked-chat"
	const request = `{"workspaceId":"ws_alice","inputId":"0196453e-2030-7220-b4c0-000000000002","prompt":"Review the samples","title":"Sample review","profileId":"codex_local","model":"sample-model","effort":"high"}`
	reply := doAuthCall(t, f.handler, f.as(f.alice, http.MethodPost, path, request))
	expectStatus(t, reply, http.StatusCreated, "start on selected model")
	receipt := decodeItemBody(t, reply)
	sessionID, _ := receipt["sessionId"].(string)
	session, err := f.server.store.GetAgentSessionSummary(ctx, sessionID)
	if err != nil || session.Provider != "codex" || session.ProfileID != "codex_local" || session.Model != "sample-model" ||
		session.Effort() != "high" || session.Input.ModelChoiceReason != "explicit" {
		t.Fatalf("tracked session = %+v (%v)", session, err)
	}
	replayed := doAuthCall(t, f.handler, f.as(f.alice, http.MethodPost, path, request))
	expectStatus(t, replayed, http.StatusCreated, "replay tracked chat")
	if replay := decodeItemBody(t, replayed); replay["sessionId"] != sessionID || replay["itemId"] != receipt["itemId"] {
		t.Fatalf("replay returned a different receipt: %+v", replay)
	}
}

func TestWorkspaceChatItemTracking(t *testing.T) {
	t.Parallel()
	f := newAssistantFixture(t)
	ctx := context.Background()
	agent := defaultAssistantOf(t, f.server, f.aliceID)
	chat := f.startSession(t, "ws_bob", "", "Check the figures.")
	path := "/api/agent-sessions/" + chat.ID + "/item-tracking"
	expectStatus(t, doAuthCall(t, f.handler, f.as(f.bob, http.MethodGet, path, "")), http.StatusNotFound, "private link")
	read := func() map[string]any {
		recorder := doAuthCall(t, f.handler, f.as(f.alice, http.MethodGet, path, ""))
		expectStatus(t, recorder, http.StatusOK, "read tracking")
		return decodeItemBody(t, recorder)
	}
	if got := read()["itemId"]; got != nil {
		t.Fatalf("untracked item id = %v", got)
	}
	for i := 0; i < 2; i++ {
		req := f.as(f.alice, http.MethodPut, path, `{"text":"Review figures"}`)
		req.headers["Idempotency-Key"] = "track-figures"
		expectStatus(t, doAuthCall(t, f.handler, req), http.StatusOK, "track chat")
	}
	id, ok := read()["itemId"].(string)
	if !ok || id == "" {
		t.Fatal("missing linked item")
	}
	other := addItem(t, f, agent, "Other item", store.PersonalAgentItemOwnerPerson)
	expectStatus(t, doAuthCall(t, f.handler, f.as(f.alice, http.MethodPut, path, `{"itemId":"`+other.ID+`"}`)), http.StatusConflict, "cannot replace existing link")
	item, err := f.server.store.GetPersonalAgentItem(ctx, agent.ID, id)
	if err != nil || item.Text != "Review figures" {
		t.Fatalf("tracked item = %+v, %v", item, err)
	}
	helpers, err := f.server.store.ListPersonalAgentItemHelpers(ctx, agent.ID, id)
	if err != nil || len(helpers) != 1 || helpers[0].SessionID != chat.ID || !helpers[0].PersonTracked {
		t.Fatalf("tracked chats = %+v, %v", helpers, err)
	}
	chat.Status = "completed"
	f.server.reportTrackedChatTurn(ctx, chat)
	f.server.reportTrackedChatTurn(ctx, chat)
	signals, err := f.server.store.WaitingPersonalAgentItemSignals(ctx, agent.ID, id)
	if err != nil || len(signals) != 2 {
		t.Fatalf("waiting tracking signals = %+v, %v", signals, err)
	}
	expectStatus(t, doAuthCall(t, f.handler, f.as(f.alice, http.MethodDelete, path+"?itemId="+id, "")), http.StatusOK, "unlink chat")
	if got := read()["itemId"]; got != nil {
		t.Fatalf("unlinked item id = %v", got)
	}
	if _, err := f.server.store.GetAgentSessionRecord(ctx, chat.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := f.server.store.GetPersonalAgentItem(ctx, agent.ID, id); err != nil {
		t.Fatal(err)
	}
	expectStatus(t, doAuthCall(t, f.handler, f.as(f.alice, http.MethodPut, path, `{"itemId":"`+other.ID+`"}`)), http.StatusOK, "link existing item")
	if got := read()["itemId"]; got != other.ID {
		t.Fatalf("existing item id = %v, want %s", got, other.ID)
	}
}
