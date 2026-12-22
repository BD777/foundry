package sqlitestore

import (
	"context"
	"testing"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// The rollover reads a session's context size with its model's window
// (DEV-428): the newest report says the size, the newest report that named a
// window says the window, unless it was another model's.
func TestAgentSessionContextSizeReadsTheWindowOfItsModel(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	db := newTestStore(t)
	registerAgentSessionTestDaemon(t, db, "ws_ctx", "agent_ctx")
	session, err := db.CreateAgentSession(ctx, store.CreateAgentSessionInput{WorkspaceID: "ws_ctx", AgentID: "agent_ctx", Provider: "codex", Prompt: "first"})
	if err != nil {
		t.Fatal(err)
	}
	base := time.Now().UTC().Add(time.Minute)
	step := 0
	report := func(usage store.AgentContextUsage) {
		step++
		if err := db.AppendAgentSessionEvent(ctx, store.AgentSessionEvent{
			ID: "evt_ctx_" + string(rune('a'+step)), SessionID: session.ID, Level: "info", Label: store.ProcessLabelModelRequestUsage,
			At: formatTime(base.Add(time.Duration(step) * time.Second)), Metadata: &store.AgentSessionEventMetadata{ContextUsage: &usage},
		}); err != nil {
			t.Fatal(err)
		}
	}
	read := func() store.AgentSessionContextSize {
		size, err := db.AgentSessionContextSize(ctx, session.ID)
		if err != nil {
			t.Fatal(err)
		}
		return size
	}
	tokens := func(n int64) *int64 { return &n }
	configured := &store.ConfiguredContextWindow{Tokens: 200_000, Source: "default"}

	if got := read(); got != (store.AgentSessionContextSize{}) {
		t.Fatalf("no reports: %+v", got)
	}
	// Before the runtime names a window, the configured one stands in.
	report(store.AgentContextUsage{InputTokens: tokens(40_000), Model: "opus", ConfiguredWindow: configured})
	if got := read(); got.Tokens != 40_000 || got.Window != 200_000 {
		t.Fatalf("configured window: %+v", got)
	}
	// The runtime names 1M; the newest report after it names none.
	report(store.AgentContextUsage{InputTokens: tokens(60_000), ContextWindow: tokens(1_000_000), Model: "opus", ConfiguredWindow: configured})
	report(store.AgentContextUsage{InputTokens: tokens(173_397), Model: "opus", ConfiguredWindow: configured})
	if got := read(); got.Tokens != 173_397 || got.Window != 1_000_000 {
		t.Fatalf("window from the earlier report: %+v", got)
	}
	// After a compaction the size is what is left; the window stays.
	report(store.AgentContextUsage{Model: "opus", Compaction: &store.AgentContextCompaction{Trigger: "auto", PostTokens: tokens(30_000)}})
	report(store.AgentContextUsage{InputTokens: tokens(35_000), Model: "opus", ConfiguredWindow: configured})
	if got := read(); got.Tokens != 35_000 || got.Window != 1_000_000 {
		t.Fatalf("after a compaction: %+v", got)
	}
	// Another model's window is not this one's.
	report(store.AgentContextUsage{InputTokens: tokens(50_000), Model: "sonnet", ConfiguredWindow: configured})
	if got := read(); got.Tokens != 50_000 || got.Window != 200_000 {
		t.Fatalf("another model: %+v", got)
	}
}
