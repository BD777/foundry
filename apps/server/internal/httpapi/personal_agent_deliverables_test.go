package httpapi

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"testing"

	"github.com/foundry-dev/foundry/apps/server/internal/personalagent/assistant"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

func TestItemDeliverableTrustLifecycle(t *testing.T) {
	t.Parallel()
	f := newAssistantFixture(t)
	ctx := t.Context()
	agent := defaultAssistantOf(t, f.server, f.aliceID)
	deliverer := f.startSession(t, "ws_alice", "", "Write the report")
	token := f.mint(t, deliverer.ID)
	verifier, err := f.server.store.CreateAgentSession(ctx, store.CreateAgentSessionInput{
		WorkspaceID: "ws_alice", Provider: "claude", AgentID: "agent_ws_alice", Prompt: "Check the report",
		CreatedByUserID: f.aliceID, Source: store.SessionSourceVerification, Verification: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	verifyToken := f.mint(t, verifier.ID)
	item, err := f.server.store.AddPersonalAgentItem(ctx, store.PersonalAgentActorAssistant, store.PersonalAgentListItem{
		UserID: f.aliceID, AssistantID: agent.ID, Text: "Write the report", HomeWorkspaceID: "ws_alice", WritingSessionID: deliverer.ID,
		Plan: &store.PersonalAgentItemPlan{Mode: "execute", Progress: "working", Deliverables: []store.PersonalAgentItemDeliverable{
			{Text: "Report", DoneWhen: "Includes totals", State: "planned", CreatedAt: "spoof", CreatedBy: &store.PersonalAgentItemDeliverableCreator{Kind: "person"}},
			{Text: "Appendix", DoneWhen: "Appendix", State: "planned"},
		}},
	})
	if err != nil {
		t.Fatal(err)
	}
	created := item.Plan.Deliverables[0]
	if created.CreatedAt != item.CreatedAt || created.CreatedBy == nil || created.CreatedBy.Kind != "session" || created.CreatedBy.SessionID != deliverer.ID {
		t.Fatalf("new deliverable provenance = %+v", created)
	}
	id := item.ID
	if _, text, failed := f.updateItem(t, verifyToken, "verify", map[string]any{"id": id}); !failed {
		t.Fatalf("unlinked verifier reached the item writer: %s", text)
	}
	if err := f.server.store.LinkPersonalAgentItemHelper(ctx, store.PersonalAgentActorSession, agent.ID, id, verifier.ID); err != nil {
		t.Fatal(err)
	}
	if _, text, failed := f.updateItem(t, verifyToken, "update", map[string]any{"id": id, "status": "done"}); !failed || !strings.Contains(text, "op verify") {
		t.Fatalf("linked verifier reached the item editor: %s", text)
	}
	other := addItem(t, f, agent, "An unrelated item", store.PersonalAgentItemOwnerAssistant)
	page, failed := f.tool(t, verifyToken, "read_list", nil)
	if failed || !strings.Contains(page, id) || strings.Contains(page, other.ID) {
		t.Fatalf("verifier read_list scope = %s", page)
	}

	read := func() store.PersonalAgentItemDeliverable {
		t.Helper()
		var err error
		item, err = f.server.store.GetPersonalAgentItem(ctx, agent.ID, id)
		if err != nil {
			t.Fatal(err)
		}
		return item.Plan.Deliverables[0]
	}
	base := "/api/personal-agent/items/" + id
	action := func(kind, deliverableID, text string, revision int64, want int) {
		t.Helper()
		path := base + "/deliverables/" + kind
		body := fmt.Sprintf(`{"revision":%d,"deliverableId":%q,"text":%q}`, revision, deliverableID, text)
		expectStatus(t, doAuthCall(t, f.handler, f.as(f.alice, http.MethodPost, path, body)), want, kind)
	}
	for _, kind := range []string{"confirm", "accept", "reject"} {
		expectStatus(t, doAuthCall(t, f.handler, authCall{method: http.MethodPost, path: base + "/deliverables/" + kind, body: `{}`,
			headers: map[string]string{"Authorization": "Bearer " + token}}), http.StatusForbidden, kind+" with a session token")
	}
	action("confirm", "", "", item.Revision, http.StatusOK)
	d := read()
	if d.ConfirmedAt == "" || item.Plan.Deliverables[1].ConfirmedAt == "" {
		t.Fatal("confirm all did not confirm both drafts")
	}
	action("confirm", "d1", "", item.Revision-1, http.StatusConflict)
	action("accept", "d1", "", item.Revision, http.StatusBadRequest)

	set := func(deliverables []store.PersonalAgentItemDeliverable, refusal string) {
		t.Helper()
		_, response, failed := f.updateItem(t, token, "update", map[string]any{"id": id, "revision": item.Revision, "plan": map[string]any{"mode": "execute", "progress": "working", "deliverables": deliverables}})
		if failed != (refusal != "") || !strings.Contains(response, refusal) {
			t.Fatalf("update: want %q, got %s", refusal, response)
		}
	}
	change := func(next store.PersonalAgentItemDeliverable, refusal string) {
		t.Helper()
		set([]store.PersonalAgentItemDeliverable{next, item.Plan.Deliverables[1]}, refusal)
	}
	set([]store.PersonalAgentItemDeliverable{}, "cannot be removed")
	d.DoneWhen = "Includes quarterly totals"
	change(d, "changeReason")
	appendix := item.Plan.Deliverables[1]
	appendix.State = "dropped"
	set([]store.PersonalAgentItemDeliverable{read(), appendix}, "changeReason")
	d.ChangeReason = "The person asked for quarterly figures"
	change(d, "")
	d = read()
	if d.ConfirmedAt != "" || d.ChangeReason != "" {
		t.Fatalf("revised contract = %+v", d)
	}

	d.State = "delivered"
	change(d, "refs or conclusion")
	d.Conclusion = "Quarterly totals are 8, 13, 21 and 34."
	d.CreatedAt = "spoof again"
	d.CreatedBy = &store.PersonalAgentItemDeliverableCreator{Kind: "person"}
	d.AcceptedAt = "spoof"
	d.ConfirmedAt = "spoof"
	d.Verification = &store.PersonalAgentItemDeliverableVerification{Verdict: "passed"}
	change(d, "")
	d = read()
	if d.AcceptedAt != "" || d.ConfirmedAt != "" || d.Verification != nil || d.DeliveredBySessionID != deliverer.ID || d.UpdatedAt == "" {
		t.Fatalf("delivered result = %+v", d)
	}
	if d.CreatedAt != created.CreatedAt || d.CreatedBy == nil || *d.CreatedBy != *created.CreatedBy {
		t.Fatalf("delivery overwrote creation provenance = %+v", d)
	}

	verify := func(token, refusal string) {
		t.Helper()
		_, response, failed := f.updateItem(t, token, "verify", map[string]any{"id": id, "revision": item.Revision, "deliverableId": "d1",
			"verification": map[string]any{"verdict": "passed", "method": "Recomputed the totals", "conclusion": "All four figures match."}})
		if failed != (refusal != "") || !strings.Contains(response, refusal) {
			t.Fatalf("verify: want %q, got %s", refusal, response)
		}
	}
	verify(token, "different session")
	verify(verifyToken, "")
	d = read()
	if d.Verification == nil || d.Verification.VerifierSessionID != verifier.ID || d.VerificationStale {
		t.Fatalf("verification = %+v (stale %t)", d.Verification, d.VerificationStale)
	}
	d.Note = "Ready to send"
	change(d, "")
	d = read()
	if d.VerificationStale {
		t.Fatal("a note change invalidated evidence")
	}
	d.Refs = []store.PersonalAgentItemDeliverableRef{{Kind: "file", Ref: "report.md"}}
	change(d, "")
	d = read()
	if !d.VerificationStale {
		t.Fatal("an evidence change failed to stale the recorded verdict")
	}
	page, failed = f.tool(t, token, "read_list", nil)
	var listed struct {
		Items []struct {
			ID           string `json:"id"`
			Deliverables []struct {
				store.PersonalAgentItemDeliverable
				HelpersEndedSinceUpdate *int `json:"helpersEndedSinceUpdate"`
			} `json:"deliverables"`
		} `json:"items"`
	}
	if failed || json.Unmarshal([]byte(page), &listed) != nil || len(listed.Items) == 0 || listed.Items[0].ID != id {
		t.Fatalf("read_list: %s", page)
	}
	deliverables := listed.Items[0].Deliverables
	if len(deliverables) != 2 || !deliverables[0].VerificationStale || deliverables[0].Conclusion != d.Conclusion || deliverables[0].CreatedAt != created.CreatedAt ||
		deliverables[0].CreatedBy == nil || *deliverables[0].CreatedBy != *created.CreatedBy ||
		deliverables[0].HelpersEndedSinceUpdate == nil || *deliverables[0].HelpersEndedSinceUpdate != 0 || deliverables[1].ConfirmedAt == "" {
		t.Fatalf("read_list deliverables: %s", page)
	}
	action("accept", "d1", "", item.Revision, http.StatusOK)
	d = read()
	if d.AcceptedAt == "" {
		t.Fatal("person acceptance timestamp missing")
	}
	action("reject", "d1", " ", item.Revision, http.StatusBadRequest)
	action("reject", "d1", "Please reconcile the Q4 number.", item.Revision, http.StatusOK)
	d = read()
	if d.State != "in_progress" || d.AcceptedAt != "" || d.Rejection != "Please reconcile the Q4 number." || d.RejectedAt == "" {
		t.Fatalf("returned deliverable = %+v", d)
	}
	inbox, err := f.server.assistant.ListConversationInbox(ctx, agent, id)
	if err != nil || len(inbox) != 1 || inbox[0].Text != d.Rejection || inbox[0].Channel != assistant.HomeInboxChannel || inbox[0].ItemID != id {
		t.Fatalf("item conversation messages = %+v (%v)", inbox, err)
	}
	_, response, failed := f.updateItem(t, token, "update", map[string]any{"id": id, "revision": item.Revision, "status": "done"})
	if !failed || !strings.Contains(response, "item.reason") {
		t.Fatalf("agent close without the reason = %s", response)
	}
	expectStatus(t, doAuthCall(t, f.handler, f.as(f.alice, http.MethodPut, base, `{"status":"done"}`)), http.StatusBadRequest, "person close needs a reason")
	expectStatus(t, doAuthCall(t, f.handler, f.as(f.alice, http.MethodPut, base, `{"status":"done","reason":"Appendix moved to another item"}`)), http.StatusOK, "close with a reason")

	events := f.itemEvents(t, agent.ID, id)
	raw, err := json.Marshal(events)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{
		"deliverables_updated", "deliverable_confirmed", "deliverable_verified", "deliverable_accepted", "deliverable_rejected",
		`"beforeDoneWhen":"Includes totals"`, `"afterDoneWhen":"Includes quarterly totals"`, "The person asked for quarterly figures",
		"Please reconcile the Q4 number.", "Appendix moved to another item",
	} {
		if !strings.Contains(string(raw), want) {
			t.Fatalf("timeline missing %q: %s", want, raw)
		}
	}
}

func TestItemDeliverableMCPHints(t *testing.T) {
	for _, tool := range remoteMCPTools {
		if tool.name == "update_list" {
			body := string(tool.definition)
			for _, want := range []string{"changeReason", "unfinished deliverables", "op verify", "Only the person confirms", "refs or a conclusion"} {
				if !strings.Contains(body, want) {
					t.Errorf("update_list hint missing %q", want)
				}
			}
			return
		}
	}
	t.Fatal("update_list tool missing")
}

func TestItemDeliverableRejectionDispatchesPersonMessage(t *testing.T) {
	t.Parallel()
	f := newDigestFixture(t)
	ctx := t.Context()
	agent := defaultAssistantOf(t, f.server, f.aliceID)
	item, err := f.server.store.AddPersonalAgentItem(ctx, store.PersonalAgentActorAssistant, store.PersonalAgentListItem{
		UserID: f.aliceID, AssistantID: agent.ID, Text: "Write a report",
		Plan: &store.PersonalAgentItemPlan{Mode: "execute", Progress: "review", Deliverables: []store.PersonalAgentItemDeliverable{
			{Text: "Report", DoneWhen: "Includes totals", State: "delivered", Conclusion: "Totals are 10 and 11."},
		}},
	})
	if err != nil {
		t.Fatal(err)
	}
	const words = "Please reconcile the second total."
	_, err = f.server.assistant.ActOnDeliverable(ctx, agent, item.ID, "reject", store.PersonalAgentItemDeliverableActionInput{
		Revision: int(item.Revision), DeliverableID: "d1", Text: words,
	})
	if err != nil {
		t.Fatal(err)
	}
	f.server.assistant.DrainInbox(ctx)
	run := f.daemon.nextChatRun()
	saved, err := f.db.GetAgentSession(ctx, run.Session.ID)
	if err != nil || saved.Input.Prompt != words || run.AssistantConversation != wsAssistantItemConversation {
		t.Fatalf("native item message = %q, mode %q (%v)", saved.Input.Prompt, run.AssistantConversation, err)
	}
	latest, err := f.server.store.GetPersonalAgentItem(ctx, agent.ID, item.ID)
	if err != nil || latest.HolderSessionID != run.Session.ID {
		t.Fatalf("item conversation holder = %q (%v)", latest.HolderSessionID, err)
	}
}
