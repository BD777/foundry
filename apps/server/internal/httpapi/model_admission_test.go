package httpapi

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/modeladmission"
	"github.com/foundry-dev/foundry/apps/server/internal/modelpool"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

func TestModelAdmissionOfflineRedispatchUsesLatestSettings(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	backing := newEmptyTestStore(t)
	const workspace, device, profile = "ws_queue", "dev_queue", "codex_dev375_api"
	err := backing.RegisterDaemon(ctx, store.DaemonRegistration{
		Device:    store.DeviceProjection{ID: device, Label: "Queue Device"},
		Workspace: store.WorkspaceProjection{ID: workspace, Name: "Queue", LocalPath: t.TempDir()},
		Agents: []store.AgentProjection{{ID: "agent_queue", DeviceID: device, WorkspaceID: workspace,
			Provider: "codex", ProfileID: profile, Status: "healthy"}},
	})
	if err != nil {
		t.Fatal(err)
	}
	server := NewServer(backing)
	live := serveForTest(t, server)
	start := func(prompt string) store.AgentSession {
		t.Helper()
		session, err := server.sessionService.Start(ctx, store.CreateAgentSessionInput{
			WorkspaceID: workspace, AgentID: "agent_queue", Provider: "codex",
			ProfileID: profile, Model: "gpt-test", Prompt: prompt,
		})
		if err != nil || session.Status != "queued" || session.ProfileID != profile {
			t.Fatalf("offline session = %+v, %v", session, err)
		}
		return session
	}
	first := start("oldest")
	second := start("newer")
	key := store.ModelProviderSettingsKey{DeviceID: device, ProfileID: profile}
	if err := backing.PutModelProviderSettings(ctx, key,
		store.ModelProviderSettings{Limits: &store.ModelProviderLimits{MaxConcurrency: 1}}); err != nil {
		t.Fatal(err)
	}
	daemon := connectQueueDaemon(t, live.URL, device, workspace, "codex", nil)
	if runs := daemon.waitForRuns(1); runs[0].ID != first.ID {
		t.Fatalf("allowed %s, want oldest %s", runs[0].ID, first.ID)
	}
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		got, err := backing.GetAgentSessionSummary(ctx, second.ID)
		if err != nil {
			t.Fatal(err)
		}
		if got.Status == "failed" {
			if !strings.Contains(got.Error, "concurrency") || len(daemon.dispatched()) != 1 {
				t.Fatalf("offline refusal = %q, runs = %d", got.Error, len(daemon.dispatched()))
			}
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("offline admission refusal did not settle the session")
}

func TestModelAdmissionRefusalHTTPFacts(t *testing.T) {
	t.Parallel()
	used, reset := 96.0, float64(time.Now().Add(time.Hour).Unix())
	err := &modeladmission.Refusal{Code: "subscription_threshold", Scope: "account",
		Window:   &store.ModelQuotaWindow{LimitID: "five_hour", UsedPercent: &used, ResetsAt: &reset},
		ResetsAt: &reset}
	w := httptest.NewRecorder()
	writeResult(w, nil, err)
	if w.Code != http.StatusTooManyRequests || !strings.Contains(w.Body.String(), `"window":{"limitId":"five_hour"`) ||
		!strings.Contains(w.Body.String(), `"code":"subscription_threshold"`) {
		t.Fatalf("response = %d %s", w.Code, w.Body.String())
	}
}

func TestModelAdmissionEquivalentAccounts(t *testing.T) {
	t.Parallel()
	f := failoverFixture(t)
	ctx := context.Background()
	group, err := f.db.GetWorkerGroup(ctx, f.child.WorkerGroupID)
	if err != nil {
		t.Fatal(err)
	}
	if !equivalentAccountMembers(group, f.child) {
		t.Fatal("expected an explicitly selected homogeneous account set")
	}
	openAccountBreaker(t, f, f.child.ProfileID)
	for _, change := range []func(*store.StoredWorkerGroup){
		func(g *store.StoredWorkerGroup) { g.Members[1].Model = "another-model" },
		func(g *store.StoredWorkerGroup) { g.Members[1].Effort = "high" },
		func(g *store.StoredWorkerGroup) { g.Members[1].Runtime = "codex" },
		func(g *store.StoredWorkerGroup) { g.OwnerUserID = "another-owner" },
	} {
		mixed := group
		mixed.Members = append([]store.WorkerGroupMember(nil), group.Members...)
		change(&mixed)
		if equivalentAccountMembers(mixed, f.child) {
			t.Fatalf("accepted an ineligible account set: %+v", mixed)
		}
	}
	group.Members[1].Model = "another-model"
	if _, err := f.db.SaveWorkerGroup(ctx, group); err != nil {
		t.Fatal(err)
	}
	if _, _, ok, err := f.server.fallbackMember(ctx, f.child); err != nil || ok {
		t.Fatalf("mixed models permitted a fallback: %v, %v", ok, err)
	}
}

func TestModelAdmissionHealthUsesBound402And429Evidence(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	const owner = "user_lineage"
	f := failoverFixture(t)
	q := modeladmission.Query{Now: time.Now().UTC(), Binding: modeladmission.Binding{
		Key: store.ModelProviderSettingsKey{OwnerUserID: owner, ProfileID: f.child.ProfileID}, Runtime: f.child.Provider,
		Model: f.child.Model}, Attempt: modeladmission.SessionAttempt(f.child)}
	st := f.server.store.(modeladmission.Store)
	if ok, err := st.ReserveModelAdmission(ctx, q, true); err != nil || !ok {
		t.Fatalf("restore = %v, %v", ok, err)
	}
	f.server.hub.observeAdmissionHealth(ctx, f.child, "provider-429", "", "", false, q.Now)
	f.server.hub.observeAdmissionHealth(ctx, f.child, "provider-402",
		modelpool.AccountUnusableReason("payment_required", ""), "", false, q.Now)
	restarted := NewServer(f.server.store)
	if err := restarted.restoreAdmissionHealth(ctx); err != nil {
		t.Fatal(err)
	}
	q.Health = func(active, ceiling int) modeladmission.Health {
		return restarted.hub.health.admissionSnapshot(q.Binding.Domain(), q.Now, ceiling, active)
	}
	var refusal *modeladmission.Refusal
	if err := st.CheckModelAdmission(ctx, q); !errors.As(err, &refusal) ||
		refusal.HTTPStatus() != http.StatusPaymentRequired || refusal.ResetsAt == nil {
		t.Fatalf("restarted refusal = %v", err)
	}
}
