package httpapi

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

func TestAssistantSettlesItemsWithoutAQuote(t *testing.T) {
	t.Parallel()
	f := newAssistantFixture(t)
	agent := defaultAssistantOf(t, f.server, f.aliceID)
	item := addItem(t, f, agent, "Check the release test", store.PersonalAgentItemOwnerAssistant)
	update := func(fields map[string]any) (itemToolAnswer, string, bool) {
		t.Helper()
		fields["id"] = item.ID
		return f.updateItem(t, f.token, "update", fields)
	}
	evidence := map[string]any{
		"mode": "record", "progress": "review", "evidence": []map[string]any{{
			"kind": "url", "ref": "https://example.invalid/runs/1", "summary": "The release check passed",
			"observedAt": time.Now().UTC().Format(time.RFC3339),
		}},
	}
	for _, refusal := range []struct {
		fields map[string]any
		want   string
	}{
		{map[string]any{"status": "done"}, "record completion evidence"},
		{map[string]any{"status": "dropped"}, "item.reason is required"},
		{map[string]any{"text": "Rewrite the person's words"}, "item.quote is required"},
	} {
		if _, reply, failed := update(refusal.fields); !failed || !strings.Contains(reply, refusal.want) {
			t.Fatalf("%v should fail with %q, got %s", refusal.fields, refusal.want, reply)
		}
	}
	if _, reply, failed := update(map[string]any{"plan": map[string]any{"mode": "record", "progress": "working"}}); failed {
		t.Fatalf("write progress without a quote: %s", reply)
	}
	args := askArgs("Which release?", "First release", "Second release")
	args["itemId"] = item.ID
	text, failed := f.tool(t, f.token, "needs_you", args)
	var asked struct {
		Asked needsYouLine `json:"asked"`
	}
	if failed || json.Unmarshal([]byte(text), &asked) != nil || asked.Asked.ID == "" {
		t.Fatalf("open a decision for the item: %s", text)
	}
	// Completion evidence does not settle an unanswered request.
	if _, reply, failed := update(map[string]any{"status": "done", "plan": evidence}); !failed || !strings.Contains(reply, "1 unanswered request") {
		t.Fatalf("an unanswered request should block completion: %s", reply)
	}
	if reply, failed := f.tool(t, f.token, "needs_you", map[string]any{"op": "resolve", "itemId": asked.Asked.ID}); failed {
		t.Fatalf("withdraw the request: %s", reply)
	}
	saved, reply, failed := update(map[string]any{"status": "done", "plan": evidence, "note": "The release check passed."})
	if failed || saved.Item.Status != store.PersonalAgentItemDone || saved.Item.ClosedAt == "" || len(saved.Item.Plan.Evidence) != 1 {
		t.Fatalf("complete with evidence and no quote: %s", reply)
	}
	if _, reply, failed := update(map[string]any{"status": "open"}); !failed || !strings.Contains(reply, "item.reason is required") {
		t.Fatalf("agent reopen without a reason: %s", reply)
	}

	// The person's Reopen action uses the edit API and requires only
	// status=open, as it did before the agent's reason requirement.
	response := doAuthCall(t, f.handler, f.as(f.alice, http.MethodPut, "/api/personal-agent/items/"+item.ID, `{"status":"open"}`))
	expectStatus(t, response, http.StatusOK, "reopen through the person's edit API")

	for _, change := range []struct{ status, reason string }{
		{store.PersonalAgentItemDropped, "The release was canceled."},
		{store.PersonalAgentItemOpen, "The release is back on."},
	} {
		saved, reply, failed := update(map[string]any{"status": change.status, "reason": change.reason})
		if failed || saved.Item.Status != change.status {
			t.Fatalf("change status with a reason: %s", reply)
		}
	}
	events := eventsOfKind(t, f, agent.ID, item.ID, store.PersonalAgentItemEventStatusChanged)
	if len(events) != 4 || events[0].Actor != store.PersonalAgentActorAssistant || events[0].Detail.To != "done" ||
		events[1].Actor != store.PersonalAgentActorPerson || events[1].Detail.To != "open" ||
		events[2].Actor != store.PersonalAgentActorAssistant || events[2].Detail.Reason != "The release was canceled." ||
		events[3].Actor != store.PersonalAgentActorAssistant || events[3].Detail.Reason != "The release is back on." {
		t.Fatalf("unexpected status timeline: %+v", events)
	}
}
