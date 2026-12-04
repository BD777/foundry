package sessions

import (
	"context"
	"testing"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

func TestFailedTurnRetryStopsOnPermanentFailureAndCapsAttempts(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	f := newDelegationFixture(t)
	db := f.db
	svc := f.service

	// Case 1: Permanent quota failure stops reopening immediately instead of looping every 30 minutes.
	quotaSession, err := db.CreateAgentSession(ctx, store.CreateAgentSessionInput{
		WorkspaceID: "ws_waiting", AgentID: "agent_waiting", Provider: "claude", Prompt: "hello", Source: store.SessionSourceChat,
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.StartAgentSession(ctx, quotaSession.ID); err != nil {
		t.Fatal(err)
	}
	admitted, err := db.AdmitSessionInboxItem(ctx, store.SessionInboxItem{
		SessionID: quotaSession.ID, InputID: "in-quota", SenderSessionID: "foundry",
		Prompt: "idle fact", RequestedDelivery: store.DeliveryTurnEnd,
	}, store.SessionInboxRules{Now: time.Now().UTC()})
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := db.ChangeSessionInboxItem(ctx, quotaSession.ID, admitted.Item.InputID, store.SessionInboxChange{
		From: []string{store.InboxHeld}, State: store.InboxDelivered,
		DeliveredAs: "turn", DeliveredInputID: quotaSession.Input.ID,
	}); err != nil {
		t.Fatal(err)
	}
	failedQuota, err := db.FailAgentSession(ctx, quotaSession.ID, "You've hit your weekly limit · resets 2pm (America/Toronto)")
	if err != nil {
		t.Fatal(err)
	}
	svc.reopenFailedTurnInbox(ctx, failedQuota)
	got, found, err := db.SessionInboxItem(ctx, quotaSession.ID, "in-quota")
	if err != nil || !found {
		t.Fatalf("read quota inbox item: found=%v err=%v", found, err)
	}
	if got.State != store.InboxFailed || got.Reason != inboxReasonTurnFailedExhausted {
		t.Fatalf("permanent failure inbox state = %s (%s), want failed (%s)", got.State, got.Reason, inboxReasonTurnFailedExhausted)
	}

	// Case 2: Already-held items on a failed session exceeding the attempt cap are retired by withoutWaitingInboxItems.
	cappedSession, err := db.CreateAgentSession(ctx, store.CreateAgentSessionInput{
		WorkspaceID: "ws_waiting", AgentID: "agent_waiting", Provider: "claude", Prompt: "hello", Source: store.SessionSourceChat,
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.StartAgentSession(ctx, cappedSession.ID); err != nil {
		t.Fatal(err)
	}
	cappedFailed, err := db.FailAgentSession(ctx, cappedSession.ID, "temporary upstream 502")
	if err != nil {
		t.Fatal(err)
	}
	held, err := db.AdmitSessionInboxItem(ctx, store.SessionInboxItem{
		SessionID: cappedSession.ID, InputID: "in-capped", SenderSessionID: "foundry",
		Prompt: "idle fact", RequestedDelivery: store.DeliveryTurnEnd,
	}, store.SessionInboxRules{Now: time.Now().UTC()})
	if err != nil {
		t.Fatal(err)
	}
	item := held.Item
	for range failedTurnRetryMaxAttempts {
		item, _, err = db.ChangeSessionInboxItem(ctx, cappedSession.ID, item.InputID, store.SessionInboxChange{
			From: []string{store.InboxHeld}, State: store.InboxHeld,
			Reason: inboxReasonTurnFailed, CountAttempt: true,
		})
		if err != nil {
			t.Fatal(err)
		}
	}
	due := svc.withoutWaitingInboxItems(ctx, cappedFailed, []store.SessionInboxItem{item}, []int{0}, time.Now().UTC().Add(time.Hour))
	if len(due) != 0 {
		t.Fatalf("exhausted failed-turn item was still due: %v", due)
	}
	after, _, err := db.SessionInboxItem(ctx, cappedSession.ID, "in-capped")
	if err != nil {
		t.Fatal(err)
	}
	if after.State != store.InboxFailed || after.Reason != inboxReasonTurnFailedExhausted {
		t.Fatalf("capped inbox state = %s (%s), want failed (%s)", after.State, after.Reason, inboxReasonTurnFailedExhausted)
	}
}
