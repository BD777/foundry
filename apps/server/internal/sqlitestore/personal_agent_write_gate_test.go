package sqlitestore

import (
	"context"
	"errors"
	"testing"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// A dispatching operation's write gate (DEV-340) lets a session that reads
// its workspace only (an item's conversation) run beside it, and still holds
// it back for a writer session of the workspace.
func TestPersonalAgentWriteGateSkipsReadOnlySessions(t *testing.T) {
	t.Parallel()
	db, ctx := newTestStore(t), context.Background()
	registerAgentSessionTestDaemon(t, db, "ws", "agent_ws")
	item, err := db.AddPersonalAgentItem(ctx, store.PersonalAgentActorAssistant, store.PersonalAgentListItem{UserID: "p", AssistantID: "asst_p", Text: "Prepare a comparison", HomeWorkspaceID: "ws", Plan: &store.PersonalAgentItemPlan{Mode: "execute"}})
	if err != nil {
		t.Fatal(err)
	}
	op, err := db.CapturePersonalAgentOperation(ctx, store.PersonalAgentOperation{ID: "gate-op", UserID: "p", AssistantID: "asst_p", ItemID: item.ID, IntentRevision: item.IntentRevision, StepKey: "compare", WorkspaceID: "ws", SourceSessionID: "parent", InputID: "gate-input", Prompt: "Compare", RequestHash: "hash"})
	if err != nil {
		t.Fatal(err)
	}
	op.Status = "dispatching"
	dispatching, err := db.SavePersonalAgentOperation(ctx, op)
	if err != nil {
		t.Fatal(err)
	}
	gate := func() error {
		return db.checkPAOperationInput(ctx, dispatching.ID, dispatching.Revision, "p", "ws", "gate-input")
	}

	if _, err := db.CreateAgentSession(ctx, store.CreateAgentSessionInput{WorkspaceID: "ws", AgentID: "agent_ws", Provider: "codex", Prompt: "talk about the list", WorkspaceAccess: store.SessionWorkspaceAccessRead}); err != nil {
		t.Fatal(err)
	}
	if err := gate(); err != nil {
		t.Fatalf("a read-only session held the write back: %v", err)
	}

	if _, err := db.CreateAgentSession(ctx, store.CreateAgentSessionInput{WorkspaceID: "ws", AgentID: "agent_ws", Provider: "codex", Prompt: "edit the workspace"}); err != nil {
		t.Fatal(err)
	}
	var busy *store.WorkspaceWriterBusyError
	if err := gate(); !errors.As(err, &busy) {
		t.Fatalf("a writer session did not hold the write back: %v", err)
	}
}
