package permission

import (
	"context"
	"testing"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// lineageReads counts the parent reads of a store that also knows channels
// and grants, so Resolve walks the chain for each.
type lineageReads struct {
	resolveStore
	reads map[string]int
}

func (s *lineageReads) GetAgentSessionSummary(ctx context.Context, id string) (store.AgentSession, error) {
	s.reads[id]++
	return s.resolveStore.GetAgentSessionSummary(ctx, id)
}

func (s *lineageReads) MessageChannelOfSession(context.Context, string) (store.MessageChannelRecord, error) {
	return store.MessageChannelRecord{}, store.ErrNotFound
}

func (s *lineageReads) SessionConnectorGrants(context.Context, string) ([]store.SessionConnectorGrant, error) {
	return nil, nil
}

// Resolving a nested helper's access reads each parent once: the package,
// the channel and the grants walk the same chain (DEV-399: an agent's every
// request resolved it, three reads per parent, while devices reconnected).
func TestResolveReadsEachParentOnce(t *testing.T) {
	pkg := DefaultPackage("owner", "pkg")
	helper := store.AgentSession{ID: "helper", WorkspaceID: "ws_project", CreatedByUserID: "owner", Source: store.SessionSourceAgent}
	child := store.AgentSession{ID: "child", WorkspaceID: "ws_project", CreatedByUserID: "owner", Source: store.SessionSourceAgent, ParentSessionID: "helper"}
	grandchild := store.AgentSession{ID: "grandchild", WorkspaceID: "ws_project", CreatedByUserID: "owner", Source: store.SessionSourceAgent, ParentSessionID: "child"}
	st := &lineageReads{
		resolveStore: resolveStore{
			workspace: store.WorkspaceProjection{ID: "ws_project", Kind: store.WorkspaceKindProject},
			agent:     store.PersonalAgent{ID: "asst_work", UserID: "owner", WorkspaceID: "ws_pa", PermissionPackageID: pkg.ID},
			pkg:       pkg,
			helpers:   map[string]bool{"helper": true},
			sessions:  map[string]store.AgentSession{"helper": helper, "child": child},
		},
		reads: map[string]int{},
	}
	access, err := Resolve(context.Background(), st, grandchild)
	if err != nil || !access.Applicable || access.Agent.ID != "asst_work" {
		t.Fatalf("grandchild access = %+v (%v)", access, err)
	}
	for _, id := range []string{"child", "helper"} {
		if st.reads[id] != 1 {
			t.Fatalf("read parent %s %d times for one Resolve; want once (all reads: %v)", id, st.reads[id], st.reads)
		}
	}
}
