package sqlitestore

import (
	"context"
	"database/sql"
	"slices"
	"testing"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

func contextEvent(id string, inputTokens int64) store.AgentSessionEvent {
	window := int64(1_000_000)
	return store.AgentSessionEvent{ID: id, Label: "Model request usage", Detail: "msg_" + id, Metadata: &store.AgentSessionEventMetadata{
		RequestUsage: &store.ModelRequestUsage{RequestID: "msg_" + id, InputTokens: inputTokens},
		ContextUsage: &store.AgentContextUsage{InputTokens: &inputTokens, ContextWindow: &window, Model: "claude-opus-5-5"},
	}}
}

func turnEvent(id string, inputTokens int64) store.AgentSessionEvent {
	return store.AgentSessionEvent{ID: id, Label: "Claude Agent SDK finished", Detail: "/tmp/result.md", Metadata: &store.AgentSessionEventMetadata{
		TurnUsage: &store.AgentTurnUsage{DurationMs: 1000, InputTokens: inputTokens, OutputTokens: 10},
	}}
}

// Before a window the panel gets the newest report of the context's size,
// the newest request usage, every turn's usage and every compaction.
func TestAgentSessionStateEventsCarryUsage(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	db := newTestStore(t)
	registerAgentSessionTestDaemon(t, db, "ws_usage", "agent_usage")
	session, err := db.CreateAgentSession(ctx, store.CreateAgentSessionInput{WorkspaceID: "ws_usage", AgentID: "agent_usage", Provider: "codex", Prompt: "first"})
	if err != nil {
		t.Fatal(err)
	}
	legacy := store.AgentSessionEvent{ID: "evt_legacy_request", Label: "Model request usage", Metadata: &store.AgentSessionEventMetadata{RequestUsage: &store.ModelRequestUsage{RequestID: "msg_old", InputTokens: 5}}}
	compacted := store.AgentSessionEvent{ID: "evt_compacted", Label: "Model request usage", Metadata: &store.AgentSessionEventMetadata{ContextUsage: &store.AgentContextUsage{Compaction: &store.AgentContextCompaction{Trigger: "auto"}}}}
	saveStateTestEvents(t, db, session.ID, []store.AgentSessionEvent{
		legacy,
		contextEvent("evt_context_1", 1000),
		turnEvent("evt_turn_1", 3000),
		compacted,
		contextEvent("evt_context_2", 2000),
		turnEvent("evt_turn_2", 4000),
		{ID: "evt_answer", Label: "Response stream", Detail: "recent"},
		{ID: "evt_answer_2", Label: "Response stream", Detail: "recent"},
	})
	window, before, err := db.AgentSessionEventWindow(ctx, session.ID, "", 2)
	if err != nil || before == "" || len(window) != 2 {
		t.Fatalf("window = %d events, cursor %q, %v", len(window), before, err)
	}
	state, err := db.AgentSessionStateEvents(ctx, session.ID, before)
	if err != nil {
		t.Fatal(err)
	}
	want := []string{"evt_legacy_request", "evt_turn_1", "evt_compacted", "evt_context_2", "evt_turn_2"}
	if got := eventIDs(state[1:]); !slices.Equal(got, want) {
		t.Fatalf("state events = %v\nwant %v", got, want)
	}
	for event, key := range map[string]string{
		"evt_legacy_request": store.SessionStateRequest,
		"evt_context_1":      store.SessionStateContextWindow,
		"evt_turn_1":         store.SessionStateTurn + "evt_turn_1",
		"evt_compacted":      store.SessionStateCompaction + "evt_compacted",
	} {
		if got := stateKeyForTest(t, db, event); got != key {
			t.Fatalf("%s key = %q, want %q", event, got, key)
		}
	}
}

func stateKeyForTest(t *testing.T, db *Store, eventID string) string {
	t.Helper()
	var key sql.NullString
	if err := db.conn().QueryRowContext(context.Background(), `SELECT state_key FROM agent_session_events WHERE id = ?`, eventID).Scan(&key); err != nil {
		t.Fatal(err)
	}
	return key.String
}

// Events keyed before inputs, process starts and request reports had keys
// of their own are keyed again, once.
func TestRekeySessionStatesKeysOlderEventsOnce(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	db := newTestStore(t)
	registerAgentSessionTestDaemon(t, db, "ws_usage", "agent_usage")
	session, err := db.CreateAgentSession(ctx, store.CreateAgentSessionInput{WorkspaceID: "ws_usage", AgentID: "agent_usage", Provider: "codex", Prompt: "first"})
	if err != nil {
		t.Fatal(err)
	}
	saveStateTestEvents(t, db, session.ID, []store.AgentSessionEvent{
		{ID: "evt_request", Label: store.ProcessLabelModelRequestUsage, Metadata: &store.AgentSessionEventMetadata{RequestUsage: &store.ModelRequestUsage{RequestID: "r", InputTokens: 5}}},
		{ID: "evt_process", Label: store.EventLabelClaudeProcessStarted},
	})
	input := store.SessionInputEventID(session.Input.ID)
	for id, old := range map[string]string{"evt_request": store.SessionStateContext, "evt_process": "", input: ""} {
		if _, err := db.conn().ExecContext(ctx, `UPDATE agent_session_events SET state_key = ? WHERE id = ?`, old, id); err != nil {
			t.Fatal(err)
		}
	}
	if err := db.rekeySessionStates(ctx); err != nil {
		t.Fatal(err)
	}
	for id, key := range map[string]string{"evt_request": store.SessionStateRequest, "evt_process": store.SessionStateProcess, input: store.SessionStateInput + input} {
		if got := stateKeyForTest(t, db, id); got != key {
			t.Fatalf("%s key = %q, want %q", id, got, key)
		}
	}
	// Once: a key changed since stays.
	if _, err := db.conn().ExecContext(ctx, `UPDATE agent_session_events SET state_key = '' WHERE id = 'evt_process'`); err != nil {
		t.Fatal(err)
	}
	if err := db.rekeySessionStates(ctx); err != nil || stateKeyForTest(t, db, "evt_process") != "" {
		t.Fatalf("second rekey: %v, key %q", err, stateKeyForTest(t, db, "evt_process"))
	}
}
