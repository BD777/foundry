package httpapi

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/personalagent"
	"github.com/foundry-dev/foundry/apps/server/internal/personalagent/assistant"
	"github.com/foundry-dev/foundry/apps/server/internal/personalagent/flow"
	"github.com/foundry-dev/foundry/apps/server/internal/personalagent/item"
	"github.com/foundry-dev/foundry/apps/server/internal/sessions"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// pai_7cecd814: the item's conversation failed (its model answered 400). The
// items page says so, and the item's signals no longer go to that session: a
// new item conversation starts on the current coordinator and holds the item.
func TestFailedHolderShowsAndHandsTheItemToANewConversation(t *testing.T) {
	t.Parallel()
	f := newDigestFixture(t)
	ctx := context.Background()
	agent := defaultAssistantOf(t, f.server, f.aliceID)
	listItem := addConversationItem(t, f, agent, f.aliceID, "Grade the essays", store.PersonalAgentItemOwnerAssistant)
	conversation := s2ItemRun(t, f, agent, "m-item-1", "Grade the essays with the new model", listItem.ID)
	if _, err := f.db.FailAgentSession(ctx, conversation.ID, "provider returned 400"); err != nil {
		t.Fatal(err)
	}

	request := httptest.NewRequest(http.MethodGet, "/api/personal-agent/items?view=open", nil)
	recorder := httptest.NewRecorder()
	f.server.testActor = &Actor{Kind: ActorAccount, Account: &store.User{ID: f.aliceID}}
	f.server.Routes().ServeHTTP(recorder, request)
	f.server.testActor = nil
	var page store.PersonalAgentItemList
	if recorder.Code != http.StatusOK || json.Unmarshal(recorder.Body.Bytes(), &page) != nil {
		t.Fatalf("item list = %d %s", recorder.Code, recorder.Body.String())
	}
	var shown *store.PersonalAgentItem
	for index := range page.Items {
		if page.Items[index].ID == listItem.ID {
			shown = &page.Items[index]
		}
	}
	if shown == nil || shown.Activity == nil || shown.Activity.Tier != item.TierAttention || shown.Activity.Reason != item.ReasonHolderFailed ||
		shown.Activity.SessionID != conversation.ID || shown.Holder == nil || shown.Holder.Status != "failed" || !shown.Holder.LastTurnFailed {
		t.Fatalf("failed holder item = %s", recorder.Body.String())
	}
	if record, err := f.db.GetAgentSessionRecord(ctx, conversation.ID); err != nil || shown.Holder.Model != record.Model || shown.Holder.Effort != record.Effort() {
		t.Fatalf("holder = %+v, want the session's model and effort (%v)", shown.Holder, err)
	}

	ref := store.PersonalAgentItemRef{AssistantID: agent.ID, ItemID: listItem.ID}
	if target := f.server.assistant.ItemSignalTarget(ctx, ref); target.SessionID != "" || !target.NeedsItemConversation {
		t.Fatalf("signal target of a failed holder = %+v, want a new item conversation", target)
	}
	f.server.assistant.ItemWatch().Sweep(ctx)
	run := f.daemon.nextChatRun()
	if run.Session.ID == conversation.ID {
		t.Fatalf("the item's signal went to its failed conversation %s", conversation.ID)
	}
	if run.Session.WorkspaceAccess != store.SessionWorkspaceAccessRead {
		t.Fatalf("new item conversation access = %q, want read", run.Session.WorkspaceAccess)
	}
	if source := run.Session.Input.InputSource; source == nil || source.NoticeKind != assistant.ItemAttentionNoticeKind ||
		!strings.Contains(run.Session.Input.Prompt, "holder_failed") {
		t.Fatalf("new item conversation input = %+v, want the holder_failed fact", run.Session.Input)
	}
	f.daemon.complete(run.Session, "Picked the item up again.")
	waitForStatus(t, f.db, run.Session.ID, "completed")
	if held, err := f.db.GetPersonalAgentItem(ctx, agent.ID, listItem.ID); err != nil || held.HolderSessionID != run.Session.ID {
		t.Fatalf("holder = %q %v, want the new conversation %s", held.HolderSessionID, err, run.Session.ID)
	}
}

// pai_814489d6: a step is dispatched and the plan's next action moves on in
// the same turn; the step still runs. A change to the person's intent cancels
// it: the item's timeline records it and the item watch tells the item's
// follower (here the conversation that dispatched it, its holder).
func TestDispatchCancelIsToldAndPlanUpdatesKeepTheStep(t *testing.T) {
	t.Parallel()
	f := newAssistantFixture(t)
	ctx := context.Background()
	agent := mustAgent(t, f)
	connectAliceDevice(f)
	source := endedSession(t, f, "the item's conversation")
	listItem := ownerItem(t, f)
	if _, _, err := f.server.store.(interface {
		ClaimPersonalAgentItem(context.Context, string, string, string, string) (store.PersonalAgentListItem, string, error)
	}).ClaimPersonalAgentItem(ctx, store.PersonalAgentActorAssistant, agent.ID, listItem.ID, source.ID); err != nil {
		t.Fatal(err)
	}
	items := f.server.store.(store.PersonalAgentListStore)
	capture := func(stepKey string, intent int64) store.PersonalAgentOperation {
		t.Helper()
		id := flow.Key("paop", f.aliceID, listItem.ID, stepKey)
		op, err := f.server.store.CapturePersonalAgentOperation(ctx, store.PersonalAgentOperation{
			ID: id, UserID: f.aliceID, AssistantID: agent.ID, ItemID: listItem.ID, IntentRevision: intent, StepKey: stepKey,
			WorkspaceID: "ws_alice", SourceSessionID: source.ID, InputID: flow.InputID(id), Prompt: "load the tables", RequestHash: stepKey,
		})
		if err != nil {
			t.Fatal(err)
		}
		return op
	}
	reload := func() store.PersonalAgentListItem {
		t.Helper()
		current, err := items.GetPersonalAgentItem(ctx, agent.ID, listItem.ID)
		if err != nil {
			t.Fatal(err)
		}
		return current
	}

	assigned := reload()
	assigned.Owner = store.PersonalAgentItemOwnerAssistant
	if _, err := items.SavePersonalAgentItem(ctx, store.PersonalAgentActorAssistant, assigned); err != nil {
		t.Fatal(err)
	}
	cancelled := capture("load-old", reload().IntentRevision)
	changed := reload()
	changed.Text = "load the lottery tables into Doris"
	if _, err := items.SavePersonalAgentItem(ctx, store.PersonalAgentActorAssistant, changed); err != nil {
		t.Fatal(err)
	}
	f.server.assistant.DeliverOperation(ctx, cancelled)
	settled, err := f.server.store.GetPersonalAgentOperation(ctx, agent.ID, cancelled.ID)
	if err != nil || settled.Status != "cancelled" || settled.Reason != "intent_changed" {
		t.Fatalf("step after an intent change = %+v %v", settled, err)
	}
	f.server.assistant.ItemWatch().Flush(ctx)
	told := noticeFacts(t, f.server, source.ID, assistant.ItemAttentionNoticeKind)
	if len(told) != 1 || !personalagent.IsNotice(told[0].Prompt) || !strings.Contains(told[0].Prompt, "dispatch_cancelled") ||
		!strings.Contains(told[0].Prompt, "load-old") || !strings.Contains(told[0].Prompt, "intent_changed") {
		t.Fatalf("the item's follower was not told: %+v", told)
	}
	events, err := items.ListPersonalAgentItemEvents(ctx, agent.ID, listItem.ID)
	if err != nil {
		t.Fatal(err)
	}
	recorded := false
	for _, event := range events {
		recorded = recorded || (event.Kind == store.PersonalAgentItemEventDispatchCancelled && event.Detail != nil && event.Detail.Title == "load-old")
	}
	if !recorded {
		t.Fatalf("no dispatch_cancelled on the item's timeline: %+v", events)
	}
	runtimes, err := f.server.assistant.ItemRuntimes(ctx, f.aliceID, []store.PersonalAgentListItem{reload()}, nil, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	if activity := runtimes[listItem.ID].Activity; activity.Tier == item.TierQuiet || activity.Tier == item.TierYou {
		t.Fatalf("an item whose step was cancelled reads quiet: %+v", activity)
	}

	current := reload()
	kept := capture("load-new", current.IntentRevision)
	current.Plan.NextAction, current.Plan.Progress = "wait for the loader", "working"
	if saved, err := items.SavePersonalAgentItem(ctx, store.PersonalAgentActorAssistant, current); err != nil || saved.IntentRevision != kept.IntentRevision {
		t.Fatalf("a next-action edit moved the intent: %+v %v", saved, err)
	}
	f.server.assistant.DeliverOperation(ctx, kept)
	if after, err := f.server.store.GetPersonalAgentOperation(ctx, agent.ID, kept.ID); err != nil || after.Status == "cancelled" || after.Reason == "intent_changed" {
		t.Fatalf("a next-action edit cancelled the step: %+v %v", after, err)
	}
}

// A helper the assistant sends more work runs a new turn: its stuck time
// counts from that turn's start, not from when its task was created.
func TestReusedHelperStuckCountsFromItsCurrentTurn(t *testing.T) {
	f := newDigestFixture(t)
	ctx := context.Background()
	agent, _ := f.db.GetPersonalAgent(ctx, f.aliceID)
	previous := assistant.CoalesceNotices
	assistant.CoalesceNotices = 0
	t.Cleanup(func() { assistant.CoalesceNotices = previous })
	conversation, err := f.server.sessionService.CreateAndDispatch(ctx, store.CreateAgentSessionInput{
		CreatedByUserID: f.aliceID, WorkspaceID: "ws_pa", AgentID: "agent_pa", Provider: "claude", Prompt: "keep the report going", Source: "chat",
	}, sessions.StartOptions{})
	if err != nil {
		t.Fatal(err)
	}
	f.daemon.complete(f.daemon.nextChatRun().Session, "On it.")
	waitForStatus(t, f.db, conversation.ID, "completed")
	if _, err := f.server.sessionService.CreateAndDispatch(ctx, store.CreateAgentSessionInput{CreatedByUserID: f.aliceID, WorkspaceID: "ws_budget",
		AgentID: "agent_budget", Provider: "claude", Prompt: "refresh the report", Source: "agent", ParentSessionID: conversation.ID}, sessions.StartOptions{}); err != nil {
		t.Fatal(err)
	}
	helper := f.daemon.nextChatRun().Session
	// The task is older than the turn that runs now.
	time.Sleep(700 * time.Millisecond)
	started, err := f.db.StartAgentSession(ctx, helper.ID)
	if err != nil {
		t.Fatal(err)
	}
	turnStart, err := time.Parse(time.RFC3339Nano, started.StartedAt)
	if err != nil {
		t.Fatal(err)
	}
	stuckAfter := time.Duration(personalagent.EffectiveLimits(agent.Settings.Limits).StuckAfterMinutes) * time.Minute
	stuckSince := func() string {
		t.Helper()
		tasks, err := f.db.ListPersonalAgentTasks(ctx, agent.ID, nil)
		if err != nil {
			t.Fatal(err)
		}
		for _, task := range tasks {
			if task.SessionID == helper.ID {
				return task.StuckSince
			}
		}
		t.Fatalf("no task follows %s", helper.ID)
		return ""
	}
	if err := f.server.assistant.Supervise(ctx, turnStart.Add(stuckAfter-300*time.Millisecond)); err != nil {
		t.Fatal(err)
	}
	if since := stuckSince(); since != "" {
		t.Fatalf("a turn younger than the limit was marked stuck at %s", since)
	}
	if err := f.server.assistant.Supervise(ctx, turnStart.Add(stuckAfter+time.Minute)); err != nil {
		t.Fatal(err)
	}
	if since := stuckSince(); since == "" {
		t.Fatal("a turn past the limit was not marked stuck")
	}
}
