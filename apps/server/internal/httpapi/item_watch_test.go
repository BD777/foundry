package httpapi

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/personalagent/assistant"
	"github.com/foundry-dev/foundry/apps/server/internal/personalagent/assistant/itemwatch"
	"github.com/foundry-dev/foundry/apps/server/internal/personalagent/item"
	"github.com/foundry-dev/foundry/apps/server/internal/sessions"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// The item escalator (DEV-422, assistant/itemwatch) end to end: what it tells
// an item's follower, when it asks the person in Needs you, and when that
// entry resolves itself.

// noticeFacts are the Foundry notices of kind in the session's inbox.
func noticeFacts(t *testing.T, server *Server, sessionID, kind string) []store.SessionInboxItem {
	t.Helper()
	inbox, err := server.store.SessionInboxItems(context.Background(), sessionID, time.Now().Add(-time.Hour), 100)
	if err != nil {
		t.Fatal(err)
	}
	var facts []store.SessionInboxItem
	for _, entry := range inbox {
		if entry.InputSource != nil && entry.InputSource.Kind == "foundry_notice" && entry.InputSource.NoticeKind == kind {
			facts = append(facts, entry)
		}
	}
	return facts
}

func idleFacts(t *testing.T, server *Server, sessionID string) []store.SessionInboxItem {
	t.Helper()
	return noticeFacts(t, server, sessionID, assistant.ItemIdleNoticeKind)
}

// completeIdleItemHelper runs one turn of helper to its end and tells the
// server's observers.
func completeIdleItemHelper(t *testing.T, server *Server, helper store.AgentSession) store.AgentSession {
	t.Helper()
	ctx := context.Background()
	if _, err := server.store.StartAgentSession(ctx, helper.ID); err != nil {
		t.Fatal(err)
	}
	ended, err := server.store.CompleteAgentSession(ctx, helper.ID, "The fixture check passed.", "native-"+helper.ID)
	if err != nil {
		t.Fatal(err)
	}
	server.sessions.Changed(ctx, sessions.Completed, ended)
	return ended
}

// watchAt is the server's item escalator with its clock offset from now.
func watchAt(server *Server, offset time.Duration) *itemwatch.Watcher {
	watch := server.assistant.ItemWatch()
	watch.Now = func() time.Time { return time.Now().Add(offset) }
	return watch
}

// attentionReports are what Foundry told the person of the item's
// attention (PA-37); no item_attention entry opens in Needs you any more.
func attentionReports(t *testing.T, f assistantFixture, assistantID, itemID string) []store.PersonalAgentItemEvent {
	t.Helper()
	ctx := context.Background()
	items, err := f.server.store.ListPendingItems(ctx, f.aliceID, []string{store.PendingOpen}, "", -1)
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range items {
		if entry.Source == store.PendingSourceItemAttention {
			t.Fatalf("an item_attention entry opened: %+v", entry)
		}
	}
	events, err := f.server.store.ListPersonalAgentItemEvents(ctx, assistantID, itemID)
	if err != nil {
		t.Fatal(err)
	}
	var found []store.PersonalAgentItemEvent
	for _, event := range events {
		if event.Kind == store.PersonalAgentItemEventReport && event.Detail != nil && event.Detail.Notice == store.PersonalAgentReportNoticeItemAttention {
			found = append(found, event)
		}
	}
	return found
}

func itemActivity(t *testing.T, f assistantFixture, ref store.PersonalAgentItemRef) item.Activity {
	t.Helper()
	ctx := context.Background()
	listItem, err := f.server.store.GetPersonalAgentItem(ctx, ref.AssistantID, ref.ItemID)
	if err != nil {
		t.Fatal(err)
	}
	helpers, err := f.server.store.ListPersonalAgentItemHelpers(ctx, ref.AssistantID, ref.ItemID)
	if err != nil {
		t.Fatal(err)
	}
	runtimes, err := f.server.assistant.ItemRuntimes(ctx, f.aliceID, []store.PersonalAgentListItem{listItem}, map[string][]store.PersonalAgentTask{listItem.ID: helpers}, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	return runtimes[listItem.ID].Activity
}

// pai_7cecd814 again: the holder fails. Its follower is told (the fact waits
// on the item for a new item conversation, the failed holder takes none); no
// turn follows within NeedsYouAfter, and a failed turn cannot speak for
// itself, so Foundry tells the person once, on the home (PA-37).
func TestItemWatchHolderFailsThenAsksThePersonOnceAndResolves(t *testing.T) {
	t.Parallel()
	f := newAssistantFixture(t)
	ctx := context.Background()
	agent := defaultAssistantOf(t, f.server, f.aliceID)
	listItem := addItem(t, f, agent, "Grade the essays", store.PersonalAgentItemOwnerAssistant)
	ref := store.PersonalAgentItemRef{AssistantID: agent.ID, ItemID: listItem.ID}
	holder := f.startSession(t, "ws_alice", "", "grade the essays")
	if _, _, err := f.server.store.ClaimPersonalAgentItem(ctx, store.PersonalAgentActorSession, agent.ID, listItem.ID, holder.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := f.server.store.StartAgentSession(ctx, holder.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := f.server.store.FailAgentSession(ctx, holder.ID, "provider returned 400"); err != nil {
		t.Fatal(err)
	}
	watch := watchAt(f.server, 0)
	watch.ItemsChanged(ref)
	watch.Flush(ctx)
	waiting, err := f.server.store.WaitingPersonalAgentItemSignals(ctx, agent.ID, listItem.ID)
	if err != nil || len(waiting) != 1 || waiting[0].Source == nil || waiting[0].Source.NoticeKind != assistant.ItemAttentionNoticeKind ||
		!strings.Contains(waiting[0].Prompt, "Needs attention: holder_failed") || !strings.Contains(waiting[0].Prompt, "provider returned 400") {
		t.Fatalf("waiting attention facts = %+v (%v), want one holder_failed fact", waiting, err)
	}
	if facts := noticeFacts(t, f.server, holder.ID, assistant.ItemAttentionNoticeKind); len(facts) != 0 {
		t.Fatalf("the failed holder was told: %+v", facts)
	}
	if told := attentionReports(t, f, agent.ID, listItem.ID); len(told) != 0 {
		t.Fatalf("the person was told before the follower had its chance: %+v", told)
	}

	watch = watchAt(f.server, item.NeedsYouAfter+time.Second)
	for range 3 {
		watch.Look(ctx, []store.PersonalAgentItemRef{ref})
	}
	told := attentionReports(t, f, agent.ID, listItem.ID)
	if len(told) != 1 || told[0].Actor != store.PersonalAgentActorFoundry || told[0].Detail.Reason != item.ReasonHolderFailed ||
		told[0].Detail.DeliveredTo != store.PersonalAgentItemReportHome || told[0].Detail.Note == "" {
		t.Fatalf("item_attention reports = %+v (%+v), want one for holder_failed, home", told, told[0].Detail)
	}
	if waiting, _ := f.server.store.WaitingPersonalAgentItemSignals(ctx, agent.ID, listItem.ID); len(waiting) != 1 {
		t.Fatalf("the follower was told again: %+v", waiting)
	}
	if activity := itemActivity(t, f, ref); activity.Tier != item.TierAttention || activity.Reason != item.ReasonHolderFailed {
		t.Fatalf("activity after the person was told = %+v, want attention (a report is no request)", activity)
	}

	// A new conversation takes the item and ends its turn well: the item
	// settles, and nothing more is said.
	next := endedSession(t, f, "picked the essays up")
	if _, _, err := f.server.store.ClaimPersonalAgentItem(ctx, store.PersonalAgentActorSession, agent.ID, listItem.ID, next.ID); err != nil {
		t.Fatal(err)
	}
	watch.Look(ctx, []store.PersonalAgentItemRef{ref})
	if told := attentionReports(t, f, agent.ID, listItem.ID); len(told) != 1 {
		t.Fatalf("reports after the item settled = %+v", told)
	}
}

// An item that says work is under way with nothing running is quiet for
// item.WorkingIdleAfter, then its follower is told; still so after the
// follower's turn, it is left to that conversation, which reports to the
// person itself: Foundry says nothing, and tells no one again (PA-37).
func TestItemWatchClaimedWorkingIdleTellsTheFollowerOnly(t *testing.T) {
	t.Parallel()
	f := newAssistantFixture(t)
	ctx := context.Background()
	connectAliceDevice(f)
	agent := defaultAssistantOf(t, f.server, f.aliceID)
	listItem := addItem(t, f, agent, "Refresh the report", store.PersonalAgentItemOwnerAssistant)
	listItem.Plan = &store.PersonalAgentItemPlan{Mode: "execute", Progress: "working", NextAction: "rerun the export"}
	listItem, err := f.server.store.SavePersonalAgentItem(ctx, store.PersonalAgentActorAssistant, listItem)
	if err != nil {
		t.Fatal(err)
	}
	ref := store.PersonalAgentItemRef{AssistantID: agent.ID, ItemID: listItem.ID}
	holder := endedSession(t, f, "refresh the report")
	if _, _, err := f.server.store.ClaimPersonalAgentItem(ctx, store.PersonalAgentActorSession, agent.ID, listItem.ID, holder.ID); err != nil {
		t.Fatal(err)
	}

	watchAt(f.server, time.Minute).Look(ctx, []store.PersonalAgentItemRef{ref})
	if facts := noticeFacts(t, f.server, holder.ID, assistant.ItemAttentionNoticeKind); len(facts) != 0 {
		t.Fatalf("told within the grace: %+v", facts)
	}
	watch := watchAt(f.server, item.WorkingIdleAfter+time.Minute)
	watch.Look(ctx, []store.PersonalAgentItemRef{ref})
	watch.Look(ctx, []store.PersonalAgentItemRef{ref})
	facts := noticeFacts(t, f.server, holder.ID, assistant.ItemAttentionNoticeKind)
	if len(facts) != 1 || !strings.Contains(facts[0].Prompt, "Needs attention: claimed_working_idle") ||
		!strings.Contains(facts[0].Prompt, "Next action: rerun the export") || !strings.Contains(facts[0].Prompt, "\nFollowing: this session.") ||
		facts[0].RequestedDelivery != store.DeliveryTurnEnd {
		t.Fatalf("holder facts = %+v, want one claimed_working_idle fact", facts)
	}

	// The fact is the follower's next turn, which changes nothing.
	f.server.sessionService.PumpInbox(ctx)
	if queued, err := f.server.store.GetAgentSessionSummary(ctx, holder.ID); err != nil || !strings.Contains(queued.Input.Prompt, "claimed_working_idle") {
		t.Fatalf("the fact did not start the follower's turn: %+v %v", queued.Input, err)
	}
	started, err := f.server.store.StartAgentSession(ctx, holder.ID)
	if err != nil {
		t.Fatal(err)
	}
	f.server.sessions.Changed(ctx, sessions.Started, started)
	watch.Flush(ctx)
	if activity := itemActivity(t, f, ref); activity.Tier != item.TierRunning {
		t.Fatalf("activity during the follower's turn = %+v", activity)
	}
	if told := attentionReports(t, f, agent.ID, listItem.ID); len(told) != 0 {
		t.Fatalf("told while the follower works: %+v", told)
	}
	ended, err := f.server.store.CompleteAgentSession(ctx, holder.ID, "Looked at it.", "native-"+holder.ID)
	if err != nil {
		t.Fatal(err)
	}
	f.server.sessions.Changed(ctx, sessions.Completed, ended)
	watch.Flush(ctx)
	watch.Look(ctx, []store.PersonalAgentItemRef{ref})
	watch.Look(ctx, []store.PersonalAgentItemRef{ref})
	if told := attentionReports(t, f, agent.ID, listItem.ID); len(told) != 0 {
		t.Fatalf("Foundry spoke for a conversation that can: %+v", told)
	}
	if facts := noticeFacts(t, f.server, holder.ID, assistant.ItemAttentionNoticeKind); len(facts) != 1 {
		t.Fatalf("the follower was told again: %+v", facts)
	}
}

// Quiet items never escalate: one waiting on something outside, one in
// review, and the person's own item, however long they stand.
func TestItemWatchQuietItemsNeverEscalate(t *testing.T) {
	t.Parallel()
	f := newAssistantFixture(t)
	ctx := context.Background()
	agent := defaultAssistantOf(t, f.server, f.aliceID)
	var refs []store.PersonalAgentItemRef
	for _, plan := range []*store.PersonalAgentItemPlan{
		{Mode: "execute", Progress: "waiting", WaitingFor: "the vendor's reply"},
		{Mode: "execute", Progress: "review", NextAction: "implement once approved"},
	} {
		listItem := addItem(t, f, agent, "quiet "+plan.Progress, store.PersonalAgentItemOwnerAssistant)
		listItem.Plan = plan
		if _, err := f.server.store.SavePersonalAgentItem(ctx, store.PersonalAgentActorAssistant, listItem); err != nil {
			t.Fatal(err)
		}
		refs = append(refs, store.PersonalAgentItemRef{AssistantID: agent.ID, ItemID: listItem.ID})
	}
	own := addItem(t, f, agent, "the person's own", store.PersonalAgentItemOwnerPerson)
	refs = append(refs, store.PersonalAgentItemRef{AssistantID: agent.ID, ItemID: own.ID})
	watch := watchAt(f.server, 72*time.Hour)
	watch.Sweep(ctx)
	watch.Look(ctx, refs)
	for _, ref := range refs {
		if waiting, _ := f.server.store.WaitingPersonalAgentItemSignals(ctx, ref.AssistantID, ref.ItemID); len(waiting) != 0 {
			t.Errorf("quiet item %s got facts: %+v", ref.ItemID, waiting)
		}
		if open := attentionReports(t, f, ref.AssistantID, ref.ItemID); len(open) != 0 {
			t.Errorf("quiet item %s asked the person: %+v", ref.ItemID, open)
		}
	}
	states, err := f.server.store.PersonalAgentItemEscalations(ctx, refs)
	if err != nil || len(states) != 0 {
		t.Fatalf("escalation state of quiet items = %+v (%v)", states, err)
	}
}

// The idle backstop: a ready item nobody started gets one idle fact a day
// after its work last moved, and only one for that stretch.
func TestItemWatchIdleBackstopForReadyItems(t *testing.T) {
	t.Parallel()
	f := newAssistantFixture(t)
	ctx := context.Background()
	agent := defaultAssistantOf(t, f.server, f.aliceID)
	listItem := addItem(t, f, agent, "Plan the offsite", store.PersonalAgentItemOwnerAssistant)
	listItem.Plan = &store.PersonalAgentItemPlan{Mode: "execute", Progress: "ready", NextAction: "book the venue"}
	if _, err := f.server.store.SavePersonalAgentItem(ctx, store.PersonalAgentActorAssistant, listItem); err != nil {
		t.Fatal(err)
	}
	ref := store.PersonalAgentItemRef{AssistantID: agent.ID, ItemID: listItem.ID}
	holder := endedSession(t, f, "plan the offsite")
	if _, _, err := f.server.store.ClaimPersonalAgentItem(ctx, store.PersonalAgentActorSession, agent.ID, listItem.ID, holder.ID); err != nil {
		t.Fatal(err)
	}
	watchAt(f.server, assistant.ItemIdleAfter-time.Minute).Look(ctx, []store.PersonalAgentItemRef{ref})
	if facts := idleFacts(t, f.server, holder.ID); len(facts) != 0 {
		t.Fatalf("idle fact before a day: %+v", facts)
	}
	watch := watchAt(f.server, assistant.ItemIdleAfter+time.Minute)
	watch.Look(ctx, []store.PersonalAgentItemRef{ref})
	watch.Look(ctx, []store.PersonalAgentItemRef{ref})
	facts := idleFacts(t, f.server, holder.ID)
	if len(facts) != 1 || !strings.Contains(facts[0].Prompt, "Next action: book the venue") || !strings.Contains(facts[0].Prompt, "Last recorded progress:") {
		t.Fatalf("idle facts = %+v, want one", facts)
	}
}

// A helper blocked on an approval is blocked, not running: its item stays
// running while the assistant handles the approval, and is the person's turn
// once the request is theirs.
func TestBlockedHelperIsItsOwnStatus(t *testing.T) {
	t.Parallel()
	f := newAssistantFixture(t)
	ctx := context.Background()
	agent := defaultAssistantOf(t, f.server, f.aliceID)
	listItem := addItem(t, f, agent, "Migrate the table", store.PersonalAgentItemOwnerAssistant)
	ref := store.PersonalAgentItemRef{AssistantID: agent.ID, ItemID: listItem.ID}
	helper, task := itemHelper(t, f, agent, listItem.ID, "migrate", false)
	if _, err := f.server.store.StartAgentSession(ctx, helper.ID); err != nil {
		t.Fatal(err)
	}
	blocked, err := f.server.store.BlockAgentSession(ctx, helper.ID, "approval")
	if err != nil {
		t.Fatal(err)
	}
	f.server.sessions.Changed(ctx, sessions.Blocked, blocked)
	tasks, err := f.server.store.ListPersonalAgentTasks(ctx, agent.ID, nil)
	if err != nil {
		t.Fatal(err)
	}
	for _, current := range tasks {
		if current.ID == task.ID && current.Status != store.PersonalAgentTaskBlocked {
			t.Fatalf("task of a blocked helper = %q, want blocked", current.Status)
		}
	}
	if activity := itemActivity(t, f, ref); activity.Tier != item.TierRunning || activity.Reason != item.ReasonHelperRunning {
		t.Fatalf("activity with a blocked helper = %+v, want running", activity)
	}
	if _, _, err := f.server.store.RecordPendingItem(ctx, store.PendingItem{
		UserID: f.aliceID, WorkspaceID: "ws_alice", SessionID: helper.ID, Source: store.PendingSourceQuestion,
		EventID: "evt_approve", Key: "approve-migration", Handler: store.PendingHandlerPerson, Title: "Run the migration?", Approval: true,
	}); err != nil {
		t.Fatal(err)
	}
	if activity := itemActivity(t, f, ref); activity.Tier != item.TierYou || activity.Reason != item.ReasonRequest {
		t.Fatalf("activity with the person's approval waiting = %+v, want you/request", activity)
	}
}
