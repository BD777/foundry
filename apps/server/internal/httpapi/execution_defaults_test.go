package httpapi

import (
	"context"
	"net/http"
	"testing"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

func saveLearningProfile(t *testing.T, f *externalAccountsFixture) store.ProfileDefinition {
	t.Helper()
	profile, err := f.db.SaveProfile(context.Background(), store.SaveProfileInput{
		ID: "provider_worker", Runtime: "codex", Label: "Worker relay",
		AuthMode: "custom", ConnectionType: "openai_compatible",
		BaseURL: "https://worker.example", Model: "cheap-worker",
		Models: []string{"cheap-worker", "cheap-worker-fast"}, OwnerUserID: f.aliceID,
	})
	if err != nil {
		t.Fatal(err)
	}
	return profile
}

func TestRetiredExecutionDefaultsRemainReadable(t *testing.T) {
	t.Parallel()
	f := newExternalAccountsFixture(t)
	profile := saveLearningProfile(t, f)
	if err := f.db.SetExecutionDefault(context.Background(), store.StoredExecutionModelDefault{
		OwnerUserID: f.aliceID, WorkspaceID: "ws_alice", ProviderKind: "api", ProviderID: profile.ID,
		Runtime: "codex", Model: "cheap-worker", Effort: "high",
		Alternatives: []store.ExecutionModelChoice{{ProviderKind: "api", ProviderID: profile.ID, Runtime: "codex", Model: "cheap-worker-fast"}},
	}); err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{"/api/execution-default", "/api/workspaces/ws_alice/execution-default"} {
		var refusal modelSelectionRetired
		f.call(f.alice, http.MethodPut, path, `{"providerId":"provider_other"}`,
			http.StatusConflict, "retired execution defaults write", &refusal)
		if refusal.Code != "legacy_model_selection_retired" || refusal.Use != "model_options" {
			t.Fatalf("retired write = %+v", refusal)
		}
	}
	var workspace executionDefaultsView
	f.call(f.alice, http.MethodGet, "/api/workspaces/ws_alice/execution-default", "", http.StatusOK, "legacy workspace read", &workspace)
	if workspace.Saved == nil || workspace.Effective.Model != "cheap-worker" || len(workspace.Effective.Alternatives) != 1 {
		t.Fatalf("retired write changed the saved default: %+v", workspace)
	}
	alice := f.providerSession(store.CreateAgentSessionInput{CreatedByUserID: f.aliceID})
	var effective executionDefaultsView
	alice.ok("get_execution_default", `{"workspaceId":"ws_alice"}`, &effective)
	if effective.Effective.Model != workspace.Effective.Model {
		t.Fatalf("legacy MCP effective = %+v", effective)
	}
}
