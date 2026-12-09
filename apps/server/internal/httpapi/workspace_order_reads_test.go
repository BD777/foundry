package httpapi

import (
	"context"
	"sync"
	"testing"

	"github.com/foundry-dev/foundry/apps/server/internal/personalagent"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// createdWorkspaceReads counts how often a test's server asks which
// workspaces an assistant created.
type createdWorkspaceReads struct {
	Backend
	mu    sync.Mutex
	calls int
}

func (c *createdWorkspaceReads) PersonalAgentCreatedWorkspaces(ctx context.Context, assistantID string) (map[string]bool, error) {
	c.mu.Lock()
	c.calls++
	c.mu.Unlock()
	return c.Backend.PersonalAgentCreatedWorkspaces(ctx, assistantID)
}

// Ordering a person's workspaces asks once per assistant which workspaces
// it created, not once per workspace and assistant (DEV-399: per workspace,
// on the writer, it was the writer's busiest caller while devices
// reconnected).
func TestWorkspaceOrderAsksOncePerAssistant(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	db := newEmptyTestStore(t)
	registerEventsWorkspaceForTest(t, db, "ws_pa")
	alice, err := db.CreateUser(ctx, store.NewUser{Username: "alice", PasswordHash: "h", Role: store.RoleMember})
	if err != nil {
		t.Fatal(err)
	}
	if err := db.SetWorkspaceMember(ctx, "ws_pa", alice.ID, store.WorkspaceRoleOwner, "test"); err != nil {
		t.Fatal(err)
	}
	if err := db.SetWorkspaceKind(ctx, "ws_pa", store.WorkspaceKindPersonalAgent); err != nil {
		t.Fatal(err)
	}
	if _, err := db.CreatePersonalAgent(ctx, store.PersonalAgent{UserID: alice.ID, WorkspaceID: "ws_pa", HomeDeviceID: "dev_ws_pa", Settings: personalagent.DefaultSettings()}); err != nil {
		t.Fatal(err)
	}
	assistants, err := db.ListAssistants(ctx, alice.ID)
	if err != nil || len(assistants) == 0 {
		t.Fatalf("assistants %+v, %v", assistants, err)
	}
	counter := &createdWorkspaceReads{Backend: db}
	server := NewServer(counter)
	workspaces := []store.WorkspaceProjection{{ID: "ws_pa", Kind: store.WorkspaceKindPersonalAgent}}
	for _, id := range []string{"ws_one", "ws_two", "ws_three", "ws_four", "ws_five"} {
		workspaces = append(workspaces, store.WorkspaceProjection{ID: id, Kind: store.WorkspaceKindProject})
	}
	server.defaultWorkspacesFirst(ctx, alice.ID, workspaces)
	counter.mu.Lock()
	defer counter.mu.Unlock()
	if counter.calls != len(assistants) {
		t.Fatalf("asked %d times for %d assistants and %d workspaces; want once per assistant", counter.calls, len(assistants), len(workspaces))
	}
}
