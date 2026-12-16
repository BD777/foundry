package httpapi

import (
	"context"
	"encoding/json"
	"net/http"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/sessions"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// A helper's end puts an idle fact next to its report. Once the follower
// records what the report brought, the fact is old news: it must not start a
// second turn that reads "no helper running" and closes the item.
func TestItemIdleFactSettlesOnceFollowerRecordsProgress(t *testing.T) {
	t.Parallel()
	f := newAssistantFixture(t)
	ctx := context.Background()
	agent := defaultAssistantOf(t, f.server, f.aliceID)
	item := addItem(t, f, agent, "Research the item page", store.PersonalAgentItemOwnerAssistant)
	holder := f.startSession(t, "ws_alice", "", "follow the research")
	if _, _, err := f.server.store.ClaimPersonalAgentItem(ctx, store.PersonalAgentActorSession, agent.ID, item.ID, holder.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := f.server.store.StartAgentSession(ctx, holder.ID); err != nil {
		t.Fatal(err)
	}
	helper, _ := itemHelper(t, f, agent, item.ID, "research helper", false)
	ended := completeIdleItemHelper(t, f.server, helper)
	childReportReactions{f.server}.SessionChanged(ctx, sessions.Completed, ended)
	facts := idleFacts(t, f.server, holder.ID)
	if len(facts) != 1 {
		t.Fatalf("helper end queued %d idle facts, want 1", len(facts))
	}
	for _, field := range []string{"No helper running.", "Last recorded progress:"} {
		if !strings.Contains(facts[0].Prompt, field) {
			t.Errorf("fact lacks %q: %s", field, facts[0].Prompt)
		}
	}
	for _, leading := range []string{"marks an item done", "dropped with a reason", "Tools, where available"} {
		if strings.Contains(facts[0].Prompt, leading) {
			t.Errorf("fact steers the follower with %q: %s", leading, facts[0].Prompt)
		}
	}

	// The follower's turn on the report records the result and the next step.
	time.Sleep(2 * time.Millisecond)
	current, err := f.server.store.GetPersonalAgentItem(ctx, agent.ID, item.ID)
	if err != nil {
		t.Fatal(err)
	}
	current.Summary = "Research delivered; waiting for the person's review before building."
	current.Plan = &store.PersonalAgentItemPlan{Mode: "execute", Progress: "working", NextAction: "Build after the person reviews"}
	if _, err := f.server.store.SavePersonalAgentItem(ctx, store.PersonalAgentActorAssistant, current); err != nil {
		t.Fatal(err)
	}
	if _, err := f.server.store.CompleteAgentSession(ctx, holder.ID, "Here is the research.", "native-holder"); err != nil {
		t.Fatal(err)
	}
	f.server.sessionService.PumpInbox(ctx)
	got, found, err := f.server.store.SessionInboxItem(ctx, holder.ID, facts[0].InputID)
	if err != nil || !found {
		t.Fatalf("read the fact: found=%v err=%v", found, err)
	}
	if got.State != store.InboxConsumed || got.Reason != "item_progressed" {
		t.Fatalf("fact after recorded progress = %s/%q, want consumed/item_progressed", got.State, got.Reason)
	}
	after, err := f.server.store.GetAgentSession(ctx, holder.ID)
	if err != nil {
		t.Fatal(err)
	}
	if after.Status != "completed" {
		t.Fatalf("the stale fact woke the follower: %s", after.Status)
	}
}

// An item handed to the person for review waits on them: neither a helper's
// end nor the sweep gives its follower an idle fact.
func TestItemIdleFactSkipsItemInReview(t *testing.T) {
	t.Parallel()
	f := newAssistantFixture(t)
	ctx := context.Background()
	agent := defaultAssistantOf(t, f.server, f.aliceID)
	item := addItem(t, f, agent, "Design review", store.PersonalAgentItemOwnerAssistant)
	item.Plan = &store.PersonalAgentItemPlan{Mode: "execute", Progress: "review", NextAction: "Implement once the person approves the design"}
	item, err := f.server.store.SavePersonalAgentItem(ctx, store.PersonalAgentActorAssistant, item)
	if err != nil {
		t.Fatal(err)
	}
	holder := f.startSession(t, "ws_alice", "", "follow the design")
	if _, _, err := f.server.store.ClaimPersonalAgentItem(ctx, store.PersonalAgentActorSession, agent.ID, item.ID, holder.ID); err != nil {
		t.Fatal(err)
	}
	helper, _ := itemHelper(t, f, agent, item.ID, "verifier", false)
	completeIdleItemHelper(t, f.server, helper)
	f.server.sweepIdleItems(ctx, time.Now().Add(48*time.Hour))
	f.server.pumpItemSignals(ctx)
	if facts := idleFacts(t, f.server, holder.ID); len(facts) != 0 {
		t.Fatalf("an item in review got idle facts: %v", facts)
	}
	if waiting, err := f.server.store.WaitingPersonalAgentItemSignals(ctx, agent.ID, item.ID); err != nil || len(waiting) != 0 {
		t.Fatalf("an item in review kept idle signals: %v (%v)", waiting, err)
	}
}

func TestItemIdleFactStatesThePlan(t *testing.T) {
	t.Parallel()
	fact := itemIdleFact(store.IdlePersonalAgentItem{
		PersonalAgentItemRef: store.PersonalAgentItemRef{ItemID: "pai_x"}, Text: "Ship it", LastProgressAt: "2026-12-14T09:04:15Z",
	}, &store.PersonalAgentItemPlan{Progress: "working", NextAction: "Implement after review", Deliverables: []store.PersonalAgentItemDeliverable{
		{ID: "d1", State: store.PersonalAgentItemDeliverableStateDelivered},
		{ID: "d2", State: store.PersonalAgentItemDeliverableStateDelivered, AcceptedAt: "2026-12-14T09:00:00Z"},
		{ID: "d3", State: store.PersonalAgentItemDeliverableStatePlanned},
	}}, 0)
	for _, want := range []string{"Progress: working.", "Next action: Implement after review", "Deliverables: 1 planned, 2 delivered (1 accepted by the person).", "Last recorded progress: 2026-12-14T09:04:15Z."} {
		if !strings.Contains(fact, want) {
			t.Errorf("fact lacks %q:\n%s", want, fact)
		}
	}
}

// A question about an item shows the documents its delivered deliverables
// already produced, placed in the workspace that holds them; an item with
// none gives the card none.
func TestNeedsYouAskPointsToTheItemsDocuments(t *testing.T) {
	t.Parallel()
	f := newAssistantFixture(t)
	ctx := context.Background()
	agent := defaultAssistantOf(t, f.server, f.aliceID)
	item := addItem(t, f, agent, "Hive plan", store.PersonalAgentItemOwnerAssistant)
	helper, _ := itemHelper(t, f, agent, item.ID, "hive research", true)
	item.HomeWorkspaceID = "ws_alice"
	item.Plan = &store.PersonalAgentItemPlan{Mode: "execute", Progress: "working", Deliverables: []store.PersonalAgentItemDeliverable{
		{ID: "d1", Text: "Report", DoneWhen: "- written", State: store.PersonalAgentItemDeliverableStateDelivered, Refs: []store.PersonalAgentItemDeliverableRef{
			{Kind: store.PersonalAgentItemDeliverableRefKindSession, Ref: helper.ID},
			{Kind: store.PersonalAgentItemDeliverableRefKindFile, Ref: "recon/SUMMARY.md", Label: "Report"},
		}},
		{ID: "d2", Text: "Drafts", DoneWhen: "- drafted", State: store.PersonalAgentItemDeliverableStateDelivered, Refs: []store.PersonalAgentItemDeliverableRef{
			{Kind: store.PersonalAgentItemDeliverableRefKindSession, Ref: helper.ID},
		}},
		{ID: "d3", Text: "Next", DoneWhen: "- built", State: store.PersonalAgentItemDeliverableStatePlanned, Refs: []store.PersonalAgentItemDeliverableRef{
			{Kind: store.PersonalAgentItemDeliverableRefKindFile, Ref: "plan/NEXT.md"},
		}},
	}}
	item.Revision = 0
	if _, err := f.server.store.SavePersonalAgentItem(ctx, store.PersonalAgentActorAssistant, item); err != nil {
		t.Fatal(err)
	}

	ask := askArgs("Go with the recommended plan?", "Yes", "Not yet")
	ask["itemId"] = item.ID
	text, failed := f.tool(t, f.token, "needs_you", ask)
	if failed {
		t.Fatalf("ask: %s", text)
	}
	var answer struct {
		Refs []store.PersonalAgentItemDeliverableRef `json:"refs"`
		Item json.RawMessage                         `json:"item"`
	}
	if err := json.Unmarshal([]byte(text), &answer); err != nil {
		t.Fatalf("ask answer %s: %v", text, err)
	}
	if len(answer.Refs) != 1 || answer.Refs[0].Ref != "recon/SUMMARY.md" || answer.Refs[0].WorkspaceID != "ws_alice" || answer.Refs[0].Label != "Report" {
		t.Fatalf("card documents = %+v, want the delivered report in ws_alice", answer.Refs)
	}
	if answer.Item != nil {
		t.Fatalf("the ask answered judgements about the item: %s", text)
	}
	pending, err := f.server.store.ListPendingItems(ctx, f.aliceID, []string{store.PendingOpen}, "", 50)
	if err != nil {
		t.Fatal(err)
	}
	var card *store.PendingItem
	for i := range pending {
		if pending[i].Source == store.PendingSourceAssistantQuestion && pending[i].WaitItemID == item.ID {
			card = &pending[i]
		}
	}
	if card == nil || len(card.Refs) != 1 || card.Refs[0].WorkspaceID != "ws_alice" {
		t.Fatalf("stored card refs = %+v", card)
	}

	explicit := askArgs("Which draft goes first?", "Mine", "Theirs")
	explicit["itemId"] = item.ID
	explicit["refs"] = []map[string]any{
		{"kind": "file", "ref": "recon/MSG.md", "label": "Message drafts"},
		{"kind": "file", "ref": "recon/MSG.md", "label": "Message drafts"},
		{"kind": "url", "ref": "https://example.test/doc"},
	}
	text, failed = f.tool(t, f.token, "needs_you", explicit)
	if failed {
		t.Fatalf("ask with refs: %s", text)
	}
	if err := json.Unmarshal([]byte(text), &answer); err != nil {
		t.Fatal(err)
	}
	if len(answer.Refs) != 2 || answer.Refs[0].Ref != "recon/MSG.md" || answer.Refs[0].WorkspaceID != "ws_alice" || answer.Refs[1].Kind != store.PersonalAgentItemDeliverableRefKindURL {
		t.Fatalf("explicit refs = %+v, want the file (placed, once) and the link", answer.Refs)
	}
	session := askArgs("Read the helper's comparison?", "a", "b")
	session["refs"] = []map[string]any{{"kind": "session", "ref": "sess_helper", "workspaceId": "ws_alice"}}
	text, failed = f.tool(t, f.token, "needs_you", session)
	var kept struct {
		Refs []store.PersonalAgentItemDeliverableRef `json:"refs"`
	}
	if failed || json.Unmarshal([]byte(text), &kept) != nil || len(kept.Refs) != 1 ||
		kept.Refs[0].Kind != store.PersonalAgentItemDeliverableRefKindSession || kept.Refs[0].WorkspaceID != "" {
		t.Fatalf("a session ref with a workspace = %s (failed %v), want it kept without the workspace", text, failed)
	}
	bad := askArgs("Bad ref?", "a", "b")
	bad["refs"] = []map[string]any{{"kind": "doc", "ref": "x"}}
	if text, failed := f.tool(t, f.token, "needs_you", bad); !failed {
		t.Fatalf("an unknown ref kind was accepted: %s", text)
	}
}

// A report row reads the helper's whole final answer as it stood when the
// report was sent.
func TestAgentSessionAnswerAtReadsTheWholeAnswer(t *testing.T) {
	t.Parallel()
	f := newAssistantFixture(t)
	ctx := context.Background()
	helper := f.startSession(t, "ws_alice", "", "write the report")
	if _, err := f.server.store.StartAgentSession(ctx, helper.ID); err != nil {
		t.Fatal(err)
	}
	long := "## Report\n\n" + strings.Repeat("一段很长的调研结论。", 400)
	if _, err := f.server.store.CompleteAgentSession(ctx, helper.ID, long, "native-report"); err != nil {
		t.Fatal(err)
	}
	at := time.Now().UTC().Format(time.RFC3339Nano)
	code, body := f.httpIssueCall(t, http.MethodGet, "/api/agent-sessions/"+helper.ID+"/answer?at="+url.QueryEscape(at), "")
	if code != http.StatusOK || body["text"] != long {
		t.Fatalf("answer = %d %v", code, len(body))
	}
	early := time.Now().Add(-time.Hour).UTC().Format(time.RFC3339Nano)
	if code, _ := f.httpIssueCall(t, http.MethodGet, "/api/agent-sessions/"+helper.ID+"/answer?at="+url.QueryEscape(early), ""); code != http.StatusNotFound {
		t.Fatalf("answer before it was written = %d, want 404", code)
	}
	if code, _ := f.httpIssueCall(t, http.MethodGet, "/api/agent-sessions/"+helper.ID+"/answer?at=yesterday", ""); code != http.StatusBadRequest {
		t.Fatalf("unreadable time = %d, want 400", code)
	}
}

func TestNeedsYouAskWithoutDocumentsAddsNone(t *testing.T) {
	t.Parallel()
	f := newAssistantFixture(t)
	ctx := context.Background()
	agent := defaultAssistantOf(t, f.server, f.aliceID)
	item := addItem(t, f, agent, "Pick a plan", store.PersonalAgentItemOwnerAssistant)
	helper, _ := itemHelper(t, f, agent, item.ID, "plan comparison", true)
	item.HomeWorkspaceID = "ws_alice"
	item.Plan = &store.PersonalAgentItemPlan{Mode: "execute", Progress: "working", Deliverables: []store.PersonalAgentItemDeliverable{
		{ID: "d1", Text: "Comparison", DoneWhen: "- compared", State: store.PersonalAgentItemDeliverableStateDelivered,
			Conclusion: "A is cheaper, B is faster.", Refs: []store.PersonalAgentItemDeliverableRef{{Kind: store.PersonalAgentItemDeliverableRefKindSession, Ref: helper.ID}}},
	}}
	if _, err := f.server.store.SavePersonalAgentItem(ctx, store.PersonalAgentActorAssistant, item); err != nil {
		t.Fatal(err)
	}
	ask := askArgs("A or B?", "A", "B")
	ask["itemId"] = item.ID
	text, failed := f.tool(t, f.token, "needs_you", ask)
	if failed || strings.Contains(text, `"refs":[{`) {
		t.Fatalf("ask without documents = %s (failed %v), want no refs", text, failed)
	}
	pending, err := f.server.store.ListPendingItems(ctx, f.aliceID, []string{store.PendingOpen}, "", 50)
	if err != nil {
		t.Fatal(err)
	}
	for _, card := range pending {
		if card.WaitItemID == item.ID && len(card.Refs) != 0 {
			t.Fatalf("card refs = %+v, want none", card.Refs)
		}
	}
}

// Saving only the plan (progress, next action) moves the item as surely as
// a summary does: the fact taken before it is old news.
func TestItemIdleFactSettlesOnPlanOnlySave(t *testing.T) {
	t.Parallel()
	f := newAssistantFixture(t)
	ctx := context.Background()
	agent := defaultAssistantOf(t, f.server, f.aliceID)
	item := addItem(t, f, agent, "Wait for the review", store.PersonalAgentItemOwnerAssistant)
	holder := f.startSession(t, "ws_alice", "", "follow the review")
	if _, _, err := f.server.store.ClaimPersonalAgentItem(ctx, store.PersonalAgentActorSession, agent.ID, item.ID, holder.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := f.server.store.StartAgentSession(ctx, holder.ID); err != nil {
		t.Fatal(err)
	}
	helper, _ := itemHelper(t, f, agent, item.ID, "review helper", false)
	ended := completeIdleItemHelper(t, f.server, helper)
	childReportReactions{f.server}.SessionChanged(ctx, sessions.Completed, ended)
	facts := idleFacts(t, f.server, holder.ID)
	if len(facts) != 1 {
		t.Fatalf("idle facts = %d, want 1", len(facts))
	}
	time.Sleep(2 * time.Millisecond)
	current, err := f.server.store.GetPersonalAgentItem(ctx, agent.ID, item.ID)
	if err != nil {
		t.Fatal(err)
	}
	current.Plan = &store.PersonalAgentItemPlan{Mode: "execute", Progress: "waiting", NextAction: "Build once the person has read the comparison"}
	if _, err := f.server.store.SavePersonalAgentItem(ctx, store.PersonalAgentActorAssistant, current); err != nil {
		t.Fatal(err)
	}
	if _, err := f.server.store.CompleteAgentSession(ctx, holder.ID, "Here it is.", "native-holder"); err != nil {
		t.Fatal(err)
	}
	f.server.sessionService.PumpInbox(ctx)
	got, found, err := f.server.store.SessionInboxItem(ctx, holder.ID, facts[0].InputID)
	if err != nil || !found || got.State != store.InboxConsumed || got.Reason != "item_progressed" {
		t.Fatalf("fact after a plan-only save = %+v (found %v, err %v), want consumed/item_progressed", got, found, err)
	}
}

// A card or a report names its turn: the answer read by input is that
// turn's, not a later one's (DEV-419).
func TestAgentSessionAnswerByInputReadsThatTurn(t *testing.T) {
	t.Parallel()
	f := newAssistantFixture(t)
	ctx := context.Background()
	helper := f.startSession(t, "ws_alice", "", "first question")
	first := helper.Input.ID
	if _, err := f.server.store.StartAgentSession(ctx, helper.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := f.server.store.CompleteAgentSession(ctx, helper.ID, "The first turn's whole answer.", "native-turns"); err != nil {
		t.Fatal(err)
	}
	if _, err := f.server.sessionService.Send(ctx, helper.ID, store.SendAgentSessionInput{Prompt: "second question"}, nil); err != nil {
		t.Skipf("no second turn in this fixture: %v", err)
	}
	current, err := f.server.store.GetAgentSession(ctx, helper.ID)
	if err != nil {
		t.Fatal(err)
	}
	if current.Input.ID == first {
		t.Skip("the fixture did not start a second turn")
	}
	if _, err := f.server.store.StartAgentSession(ctx, helper.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := f.server.store.CompleteAgentSession(ctx, helper.ID, "The second turn's answer.", "native-turns"); err != nil {
		t.Fatal(err)
	}
	for input, want := range map[string]string{first: "The first turn's whole answer.", current.Input.ID: "The second turn's answer."} {
		code, body := f.httpIssueCall(t, http.MethodGet, "/api/agent-sessions/"+helper.ID+"/answer?inputId="+url.QueryEscape(input), "")
		if code != http.StatusOK || body["text"] != want {
			t.Fatalf("answer of %s = %d %v, want %q", input, code, body["text"], want)
		}
	}
	if code, _ := f.httpIssueCall(t, http.MethodGet, "/api/agent-sessions/"+helper.ID+"/answer?inputId=missing", ""); code != http.StatusNotFound {
		t.Fatalf("an unknown turn = %d, want 404", code)
	}
}

// The card remembers the turn that asked, so it can link to that turn's reply.
func TestNeedsYouAskRemembersItsTurn(t *testing.T) {
	t.Parallel()
	f := newAssistantFixture(t)
	ctx := context.Background()
	agent := defaultAssistantOf(t, f.server, f.aliceID)
	item := addItem(t, f, agent, "Pick a vendor", store.PersonalAgentItemOwnerAssistant)
	ask := askArgs("Vendor A or B?", "A", "B")
	ask["itemId"] = item.ID
	if text, failed := f.tool(t, f.token, "needs_you", ask); failed {
		t.Fatalf("ask: %s", text)
	}
	pending, err := f.server.store.ListPendingItems(ctx, f.aliceID, []string{store.PendingOpen}, "", 50)
	if err != nil {
		t.Fatal(err)
	}
	for _, card := range pending {
		if card.WaitItemID == item.ID {
			if card.AskedInputID == "" || card.AskedInputID != f.conversation.Input.ID || card.SessionID != f.conversation.ID {
				t.Fatalf("card turn = %q in %s, want %q in %s", card.AskedInputID, card.SessionID, f.conversation.Input.ID, f.conversation.ID)
			}
			return
		}
	}
	t.Fatal("no card for the item")
}

// A plan-only save stays progress when Foundry releases the item after it;
// the release itself moves nothing.
func TestItemProgressKeepsAPlanSaveAcrossARelease(t *testing.T) {
	t.Parallel()
	f := newAssistantFixture(t)
	ctx := context.Background()
	agent := defaultAssistantOf(t, f.server, f.aliceID)
	item := addItem(t, f, agent, "Hold for review", store.PersonalAgentItemOwnerAssistant)
	holder := f.startSession(t, "ws_alice", "", "follow")
	if _, _, err := f.server.store.ClaimPersonalAgentItem(ctx, store.PersonalAgentActorSession, agent.ID, item.ID, holder.ID); err != nil {
		t.Fatal(err)
	}
	before, err := f.server.store.LatestPersonalAgentItemProgress(ctx, agent.ID, item.ID)
	if err != nil {
		t.Fatal(err)
	}
	time.Sleep(2 * time.Millisecond)
	current, err := f.server.store.GetPersonalAgentItem(ctx, agent.ID, item.ID)
	if err != nil {
		t.Fatal(err)
	}
	current.Plan = &store.PersonalAgentItemPlan{Mode: "execute", Progress: "waiting", NextAction: "Build after the review"}
	if _, err := f.server.store.SavePersonalAgentItem(ctx, store.PersonalAgentActorAssistant, current); err != nil {
		t.Fatal(err)
	}
	saved, err := f.server.store.LatestPersonalAgentItemProgress(ctx, agent.ID, item.ID)
	if err != nil || !saved.After(before) {
		t.Fatalf("a plan save is not progress: %v -> %v (%v)", before, saved, err)
	}
	time.Sleep(2 * time.Millisecond)
	if _, _, err := f.server.store.ReleasePersonalAgentItem(ctx, store.PersonalAgentActorFoundry, agent.ID, item.ID, holder.ID); err != nil {
		t.Fatal(err)
	}
	released, err := f.server.store.LatestPersonalAgentItemProgress(ctx, agent.ID, item.ID)
	if err != nil || !released.Equal(saved) {
		t.Fatalf("progress after a release = %v, want the plan save %v (%v)", released, saved, err)
	}
}
