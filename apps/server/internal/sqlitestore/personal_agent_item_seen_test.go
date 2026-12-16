package sqlitestore

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// Looking at an item's answer tells only that it was seen, naming the item,
// never that the person's items changed; looking again at an item with
// nothing unread reads only, so it never waits for the writer (DEV-422).
func TestItemSeenTellsOnlyThatItemAndSkipsTheWriterWhenRead(t *testing.T) {
	t.Parallel()
	db, observer := observeLiveForTest(t)
	ctx := context.Background()
	item, err := db.AddPersonalAgentItem(ctx, store.PersonalAgentActorAssistant, store.PersonalAgentListItem{UserID: "user_a", AssistantID: "asst_seen", Text: "Answer the landlord"})
	if err != nil {
		t.Fatal(err)
	}
	expectToldForTest(t, observer, "added", "user_a/:assistantItems")
	if err := db.MarkPersonalAgentItemAnswer(ctx, "asst_seen", item.ID, time.Now().UTC().Format(time.RFC3339Nano)); err != nil {
		t.Fatal(err)
	}
	expectToldForTest(t, observer, "answered", "user_a/:assistantItems")
	state, err := db.MarkPersonalAgentItemSeen(ctx, "asst_seen", item.ID)
	if err != nil || state.Unread || state.AnswerAt == "" {
		t.Fatalf("seen = %+v, %v", state, err)
	}
	expectToldForTest(t, observer, "seen", "seen user_a:"+item.ID)

	db.poolUses.take(true)
	db.poolUses.seen.Store(0)
	for range 2 * poolUseSample {
		if state, err := db.MarkPersonalAgentItemSeen(ctx, "asst_seen", item.ID); err != nil || state.Unread {
			t.Fatalf("seen again = %+v, %v", state, err)
		}
	}
	got := db.poolUses.take(false)
	if strings.Contains(got, "writer") || !strings.Contains(got, "MarkPersonalAgentItemSeen") {
		t.Fatalf("pool uses of looking again = %q; want reads only", got)
	}
	expectToldForTest(t, observer, "seen again")
}

// An item's helper and holder rows read each session's model and the effort
// its runtime uses (DEV-422), with the session states of a page at once.
func TestHelperSessionStatesReadModelAndRuntimeEffort(t *testing.T) {
	t.Parallel()
	db := newTestStore(t)
	ctx := context.Background()
	for _, runtime := range []string{"codex", "claude"} {
		if err := db.RegisterDaemon(ctx, store.DaemonRegistration{
			Device:    store.DeviceProjection{ID: "dev_effort_" + runtime, Label: "Effort", Status: "connected", LastSeenLabel: "online"},
			Workspace: store.WorkspaceProjection{ID: "ws_effort_" + runtime, Name: "Effort", LocalPath: t.TempDir()},
			Agents: []store.AgentProjection{{ID: "agent_effort_" + runtime, WorkspaceID: "ws_effort_" + runtime, DeviceID: "dev_effort_" + runtime,
				Provider: runtime, Status: "healthy", AuthMode: "local_config", SecretStored: "local", ConfigScope: "workspace", ConfigLabel: "local", LastSeenLabel: "online"}},
		}); err != nil {
			t.Fatal(err)
		}
	}
	create := func(input store.CreateAgentSessionInput) string {
		t.Helper()
		input.WorkspaceID, input.AgentID, input.Prompt = "ws_effort_"+input.Provider, "agent_effort_"+input.Provider, "work"
		session, err := db.CreateAgentSession(ctx, input)
		if err != nil {
			t.Fatal(err)
		}
		return session.ID
	}
	codex := create(store.CreateAgentSessionInput{Provider: "codex", Model: "gpt-6", CodexReasoningEffort: "high", ClaudeEffort: "low"})
	claude := create(store.CreateAgentSessionInput{Provider: "claude", Model: "claude-opus-5-5", ClaudeEffort: "xhigh"})
	plain := create(store.CreateAgentSessionInput{Provider: "claude"})
	states, err := db.HelperSessionStates(ctx, []string{codex, claude, plain})
	if err != nil {
		t.Fatal(err)
	}
	for id, want := range map[string][2]string{codex: {"gpt-6", "high"}, claude: {"claude-opus-5-5", "xhigh"}, plain: {"", ""}} {
		if got := states[id]; got.Model != want[0] || got.Effort != want[1] {
			t.Fatalf("session %s = model %q effort %q, want %v", id, got.Model, got.Effort, want)
		}
	}
}
