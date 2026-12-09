package httpapi

import (
	"context"
	"encoding/json"
	"net/http"
	"testing"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// An item's detail names the Assistant home message it came from (DEV-414),
// and only that: a message of an item's conversation, one not yet in a
// session, or an item without a source message has none.
func TestItemDetailNamesTheHomeMessageItCameFrom(t *testing.T) {
	t.Parallel()
	f := newAssistantFixture(t)
	ctx := context.Background()
	agent := mustAgent(t, f)
	capture := func(messageID, itemID, sessionID string) store.PersonalAgentInboxEntry {
		t.Helper()
		entry, err := f.server.assistant.CaptureInbox(ctx, agent, "web", store.PersonalAgentInboxCapture{
			MessageID: messageID, Text: messageID, ItemID: itemID,
		})
		if err != nil {
			t.Fatal(err)
		}
		if sessionID == "" {
			return entry
		}
		entry.SessionID, entry.Status = sessionID, "delivered"
		saved, err := f.server.store.SavePersonalAgentInbox(ctx, entry)
		if err != nil {
			t.Fatal(err)
		}
		return saved
	}
	addFrom := func(text string, source *store.PersonalAgentInboxEntry) store.PersonalAgentListItem {
		t.Helper()
		input := store.PersonalAgentListItem{
			AssistantID: agent.ID, UserID: agent.UserID, Text: text, Quote: text,
			Owner: store.PersonalAgentItemOwnerAssistant, Status: store.PersonalAgentItemOpen,
		}
		if source != nil {
			input.SourceInboxID, input.SourceSessionID, input.SourceInputID = source.ID, source.SessionID, source.InputID
		}
		item, err := f.server.store.AddPersonalAgentItem(ctx, store.PersonalAgentActorAssistant, input)
		if err != nil {
			t.Fatal(err)
		}
		return item
	}
	detail := func(itemID string) store.PersonalAgentItemDetail {
		t.Helper()
		path := "/api/assistants/" + agent.ID + "/items/" + itemID
		rec := doAuthCall(t, f.handler, f.as(f.alice, http.MethodGet, path, ""))
		expectStatus(t, rec, http.StatusOK, path)
		var out store.PersonalAgentItemDetail
		if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
			t.Fatal(err)
		}
		return out
	}

	home := capture("from the home", "", "home-part")
	fromHome := addFrom("Switch recognition to agy acp", &home)
	read := detail(fromHome.ID)
	if read.Item.SourceSessionID != "home-part" || read.Item.SourceInputID != home.InputID {
		t.Fatalf("item source = %q/%q, want home-part/%s", read.Item.SourceSessionID, read.Item.SourceInputID, home.InputID)
	}
	got := read.HomeMessage
	if got == nil || got.SessionID != "home-part" || got.InputID != home.InputID || got.SentAt != home.CreatedAt {
		t.Fatalf("home message = %+v, want session home-part, input %s at %s", got, home.InputID, home.CreatedAt)
	}

	other := addFrom("An item with its own conversation", nil)
	inItem := capture("from an item's conversation", other.ID, "item-part")
	waiting := capture("not in a session yet", "", "")
	for name, item := range map[string]store.PersonalAgentListItem{
		"item conversation": addFrom("Started in an item", &inItem),
		"undelivered":       addFrom("Not yet delivered", &waiting),
		"no source":         other,
	} {
		if got := detail(item.ID).HomeMessage; got != nil {
			t.Errorf("%s: home message = %+v, want none", name, got)
		}
	}
}
