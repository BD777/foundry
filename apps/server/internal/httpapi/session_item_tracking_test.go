package httpapi

import (
	"context"
	"net/http"
	"testing"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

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
