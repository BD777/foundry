package httpapi

import (
	"context"
	"strings"
	"testing"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

func TestRetiredWorkerGroupsRemainReadable(t *testing.T) {
	t.Parallel()
	f := newExternalAccountsFixture(t)
	profile := saveLearningProfile(t, f)
	seed, err := f.db.SaveWorkerGroup(context.Background(), store.StoredWorkerGroup{
		OwnerUserID: f.aliceID, Label: "Existing group",
		Members: []store.WorkerGroupMember{{ProviderKind: "api", ProviderID: profile.ID, Runtime: "codex", Model: "cheap-worker"}},
	})
	if err != nil {
		t.Fatal(err)
	}
	alice := f.providerSession(store.CreateAgentSessionInput{CreatedByUserID: f.aliceID})
	text, failed, _ := alice.call("worker_groups", `{"action":"save","label":"New group"}`)
	if !failed || !strings.Contains(text, "legacy_model_selection_retired") {
		t.Fatalf("retired MCP write = %v %s", failed, text)
	}
	var listed struct {
		Groups []store.WorkerGroup `json:"groups"`
	}
	alice.ok("worker_groups", `{"action":"list"}`, &listed)
	if len(listed.Groups) != 1 || listed.Groups[0].ID != seed.ID {
		t.Fatalf("legacy groups = %+v", listed)
	}
}
