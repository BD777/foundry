package httpapi

import (
	"context"
	"fmt"
	"testing"

	"github.com/foundry-dev/foundry/apps/server/internal/personalagent/flow"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// runControlFor keeps a dispatched run control of a new session of alice's
// assistant; end fails the session on the server first.
func runControlFor(t *testing.T, f digestFixture, prompt string, end bool) (store.AgentSession, store.PersonalAgentRunControl) {
	t.Helper()
	ctx := context.Background()
	agent := defaultAssistantOf(t, f.server, f.aliceID)
	session, err := f.db.CreateAgentSession(ctx, store.CreateAgentSessionInput{CreatedByUserID: f.aliceID, WorkspaceID: "ws_pa", AgentID: "agent_pa", Prompt: prompt})
	if err != nil {
		t.Fatal(err)
	}
	if end {
		if session, err = f.db.FailAgentSession(ctx, session.ID, "dispatch failed"); err != nil {
			t.Fatal(err)
		}
	} else if session, err = f.db.StartAgentSession(ctx, session.ID); err != nil {
		t.Fatal(err)
	}
	c, err := f.server.store.EnsurePersonalAgentRunControl(ctx, store.PersonalAgentRunControl{ID: flow.Key("parctl", session.ID, session.Input.ID), AssistantID: agent.ID, UserID: f.aliceID, SessionID: session.ID, InputID: session.Input.ID, Role: "coordinator", DispatchAttempted: true})
	if err != nil {
		t.Fatal(err)
	}
	return session, c
}

// A session the server ended, whose device answers the cancel with no run of
// the input and does not run the session, settles in one pass: nothing will
// ever send its native end (dev had 507 such controls asked every 5 s). The
// session keeps its own outcome.
func TestAssistantEndedRunSettlesWhenItsDeviceHoldsNoRun(t *testing.T) {
	t.Parallel()
	f := newDigestFixture(t)
	ctx := context.Background()
	f.daemon.cancelPending.Store(true)
	session, c := runControlFor(t, f, "Synthetic failed digest", true)
	f.server.assistant.ReconcileRunControl(ctx, c)
	got, err := f.server.store.GetPersonalAgentRunControl(ctx, c.AssistantID, c.ID)
	if err != nil {
		t.Fatal(err)
	}
	if got.State != "stopped" || got.ConfirmedAt == "" || got.WaitingReason != "" {
		t.Fatalf("ended run not settled: %+v", got)
	}
	if after, _ := f.server.store.GetAgentSessionSummary(ctx, session.ID); after.Status != "failed" || after.Error != session.Error {
		t.Fatalf("settling relabelled the session: %q %q", after.Status, after.Error)
	}
}

// A stop of a session still running waits for the device's word however
// the device answers, and a pass that changes nothing writes nothing.
func TestAssistantRunControlWritesOnlyWhatChanged(t *testing.T) {
	t.Parallel()
	f := newDigestFixture(t)
	ctx := context.Background()
	f.daemon.cancelPending.Store(true)
	_, watched := runControlFor(t, f, "Synthetic running turn", false)
	for range 3 {
		f.server.assistant.ReconcileRunControl(ctx, watched)
	}
	if got, _ := f.server.store.GetPersonalAgentRunControl(ctx, watched.AssistantID, watched.ID); got.State != "monitoring" || got.Revision != watched.Revision {
		t.Fatalf("a watched run was rewritten on every pass: %+v (was revision %d)", got, watched.Revision)
	}

	_, c := runControlFor(t, f, "Synthetic stopped turn", false)
	c, err := f.server.store.RequestPersonalAgentRunStop(ctx, c.AssistantID, c.ID, "person_requested")
	if err != nil {
		t.Fatal(err)
	}
	f.server.assistant.ReconcileRunControl(ctx, c)
	first, _ := f.server.store.GetPersonalAgentRunControl(ctx, c.AssistantID, c.ID)
	if first.State != "stop_requested" || first.WaitingReason != "native_end_pending" || first.ConfirmedAt != "" {
		t.Fatalf("a running stop settled without the device's word: %+v", first)
	}
	f.server.assistant.ReconcileRunControl(ctx, first)
	f.server.assistant.ReconcileRunControl(ctx, first)
	if again, _ := f.server.store.GetPersonalAgentRunControl(ctx, c.AssistantID, c.ID); again.Revision != first.Revision {
		t.Fatalf("an unchanged wait was written again: revision %d -> %d", first.Revision, again.Revision)
	}
}

// One drain reaches every control, not only the first page, and settles the
// dead ones through the reconcile; a control left waiting is not asked
// again on the next pass but after its back-off.
func TestAssistantRunControlDrainPagesAndBacksOff(t *testing.T) {
	t.Parallel()
	f := newDigestFixture(t)
	ctx := context.Background()
	f.daemon.cancelPending.Store(true)
	var drain func(context.Context)
	for _, job := range f.server.assistant.Jobs() {
		if job.Name == "personal-agent-run-controls" {
			drain = job.Run
		}
	}
	if drain == nil {
		t.Fatal("no run control job")
	}
	dead := make([]store.PersonalAgentRunControl, 0, 105)
	for index := range 105 {
		_, c := runControlFor(t, f, fmt.Sprintf("Synthetic dead digest %d", index), true)
		dead = append(dead, c)
	}
	_, waiting := runControlFor(t, f, "Synthetic stop that waits", false)
	if _, err := f.server.store.RequestPersonalAgentRunStop(ctx, waiting.AssistantID, waiting.ID, "person_requested"); err != nil {
		t.Fatal(err)
	}
	drain(ctx)
	for _, c := range dead {
		if got, _ := f.server.store.GetPersonalAgentRunControl(ctx, c.AssistantID, c.ID); got.State != "stopped" {
			t.Fatalf("control %s left %q after one drain", c.ID, got.State)
		}
	}
	asked := f.daemon.cancels.Load()
	drain(ctx)
	if again := f.daemon.cancels.Load(); again != asked {
		t.Fatalf("the next pass asked the device %d more times; a waiting stop backs off", again-asked)
	}
	if got, _ := f.server.store.GetPersonalAgentRunControl(ctx, waiting.AssistantID, waiting.ID); got.State != "stop_requested" {
		t.Fatalf("a running stop settled: %+v", got)
	}
}
