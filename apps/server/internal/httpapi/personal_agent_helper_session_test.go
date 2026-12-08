package httpapi

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/personalagent/flow"
	"github.com/foundry-dev/foundry/apps/server/internal/sessions"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// createHelper starts a session through the assistant's create_session and
// answers the session it started, or the tool's refusal.
func (f assistantFixture) createHelper(t *testing.T, arguments map[string]any) (store.AgentSession, string, bool) {
	t.Helper()
	text, failed := f.tool(t, f.token, "create_session", arguments)
	if failed {
		return store.AgentSession{}, text, true
	}
	var answer struct {
		ID     string `json:"id"`
		Status string `json:"status"`
	}
	if err := json.Unmarshal([]byte(text), &answer); err != nil || answer.ID == "" {
		t.Fatalf("create_session answer = %q (%v)", text, err)
	}
	session, err := f.server.store.GetAgentSessionSummary(context.Background(), answer.ID)
	if err != nil {
		t.Fatal(err)
	}
	return session, text, false
}

// The assistant starts a helper through the generic create_session: in a
// workspace its permission package includes, as its conversation's child,
// followed as a task and counted against the person's §9 limits.
func TestAssistantCreatesHelperThroughCreateSession(t *testing.T) {
	t.Parallel()
	f := newAssistantFixture(t)
	ctx := context.Background()
	helper, text, failed := f.createHelper(t, map[string]any{
		"workspaceId": "ws_alice", "prompt": "tidy the synthetic photos", "title": "Tidy photos", "taskType": " Photo  Sorting ",
	})
	if failed {
		t.Fatalf("create_session: %s", text)
	}
	if helper.WorkspaceID != "ws_alice" || helper.ParentSessionID != f.conversation.ID ||
		helper.CreatedByUserID != f.aliceID || helper.Source != store.SessionSourceAgent || helper.Title != "Tidy photos" || helper.Input.TaskType != "photo-sorting" {
		t.Fatalf("helper = %+v", helper)
	}
	agent := mustAgent(t, f)
	tasks, err := f.server.store.ListPersonalAgentTasks(ctx, agent.ID, nil)
	if err != nil {
		t.Fatal(err)
	}
	followed := false
	for _, task := range tasks {
		if task.SessionID == helper.ID && task.ConversationSessionID == f.conversation.ID {
			followed = true
		}
	}
	if !followed {
		t.Fatalf("the helper is not followed as an assistant task: %+v", tasks)
	}
}

// Only workspaces the assistant's permission package includes as a Member
// start a helper; the refusal reads as dispatch_item's.
func TestAssistantCreateSessionRefusesOutOfScopeWorkspace(t *testing.T) {
	t.Parallel()
	f := newAssistantFixture(t)
	f.editPackage(t, func(pkg *store.PermissionPackage) {
		pkg.Workspaces = store.PermissionListRule{Scope: store.PermissionListScopeListed, Include: []string{"ws_bob"}}
	})
	if _, text, failed := f.createHelper(t, map[string]any{"workspaceId": "ws_alice", "prompt": "work here"}); !failed || !strings.Contains(text, "permissions do not include") {
		t.Fatalf("create_session outside the package = %q, want it refused", text)
	}
	helper, text, failed := f.createHelper(t, map[string]any{"workspaceId": "ws_bob", "prompt": "work there"})
	if !failed || helper.ID != "" || !strings.Contains(text, "model_selection_required") {
		t.Fatalf("different device inside the package should request a concrete binding: %q", text)
	}
}

// The caller's active binding and explicit choices drive helper launches.
func TestAssistantCreateSessionInheritsCallerAndHonorsExplicitChoice(t *testing.T) {
	t.Parallel()
	f := newAssistantFixture(t)
	ctx := context.Background()
	agent := mustAgent(t, f)
	agent.Settings.RoleOverrides = map[string]store.PersonalAgentRunPreference{
		"executor": {ProfileID: "codex_local", Runtime: "codex", Model: "cheap-model", Effort: "low"},
	}
	if _, err := f.server.store.SavePersonalAgentSettings(ctx, agent.ID, agent.Settings); err != nil {
		t.Fatal(err)
	}
	helper, text, failed := f.createHelper(t, map[string]any{"workspaceId": "ws_alice", "prompt": "sort the inbox"})
	if failed {
		t.Fatalf("create_session: %s", text)
	}
	if helper.Provider != f.conversation.Provider || helper.ProfileID != f.conversation.ProfileID || helper.Input.ModelChoiceReason != "inherited" {
		t.Fatalf("helper did not inherit the caller: %+v", helper)
	}
	registerHelperAccounts(t, f)
	helper, text, failed = f.createHelper(t, map[string]any{
		"workspaceId": "ws_alice", "prompt": "sort other photos", "profileId": "codex_local",
		"model": "pick-outside-the-old-list", "codexReasoningEffort": "high", "modelChoiceReason": "fits the task",
	})
	if failed || helper.ProfileID != "codex_local" || helper.Model != "pick-outside-the-old-list" ||
		helper.CodexReasoningEffort != "high" || helper.Input.ModelChoiceReason != "fits the task" {
		t.Fatalf("explicit selection: %s %+v", text, helper)
	}
}

// An operation captured before the generic start path (already in flight)
// still drains: it starts a session through the same admission, delivers
// the assistant's own prompt without a Foundry preamble, and reconciles to
// review when that turn completes.
func TestLegacyInFlightOperationDrainsThroughTheGenericPath(t *testing.T) {
	t.Parallel()
	f := newAssistantFixture(t)
	ctx := context.Background()
	agent := mustAgent(t, f)
	items := f.server.store.(store.PersonalAgentListStore)
	item, err := items.AddPersonalAgentItem(ctx, store.PersonalAgentActorAssistant, store.PersonalAgentListItem{
		AssistantID: agent.ID, UserID: f.aliceID, Text: "tidy the synthetic photos",
		HomeWorkspaceID: "ws_alice", Plan: &store.PersonalAgentItemPlan{Mode: "execute", Progress: "ready"},
	})
	if err != nil {
		t.Fatal(err)
	}
	const prompt = "Tidy the synthetic photos; report the files you changed."
	op, err := f.server.store.CapturePersonalAgentOperation(ctx, store.PersonalAgentOperation{
		ID: "legacy-dispatch", UserID: f.aliceID, AssistantID: agent.ID, ItemID: item.ID, IntentRevision: item.IntentRevision,
		StepKey: "legacy", WorkspaceID: "ws_alice", SourceSessionID: f.conversation.ID,
		ExecutionChoice: "default", InputID: flow.InputID("legacy-dispatch"),
		Prompt: prompt, RequestHash: "legacy-request",
	})
	if err != nil {
		t.Fatal(err)
	}
	op.Status = "dispatching"
	if op, err = f.server.store.SavePersonalAgentOperation(ctx, op); err != nil {
		t.Fatal(err)
	}
	f.server.hub.connections["dev_alice"] = &daemonConnection{
		hub: f.server.hub, deviceID: "dev_alice", done: make(chan struct{}), send: make(chan wsEnvelope, 64),
		rpc: newDaemonRPC(), activeSessions: map[string]bool{}, dispatchedSessions: map[string]string{},
	}
	f.server.assistant.DeliverOperation(ctx, op)
	delivered, err := f.server.store.GetPersonalAgentOperation(ctx, agent.ID, op.ID)
	if err != nil || delivered.Status != "delivered" || delivered.SessionID == "" {
		t.Fatalf("legacy operation did not deliver: %+v %v", delivered, err)
	}
	session, err := f.server.store.GetAgentSessionSummary(ctx, delivered.SessionID)
	if err != nil {
		t.Fatal(err)
	}
	if session.Input.Prompt != prompt {
		t.Fatalf("delivered prompt = %q, want the assistant's brief alone", session.Input.Prompt)
	}
	if session.ParentSessionID != f.conversation.ID || session.WorkspaceID != "ws_alice" || session.Source != store.SessionSourceAgent {
		t.Fatalf("legacy helper = %+v", session)
	}
	if session.Status == "queued" {
		if _, err := f.server.store.StartAgentSession(ctx, session.ID); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := f.server.store.CompleteAgentSession(ctx, session.ID, "Changed 2 files.", "native-legacy"); err != nil {
		t.Fatal(err)
	}
	f.server.assistant.DeliverOperation(ctx, delivered)
	reviewed, err := f.server.store.GetPersonalAgentOperation(ctx, agent.ID, op.ID)
	if err != nil || reviewed.Status != "review" || reviewed.Reason != "execution_completed_requires_evidence" {
		t.Fatalf("legacy operation did not reconcile: %+v %v", reviewed, err)
	}
}

// A helper's finished turn reaches the assistant conversation as turn_end,
// the generic child report, not a separate supervision notice only.
func TestAssistantHelperTurnEndReachesTheConversation(t *testing.T) {
	t.Parallel()
	f := newAssistantFixture(t)
	ctx := context.Background()
	if _, err := f.server.store.StartAgentSession(ctx, f.conversation.ID); err != nil {
		t.Fatal(err)
	}
	helper, text, failed := f.createHelper(t, map[string]any{"workspaceId": "ws_alice", "prompt": "count the photos"})
	if failed {
		t.Fatalf("create_session: %s", text)
	}
	if _, err := f.server.store.StartAgentSession(ctx, helper.ID); err != nil {
		t.Fatal(err)
	}
	completed, err := f.server.store.CompleteAgentSession(ctx, helper.ID, "There are 42 photos.", "native-helper")
	if err != nil {
		t.Fatal(err)
	}
	childReportReactions{f.server}.SessionChanged(ctx, sessions.Completed, sessions.Slim(completed))
	items, err := f.server.store.SessionInboxItems(ctx, f.conversation.ID, time.Now().Add(-time.Hour), 50)
	if err != nil {
		t.Fatal(err)
	}
	for _, item := range items {
		if item.SenderSessionID == helper.ID && item.Delivery == store.DeliveryTurnEnd && strings.HasPrefix(item.Prompt, sessions.ChildReportPrefix) {
			if !strings.Contains(item.Prompt, "There are 42 photos.") {
				t.Fatalf("report lost the answer: %s", item.Prompt)
			}
			return
		}
	}
	t.Fatalf("the helper's turn_end did not reach the assistant conversation: %+v", items)
}

// A helper the assistant starts with create_session still gets a pinned
// run control, so it can be stopped; legacy token and time budgets in the
// settings JSON bound nothing (DEV-271).
func TestAssistantCreateSessionKeepsLegacyBudgetInert(t *testing.T) {
	t.Parallel()
	f := newAssistantFixture(t)
	ctx := context.Background()
	agent := mustAgent(t, f)
	agent.Settings.RoleOverrides = map[string]store.PersonalAgentRunPreference{
		"executor": {ProfileID: "device_default", TokenBudget: 1234, TimeoutMinutes: 7},
	}
	if _, err := f.server.store.SavePersonalAgentSettings(ctx, agent.ID, agent.Settings); err != nil {
		t.Fatal(err)
	}
	helper, text, failed := f.createHelper(t, map[string]any{"workspaceId": "ws_alice", "prompt": "count the photos"})
	if failed {
		t.Fatalf("create_session: %s", text)
	}
	pinned := helper.Input.ExecutionBudget
	if pinned == nil {
		t.Fatal("the helper's input lost its pinned run")
	}
	if pinned.TokenBudget != 0 || pinned.TimeoutMinutes != 0 {
		t.Fatalf("a legacy budget reached the helper's input: %+v", pinned)
	}
	snapshot, err := f.server.store.RunSnapshotForUser(ctx, f.aliceID, pinned.SnapshotID)
	if err != nil {
		t.Fatal(err)
	}
	if snapshot.InputID != helper.Input.ID || snapshot.WorkspaceID != "ws_alice" || snapshot.Role != "executor" ||
		snapshot.TokenBudget != 0 || snapshot.TimeoutMinutes != 0 {
		t.Fatalf("helper run snapshot = %+v", snapshot)
	}
	controls, err := f.server.store.ListPersonalAgentRunControls(ctx, agent.ID)
	if err != nil {
		t.Fatal(err)
	}
	for _, control := range controls {
		if control.SnapshotID == pinned.SnapshotID && control.SessionID == helper.ID &&
			control.State == "monitoring" && control.TokenBudget == 0 && control.TimeoutMinutes == 0 {
			return
		}
	}
	t.Fatalf("no run control for the helper: %+v", controls)
}
