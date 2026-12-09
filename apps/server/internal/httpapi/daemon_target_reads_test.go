package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"sync/atomic"
	"testing"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// targetReads counts the session reads authorizing a device's messages.
type targetReads struct {
	Backend
	device string
	reads  atomic.Int32
}

func (s *targetReads) GetAgentSessionSummary(_ context.Context, id string) (store.AgentSession, error) {
	s.reads.Add(1)
	return store.AgentSession{ID: id, DeviceID: s.device}, nil
}

// A device streaming one session's events, or replaying its outbox after a
// reconnect, is checked against the store once, not once per event
// (DEV-399: authorizeTarget was among the read pool's busiest callers after
// a restart). A foreign session is refused every time.
func TestDaemonTargetAuthorizationReadsOncePerBurst(t *testing.T) {
	t.Parallel()
	backing := &targetReads{device: "dev_a"}
	c := &daemonConnection{hub: &DaemonHub{store: backing}, actor: Actor{Kind: ActorDaemon, DeviceID: "dev_a"}}
	event := wsEnvelope{Type: wsSessionEventType, Payload: json.RawMessage(`{"event":{"sessionId":"sess_a"}}`)}
	for range 50 {
		if err := c.authorizeTarget(context.Background(), event); err != nil {
			t.Fatal(err)
		}
	}
	if got := backing.reads.Load(); got != 1 {
		t.Fatalf("read the session %d times for 50 events in a burst; want once", got)
	}
	foreign := &targetReads{device: "dev_b"}
	c = &daemonConnection{hub: &DaemonHub{store: foreign}, actor: Actor{Kind: ActorDaemon, DeviceID: "dev_a"}}
	for range 3 {
		if err := c.authorizeTarget(context.Background(), event); !errors.Is(err, errForeignTarget) {
			t.Fatalf("foreign session allowed: %v", err)
		}
	}
	if got := foreign.reads.Load(); got != 3 {
		t.Fatalf("checked a foreign session %d times for 3 events; want every time", got)
	}
}
