package httpapi

import (
	"context"
	"fmt"
	"net/http"
	"testing"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// The counts every page polls, and the list, read the items' sessions
// together: the reads of one answer do not grow with the number of chats
// the items are in (dev: three reads per item's session, ~225 sessions per
// answer). An archived chat's items stay out of both.
func TestPendingReadsDoNotGrowWithItsSessions(t *testing.T) {
	t.Parallel()
	f := newPendingFixture(t)
	ctx := context.Background()
	backing := f.server.store.(interface{ PoolUseCounts() (uint64, uint64) })
	userID := f.session.CreatedByUserID
	sessions := []store.AgentSession{}
	addChats := func(n int) {
		t.Helper()
		for range n {
			session, err := f.server.store.CreateAgentSession(ctx, store.CreateAgentSessionInput{
				WorkspaceID: "ws_pending", AgentID: "agent_pending", Provider: "codex", Prompt: "work", Source: "chat", CreatedByUserID: userID,
			})
			if err != nil {
				t.Fatal(err)
			}
			sessions = append(sessions, session)
			key := fmt.Sprintf("question:%s", session.ID)
			if _, _, err := f.server.store.RecordPendingItem(ctx, store.PendingItem{UserID: userID, WorkspaceID: "ws_pending", SessionID: session.ID, Source: store.PendingSourceQuestion, Key: key, MessageID: "in/" + key, Title: "Which way?", Excerpt: "Which way?", Handler: store.PendingHandlerPerson}); err != nil {
				t.Fatal(err)
			}
		}
	}
	reads := func(path string) uint64 {
		t.Helper()
		_, before := backing.PoolUseCounts()
		recorder := doAuthCall(t, f.handler, authCall{method: http.MethodGet, path: path, cookie: f.cookie})
		expectStatus(t, recorder, http.StatusOK, path)
		_, after := backing.PoolUseCounts()
		return after - before
	}

	addChats(3)
	countsFew := reads("/api/pending-items/counts")
	addChats(12)
	countsMany := reads("/api/pending-items/counts")
	// Two reads of slack for anything else the server reads meanwhile.
	if countsMany > countsFew+2 {
		t.Fatalf("counts read %d times with 15 chats, %d with 3", countsMany, countsFew)
	}
	t.Logf("counts reads: %d (3 chats), %d (15 chats)", countsFew, countsMany)

	if _, err := f.server.store.CompleteAgentSession(ctx, sessions[0].ID, "done", ""); err != nil {
		t.Fatal(err)
	}
	if _, err := f.server.store.ArchiveChats(ctx, store.ArchiveChatsInput{WorkspaceID: "ws_pending", ChatIDs: []string{sessions[0].ID}, ArchivedByUser: userID}, false); err != nil {
		t.Fatal(err)
	}
	if counts := f.counts(); counts.Open != 14 || counts.BySession[sessions[0].ID] != 0 || counts.BySession[sessions[1].ID] != 1 {
		t.Fatalf("counts after archiving a chat: %+v", counts)
	}
	if list := f.list(); len(list.Items) != 14 || list.Open != 14 {
		t.Fatalf("list after archiving a chat: %d items, %+v", len(list.Items), list.pendingCounts)
	}
}
