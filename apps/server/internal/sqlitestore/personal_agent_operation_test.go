package sqlitestore

import (
	"context"
	"errors"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
	"testing"
)

func TestPersonalAgentOperationFences(t *testing.T) {
	t.Parallel()
	db, ctx := newTestStore(t), context.Background()
	item, err := db.AddPersonalAgentItem(ctx, store.PersonalAgentActorAssistant, store.PersonalAgentListItem{UserID: "p", AssistantID: "asst_p", Text: "Prepare a comparison", HomeWorkspaceID: "ws", Plan: &store.PersonalAgentItemPlan{Mode: "record"}})
	if err != nil {
		t.Fatal(err)
	}
	op := store.PersonalAgentOperation{ID: "op", UserID: "p", AssistantID: "asst_p", ItemID: item.ID, IntentRevision: item.IntentRevision, StepKey: "compare", WorkspaceID: "ws", SourceSessionID: "parent", InputID: "input", Prompt: "Compare", RequestHash: "hash"}
	if _, err = db.CapturePersonalAgentOperation(ctx, op); err == nil {
		t.Fatal("record-only item dispatched")
	}
	item.Plan.Mode = "execute"
	item, err = db.SavePersonalAgentItem(ctx, store.PersonalAgentActorAssistant, item)
	if err != nil {
		t.Fatal(err)
	}
	op.IntentRevision = item.IntentRevision
	saved, err := db.CapturePersonalAgentOperation(ctx, op)
	if err != nil {
		t.Fatal(err)
	}
	replay, err := db.CapturePersonalAgentOperation(ctx, op)
	if err != nil || replay.ID != saved.ID {
		t.Fatalf("replay: %+v %v", replay, err)
	}
	changed := op
	changed.RequestHash = "other"
	if _, err = db.CapturePersonalAgentOperation(ctx, changed); !errors.Is(err, store.ErrIdempotencyConflict) {
		t.Fatalf("changed request accepted: %v", err)
	}
	changed = op
	changed.ID = "new"
	changed.StepKey = "other"
	changed.InputID = "new-input"
	if _, err = db.CapturePersonalAgentOperation(ctx, changed); err == nil {
		t.Fatal("competing step accepted")
	}
	item.Plan.Progress = "working"
	item, err = db.SavePersonalAgentItem(ctx, store.PersonalAgentActorAssistant, item)
	if err != nil || item.IntentRevision != op.IntentRevision {
		t.Fatalf("progress minted intent: %+v %v", item, err)
	}
	saved.Status = "dispatching"
	claimed, err := db.SavePersonalAgentOperation(ctx, saved)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = db.SavePersonalAgentOperation(ctx, saved); !errors.Is(err, store.ErrPersonalAgentRevision) {
		t.Fatalf("stale claim: %v", err)
	}
	claimed.Status = "unknown"
	unknown, err := db.SavePersonalAgentOperation(ctx, claimed)
	if err != nil {
		t.Fatal(err)
	}
	unknown.Status = "dispatching"
	if _, err = db.SavePersonalAgentOperation(ctx, unknown); err == nil {
		t.Fatal("unknown outcome redelivered")
	}
	unknown.Status = "delivered"
	unknown.SessionID = "child"
	delivered, err := db.SavePersonalAgentOperation(ctx, unknown)
	if err != nil {
		t.Fatal(err)
	}
	delivered.SessionID = "other"
	if _, err = db.SavePersonalAgentOperation(ctx, delivered); !errors.Is(err, store.ErrIdempotencyConflict) {
		t.Fatalf("receipt rebound: %v", err)
	}
	delivered.SessionID = "child"
	delivered.Status = "review"
	if _, err = db.SavePersonalAgentOperation(ctx, delivered); err != nil {
		t.Fatal(err)
	}
	actual, _ := db.GetPersonalAgentItem(ctx, "asst_p", item.ID)
	if actual.Status != "open" {
		t.Fatal("session completion closed item")
	}
}
func TestPersonalAgentOperationRechecksIntentAndDependencies(t *testing.T) {
	t.Parallel()
	db, ctx := newTestStore(t), context.Background()
	dependency, err := db.AddPersonalAgentItem(ctx, store.PersonalAgentActorAssistant, store.PersonalAgentListItem{UserID: "p", AssistantID: "asst_p", Text: "Approve inputs"})
	if err != nil {
		t.Fatal(err)
	}
	item, err := db.AddPersonalAgentItem(ctx, store.PersonalAgentActorAssistant, store.PersonalAgentListItem{UserID: "p", AssistantID: "asst_p", Text: "Use inputs", HomeWorkspaceID: "ws", Plan: &store.PersonalAgentItemPlan{Mode: "execute", Dependencies: []string{dependency.ID}}})
	if err != nil {
		t.Fatal(err)
	}
	op, err := db.CapturePersonalAgentOperation(ctx, store.PersonalAgentOperation{ID: "op", UserID: "p", AssistantID: "asst_p", ItemID: item.ID, IntentRevision: item.IntentRevision, StepKey: "use", WorkspaceID: "ws", SourceSessionID: "parent", InputID: "input", Prompt: "Use", RequestHash: "hash"})
	if err != nil {
		t.Fatal(err)
	}
	op.Status = "dispatching"
	if _, err = db.SavePersonalAgentOperation(ctx, op); err == nil {
		t.Fatal("unfinished dependency dispatched")
	}
	dependency.Status = "done"
	if _, err = db.SavePersonalAgentItem(ctx, store.PersonalAgentActorAssistant, dependency); err != nil {
		t.Fatal(err)
	}
	item.Text = "Changed instruction"
	if _, err = db.SavePersonalAgentItem(ctx, store.PersonalAgentActorAssistant, item); err != nil {
		t.Fatal(err)
	}
	if _, err = db.SavePersonalAgentOperation(ctx, op); !errors.Is(err, store.ErrPersonalAgentRevision) {
		t.Fatalf("stale intent dispatched: %v", err)
	}
}

func TestPendingDispatchCancellationDoesNotClaimAnAcceptedInputStopped(t *testing.T) {
	t.Parallel()
	db, ctx := newTestStore(t), context.Background()
	item, err := db.AddPersonalAgentItem(ctx, store.PersonalAgentActorAssistant, store.PersonalAgentListItem{UserID: "p", AssistantID: "asst_p", Text: "Synthetic comparison", HomeWorkspaceID: "ws", Plan: &store.PersonalAgentItemPlan{Mode: "execute"}})
	if err != nil {
		t.Fatal(err)
	}
	op, err := db.CapturePersonalAgentOperation(ctx, store.PersonalAgentOperation{ID: "pending-op", UserID: "p", AssistantID: "asst_p", ItemID: item.ID, IntentRevision: item.IntentRevision, StepKey: "compare", WorkspaceID: "ws", SourceSessionID: "parent", InputID: "unique-input", Prompt: "Compare", RequestHash: "hash"})
	if err != nil {
		t.Fatal(err)
	}
	snapshot, err := db.RecordPersonalAgentRunSnapshot(ctx, store.PersonalAgentRunSnapshot{ID: "accepted-snapshot", UserID: "p", AssistantID: "asst_p", InputID: op.InputID, Role: "executor", WorkspaceID: "ws", ConfigHash: "config"})
	if err != nil {
		t.Fatal(err)
	}
	if err = db.BindPersonalAgentRunSnapshot(ctx, "asst_p", snapshot.ID, "a-deleted-session"); err != nil {
		t.Fatal(err)
	}
	if _, err = db.CancelPendingPersonalAgentOperation(ctx, "asst_p", op.ID, op.Revision); err == nil {
		t.Fatal("absence of session event erased the immutable acceptance")
	}
	op.InputID = "unsent-input"
	op.ID = "other-pending-op"
	op.StepKey = "later"
	op.ItemID = ""
	other, err := db.AddPersonalAgentItem(ctx, store.PersonalAgentActorAssistant, store.PersonalAgentListItem{UserID: "p", AssistantID: "asst_p", Text: "Other synthetic comparison", HomeWorkspaceID: "ws", Plan: &store.PersonalAgentItemPlan{Mode: "execute"}})
	if err != nil {
		t.Fatal(err)
	}
	op.ItemID = other.ID
	op.IntentRevision = other.IntentRevision
	op, err = db.CapturePersonalAgentOperation(ctx, op)
	if err != nil {
		t.Fatal(err)
	}
	cancelled, err := db.CancelPendingPersonalAgentOperation(ctx, "asst_p", op.ID, op.Revision)
	if err != nil || cancelled.Status != "cancelled" || cancelled.SessionID != "" {
		t.Fatalf("unaccepted intent not safely cancelled %+v %v", cancelled, err)
	}
}

// A step's wait facts (DEV-420) live in its payload and survive each save,
// including the claim that does not set them itself.
func TestPersonalAgentOperationKeepsItsWaitFacts(t *testing.T) {
	t.Parallel()
	db, ctx := newTestStore(t), context.Background()
	item, err := db.AddPersonalAgentItem(ctx, store.PersonalAgentActorAssistant, store.PersonalAgentListItem{UserID: "p", AssistantID: "asst_p", Text: "Revise the guide", HomeWorkspaceID: "ws", Plan: &store.PersonalAgentItemPlan{Mode: "execute"}})
	if err != nil {
		t.Fatal(err)
	}
	op, err := db.CapturePersonalAgentOperation(ctx, store.PersonalAgentOperation{ID: "op", UserID: "p", AssistantID: "asst_p", ItemID: item.ID, IntentRevision: item.IntentRevision, StepKey: "revise", WorkspaceID: "ws", SourceSessionID: "parent", InputID: "input", Prompt: "Revise", RequestHash: "hash"})
	if err != nil {
		t.Fatal(err)
	}
	op.Status, op.Reason = "waiting", "existing_owner_conflict"
	op.ConflictSessionID, op.WaitingSince, op.Attempts, op.NoticedReason = "sess_old", "2026-12-15T07:02:47Z", 3, "stalled:existing_owner_conflict"
	if op, err = db.SavePersonalAgentOperation(ctx, op); err != nil {
		t.Fatal(err)
	}
	op.Status = "dispatching"
	if _, err = db.SavePersonalAgentOperation(ctx, op); err != nil {
		t.Fatal(err)
	}
	read, err := db.GetPersonalAgentOperation(ctx, "asst_p", "op")
	if err != nil || read.ConflictSessionID != "sess_old" || read.WaitingSince != "2026-12-15T07:02:47Z" || read.Attempts != 3 || read.NoticedReason != "stalled:existing_owner_conflict" {
		t.Fatalf("wait facts = %+v %v", read, err)
	}
}

// pai_814489d6: the assistant dispatched a step, then in the same turn moved
// the plan's next action on. Only the person's fields change the intent: the
// step still claims; a text change cancels it, and the item's timeline says so.
func TestDispatchSurvivesAPlanUpdateButNotAnIntentChange(t *testing.T) {
	t.Parallel()
	db, ctx := newTestStore(t), context.Background()
	item, err := db.AddPersonalAgentItem(ctx, store.PersonalAgentActorAssistant, store.PersonalAgentListItem{UserID: "p", AssistantID: "asst_p", Text: "Load the tables", HomeWorkspaceID: "ws",
		Plan: &store.PersonalAgentItemPlan{Mode: "execute", Progress: "ready", NextAction: "dispatch the loader"}})
	if err != nil {
		t.Fatal(err)
	}
	capture := func(id string) store.PersonalAgentOperation {
		t.Helper()
		op, err := db.CapturePersonalAgentOperation(ctx, store.PersonalAgentOperation{ID: id, UserID: "p", AssistantID: "asst_p", ItemID: item.ID, IntentRevision: item.IntentRevision,
			StepKey: id, WorkspaceID: "ws", SourceSessionID: "parent", InputID: "input-" + id, Prompt: "Load", RequestHash: "hash"})
		if err != nil {
			t.Fatal(err)
		}
		return op
	}
	op := capture("load")
	item.Plan.NextAction, item.Plan.Progress = "wait for the loader", "working"
	if item, err = db.SavePersonalAgentItem(ctx, store.PersonalAgentActorAssistant, item); err != nil || item.IntentRevision != op.IntentRevision {
		t.Fatalf("a next-action edit minted intent %d (step %d): %v", item.IntentRevision, op.IntentRevision, err)
	}
	op.Status = "dispatching"
	claimed, err := db.SavePersonalAgentOperation(ctx, op)
	if err != nil {
		t.Fatalf("the step no longer claims after a next-action edit: %v", err)
	}
	claimed.Status = "delivered"
	claimed.SessionID = "sess_loader"
	delivered, err := db.SavePersonalAgentOperation(ctx, claimed)
	if err != nil {
		t.Fatal(err)
	}
	delivered.Status = "review"
	if _, err = db.SavePersonalAgentOperation(ctx, delivered); err != nil {
		t.Fatal(err)
	}

	next := capture("next")
	item.Text = "Load other tables"
	if item, err = db.SavePersonalAgentItem(ctx, store.PersonalAgentActorAssistant, item); err != nil || item.IntentRevision == next.IntentRevision {
		t.Fatalf("a text change kept intent %d: %v", item.IntentRevision, err)
	}
	next.Status = "dispatching"
	if _, err = db.SavePersonalAgentOperation(ctx, next); !errors.Is(err, store.ErrPersonalAgentRevision) {
		t.Fatalf("stale intent claimed: %v", err)
	}
	next.Status, next.Reason = "cancelled", "intent_changed"
	if _, err = db.SavePersonalAgentOperation(ctx, next); err != nil {
		t.Fatal(err)
	}
	events, err := db.ListPersonalAgentItemEvents(ctx, "asst_p", item.ID)
	if err != nil {
		t.Fatal(err)
	}
	var cancelled []store.PersonalAgentItemEvent
	for _, event := range events {
		if event.Kind == store.PersonalAgentItemEventDispatchCancelled {
			cancelled = append(cancelled, event)
		}
	}
	if len(cancelled) != 1 || cancelled[0].Actor != store.PersonalAgentActorFoundry || cancelled[0].Detail == nil ||
		cancelled[0].Detail.Title != "next" || cancelled[0].Detail.Reason != "intent_changed" {
		t.Fatalf("dispatch_cancelled events = %+v", cancelled)
	}
	latest, err := db.LatestPersonalAgentOperations(ctx, "p", []string{item.ID, "pai_none"})
	if err != nil || len(latest) != 1 || latest[item.ID].ID != next.ID {
		t.Fatalf("latest operations = %+v, %v", latest, err)
	}
}
