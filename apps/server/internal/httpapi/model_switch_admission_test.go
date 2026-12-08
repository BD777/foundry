package httpapi

import (
	"context"
	"errors"
	"testing"

	"github.com/foundry-dev/foundry/apps/server/internal/modeladmission"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// DEV-394: a message that switches an idle session's account is admitted by
// the account it switches to, not the one the session ran on.
func TestModelSwitchAdmissionChecksTheRequestedAccount(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	backing := newEmptyTestStore(t)
	const workspace, device, full, free = "ws_queue", "dev_queue", "codex_dev394_full", "codex_dev394_free"
	// Both accounts' agents, as the device reports them.
	register := func() {
		t.Helper()
		if err := backing.RegisterDaemon(ctx, store.DaemonRegistration{
			Device:    store.DeviceProjection{ID: device, Label: "Queue Device"},
			Workspace: store.WorkspaceProjection{ID: workspace, Name: "Queue", LocalPath: t.TempDir()},
			Agents: []store.AgentProjection{
				{ID: "agent_queue", DeviceID: device, WorkspaceID: workspace, Provider: "codex", ProfileID: full, Status: "healthy"},
				{ID: "agent_free", DeviceID: device, WorkspaceID: workspace, Provider: "codex", ProfileID: free, Status: "healthy"},
			},
		}); err != nil {
			t.Fatal(err)
		}
	}
	register()
	if err := backing.PutModelProviderSettings(ctx, store.ModelProviderSettingsKey{DeviceID: device, ProfileID: full},
		store.ModelProviderSettings{Limits: &store.ModelProviderLimits{MaxConcurrency: 1}}); err != nil {
		t.Fatal(err)
	}
	server := NewServer(backing)
	live := serveForTest(t, server)
	// Another session holds the full account's only slot.
	holder, err := server.sessionService.Start(ctx, store.CreateAgentSessionInput{
		WorkspaceID: workspace, AgentID: "agent_queue", Provider: "codex", ProfileID: full, Model: "gpt-test",
		Prompt: "long task", Source: store.SessionSourceChat,
	})
	if err != nil || holder.Status != "queued" {
		t.Fatalf("holder = %+v, %v", holder, err)
	}
	// The session to switch ran on the full account and is idle.
	target, err := backing.CreateAgentSession(ctx, store.CreateAgentSessionInput{
		WorkspaceID: workspace, AgentID: "agent_queue", Provider: "codex", ProfileID: full, Model: "gpt-test",
		Prompt: "first", Source: store.SessionSourceChat,
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := backing.StartAgentSession(ctx, target.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := backing.CompleteAgentSession(ctx, target.ID, "done", "native-target"); err != nil {
		t.Fatal(err)
	}
	daemon := connectQueueDaemon(t, live.URL, device, workspace, "codex", nil)
	if runs := daemon.waitForRuns(1); runs[0].ID != holder.ID {
		t.Fatalf("device ran %s, want the holder %s", runs[0].ID, holder.ID)
	}
	// The test device's hello reports one agent; keep both.
	register()

	switched, err := server.sessionService.Send(ctx, target.ID, store.SendAgentSessionInput{
		Prompt: "continue on the free account", ProfileID: free, Model: "gpt-test", RequireIdle: true,
	}, nil)
	if err != nil {
		t.Fatalf("switch to the free account refused: %v", err)
	}
	if switched.ProfileID != free || switched.Status == "failed" {
		t.Fatalf("switched = %s on %s (%q)", switched.Status, switched.ProfileID, switched.Error)
	}
	if runs := daemon.waitForRuns(2); runs[1].ID != target.ID || runs[1].ProfileID != free {
		t.Fatalf("device ran %s on %s, want %s on %s", runs[1].ID, runs[1].ProfileID, target.ID, free)
	}

	if _, err := backing.StartAgentSession(ctx, target.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := backing.CompleteAgentSession(ctx, target.ID, "done again", "native-target"); err != nil {
		t.Fatal(err)
	}
	_, err = server.sessionService.Send(ctx, target.ID, store.SendAgentSessionInput{
		Prompt: "back to the full account", ProfileID: full, Model: "gpt-test", RequireIdle: true,
	}, nil)
	var refusal *modeladmission.Refusal
	if !errors.As(err, &refusal) || refusal.Code != "concurrency" || refusal.Scope != "account" {
		t.Fatalf("switch to the full account = %v, want its concurrency refusal", err)
	}
	failed, err := backing.GetAgentSessionSummary(ctx, target.ID)
	if err != nil {
		t.Fatal(err)
	}
	if failed.Status != "failed" || failed.ProfileID != full || failed.Error != refusal.Error() {
		t.Fatalf("refused switch = %s on %s (%q)", failed.Status, failed.ProfileID, failed.Error)
	}
}
