package httpapi

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// chatParent is an orchestrator chat in ws_budget that named its own model.
func (f accountsFixture) chatParent(t *testing.T, provider, profileID, model string) (store.AgentSession, string) {
	t.Helper()
	ctx := context.Background()
	parent, err := f.db.CreateAgentSession(ctx, store.CreateAgentSessionInput{
		CreatedByUserID: f.aliceID, WorkspaceID: "ws_budget",
		Provider: provider, ProfileID: profileID, Model: model, Prompt: "orchestrate", Source: "chat",
	})
	if err != nil {
		t.Fatal(err)
	}
	token, err := f.db.MintAgentSessionToken(ctx, parent.ID)
	if err != nil {
		t.Fatal(err)
	}
	return parent, token
}

func setWorkspaceExecutionDefault(t *testing.T, db executionDefaultWriter, userID, workspaceID string, value store.StoredExecutionModelDefault) {
	t.Helper()
	value.OwnerUserID, value.WorkspaceID = userID, workspaceID
	if value.Alternatives == nil {
		value.Alternatives = []store.ExecutionModelChoice{}
	}
	if err := db.SetExecutionDefault(context.Background(), value); err != nil {
		t.Fatal(err)
	}
}

type executionDefaultWriter interface {
	SetExecutionDefault(ctx context.Context, value store.StoredExecutionModelDefault) error
}

// childStartResult is the create_session answer this file reads.
type childStartResult struct {
	ID     string `json:"id"`
	Model  string `json:"model"`
	RunsOn string `json:"runsOn"`
}

func createChildSession(t *testing.T, call func(string, any) (string, bool), arguments map[string]any) childStartResult {
	t.Helper()
	if _, given := arguments["prompt"]; !given {
		arguments["prompt"] = "do the work"
	}
	text, isError := call("create_session", arguments)
	if isError {
		t.Fatalf("create_session = %s", text)
	}
	var result childStartResult
	if err := json.Unmarshal([]byte(text), &result); err != nil || result.ID == "" {
		t.Fatalf("create_session result = %s", text)
	}
	return result
}

func storedSession(t *testing.T, f accountsFixture, id string) store.AgentSession {
	t.Helper()
	session, err := f.db.GetAgentSession(context.Background(), id)
	if err != nil {
		t.Fatal(err)
	}
	return session
}

func TestChildSessionInheritsAvailableCallerBinding(t *testing.T) {
	t.Parallel()
	f := newAccountsFixture(t)
	parent, token := f.chatParent(t, "codex", accountsGateway, "parent-model")
	setWorkspaceExecutionDefault(t, f.db, f.aliceID, "ws_budget", store.StoredExecutionModelDefault{
		ProviderID: f.service.ID, Runtime: "claude", Model: "old-default",
	})
	child := createChildSession(t, mcpToolCaller(t, f.server.Routes(), token), map[string]any{})
	stored := storedSession(t, f, child.ID)
	if stored.Provider != parent.Provider || stored.ProfileID != parent.ProfileID || stored.Model != parent.Model ||
		stored.ParentSessionID != parent.ID || !strings.Contains(child.RunsOn, "inherited") {
		t.Fatalf("child = %s/%s (%s)", stored.ProfileID, stored.Model, child.RunsOn)
	}
}

func TestChildSessionUnavailableCallerReturnsCandidates(t *testing.T) {
	t.Parallel()
	f := newAccountsFixture(t)
	_, token := f.chatParent(t, "claude", "claude_local", "parent-opus")
	call := mcpToolCaller(t, f.server.Routes(), token)
	raw, failed := call("create_session", map[string]any{"prompt": "work"})
	var refusal modelSelectionRequired
	if !failed || json.Unmarshal([]byte(raw), &refusal) != nil || refusal.Code != "model_selection_required" ||
		len(refusal.Options) == 0 {
		t.Fatalf("wanted action-ready candidates, got %s", raw)
	}
}

func TestChildSessionKeepsAnExplicitModelAndEffort(t *testing.T) {
	t.Parallel()
	f := newAccountsFixture(t)
	_, token := f.chatParent(t, "claude", "claude_local", "parent-opus")
	call := mcpToolCaller(t, f.server.Routes(), token)
	child := createChildSession(t, call, map[string]any{"profileId": accountsGateway, "model": "flux/GPT-6.1-Sol", "codexReasoningEffort": "low"})
	stored := storedSession(t, f, child.ID)
	if stored.ProfileID != accountsGateway || stored.Model != "flux/GPT-6.1-Sol" || stored.Effort() != "low" {
		t.Fatalf("an explicit choice was changed: %s/%s (%s)", stored.ProfileID, stored.Model, stored.Effort())
	}
}

func TestChildSessionForkKeepsItsSourceAgent(t *testing.T) {
	t.Parallel()
	f := newAccountsFixture(t)
	parent, token := f.chatParent(t, "claude", "claude_local", "parent-opus")
	setWorkspaceExecutionDefault(t, f.db, f.aliceID, "ws_budget", store.StoredExecutionModelDefault{
		ProviderID: accountsGateway, Runtime: "codex", Model: "flux/GPT-6.1-Sol",
	})

	child := createChildSession(t, mcpToolCaller(t, f.server.Routes(), token), map[string]any{"prompt": "fork it", "forkSessionId": parent.ID})
	stored := storedSession(t, f, child.ID)
	if stored.Provider != parent.Provider || stored.ProfileID != parent.ProfileID || stored.AgentID != parent.AgentID {
		t.Fatalf("fork runs on %s %s/%s, want its source's %s %s/%s", stored.Provider, stored.ProfileID, stored.AgentID, parent.Provider, parent.ProfileID, parent.AgentID)
	}
	if child.RunsOn != "" {
		t.Fatalf("a fork needs no execution-model remark: %q", child.RunsOn)
	}
}
