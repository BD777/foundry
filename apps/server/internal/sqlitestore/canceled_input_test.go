package sqlitestore

import (
	"context"
	"strings"
	"testing"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// DEV-072: a message stopped before its turn started never reached the
// agent; the next turn must still tell it what the person sent.
func TestNextInputCarriesAMessageCanceledBeforeItStarted(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	db := newTestStore(t)
	registerTwoRuntimes(t, db, "ws_cancel")
	session, err := db.CreateAgentSession(ctx, store.CreateAgentSessionInput{WorkspaceID: "ws_cancel", AgentID: "agent_claude", Provider: "claude", Prompt: "first"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.StartAgentSession(ctx, session.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := db.CompleteAgentSession(ctx, session.ID, "answer", "native_a"); err != nil {
		t.Fatal(err)
	}
	held, err := db.SendAgentSessionInput(ctx, session.ID, store.SendAgentSessionInput{Prompt: "please look at the Services panel"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.CancelAgentSession(ctx, held.ID, "Session canceled before it started."); err != nil {
		t.Fatal(err)
	}
	next, err := db.SendAgentSessionInput(ctx, session.ID, store.SendAgentSessionInput{Prompt: "why did it wait so long?"})
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(next.Input.ImportedContext, "please look at the Services panel") {
		t.Fatalf("imported context %q lacks the canceled message", next.Input.ImportedContext)
	}
}

func TestNextInputCarriesFirstMessageCanceledAfterReportingNativeSessionID(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	db := newTestStore(t)
	registerTwoRuntimes(t, db, "ws_cancel_first")
	session, err := db.CreateAgentSession(ctx, store.CreateAgentSessionInput{
		WorkspaceID: "ws_cancel_first",
		AgentID:     "agent_claude",
		Provider:    "claude",
		Prompt:      "analyze the project's testing costs and regression pipeline",
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.StartAgentSession(ctx, session.ID); err != nil {
		t.Fatal(err)
	}
	// Worker reports native session id during startup (before prompt completes).
	if _, err := db.SetAgentSessionNativeSessionID(ctx, session.ID, "native_first"); err != nil {
		t.Fatal(err)
	}
	if _, err := db.CancelAgentSession(ctx, session.ID, "Session canceled by user."); err != nil {
		t.Fatal(err)
	}
	next, err := db.SendAgentSessionInput(ctx, session.ID, store.SendAgentSessionInput{Prompt: "analyze only first, do not edit"})
	if err != nil {
		t.Fatal(err)
	}
	if next.NativeSessionID != "native_first" {
		t.Fatalf("native session id = %q, want native_first", next.NativeSessionID)
	}
	if !strings.Contains(next.Input.ImportedContext, "analyze the project's testing costs and regression pipeline") {
		t.Fatalf("imported context %q lacks the canceled first message", next.Input.ImportedContext)
	}
}

func TestNextInputCarriesOnlyCanceledTurnWhenEarlierTurnCompleted(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	db := newTestStore(t)
	registerTwoRuntimes(t, db, "ws_cancel_second")
	session, err := db.CreateAgentSession(ctx, store.CreateAgentSessionInput{
		WorkspaceID: "ws_cancel_second",
		AgentID:     "agent_claude",
		Provider:    "claude",
		Prompt:      "turn one completed",
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.StartAgentSession(ctx, session.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := db.SetAgentSessionNativeSessionID(ctx, session.ID, "native_a"); err != nil {
		t.Fatal(err)
	}
	// Completing with empty nativeSessionID still advances last_input_id on native_a.
	if _, err := db.CompleteAgentSession(ctx, session.ID, "turn one answer", ""); err != nil {
		t.Fatal(err)
	}
	second, err := db.SendAgentSessionInput(ctx, session.ID, store.SendAgentSessionInput{Prompt: "turn two canceled mid-start"})
	if err != nil {
		t.Fatal(err)
	}
	if second.Input.ImportedContext != "" {
		t.Fatalf("turn two unexpectedly imported context %q after completed turn one", second.Input.ImportedContext)
	}
	if _, err := db.StartAgentSession(ctx, session.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := db.SetAgentSessionNativeSessionID(ctx, session.ID, "native_a"); err != nil {
		t.Fatal(err)
	}
	if _, err := db.CancelAgentSession(ctx, session.ID, "Session canceled by user."); err != nil {
		t.Fatal(err)
	}
	third, err := db.SendAgentSessionInput(ctx, session.ID, store.SendAgentSessionInput{Prompt: "turn three follow-up"})
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(third.Input.ImportedContext, "turn one completed") {
		t.Fatalf("imported context %q should not repeat already-completed turn one", third.Input.ImportedContext)
	}
	if !strings.Contains(third.Input.ImportedContext, "turn two canceled mid-start") {
		t.Fatalf("imported context %q lacks canceled turn two", third.Input.ImportedContext)
	}
}
