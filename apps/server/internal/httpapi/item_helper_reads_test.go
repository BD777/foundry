package httpapi

import (
	"context"
	"sync/atomic"
	"testing"

	"github.com/foundry-dev/foundry/apps/server/internal/personalagent/assistant"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// helperReads counts the per-helper reads an item view makes.
type helperReads struct {
	Backend
	workspaces, sessions atomic.Int32
}

func (s *helperReads) GetWorkspace(ctx context.Context, id string) (store.WorkspaceProjection, error) {
	s.workspaces.Add(1)
	return s.Backend.GetWorkspace(ctx, id)
}

func (s *helperReads) GetAgentSessionSummary(ctx context.Context, id string) (store.AgentSession, error) {
	s.sessions.Add(1)
	return s.Backend.GetAgentSessionSummary(ctx, id)
}

// An item's helpers are shown from one read of their workspaces and one of
// their sessions, not two reads per helper (DEV-399: per helper they were
// the read pool's busiest callers after a restart, and the item list took
// 6.5 s).
func TestItemHelpersAreReadOncePerPage(t *testing.T) {
	t.Parallel()
	f := newAssistantFixture(t)
	agent := defaultAssistantOf(t, f.server, f.aliceID)
	item := addItem(t, f, agent, "Ship the report", store.PersonalAgentItemOwnerAssistant)
	sessions := map[string]bool{}
	for _, title := range []string{"draft", "charts", "review", "appendix", "summary", "send"} {
		session, _ := itemHelper(t, f, agent, item.ID, title, false)
		sessions[session.ID] = true
	}
	counter := &helperReads{Backend: f.server.store}
	view, err := (&Server{store: counter, assistant: assistant.New(counter, nil, assistant.Ports{})}).personalAgentItemWithHelpers(context.Background(), agent.ID, item)
	if err != nil {
		t.Fatal(err)
	}
	if len(view.Helpers) != len(sessions) {
		t.Fatalf("helpers = %d, want %d", len(view.Helpers), len(sessions))
	}
	for _, helper := range view.Helpers {
		if !sessions[helper.SessionID] || helper.Project != "ws_alice" {
			t.Fatalf("helper = %+v", helper)
		}
	}
	if workspaces, reads := counter.workspaces.Load(), counter.sessions.Load(); workspaces > 1 || reads > 0 {
		t.Fatalf("read %d workspaces and %d sessions one by one for %d helpers in one workspace; want one workspace read and the sessions together", workspaces, reads, len(sessions))
	}
}
