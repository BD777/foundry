package httpapi

import (
	"context"
	"testing"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// A worker that forks Antigravity conversations is given the source's; an
// older one, which would refuse it, is given the conversation as text.
func TestAntigravityForkFollowsTheWorker(t *testing.T) {
	t.Parallel()
	for name, test := range map[string]struct {
		capabilities  []string
		fork, context string
	}{
		"forks": {[]string{store.DaemonCapabilityAntigravityFork}, "agy_source", ""},
		"older": {nil, "", "User: plan it\n\nAssistant: the plan"},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			backing := newEmptyTestStore(t)
			ctx := context.Background()
			registerQueueDevice(t, backing, "antigravity")
			create := func(prompt, forkOf string) store.AgentSession {
				session, err := backing.CreateAgentSession(ctx, store.CreateAgentSessionInput{
					WorkspaceID: "ws_queue", AgentID: "agent_queue", Provider: "antigravity", Prompt: prompt, Source: "chat", ForkSessionID: forkOf,
				})
				if err != nil {
					t.Fatal(err)
				}
				return session
			}
			source := create("plan it", "")
			if _, err := backing.CompleteAgentSession(ctx, source.ID, "the plan", "agy_source"); err != nil {
				t.Fatal(err)
			}
			fork := create("try another way", source.ID)
			server := NewServer(backing)
			live := serveForTest(t, server)
			daemon := connectQueueDaemon(t, live.URL, "dev_queue", "ws_queue", "antigravity", nil, test.capabilities...)
			if err := server.hub.DispatchAgentSession(ctx, fork); err != nil {
				t.Fatal(err)
			}
			run := daemon.waitForRuns(1)[0]
			if run.ForkNativeSessionID != test.fork || run.Input.ImportedContext != test.context {
				t.Fatalf("run forks %q with context %q", run.ForkNativeSessionID, run.Input.ImportedContext)
			}
		})
	}
}
