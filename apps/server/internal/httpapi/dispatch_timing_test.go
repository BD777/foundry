package httpapi

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/dispatchtiming"
	"github.com/foundry-dev/foundry/apps/server/internal/personalagent/flow"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

func TestDispatchTimingJoinsInboxAndTarget(t *testing.T) {
	t.Parallel()
	f := newDigestFixture(t)
	ctx := context.Background()
	agent := defaultAssistantOf(t, f.server, f.aliceID)
	const private = "test content that belongs only in the session"
	entry, err := f.server.assistant.CaptureInbox(ctx, agent, "web", store.PersonalAgentInboxCapture{MessageID: "timing", Text: private})
	if err != nil {
		t.Fatal(err)
	}
	f.server.assistant.DrainInbox(ctx)
	coordinator := f.daemon.nextChatRun()
	if !coordinator.DispatchTiming {
		t.Fatal("Assistant dispatch did not enable Worker timing")
	}
	item, err := f.db.AddPersonalAgentItem(ctx, store.PersonalAgentActorAssistant, store.PersonalAgentListItem{
		AssistantID: agent.ID, UserID: f.aliceID, Text: private, HomeWorkspaceID: "ws_budget",
		Plan: &store.PersonalAgentItemPlan{Mode: "execute", Progress: "ready"},
	})
	if err != nil {
		t.Fatal(err)
	}
	op, err := f.db.CapturePersonalAgentOperation(ctx, store.PersonalAgentOperation{
		ID: "paop_timing", InputID: flow.InputID("paop_timing"), UserID: f.aliceID, AssistantID: agent.ID,
		SourceInputID: entry.InputID, SourceSessionID: coordinator.Session.ID, ItemID: item.ID,
		WorkspaceID: "ws_budget", IntentRevision: item.IntentRevision, StepKey: "timing", Prompt: private, RequestHash: "hash",
	})
	if err != nil {
		t.Fatal(err)
	}
	f.server.assistant.DeliverOperation(ctx, op)
	target := f.daemon.nextChatRun()
	if !target.DispatchTiming {
		t.Fatal("target dispatch did not enable Worker timing")
	}
	// Status requests still traverse the real websocket. Send one batch
	// with a valid phase and one with content in an unrecognized phase.
	now := time.Now()
	dispatch := target.Session.DispatchID
	if dispatch == "" {
		dispatch = op.InputID
	}
	f.daemon.write("", wsDispatchTimingType, wsDispatchTimingPayload{
		SessionID: target.Session.ID, InputID: op.InputID, DispatchID: dispatch, SentAt: now,
		Points: []dispatchtiming.Point{
			{Phase: "worker.accepted", At: now, Reason: private},
			{Phase: "native.first_output", At: now},
			{Phase: private, At: now},
		},
	})
	f.daemon.complete(target.Session, "test complete")
	waitForStatus(t, f.db, target.Session.ID, "completed")
	read := func(owner, query string) *httptest.ResponseRecorder {
		r := httptest.NewRequest(http.MethodGet, "/api/personal-agent/dispatch-timing?"+query, nil)
		w := httptest.NewRecorder()
		f.server.handleDispatchTiming(w, r.WithContext(actorInContext(r.Context(), Actor{Kind: ActorAccount, Account: &store.User{ID: owner}})))
		return w
	}
	for _, query := range []string{"inboxId=" + entry.ID, "sessionId=" + target.Session.ID + "&inputId=" + op.InputID} {
		w := read(f.aliceID, query)
		if w.Code != http.StatusOK || strings.Contains(w.Body.String(), private) {
			t.Fatalf("unexpected diagnostic response (%d): %s", w.Code, w.Body)
		}
		var data struct {
			Spans []dispatchtiming.Span
			Hops  []dispatchtiming.Hop
		}
		if err := json.Unmarshal(w.Body.Bytes(), &data); err != nil {
			t.Fatal(err)
		}
		for _, phase := range []string{"inbox.receipt", "inbox.input_committed", "operation.drain", "operation.target_created", "worker.accepted", "native.first_output"} {
			if !slices.ContainsFunc(data.Spans, func(span dispatchtiming.Span) bool { return span.Phase == phase }) {
				t.Errorf("missing %s in read-back for %s: %s", phase, query, w.Body)
			}
		}
		if !slices.ContainsFunc(data.Hops, func(h dispatchtiming.Hop) bool {
			return h.From == "device.queue" && h.To == "worker.accepted" && h.MinMs != nil && h.MaxMs != nil
		}) {
			t.Error("missing clock-bounded device handoff")
		}
	}
	if w := read("another-account", "inboxId="+entry.ID); w.Code != http.StatusNotFound {
		t.Fatal("foreign trace visible", w.Code)
	}
}
