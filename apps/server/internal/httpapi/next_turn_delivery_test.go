package httpapi

import (
	"context"
	"testing"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// A next_turn message joins the turn an agent works in, and leaves one that
// answered and only waits for its background work alone (DEV-434).
func TestNextTurnMessageWakesNoWaitingAgent(t *testing.T) {
	t.Parallel()
	fixture := newInboxFixtureForProvider(t, true, "claude")
	ctx := context.Background()
	waiting := func(want bool) {
		t.Helper()
		waitForTest(t, "the session's background wait", func() bool {
			session, err := fixture.backing.GetAgentSessionSummary(ctx, fixture.session.ID)
			return err == nil && (session.BackgroundWaitSince != "") == want
		})
	}
	fixture.reportEvent(backgroundWaitEvent("1"))
	waiting(true)
	const inputID = "0b1f7a52-6c3e-4a55-8d2f-1f0c6f8a9e01"
	if _, err := fixture.backing.AdmitSessionInboxItem(ctx, store.SessionInboxItem{
		SessionID: fixture.session.ID, InputID: inputID, SenderSessionID: "sess_sender",
		Prompt: "the person asked it something", RequestedDelivery: store.DeliveryNextTurn,
	}, store.SessionInboxRules{Now: time.Now().UTC()}); err != nil {
		t.Fatal(err)
	}
	fixture.server.sessionService.PumpInbox(ctx)
	if item := fixture.item(inputID); item.State != store.InboxHeld || item.Reason != "next_turn" || item.Attempts != 0 {
		t.Fatalf("message to a waiting agent = %+v, want it held for the next turn", item)
	}

	fixture.reportEvent(store.AgentSessionEvent{ID: "evt_request", Label: store.ProcessLabelRequestingModel, Level: "info"})
	waiting(false)
	fixture.server.sessionService.PumpInbox(ctx)
	if steer := fixture.nextSteer(); steer.InputID != inputID || steer.Delivery != store.DeliveryBoundary {
		t.Fatalf("steer = %+v, want the message at the working turn's next step", steer)
	}
}
