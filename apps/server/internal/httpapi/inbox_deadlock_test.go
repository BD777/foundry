package httpapi

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// DEV-394: a parent's message starts its idle child's next turn from the
// inbox; model admission refuses that turn, so the child fails at once and
// its report to the parent is settled, all while the message is being
// placed. The old global placement lock deadlocked here: placement held it
// across the dispatch, and the report's settlement waited for it.
func TestInboxDeliveryRefusedByAdmissionDoesNotDeadlockChildReport(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	backing := newEmptyTestStore(t)
	const workspace, device, profile = "ws_queue", "dev_queue", "codex_dev394_api"
	if err := backing.RegisterDaemon(ctx, store.DaemonRegistration{
		Device:    store.DeviceProjection{ID: device, Label: "Queue Device"},
		Workspace: store.WorkspaceProjection{ID: workspace, Name: "Queue", LocalPath: t.TempDir()},
		Agents: []store.AgentProjection{{ID: "agent_queue", DeviceID: device, WorkspaceID: workspace,
			Provider: "codex", ProfileID: profile, Status: "healthy"}},
	}); err != nil {
		t.Fatal(err)
	}
	if err := backing.PutModelProviderSettings(ctx, store.ModelProviderSettingsKey{DeviceID: device, ProfileID: profile},
		store.ModelProviderSettings{Limits: &store.ModelProviderLimits{MaxConcurrency: 1}}); err != nil {
		t.Fatal(err)
	}
	server := NewServer(backing)
	live := serveForTest(t, server)
	// The parent, queued while its device is away, takes the account's only
	// slot once the device connects.
	parent, err := server.sessionService.Start(ctx, store.CreateAgentSessionInput{
		WorkspaceID: workspace, AgentID: "agent_queue", Provider: "codex", ProfileID: profile, Model: "gpt-test",
		Prompt: "orchestrate", Source: store.SessionSourceChat,
	})
	if err != nil || parent.Status != "queued" || parent.ProfileID != profile {
		t.Fatalf("parent = %+v, %v", parent, err)
	}
	// Its child ended a turn before and is idle.
	child, err := backing.CreateAgentSession(ctx, store.CreateAgentSessionInput{
		WorkspaceID: workspace, AgentID: "agent_queue", Provider: "codex", ProfileID: profile, Model: "gpt-test",
		Prompt: "first slice", Source: "agent", ParentSessionID: parent.ID,
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := backing.StartAgentSession(ctx, child.ID); err != nil {
		t.Fatal(err)
	}
	if child, err = backing.CompleteAgentSession(ctx, child.ID, "First slice done.", "native-child"); err != nil {
		t.Fatal(err)
	}
	daemon := connectQueueDaemon(t, live.URL, device, workspace, "codex", nil)
	if runs := daemon.waitForRuns(1); runs[0].ID != parent.ID {
		t.Fatalf("device ran %s, want the parent %s", runs[0].ID, parent.ID)
	}
	if parent, err = backing.StartAgentSession(ctx, parent.ID); err != nil {
		t.Fatal(err)
	}

	type sent struct{ err error }
	result := make(chan sent, 1)
	go func() {
		_, _, err := server.sessionService.SendInboxMessage(ctx, child, "", parent.ID, store.DeliveryBoundary, "Next slice, please.", nil, nil)
		result <- sent{err}
	}()
	select {
	case got := <-result:
		// The sender hears the refusal, as from a direct send.
		if got.err == nil || !strings.Contains(got.err.Error(), "Model admission refused (concurrency") {
			t.Fatalf("send = %v, want the admission refusal", got.err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("inbox delivery deadlocked: the refused turn's report waited for the placement that refused it")
	}

	failed, err := backing.GetAgentSessionSummary(ctx, child.ID)
	if err != nil {
		t.Fatal(err)
	}
	if failed.Status != "failed" || !strings.Contains(failed.Error, "concurrency") {
		t.Fatalf("child = %s %q (runs %d), want failed by the concurrency refusal", failed.Status, failed.Error, len(daemon.dispatched()))
	}
	// The parent's message outdated the refused turn: its report is settled,
	// not delivered, and the pump still delivers the parent's other messages.
	items, err := backing.SessionInboxItems(ctx, parent.ID, time.Now().Add(-time.Hour), 50)
	if err != nil {
		t.Fatal(err)
	}
	settled := false
	for _, item := range items {
		if item.SenderSessionID == child.ID && item.State == store.InboxConsumed && item.Reason == childReportSupersededReason {
			settled = true
		}
	}
	if !settled {
		t.Fatalf("parent inbox = %+v, want the refused turn's report settled as superseded", items)
	}
	pumped := make(chan struct{})
	go func() { server.sessionService.PumpInbox(ctx); close(pumped) }()
	select {
	case <-pumped:
	case <-time.After(10 * time.Second):
		t.Fatal("the inbox pump stayed blocked after the refusal")
	}
}
