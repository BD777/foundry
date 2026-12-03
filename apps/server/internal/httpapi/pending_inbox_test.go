package httpapi

import (
	"context"
	"net/http"
	"testing"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

func TestInboxEntryNeedsThePersonOnlyWhenAnAttemptFailedOrItWaitsOnThem(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name  string
		entry store.PersonalAgentInboxEntry
		want  bool
	}{
		{"failed attempt", store.PersonalAgentInboxEntry{Status: "delivered", SessionID: "sess_1", ResultStatus: "failed"}, true},
		{"stopped attempt", store.PersonalAgentInboxEntry{Status: "delivered", SessionID: "sess_1", ResultStatus: "canceled"}, true},
		{"settled stopped attempt", store.PersonalAgentInboxEntry{Status: "resolved", SessionID: "sess_1", ResultStatus: "canceled"}, false},
		{"waits on the computer", store.PersonalAgentInboxEntry{Status: "waiting", WaitingReason: "device_offline"}, true},
		{"busy assistant clears itself", store.PersonalAgentInboxEntry{Status: "waiting", WaitingReason: "assistant_busy"}, false},
		{"attempt still running", store.PersonalAgentInboxEntry{Status: "delivered", SessionID: "sess_1"}, false},
		{"answered", store.PersonalAgentInboxEntry{Status: "resolved", SessionID: "sess_1", ResultStatus: "completed"}, false},
		{"dismissed", store.PersonalAgentInboxEntry{Status: "cancelled", WaitingReason: "device_offline"}, false},
	}
	for _, tc := range cases {
		if got := inboxEntryNeedsPerson(tc.entry); got != tc.want {
			t.Errorf("%s: needs the person = %v, want %v", tc.name, got, tc.want)
		}
	}
}

func TestFailedInboxAttemptIsOneItemOnItsMessage(t *testing.T) {
	t.Parallel()
	f := newDigestFixture(t)
	ctx := context.Background()
	agent := defaultAssistantOf(t, f.server, f.aliceID)
	entry, err := f.server.assistant.CaptureInbox(ctx, agent, "web", store.PersonalAgentInboxCapture{MessageID: "web-request-failed", Text: "写一份周报"})
	if err != nil {
		t.Fatalf("capture: %v", err)
	}
	f.server.assistant.DrainInbox(ctx)
	run := f.daemon.nextChatRun()
	failed, err := f.server.store.GetPersonalAgentInbox(ctx, agent.ID, entry.ID)
	if err != nil {
		t.Fatal(err)
	}
	const failure = "API Error: 429 rate_limit_error"
	failed.SessionID, failed.ResultStatus, failed.ResultError = run.Session.ID, "failed", failure
	failed.Status, failed.WaitingReason = "delivered", "execution_failed"
	if _, err := f.server.store.SavePersonalAgentInbox(ctx, failed); err != nil {
		t.Fatal(err)
	}

	// The turn's own failure belongs to the message's item, not to a second one.
	pendingReactions{f.server}.recordTurnFailure(ctx, run.Session, failure, "model_rate_limit")
	if !f.server.assistantInboxTurn(ctx, run.Session) {
		t.Fatal("the attempt is not recognised as an unprocessed message's turn")
	}
	if !f.server.reconcileInboxPending(ctx, f.aliceID, map[string]bool{}) {
		t.Fatal("the failed message has no pending item")
	}
	items, err := f.server.store.ListPendingItems(ctx, f.aliceID, []string{store.PendingOpen}, "", 50)
	if err != nil {
		t.Fatal(err)
	}
	var inbox []store.PendingItem
	turnFailed := 0
	for _, item := range items {
		switch item.Source {
		case store.PendingSourceAssistantInbox:
			inbox = append(inbox, item)
		case store.PendingSourceTurnFailed:
			turnFailed++
		}
	}
	if turnFailed != 0 || len(inbox) != 1 {
		t.Fatalf("one failed message wants one item: turn_failed %d, items %+v", turnFailed, items)
	}
	if inbox[0].Key != "inbox:"+entry.ID || inbox[0].FailureCategory != "rate_limited" {
		t.Fatalf("the message's item = %+v", inbox[0])
	}
	if f.server.reconcileInboxPending(ctx, f.aliceID, map[string]bool{inbox[0].Key: true}) {
		t.Fatal("reconciling an unchanged inbox changed its items")
	}

	answered, err := f.server.store.GetPersonalAgentInbox(ctx, agent.ID, entry.ID)
	if err != nil {
		t.Fatal(err)
	}
	answered.Status, answered.ResultStatus, answered.WaitingReason = "resolved", "completed", ""
	if _, err := f.server.store.SavePersonalAgentInbox(ctx, answered); err != nil {
		t.Fatal(err)
	}
	f.server.reconcileInboxPending(ctx, f.aliceID, map[string]bool{inbox[0].Key: true})
	closed, err := f.server.store.GetPendingItem(ctx, f.aliceID, inbox[0].ID)
	if err != nil {
		t.Fatal(err)
	}
	if closed.State != store.PendingDone {
		t.Fatalf("an answered message's item = %+v, want done", closed)
	}
}

func TestInboxRetryBeforeTheNativeEndReceiptIsRefusedWithItsCode(t *testing.T) {
	t.Parallel()
	f := newDigestFixture(t)
	ctx := context.Background()
	agent := defaultAssistantOf(t, f.server, f.aliceID)
	entry, err := f.server.assistant.CaptureInbox(ctx, agent, "web", store.PersonalAgentInboxCapture{MessageID: "web-request-refused", Text: "写一份月报"})
	if err != nil {
		t.Fatalf("capture: %v", err)
	}
	f.server.assistant.DrainInbox(ctx)
	run := f.daemon.nextChatRun()
	failed, err := f.server.store.GetPersonalAgentInbox(ctx, agent.ID, entry.ID)
	if err != nil {
		t.Fatal(err)
	}
	failed.SessionID, failed.ResultStatus, failed.ResultError = run.Session.ID, "failed", "API Error: 429 rate_limit_error"
	failed.Status, failed.WaitingReason = "delivered", "execution_failed"
	saved, err := f.server.store.SavePersonalAgentInbox(ctx, failed)
	if err != nil {
		t.Fatal(err)
	}
	// The attempt has no native end receipt yet, so the retry is refused.
	_, err = f.server.assistant.RetryInbox(ctx, agent, entry.ID, store.PersonalAgentInboxAction{
		Action: "retry", Revision: saved.Revision, RequestID: "retry-refused-1",
	})
	if err == nil {
		t.Fatal("a retry before the native end receipt was accepted")
	}
	code, status := inboxRetryRefusal(err)
	if code != inboxRetryNotSettledCode || status != http.StatusConflict {
		t.Fatalf("refusal = %q/%d, want %q/409 (err %v)", code, status, inboxRetryNotSettledCode, err)
	}
}

func TestUnprocessedMessageShowsWhenItWasSent(t *testing.T) {
	t.Parallel()
	f := newDigestFixture(t)
	ctx := context.Background()
	agent := defaultAssistantOf(t, f.server, f.aliceID)
	entry, err := f.server.assistant.CaptureInbox(ctx, agent, "web", store.PersonalAgentInboxCapture{MessageID: "web-request-sent-at", Text: "记下这件事"})
	if err != nil {
		t.Fatalf("capture: %v", err)
	}
	saved, err := f.server.store.GetPersonalAgentInbox(ctx, agent.ID, entry.ID)
	if err != nil {
		t.Fatal(err)
	}
	_, source, err := f.server.inboxItemEntry(ctx, f.aliceID, store.PendingItem{
		UserID: f.aliceID, AssistantID: agent.ID, Source: store.PendingSourceAssistantInbox, Key: "inbox:" + entry.ID,
	})
	if err != nil || source.CreatedAt == "" || source.CreatedAt != saved.CreatedAt {
		t.Fatalf("message time = %q (%v), want the entry's %q", source.CreatedAt, err, saved.CreatedAt)
	}
}

func TestFailedItemInboxAttemptStaysInNeedsYouAfterHandoffAndClosesOnRecovery(t *testing.T) {
	t.Parallel()
	f := newDigestFixture(t)
	ctx := context.Background()
	agent := defaultAssistantOf(t, f.server, f.aliceID)
	item := addConversationItem(t, f, agent, f.aliceID, "Prepare the report", store.PersonalAgentItemOwnerPerson)
	entry, err := f.server.assistant.CaptureInbox(ctx, agent, "web", store.PersonalAgentInboxCapture{
		MessageID: "failed-scoped", Text: "Draft the report", ItemID: item.ID,
	})
	if err != nil {
		t.Fatal(err)
	}
	f.server.assistant.DrainInbox(ctx)
	run := f.daemon.nextChatRun()
	holder := s2Session(t, f, agent, "Take over the report.")
	if _, _, err := f.db.ClaimPersonalAgentItem(ctx, store.PersonalAgentActorPerson, agent.ID, item.ID, holder.ID); err != nil {
		t.Fatal(err)
	}
	failed, err := f.db.GetPersonalAgentInbox(ctx, agent.ID, entry.ID)
	if err != nil || failed.SessionID != run.Session.ID {
		t.Fatalf("dispatch receipt = %+v (%v)", failed, err)
	}
	failed.ResultStatus, failed.ResultError, failed.WaitingReason = "failed", "API Error: 429 rate_limit_error", "execution_failed"
	saved, err := f.db.SavePersonalAgentInbox(ctx, failed)
	if err != nil {
		t.Fatal(err)
	}
	if !f.server.reconcileInboxPending(ctx, f.aliceID, map[string]bool{}) {
		t.Fatal("item-scoped failure is missing from aggregate Needs You")
	}
	linked, err := f.server.needsYouByItem(ctx, f.aliceID)
	if err != nil || len(linked[item.ID]) != 1 || linked[item.ID][0].SessionID != run.Session.ID {
		t.Fatalf("Needs You links after handoff = %+v (%v)", linked, err)
	}
	pendingID := linked[item.ID][0].ID
	saved.Status, saved.ResultStatus, saved.WaitingReason = "resolved", "completed", ""
	if _, err := f.db.SavePersonalAgentInbox(ctx, saved); err != nil {
		t.Fatal(err)
	}
	f.server.reconcileInboxPending(ctx, f.aliceID, map[string]bool{inboxPendingKey(entry): true})
	closed, err := f.db.GetPendingItem(ctx, f.aliceID, pendingID)
	if err != nil || closed.State != store.PendingDone {
		t.Fatalf("recovered item turn Needs You record = %+v (%v)", closed, err)
	}
}
