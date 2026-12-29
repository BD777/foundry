package httpapi

import (
	"context"
	"net/http"
	"testing"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

func backgroundWaitEvent(id string) store.AgentSessionEvent {
	return store.AgentSessionEvent{ID: "evt_wait_" + id, Label: store.ProcessLabelWaitingBackgroundTasks, Level: "info", Detail: "2 background task(s) are still open"}
}

// A session another created keeps its turn while its background work runs. A
// message for the turn's end goes in once its agent has answered: a watch
// that never ends held every one for ten minutes (DEV-433).
func TestTurnEndMessageReachesAnAgentThatOnlyWaits(t *testing.T) {
	t.Parallel()
	fixture := newInboxFixtureForProvider(t, true, "claude")
	ctx := context.Background()
	send := func(text string) string {
		t.Helper()
		_, receipt, err := fixture.server.sessionService.SendInboxMessage(ctx, fixture.session, "", "sess_sender", store.DeliveryTurnEnd, text, nil, nil)
		if err != nil {
			t.Fatal(err)
		}
		return receipt.InputID
	}
	waiting := func(want bool) {
		t.Helper()
		waitForTest(t, "the session's background wait", func() bool {
			session, err := fixture.backing.GetAgentSessionSummary(ctx, fixture.session.ID)
			return err == nil && (session.BackgroundWaitSince != "") == want
		})
	}
	first := send("child one is done")
	fixture.server.sessionService.PumpInbox(ctx)
	if state := fixture.item(first).State; state != store.InboxHeld {
		t.Fatalf("a working agent was given a turn_end message: %s", state)
	}

	fixture.reportEvent(backgroundWaitEvent("1"))
	waiting(true)
	session, err := fixture.backing.GetAgentSessionSummary(ctx, fixture.session.ID)
	if err != nil || session.Status != "running" || session.AnswerRevision != session.ID+":"+session.BackgroundWaitSince {
		t.Fatalf("answered session = %+v, %v; want it running with an unread answer", session, err)
	}
	// What its subagents report does not end the wait.
	fixture.reportEvent(store.AgentSessionEvent{ID: "evt_sub", Label: store.ProcessLabelSubtaskRunning, Level: "info", Detail: "Reading"})
	fixture.server.sessionService.PumpInbox(ctx)
	if steer := fixture.nextSteer(); steer.InputID != first {
		t.Fatalf("steer = %+v, want the waiting message", steer)
	}

	// It took the message and works again: the next one waits for its answer.
	fixture.reportEvent(store.AgentSessionEvent{ID: "evt_" + first, Label: store.EventLabelSteeredIntoTurn, Level: "info", Detail: "child one is done"})
	waiting(false)
	second := send("child two is done")
	fixture.server.sessionService.PumpInbox(ctx)
	if state := fixture.item(second).State; state != store.InboxHeld {
		t.Fatalf("a working agent was given the next message: %s", state)
	}
	fixture.reportEvent(backgroundWaitEvent("2"))
	waiting(true)
	fixture.server.sessionService.PumpInbox(ctx)
	if steer := fixture.nextSteer(); steer.InputID != second {
		t.Fatalf("steer = %+v, want the second message", steer)
	}
}

// The person's message for after the turn goes in too, once, and one the
// device refuses is not sent over and over.
func TestPersonsMessageReachesAnAgentThatOnlyWaits(t *testing.T) {
	t.Parallel()
	fixture := newChoicesFixture(t, "claude", store.CreateAgentSessionInput{Model: "opus"})
	report := func(event store.AgentSessionEvent) {
		event.SessionID = fixture.session.ID
		fixture.daemon.write(event.ID, wsSessionEventType, wsSessionEventPayload{Event: event})
	}
	fixture.client.queue(http.MethodPost, fixture.path, `{"text":"then this","runSettings":{}}`, "", http.StatusCreated)
	// Queueing it looks at the turn once, on its own time.
	fixture.server.chatQueueKicks.Wait()
	if sent := fixture.daemon.steeredTexts(); len(sent) != 0 {
		t.Fatalf("a working agent was given %v", sent)
	}
	fixture.daemon.mu.Lock()
	fixture.daemon.refusal = "This session is not accepting active steer input."
	fixture.daemon.mu.Unlock()
	report(backgroundWaitEvent("1"))
	fixture.steers(1)
	// Once for the wait and, if the device connected only now, once for that;
	// never because it was refused.
	fixture.server.chatQueueKicks.Wait()
	time.Sleep(150 * time.Millisecond)
	fixture.server.chatQueueKicks.Wait()
	refused := len(fixture.daemon.steeredTexts())
	if refused > 2 {
		t.Fatalf("a refused message was sent %d times", refused)
	}

	fixture.daemon.mu.Lock()
	fixture.daemon.refusal = ""
	fixture.daemon.mu.Unlock()
	report(store.AgentSessionEvent{ID: "evt_request", Label: store.ProcessLabelRequestingModel, Level: "info"})
	waitForTest(t, "the agent to go on", func() bool { return fixture.saved().BackgroundWaitSince == "" })
	report(backgroundWaitEvent("2"))
	if steers := fixture.steers(refused + 1); len(steers) != refused+1 || steers[refused].Message != "then this" {
		t.Fatalf("steers = %+v", steers)
	}
	if items := fixture.client.queue(http.MethodGet, fixture.path, "", "", http.StatusOK).Items; len(items) != 0 {
		t.Fatalf("the sent message still waits: %+v", items)
	}

	// While the agent only waits, a new message needs no delivery of its own.
	report(store.AgentSessionEvent{ID: "evt_request_2", Label: store.ProcessLabelRequestingModel, Level: "info"})
	waitForTest(t, "the agent to go on", func() bool { return fixture.saved().BackgroundWaitSince == "" })
	report(backgroundWaitEvent("3"))
	waitForTest(t, "the agent to wait", func() bool { return fixture.saved().BackgroundWaitSince != "" })
	fixture.client.queue(http.MethodPost, fixture.path, `{"text":"and this","runSettings":{}}`, "", http.StatusCreated)
	if steers := fixture.steers(refused + 2); steers[refused+1].Message != "and this" {
		t.Fatalf("steers = %+v", steers)
	}
}

// A turn that ends after it only waited ends with the answer its readers
// had. A wait no server recorded is found when one starts.
func TestBackgroundWaitEndsWithItsTurn(t *testing.T) {
	t.Parallel()
	fixture := newChoicesFixture(t, "claude", store.CreateAgentSessionInput{Model: "opus"})
	ctx := context.Background()
	for _, event := range []store.AgentSessionEvent{
		{ID: "evt_a", Label: store.ProcessLabelRequestingModel, At: "2100-01-01T00:00:01Z"},
		{ID: "evt_b", Label: store.ProcessLabelWaitingBackgroundTasks, At: "2100-01-01T00:00:02Z"},
		{ID: "evt_c", Label: store.ProcessLabelSubtaskRunning, At: "2100-01-01T00:00:03Z"},
	} {
		event.SessionID, event.Level = fixture.session.ID, "info"
		if err := fixture.backing.AppendAgentSessionEvent(ctx, event); err != nil {
			t.Fatal(err)
		}
	}
	fixture.server.RecoverBackgroundWaits(ctx)
	waited := fixture.saved()
	if waited.BackgroundWaitSince == "" || waited.AnswerRevision == "" {
		t.Fatalf("the wait was not found: %+v", waited)
	}
	fixture.daemon.complete(fixture.session, "the answer")
	waitForTest(t, "the turn to end", func() bool { return fixture.saved().Status == "completed" })
	if ended := fixture.saved(); ended.BackgroundWaitSince != "" || ended.AnswerRevision != waited.AnswerRevision {
		t.Fatalf("ended session = wait %q, revision %q; want no wait and the revision %q", ended.BackgroundWaitSince, ended.AnswerRevision, waited.AnswerRevision)
	}
}
