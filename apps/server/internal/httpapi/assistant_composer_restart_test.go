package httpapi

import (
	"context"
	"encoding/json"
	"net/http"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// A restarted Server answers a view it has not built yet from the stored
// catalog, without building it on the request path, and builds it in the
// background; from then on the view's catalog expires as before. A copy is
// served only to the scope it was built for, and an invalidation deletes it.
func TestAssistantComposerCatalogSurvivesRestart(t *testing.T) {
	t.Parallel()
	f := newAssistantFixture(t)
	ctx := context.Background()
	agent := defaultAssistantOf(t, f.server, f.aliceID)
	path := "/api/assistants/" + agent.ID + "/composer-skills"
	restart := func(previous *Server) (*Server, http.Handler) {
		t.Helper()
		shutdown, cancel := context.WithTimeout(ctx, 10*time.Second)
		defer cancel()
		if err := previous.Shutdown(shutdown); err != nil {
			t.Fatal(err)
		}
		server := NewServerWithOptions(f.server.store, ServerOptions{AllowedOrigin: accountsTestOrigin})
		shutDownAtCleanup(t, server)
		return server, server.Routes()
	}
	get := func(handler http.Handler, want string) (string, store.AssistantComposerSkills) {
		t.Helper()
		reply := doAuthCall(t, handler, f.as(f.alice, http.MethodGet, path, ""))
		expectStatus(t, reply, http.StatusOK, "skill catalog")
		if timing := reply.Header().Get("Server-Timing"); !strings.Contains(timing, "desc="+want+";") {
			t.Fatalf("catalog read was %q, want %s", timing, want)
		}
		var result store.AssistantComposerSkills
		if err := json.Unmarshal(reply.Body.Bytes(), &result); err != nil {
			t.Fatal(err)
		}
		return reply.Header().Get("ETag"), result
	}
	hasAliceWorkspace := func(catalog store.AssistantComposerSkills) bool {
		return slices.ContainsFunc(catalog.Projects, func(project store.AssistantComposerProject) bool { return project.ID == "ws_alice" })
	}

	etag, built := get(f.handler, "miss")
	if !hasAliceWorkspace(built) {
		t.Fatalf("fixture workspace missing: %+v", built.Projects)
	}
	restarted, handler := restart(f.server)
	if stale, served := get(handler, "stale"); stale != etag || !hasAliceWorkspace(served) {
		t.Fatalf("restarted Server served %s %+v, want the stored %s", stale, served.Projects, etag)
	}
	deadline := time.Now().Add(10 * time.Second)
	for {
		reply := doAuthCall(t, handler, f.as(f.alice, http.MethodGet, path, ""))
		if strings.Contains(reply.Header().Get("Server-Timing"), "desc=hit;") {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("the stale catalog was not rebuilt in the background: %v", reply.Header())
		}
		time.Sleep(10 * time.Millisecond)
	}
	// Once built, a view past its TTL is rebuilt on the request path, as
	// before any restart, never answered from its stored copy.
	restarted.composerCatalog.mu.Lock()
	for key, entry := range restarted.composerCatalog.entries {
		entry.until = time.Now().Add(-time.Second)
		restarted.composerCatalog.entries[key] = entry
	}
	restarted.composerCatalog.mu.Unlock()
	get(handler, "miss")
	get(handler, "hit")

	restarted.projectionsChanged("ws_alice", fieldWorkspaceSkillBindings)
	restarted, handler = restart(restarted)
	get(handler, "miss")

	if err := f.server.store.SetWorkspaceMember(ctx, "ws_alice", f.aliceID, store.WorkspaceRoleViewer, f.aliceID); err != nil {
		t.Fatal(err)
	}
	_, handler = restart(restarted)
	if _, narrowed := get(handler, "miss"); hasAliceWorkspace(narrowed) {
		t.Fatal("a stored catalog outlived the revoked workspace membership")
	}
}
