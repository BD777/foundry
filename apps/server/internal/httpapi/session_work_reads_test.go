package httpapi

import (
	"context"
	"fmt"
	"sync"
	"testing"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// sessionReadCounter counts the session reads a test's server makes.
type sessionReadCounter struct {
	Backend
	mu    sync.Mutex
	reads map[string]int
}

func (c *sessionReadCounter) GetAgentSessionSummary(ctx context.Context, id string) (store.AgentSession, error) {
	c.mu.Lock()
	c.reads[id]++
	c.mu.Unlock()
	return c.Backend.GetAgentSessionSummary(ctx, id)
}

// A conversation's work panel reads the session its items belong to once,
// not once per item (DEV-399: per item it was the read pool's second
// busiest caller while devices reconnected).
func TestWorkListReadsEachSessionOnce(t *testing.T) {
	t.Parallel()
	backing := newEmptyTestStore(t)
	ctx := context.Background()
	registerQueueDevice(t, backing, "claude")
	session, err := backing.CreateAgentSession(ctx, store.CreateAgentSessionInput{WorkspaceID: "ws_queue", AgentID: "agent_queue", Provider: "claude", Prompt: "own", Source: "chat"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err = backing.CompleteAgentSession(ctx, session.ID, "ready", "native_owner"); err != nil {
		t.Fatal(err)
	}
	counter := &sessionReadCounter{Backend: backing, reads: map[string]int{}}
	server := NewServer(counter)
	for index := range 6 {
		if _, err := server.createWork(ctx, session, createWorkInput{Title: fmt.Sprintf("inspection %d", index), IdempotencyKey: fmt.Sprintf("timer-%d", index), Kind: "schedule", Spec: store.WorkSpec{Schedule: "0 9 * * *", Prompt: "inspect"}}); err != nil {
			t.Fatal(err)
		}
	}
	counter.mu.Lock()
	counter.reads = map[string]int{}
	counter.mu.Unlock()
	list, err := server.sessionWorkList(actorInContext(ctx, *server.testActor), session)
	if err != nil {
		t.Fatal(err)
	}
	if len(list.Items) != 6 {
		t.Fatalf("listed %d items, want 6", len(list.Items))
	}
	counter.mu.Lock()
	defer counter.mu.Unlock()
	if reads := counter.reads[session.ID]; reads > 2 {
		t.Fatalf("read the conversation %d times for its 6 work items; want it read once by the list", reads)
	}
}
