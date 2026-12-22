package httpapi

import (
	"encoding/json"
	"reflect"
	"strings"
	"testing"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// A session in a workspace records the person's decisions on an item homed
// there with op decide: only from the person's own words in the
// conversation, with a later one superseding an earlier one. Older sessions
// can supply acceptance criteria, which are stored as planned deliverables.
func TestWorkspaceSessionRecordsDecisionsAndDeliverables(t *testing.T) {
	t.Parallel()
	f := newAssistantFixture(t)
	agent := defaultAssistantOf(t, f.server, f.aliceID)
	session := f.startSession(t, "ws_alice", "", "reply in group chats with an emoji only, no text line")
	token := f.mint(t, session.ID)

	added, text, failed := f.updateItem(t, token, "add", map[string]any{"text": "Channel replies", "quote": "reply in group chats with an emoji only"})
	if failed {
		t.Fatalf("add: %s", text)
	}
	id := added.Item.ID

	if _, text, failed := f.updateItem(t, token, "decide", map[string]any{"id": id, "decision": "Ship on Friday", "quote": "ship it on Friday"}); !failed || !strings.Contains(text, "not recorded") {
		t.Fatalf("a decision from words the person did not write: %s", text)
	}
	if _, text, failed := f.updateItem(t, token, "update", map[string]any{"id": id, "decision": "x", "quote": "emoji only"}); !failed || !strings.Contains(text, "belong to op decide") {
		t.Fatalf("a decision through update: %s", text)
	}
	text, failed = f.tool(t, token, "update_list", map[string]any{"op": "decide", "item": map[string]any{"id": id, "decision": "Post a short text line", "quote": "reply in group chats"}})
	var first struct {
		DecisionID string `json:"decisionId"`
	}
	if err := json.Unmarshal([]byte(text), &first); failed || err != nil || first.DecisionID == "" {
		t.Fatalf("decide: %s", text)
	}
	if _, text, failed := f.updateItem(t, token, "decide", map[string]any{"id": id, "decision": "React with an emoji, no text", "quote": "an emoji only, no text line", "supersedes": first.DecisionID}); failed {
		t.Fatalf("a superseding decision: %s", text)
	}
	var decided []store.PersonalAgentItemEvent
	for _, event := range f.itemEvents(t, agent.ID, id) {
		if event.Kind == store.PersonalAgentItemEventDecided {
			decided = append(decided, event)
		}
	}
	if len(decided) != 2 || decided[0].Actor != store.PersonalAgentActorSession || decided[1].Detail == nil || decided[1].Detail.Supersedes != first.DecisionID {
		t.Fatalf("decided events = %+v", decided)
	}

	current, err := f.server.store.GetPersonalAgentItem(t.Context(), agent.ID, id)
	if err != nil {
		t.Fatal(err)
	}
	plan := map[string]any{"mode": "record", "progress": "working", "outcome": "Group replies stay quiet", "acceptance": []string{"No text line when blocked", "Details reach the person"}}
	planned, text, failed := f.updateItem(t, token, "update", map[string]any{"id": id, "revision": current.Revision, "plan": plan, "quote": "reply in group chats"})
	if failed || planned.Item.Plan == nil || len(planned.Item.Plan.Deliverables) != 2 ||
		planned.Item.Plan.Deliverables[0].Text != "No text line when blocked" ||
		planned.Item.Plan.Deliverables[1].DoneWhen != "Details reach the person" ||
		planned.Item.Plan.Deliverables[0].UpdatedAt == "" || planned.Item.Plan.Deliverables[0].CreatedAt != "" || planned.Item.Plan.Deliverables[0].CreatedBy != nil || strings.Contains(text, `"acceptance"`) {
		t.Fatalf("a plan with acceptance: %s", text)
	}
	moved, text, failed := f.updateItem(t, token, "update", map[string]any{"id": id, "revision": planned.Item.Revision,
		"plan": map[string]any{"mode": "record", "progress": "review", "nextAction": "check on dev"}, "quote": "reply in group chats", "note": "Ready for you to check on dev."})
	if failed || moved.Item.Plan == nil || !reflect.DeepEqual(moved.Item.Plan.Deliverables, planned.Item.Plan.Deliverables) || moved.Item.Plan.Outcome == nil || *moved.Item.Plan.Outcome != "Group replies stay quiet" {
		t.Fatalf("a plan without acceptance kept %s", text)
	}
	page, failed := f.tool(t, token, "read_list", map[string]any{"workspaceId": "ws_alice"})
	var listed struct {
		Items []struct {
			ID           string                               `json:"id"`
			Outcome      string                               `json:"outcome"`
			Deliverables []store.PersonalAgentItemDeliverable `json:"deliverables"`
		} `json:"items"`
	}
	if failed || json.Unmarshal([]byte(page), &listed) != nil || len(listed.Items) != 1 ||
		listed.Items[0].ID != id || listed.Items[0].Outcome != "Group replies stay quiet" ||
		!reflect.DeepEqual(listed.Items[0].Deliverables, planned.Item.Plan.Deliverables) || strings.Contains(page, `"plan"`) {
		t.Fatalf("read_list deliverables: %s", page)
	}
	// DEV-406: deliverables are in effect once written; an agent drops them
	// with a reason instead of clearing the list.
	if _, text, failed := f.updateItem(t, token, "update", map[string]any{"id": id, "revision": moved.Item.Revision,
		"plan": map[string]any{"mode": "record", "progress": "review", "deliverables": []any{}, "acceptance": []string{"Superseded"}}, "quote": "reply in group chats"}); !failed || !strings.Contains(text, "cannot be removed") {
		t.Fatalf("an agent cleared deliverables in effect: %s", text)
	}
	cleared, text, failed := f.updateItem(t, token, "update", map[string]any{"id": id, "revision": moved.Item.Revision,
		"plan": map[string]any{"mode": "record", "progress": "review", "outcome": ""}, "quote": "reply in group chats"})
	if failed || cleared.Item.Plan == nil || len(cleared.Item.Plan.Deliverables) != 2 || cleared.Item.Plan.Outcome != nil {
		t.Fatalf("an explicitly cleared outcome: %s", text)
	}
	long := strings.Repeat("x", 501)
	if _, text, failed := f.updateItem(t, token, "update", map[string]any{"id": id, "revision": cleared.Item.Revision,
		"plan": map[string]any{"mode": "record", "progress": "review", "deliverables": []map[string]string{{"text": "A report", "doneWhen": long, "state": "planned"}}}}); !failed || !strings.Contains(text, "plan.deliverables[0].doneWhen") {
		t.Fatalf("an over-long doneWhen: %s", text)
	}
}
