package httpapi

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/personalagent/flow"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// connectAliceDevice stands in for alice's connected computer, so a
// delivered step reaches its device.
func connectAliceDevice(f assistantFixture) {
	f.server.hub.connections["dev_alice"] = &daemonConnection{
		hub: f.server.hub, deviceID: "dev_alice", done: make(chan struct{}), send: make(chan wsEnvelope, 64),
		rpc: newDaemonRPC(), activeSessions: map[string]bool{}, dispatchedSessions: map[string]string{},
	}
}

// endedSession is a ws_alice session that finished its turn.
func endedSession(t *testing.T, f assistantFixture, prompt string) store.AgentSession {
	t.Helper()
	session := f.startSession(t, "ws_alice", "", prompt)
	if _, err := f.server.store.CompleteAgentSession(context.Background(), session.ID, "done", ""); err != nil {
		t.Fatal(err)
	}
	return session
}

func ownerItem(t *testing.T, f assistantFixture, refs ...store.PersonalAgentWorkReference) store.PersonalAgentListItem {
	t.Helper()
	agent := mustAgent(t, f)
	item, err := f.server.store.(store.PersonalAgentListStore).AddPersonalAgentItem(context.Background(), store.PersonalAgentActorAssistant, store.PersonalAgentListItem{
		AssistantID: agent.ID, UserID: f.aliceID, Text: "load the lottery tables into Hive", HomeWorkspaceID: "ws_alice",
		Plan: &store.PersonalAgentItemPlan{Mode: "execute", Progress: "working", WorkRefs: refs},
	})
	if err != nil {
		t.Fatal(err)
	}
	return item
}

func sessionRef(id, relation string) store.PersonalAgentWorkReference {
	return store.PersonalAgentWorkReference{Kind: "session", ID: id, WorkspaceID: "ws_alice", Relation: relation}
}

type dispatchAnswer struct {
	store.PersonalAgentOperation
	DeliveryState  string `json:"deliveryState"`
	SessionStarted bool   `json:"sessionStarted"`
	DeliveryNote   string `json:"deliveryNote"`
}

func dispatchStep(t *testing.T, f assistantFixture, item store.PersonalAgentListItem, stepKey, sessionID string) (dispatchAnswer, string, bool) {
	t.Helper()
	args := map[string]any{"itemId": item.ID, "intentRevision": item.IntentRevision, "stepKey": stepKey, "workspaceId": "ws_alice", "prompt": "revise the guide"}
	if sessionID != "" {
		args["sessionId"] = sessionID
	}
	text, failed := f.tool(t, f.token, "dispatch_item", args)
	var answer dispatchAnswer
	if !failed {
		if err := json.Unmarshal([]byte(text), &answer); err != nil {
			t.Fatalf("dispatch_item answer %q: %v", text, err)
		}
	}
	return answer, text, failed
}

func relationOf(item store.PersonalAgentListItem, sessionID string) string {
	for _, ref := range item.Plan.WorkRefs {
		if ref.Kind == "session" && ref.ID == sessionID {
			return ref.Relation
		}
	}
	return ""
}

// The 2026-12-15 incident: the item's executor ended long ago, and the
// assistant continues the helper it only observed. The step is delivered to
// that helper, which executes the item from then on.
func TestDispatchToObservedHelperTakesOverFromEndedExecutor(t *testing.T) {
	t.Parallel()
	f := newAssistantFixture(t)
	ctx := context.Background()
	agent := mustAgent(t, f)
	executor := endedSession(t, f, "yesterday's executor")
	helper := endedSession(t, f, "today's helper")
	item := ownerItem(t, f, sessionRef(helper.ID, "observing"), sessionRef(executor.ID, "executing"))
	// Both are the assistant's helpers on the item, as in the incident.
	for _, session := range []store.AgentSession{executor, helper} {
		f.server.assistant.RecordTask(ctx, agent, f.conversation.ID, session, item.ID)
	}
	if tied, err := f.server.store.GetPersonalAgentItem(ctx, agent.ID, item.ID); err != nil || relationOf(tied, executor.ID) != "executing" || relationOf(tied, helper.ID) != "observing" {
		t.Fatalf("helpers before the dispatch = %+v %v", tied.Plan.WorkRefs, err)
	}
	answer, text, failed := dispatchStep(t, f, item, "revise-guide", helper.ID)
	if failed {
		t.Fatalf("dispatch_item to the observed helper refused: %s", text)
	}
	if answer.Status != "pending" || answer.DeliveryState != "queued" || answer.SessionStarted || !strings.Contains(answer.DeliveryNote, "no helper session has started") {
		t.Fatalf("dispatch answer reads as started: %s", text)
	}
	connectAliceDevice(f)
	op, err := f.server.store.GetPersonalAgentOperation(ctx, agent.ID, answer.ID)
	if err != nil {
		t.Fatal(err)
	}
	f.server.assistant.DeliverOperation(ctx, op)
	delivered, err := f.server.store.GetPersonalAgentOperation(ctx, agent.ID, op.ID)
	if err != nil || delivered.Status != "delivered" || delivered.SessionID != helper.ID || delivered.Reason != "" || delivered.ConflictSessionID != "" {
		t.Fatalf("step to the observed helper = %+v, %v", delivered, err)
	}
	after, err := f.server.store.GetPersonalAgentItem(ctx, agent.ID, item.ID)
	if err != nil {
		t.Fatal(err)
	}
	if relationOf(after, helper.ID) != "executing" || relationOf(after, executor.ID) != "observing" {
		t.Fatalf("work refs after the takeover = %+v", after.Plan.WorkRefs)
	}
	// A replay of the same call reads as started now.
	replay, text, failed := dispatchStep(t, f, item, "revise-guide", helper.ID)
	if failed || replay.ID != op.ID || replay.DeliveryState != "started" || !replay.SessionStarted || replay.DeliveryNote != "" {
		t.Fatalf("replayed dispatch = %s", text)
	}
}

// A step to another session while the item's executor still runs is
// refused at once, naming that executor, and nothing is queued.
func TestDispatchRefusesWhileAnotherExecutorRuns(t *testing.T) {
	t.Parallel()
	f := newAssistantFixture(t)
	ctx := context.Background()
	running := f.startSession(t, "ws_alice", "", "still running")
	helper := endedSession(t, f, "today's helper")
	item := ownerItem(t, f, sessionRef(helper.ID, "observing"), sessionRef(running.ID, "executing"))
	_, text, failed := dispatchStep(t, f, item, "revise-guide", helper.ID)
	if !failed || !strings.Contains(text, "existing_owner_conflict") || !strings.Contains(text, running.ID) {
		t.Fatalf("dispatch_item beside a running executor = %q (failed %v)", text, failed)
	}
	ops, err := f.server.store.ListPersonalAgentOperations(ctx, mustAgent(t, f).ID)
	if err != nil || len(ops) != 0 {
		t.Fatalf("a refused step was queued: %+v %v", ops, err)
	}
}

// A step whose target is busy waits with backoff, tells the item once when
// it stalls, and fails (telling once more) after the bounded wait.
func TestBusyOwnerWaitIsBoundedAndToldOnce(t *testing.T) {
	t.Parallel()
	f := newAssistantFixture(t)
	ctx := context.Background()
	agent := mustAgent(t, f)
	f.server.assistant.DispatchStallNoticeAfter = time.Nanosecond
	f.server.assistant.OwnerWaitLimit = time.Hour
	busy := f.startSession(t, "ws_alice", "", "busy executor")
	item := ownerItem(t, f, sessionRef(busy.ID, "executing"))
	answer, text, failed := dispatchStep(t, f, item, "next-step", "")
	if failed || answer.TargetSessionID != busy.ID {
		t.Fatalf("dispatch_item to the busy executor = %s", text)
	}
	connectAliceDevice(f)
	deliver := func() store.PersonalAgentOperation {
		t.Helper()
		op, err := f.server.store.GetPersonalAgentOperation(ctx, agent.ID, answer.ID)
		if err != nil {
			t.Fatal(err)
		}
		f.server.assistant.DeliverOperation(ctx, op)
		op, err = f.server.store.GetPersonalAgentOperation(ctx, agent.ID, answer.ID)
		if err != nil {
			t.Fatal(err)
		}
		return op
	}
	signals := func() []store.PersonalAgentItemSignal {
		t.Helper()
		waiting, err := f.server.store.(interface {
			WaitingPersonalAgentItemSignals(context.Context, string, string) ([]store.PersonalAgentItemSignal, error)
		}).WaitingPersonalAgentItemSignals(ctx, agent.ID, item.ID)
		if err != nil {
			t.Fatal(err)
		}
		return waiting
	}
	first := deliver()
	if first.Status != "waiting" || first.Reason != "existing_owner_busy" || first.ConflictSessionID != busy.ID || first.Attempts != 1 ||
		first.WaitingSince == "" || first.NoticedReason != "" || len(signals()) != 0 {
		t.Fatalf("first wait = %+v", first)
	}
	second := deliver()
	if second.Status != "waiting" || second.Attempts != 2 || second.WaitingSince != first.WaitingSince || second.NoticedReason != "stalled:existing_owner_busy" {
		t.Fatalf("second wait = %+v", second)
	}
	lease, _ := time.Parse(time.RFC3339Nano, second.LeaseUntil)
	updated, _ := time.Parse(time.RFC3339Nano, second.UpdatedAt)
	if gap := lease.Sub(updated); gap < 15*time.Second || gap > 25*time.Second {
		t.Fatalf("second wait's lease = %s after its save, want about 20s", gap)
	}
	told := signals()
	if len(told) != 1 || told[0].MergeKey != "operation:"+first.ID || told[0].Source == nil || told[0].Source.NoticeKind != store.NoticeKindDispatchStalled ||
		!strings.Contains(told[0].Prompt, busy.ID) || !strings.Contains(told[0].Prompt, "next-step") {
		t.Fatalf("stall notice = %+v", told)
	}
	if third := deliver(); third.Status != "waiting" || third.Attempts != 3 {
		t.Fatalf("third wait = %+v", third)
	}
	if again := signals(); len(again) != 1 || again[0].ID != told[0].ID {
		t.Fatalf("the stall was told again: %+v", again)
	}
	f.server.assistant.OwnerWaitLimit = time.Nanosecond
	failedOp := deliver()
	if failedOp.Status != "failed" || failedOp.Reason != "existing_owner_busy" || failedOp.ConflictSessionID != busy.ID ||
		failedOp.LeaseUntil != "" || failedOp.NoticedReason != "failed:existing_owner_busy" {
		t.Fatalf("bounded wait did not fail: %+v", failedOp)
	}
	// A step of the person's own item is no item attention: the dispatching
	// conversation is told.
	if final := signals(); len(final) != 1 || final[0].ID == told[0].ID || !strings.Contains(final[0].Prompt, "dispatch_item") {
		t.Fatalf("failure notice = %+v", final)
	}
	if due, err := f.server.store.DuePersonalAgentOperations(ctx, time.Now().Add(time.Hour).UTC().Format(time.RFC3339Nano), 20); err != nil || len(due) != 0 {
		t.Fatalf("a failed step is still due: %+v %v", due, err)
	}
}

// The item's live holder is woken by the notice itself.
func TestDispatchStallWakesTheItemHolder(t *testing.T) {
	t.Parallel()
	f := newAssistantFixture(t)
	ctx := context.Background()
	agent := mustAgent(t, f)
	f.server.assistant.DispatchStallNoticeAfter = time.Nanosecond
	connectAliceDevice(f)
	holder := endedSession(t, f, "the item's conversation")
	busy := f.startSession(t, "ws_alice", "", "busy executor")
	item := ownerItem(t, f, sessionRef(busy.ID, "executing"))
	claimed, _, err := f.server.store.(interface {
		ClaimPersonalAgentItem(context.Context, string, string, string, string) (store.PersonalAgentListItem, string, error)
	}).ClaimPersonalAgentItem(ctx, store.PersonalAgentActorAssistant, agent.ID, item.ID, holder.ID)
	if err != nil || claimed.HolderSessionID != holder.ID {
		t.Fatalf("claim the item for its conversation: %+v %v", claimed, err)
	}
	answer, text, failed := dispatchStep(t, f, item, "next-step", "")
	if failed {
		t.Fatalf("dispatch_item: %s", text)
	}
	op, err := f.server.store.GetPersonalAgentOperation(ctx, agent.ID, answer.ID)
	if err != nil {
		t.Fatal(err)
	}
	for range 2 { // the first round starts the wait, the second tells it
		f.server.assistant.DeliverOperation(ctx, op)
		if op, err = f.server.store.GetPersonalAgentOperation(ctx, agent.ID, op.ID); err != nil {
			t.Fatal(err)
		}
	}
	woken, err := f.server.store.GetAgentSessionSummary(ctx, holder.ID)
	if err != nil {
		t.Fatal(err)
	}
	if source := woken.Input.InputSource; source == nil || source.Kind != "foundry_notice" || source.NoticeKind != store.NoticeKindDispatchStalled ||
		!strings.Contains(woken.Input.Prompt, busy.ID) {
		t.Fatalf("holder input = %+v", woken.Input)
	}
}

// A target that no longer exists cannot be waited for: the step fails at
// once. The person retries a failed step through the HTTP API.
func TestMissingTargetFailsAndThePersonRetries(t *testing.T) {
	t.Parallel()
	f := newAssistantFixture(t)
	ctx := context.Background()
	agent := mustAgent(t, f)
	item := ownerItem(t, f)
	op, err := f.server.store.CapturePersonalAgentOperation(ctx, store.PersonalAgentOperation{
		ID: "paop_gone", UserID: f.aliceID, AssistantID: agent.ID, ItemID: item.ID, IntentRevision: item.IntentRevision,
		StepKey: "continue-gone", WorkspaceID: "ws_alice", SourceSessionID: f.conversation.ID, TargetSessionID: "sess_gone",
		InputID: flow.InputID("paop_gone"), Prompt: "carry on", RequestHash: "gone",
	})
	if err != nil {
		t.Fatal(err)
	}
	f.server.assistant.DeliverOperation(ctx, op)
	failed, err := f.server.store.GetPersonalAgentOperation(ctx, agent.ID, op.ID)
	if err != nil || failed.Status != "failed" || failed.Reason != "owner_permission_required" || failed.ConflictSessionID != "sess_gone" || failed.LeaseUntil != "" {
		t.Fatalf("missing target = %+v %v", failed, err)
	}
	retry := func(as string, id string, revision int64) (int, store.PersonalAgentOperation, string) {
		t.Helper()
		recorder := doAuthCall(t, f.handler, f.as(as, http.MethodPost, "/api/personal-agent/operations/"+id+"/retry", fmt.Sprintf(`{"revision":%d}`, revision)))
		var answer store.PersonalAgentOperation
		_ = json.Unmarshal(recorder.Body.Bytes(), &answer)
		return recorder.Code, answer, recorder.Body.String()
	}
	if code, _, body := retry(f.alice, op.ID, failed.Revision-1); code != http.StatusConflict {
		t.Fatalf("retry at a stale revision = %d %s", code, body)
	}
	if code, _, body := retry(f.bob, op.ID, failed.Revision); code == http.StatusAccepted {
		t.Fatalf("bob retried alice's step: %s", body)
	}
	code, retried, body := retry(f.alice, op.ID, failed.Revision)
	if code != http.StatusAccepted || retried.Status != "pending" || retried.ID == op.ID || retried.StepKey != fmt.Sprintf("continue-gone~r%d", failed.Revision) ||
		retried.TargetSessionID != "sess_gone" || retried.IntentRevision != item.IntentRevision || !strings.Contains(body, `"stepKey"`) || strings.Contains(body, `"prompt"`) {
		t.Fatalf("retry = %d %s", code, body)
	}
	stored, err := f.server.store.GetPersonalAgentOperation(ctx, agent.ID, retried.ID)
	if err != nil || stored.Prompt != "carry on" || stored.SourceSessionID != f.conversation.ID {
		t.Fatalf("retried step = %+v %v", stored, err)
	}
	if code, again, body := retry(f.alice, op.ID, failed.Revision); code != http.StatusAccepted || again.ID != retried.ID {
		t.Fatalf("second retry of the same failure = %d %s", code, body)
	}
	if code, _, body := retry(f.alice, retried.ID, retried.Revision); code != http.StatusConflict {
		t.Fatalf("retry of a pending step = %d %s", code, body)
	}
}

// Switching the reason a step waits for never restarts its bound: a step that
// first waited on another executor and now waits on its busy target fails
// once the whole wait passes the limit.
func TestOwnerWaitBoundSurvivesAReasonSwitch(t *testing.T) {
	t.Parallel()
	f := newAssistantFixture(t)
	ctx := context.Background()
	agent := mustAgent(t, f)
	f.server.assistant.OwnerWaitLimit = 15 * time.Minute
	f.server.assistant.DispatchStallNoticeAfter = time.Hour
	busy := f.startSession(t, "ws_alice", "", "busy executor")
	item := ownerItem(t, f, sessionRef(busy.ID, "executing"))
	answer, text, failed := dispatchStep(t, f, item, "next-step", "")
	if failed {
		t.Fatalf("dispatch_item: %s", text)
	}
	connectAliceDevice(f)
	op, err := f.server.store.GetPersonalAgentOperation(ctx, agent.ID, answer.ID)
	if err != nil {
		t.Fatal(err)
	}
	// It has waited 20 minutes on another executor so far.
	since := time.Now().Add(-20 * time.Minute).UTC().Format(time.RFC3339Nano)
	op.Status, op.Reason, op.ConflictSessionID, op.WaitingSince, op.Attempts = "waiting", "existing_owner_conflict", "sess_other", since, 9
	if op, err = f.server.store.SavePersonalAgentOperation(ctx, op); err != nil {
		t.Fatal(err)
	}
	f.server.assistant.DeliverOperation(ctx, op)
	settled, err := f.server.store.GetPersonalAgentOperation(ctx, agent.ID, op.ID)
	if err != nil || settled.Status != "failed" || settled.Reason != "existing_owner_busy" || settled.WaitingSince != since ||
		settled.Attempts != 10 || settled.ConflictSessionID != busy.ID {
		t.Fatalf("a switched wait restarted its bound: %+v %v", settled, err)
	}
}
