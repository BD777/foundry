package httpapi

import (
	"context"
	"fmt"
	"sync"
	"testing"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// claimPassReads counts the reads a claim pass makes.
type claimPassReads struct {
	Backend
	mu     sync.Mutex
	counts map[string]int
}

func (c *claimPassReads) count(name string) {
	c.mu.Lock()
	c.counts[name]++
	c.mu.Unlock()
}

func (c *claimPassReads) ListIssues(ctx context.Context, workspaceID string) ([]store.Issue, error) {
	c.count("ListIssues")
	return c.Backend.ListIssues(ctx, workspaceID)
}

func (c *claimPassReads) GetWorkspace(ctx context.Context, id string) (store.WorkspaceProjection, error) {
	c.count("GetWorkspace")
	return c.Backend.GetWorkspace(ctx, id)
}

func (c *claimPassReads) ClaimIssueExecution(ctx context.Context, deviceID, workspaceID string) (store.Issue, store.AgentSession, error) {
	c.count("ClaimIssueExecution")
	return c.Backend.ClaimIssueExecution(ctx, deviceID, workspaceID)
}

// A device serving many workspaces asks for a claim pass on every
// registration. The pass reads the Issues and the workspaces once, and
// claims nothing when nothing is claimable, however many workspaces the
// device serves (DEV-399: per workspace, these reads crowded the read pool
// while devices reconnected).
func TestClaimPassReadsOncePerDevice(t *testing.T) {
	t.Parallel()
	backing := newEmptyTestStore(t)
	counter := &claimPassReads{Backend: backing, counts: map[string]int{}}
	server := NewServer(counter)
	registrations := map[string]store.DaemonRegistration{}
	for index := range 8 {
		workspace := fmt.Sprintf("ws_claim_%d", index)
		registerEventsWorkspaceForTest(t, backing, workspace)
		registrations[workspace] = store.DaemonRegistration{Device: store.DeviceProjection{ID: "dev_claims"}, Workspace: store.WorkspaceProjection{ID: workspace}}
	}
	connection := &daemonConnection{hub: server.hub, deviceID: "dev_claims", registrations: registrations,
		registration: registrations["ws_claim_0"]}
	connection.claimAndSend()
	counter.mu.Lock()
	defer counter.mu.Unlock()
	if counter.counts["ListIssues"] > 1 || counter.counts["GetWorkspace"] > 0 || counter.counts["ClaimIssueExecution"] > 0 {
		t.Fatalf("a claim pass over 8 workspaces with nothing claimable read %v; want one read of the Issues and no claims", counter.counts)
	}
}
