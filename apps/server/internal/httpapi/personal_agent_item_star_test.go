package httpapi

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"testing"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// The person's star on an item (2026-12-17): kept on the server so every
// device agrees, shown on the item in REST and read_list, set by the person
// (PUT starred) or by their assistant at their word (update_list op star /
// unstar). It never moves updatedAt, the revision or the timeline, so the
// list keeps its order; starredFirst lists the starred items first and
// starred keeps only them.

func listedItemIDs(t *testing.T, f assistantFixture, query string) ([]string, map[string]map[string]any) {
	t.Helper()
	recorder := doAuthCall(t, f.handler, f.as(f.alice, http.MethodGet, "/api/personal-agent/items"+query, ""))
	expectStatus(t, recorder, http.StatusOK, "items"+query)
	var page struct {
		Items []map[string]any `json:"items"`
		Total int              `json:"total"`
	}
	if err := json.Unmarshal(recorder.Body.Bytes(), &page); err != nil {
		t.Fatal(err)
	}
	ids := make([]string, 0, len(page.Items))
	byID := map[string]map[string]any{}
	for _, item := range page.Items {
		id, _ := item["id"].(string)
		ids = append(ids, id)
		byID[id] = item
	}
	return ids, byID
}

func TestPersonalAgentItemStarIsThePersonsMarkAndKeepsTheOrder(t *testing.T) {
	t.Parallel()
	f := newAssistantFixture(t)
	agent := defaultAssistantOf(t, f.server, f.aliceID)
	ctx := context.Background()
	oldest := addItem(t, f, agent, "Renew the passport", store.PersonalAgentItemOwnerPerson)
	middle := addItem(t, f, agent, "Book the dentist", store.PersonalAgentItemOwnerPerson)
	newest := addItem(t, f, agent, "Pay the electricity bill", store.PersonalAgentItemOwnerPerson)
	before, _ := listedItemIDs(t, f, "")
	if strings.Join(before, ",") != strings.Join([]string{newest.ID, middle.ID, oldest.ID}, ",") {
		t.Fatalf("newest updated first: %v", before)
	}
	eventsBefore := len(f.itemEvents(t, agent.ID, oldest.ID))

	recorder := doAuthCall(t, f.handler, f.as(f.alice, http.MethodPut, "/api/personal-agent/items/"+oldest.ID, `{"starred":true}`))
	expectStatus(t, recorder, http.StatusOK, "star")
	starred := decodeItemBody(t, recorder)
	if starred["starred"] != true || starred["starredAt"] == "" || starred["starredAt"] == nil {
		t.Fatalf("the starred item: %v", starred)
	}
	saved, err := f.server.store.GetPersonalAgentItem(ctx, agent.ID, oldest.ID)
	if err != nil {
		t.Fatal(err)
	}
	if !saved.Starred || saved.UpdatedAt != oldest.UpdatedAt || saved.Revision != oldest.Revision {
		t.Fatalf("the star moved the item: %+v (was updated %s, revision %d)", saved, oldest.UpdatedAt, oldest.Revision)
	}
	if got := len(f.itemEvents(t, agent.ID, oldest.ID)); got != eventsBefore {
		t.Fatalf("the star wrote %d timeline events", got-eventsBefore)
	}

	// The plain list keeps its order; starredFirst lifts the starred item;
	// starred keeps only it.
	plain, byID := listedItemIDs(t, f, "")
	if strings.Join(plain, ",") != strings.Join(before, ",") {
		t.Fatalf("the star changed the order: %v", plain)
	}
	if byID[oldest.ID]["starred"] != true || byID[middle.ID]["starred"] != nil {
		t.Fatalf("starred on the page: %v / %v", byID[oldest.ID], byID[middle.ID])
	}
	first, _ := listedItemIDs(t, f, "?starredFirst=true")
	if strings.Join(first, ",") != strings.Join([]string{oldest.ID, newest.ID, middle.ID}, ",") {
		t.Fatalf("starredFirst: %v", first)
	}
	only, _ := listedItemIDs(t, f, "?starred=true")
	if strings.Join(only, ",") != oldest.ID {
		t.Fatalf("starred only: %v", only)
	}
	expectStatus(t, doAuthCall(t, f.handler, f.as(f.alice, http.MethodGet, "/api/personal-agent/items?starred=maybe", "")), http.StatusBadRequest, "starred=maybe")

	// An edit keeps the star; starring again keeps when it was starred.
	expectStatus(t, doAuthCall(t, f.handler, f.as(f.alice, http.MethodPut, "/api/personal-agent/items/"+oldest.ID, `{"text":"Renew the passport before May"}`)), http.StatusOK, "edit")
	again := decodeItemBody(t, doAuthCall(t, f.handler, f.as(f.alice, http.MethodPut, "/api/personal-agent/items/"+oldest.ID, `{"starred":true}`)))
	if again["starred"] != true || again["starredAt"] != starred["starredAt"] {
		t.Fatalf("after an edit and a second star: %v", again)
	}
	unstarred := decodeItemBody(t, doAuthCall(t, f.handler, f.as(f.alice, http.MethodPut, "/api/personal-agent/items/"+oldest.ID, `{"starred":false}`)))
	if unstarred["starred"] != nil || unstarred["starredAt"] != nil {
		t.Fatalf("unstarred: %v", unstarred)
	}
	if only, _ := listedItemIDs(t, f, "?starred=true"); len(only) != 0 {
		t.Fatalf("starred only after unstar: %v", only)
	}
	expectStatus(t, doAuthCall(t, f.handler, f.as(f.alice, http.MethodPut, "/api/personal-agent/items/item_missing", `{"starred":true}`)), http.StatusNotFound, "star a missing item")
}

// The assistant (or a session in the item's workspace) stars an item only at
// the person's word: the quote must be theirs. read_list shows the star and
// narrows to the starred items.
func TestUpdateListStarRestsOnThePersonsWords(t *testing.T) {
	t.Parallel()
	f := newAssistantFixture(t)
	agent := defaultAssistantOf(t, f.server, f.aliceID)
	session := f.startSession(t, "ws_alice", "", "please star the vendor review so I keep it in sight")
	token := f.mint(t, session.ID)
	added, text, failed := f.updateItem(t, token, "add", map[string]any{"text": "Vendor review", "quote": "the vendor review"})
	if failed {
		t.Fatalf("add: %s", text)
	}
	id := added.Item.ID
	before, err := f.server.store.GetPersonalAgentItem(t.Context(), agent.ID, id)
	if err != nil {
		t.Fatal(err)
	}

	if _, text, failed := f.updateItem(t, token, "star", map[string]any{"id": id}); !failed || !strings.Contains(text, "item.quote is required") {
		t.Fatalf("a star without the person's words: %s", text)
	}
	if _, text, failed := f.updateItem(t, token, "star", map[string]any{"id": id, "quote": "star everything urgent"}); !failed || !strings.Contains(text, "not added") {
		t.Fatalf("a star from words the person did not write: %s", text)
	}
	if _, text, failed := f.updateItem(t, token, "star", map[string]any{"id": id, "text": "Renamed", "quote": "star the vendor review"}); !failed || !strings.Contains(text, "takes only item.id") {
		t.Fatalf("a star that edits fields: %s", text)
	}
	starred, text, failed := f.updateItem(t, token, "star", map[string]any{"id": id, "quote": "star the vendor review"})
	if failed || !starred.Item.Starred || starred.Item.StarredAt == "" {
		t.Fatalf("star: %s", text)
	}
	after, err := f.server.store.GetPersonalAgentItem(t.Context(), agent.ID, id)
	if err != nil {
		t.Fatal(err)
	}
	if !after.Starred || after.Revision != before.Revision || after.UpdatedAt != before.UpdatedAt {
		t.Fatalf("the star changed more than the mark: %+v (answer %+v)", after, starred)
	}
	if _, text, _ := f.updateItem(t, token, "star", map[string]any{"id": id, "quote": "star the vendor review"}); !strings.Contains(text, `"unchanged"`) {
		t.Fatalf("a second star: %s", text)
	}

	page, failed := f.tool(t, token, "read_list", map[string]any{"starred": true})
	var listed struct {
		Items []struct {
			ID      string `json:"id"`
			Starred bool   `json:"starred"`
		} `json:"items"`
	}
	if failed || json.Unmarshal([]byte(page), &listed) != nil || len(listed.Items) != 1 || listed.Items[0].ID != id || !listed.Items[0].Starred {
		t.Fatalf("read_list starred: %s", page)
	}

	if unstarred, text, failed := f.updateItem(t, token, "unstar", map[string]any{"id": id, "quote": "star the vendor review"}); failed || unstarred.Item.Starred || unstarred.Item.StarredAt != "" {
		t.Fatalf("unstar: %s", text)
	}
	page, _ = f.tool(t, token, "read_list", map[string]any{"starred": true})
	if strings.Contains(page, id) {
		t.Fatalf("read_list starred after unstar: %s", page)
	}
}
