package httpapi

import (
	"context"
	"errors"
	"net/http"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/sessions"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// privateParentStore reads one session as a private chat, as a child
// started under it before children of private chats were refused would
// find it.
type privateParentStore struct {
	Backend
	privateID string
}

func (s privateParentStore) GetAgentSessionRecord(ctx context.Context, id string) (store.AgentSession, error) {
	session, err := s.Backend.GetAgentSessionRecord(ctx, id)
	if err == nil && id == s.privateID {
		session.Private = true
	}
	return session, err
}

// failingPrivateReads cannot read which sessions are private.
type failingPrivateReads struct {
	Backend
	reads *atomic.Int32
}

func (s failingPrivateReads) PrivateSessionOwners(context.Context) (map[string]string, error) {
	s.reads.Add(1)
	return nil, errors.New("database is locked")
}

func (s failingPrivateReads) GetAgentSessionSummary(context.Context, string) (store.AgentSession, error) {
	return store.AgentSession{}, errors.New("database is locked")
}

// No session starts under a private chat, whoever asks, and a child from
// before that cannot message it.
func TestPrivateChatHasNoChildren(t *testing.T) {
	t.Parallel()
	f := newAssistantFixture(t)
	ctx := context.Background()
	private := bobPrivateChat(t, f, "private words")
	for _, person := range []string{f.bob, f.alice} {
		child := doAuthCall(t, f.handler, f.as(person, http.MethodPost, "/api/agent-sessions",
			`{"workspaceId":"ws_bob","agentId":"agent_ws_bob","provider":"claude","prompt":"x","parentSessionId":"`+private.ID+`"}`))
		expectStatus(t, child, http.StatusBadRequest, "a child of a private chat")
		if !strings.Contains(child.Body.String(), store.ErrSessionParentNotFound.Error()) {
			t.Fatalf("a child of a private chat = %s", child.Body.String())
		}
	}
	own := doAuthCall(t, f.handler, bearerCall(http.MethodPost, "/api/agent-sessions", `{"workspaceId":"ws_bob","prompt":"x"}`, f.mint(t, private.ID)))
	if own.Code != http.StatusForbidden && own.Code != http.StatusBadRequest {
		t.Fatalf("a private chat starting a session = %d %s", own.Code, own.Body.String())
	}
	if children, err := f.server.store.CountActiveAgentChildren(ctx, private.ID); err != nil || children != 0 {
		t.Fatalf("a private chat has %d children (%v)", children, err)
	}

	db, parent := lineageFixture(t)
	child, err := db.CreateAgentSession(ctx, store.CreateAgentSessionInput{
		WorkspaceID: "ws_lineage", AgentID: "agent_lineage", Provider: "claude", Prompt: "child", Source: store.SessionSourceAgent, ParentSessionID: parent.ID,
	})
	if err != nil {
		t.Fatal(err)
	}
	actor := Actor{Kind: ActorAgent, Identity: store.SessionTokenIdentity{SessionID: child.ID, WorkspaceID: "ws_lineage"}}
	if target, err := (&Server{store: db}).messageTarget(ctx, actor, parent.ID); err != nil || target.ID != parent.ID {
		t.Fatalf("a child messaging its parent = %+v %v", target.ID, err)
	}
	if _, err := (&Server{store: privateParentStore{Backend: db, privateID: parent.ID}}).messageTarget(ctx, actor, parent.ID); err == nil {
		t.Fatal("a child messaged its private parent")
	}
}

// A private chat's thread never names a group: naming would read it.
func TestPrivateChatThreadNamesNoGroup(t *testing.T) {
	db, _ := lineageFixture(t)
	private, err := db.CreateAgentSession(context.Background(), store.CreateAgentSessionInput{
		WorkspaceID: "ws_lineage", AgentID: "agent_lineage", Provider: "claude", Prompt: "private words", Source: store.SessionSourceChat, Private: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	server := NewServer(db)
	shutDownAtCleanup(t, server)
	stalled := newDaemonConnection(server.hub, nil)
	stalled.send = make(chan wsEnvelope)
	server.hub.connections["dev_lineage"] = stalled
	viewer := subscribeForTest(server.stream)
	server.titles.StartGroupName(context.Background(), "ws_lineage", "group_1", private.ID)
	if events := drainForTest(t, viewer); len(events) != 0 {
		t.Fatalf("naming a private chat's group = %v", events)
	}
}

// A private chat is not started where it would be taken for a conversation
// with an assistant.
func TestPrivateChatIsNotStartedInAnAssistantsWorkspace(t *testing.T) {
	t.Parallel()
	f := newAssistantFixture(t)
	created := doAuthCall(t, f.handler, f.as(f.alice, http.MethodPost, "/api/agent-sessions",
		`{"workspaceId":"ws_pa","agentId":"agent_ws_pa","provider":"claude","prompt":"x","private":true}`))
	expectStatus(t, created, http.StatusBadRequest, "a private chat in an assistant's workspace")
	if !strings.Contains(created.Body.String(), "assistant's workspace") {
		t.Fatalf("a private chat in an assistant's workspace = %s", created.Body.String())
	}
}

// A private chat's work and title removals reach its person's streams only.
func TestPrivateChatLiveChangesReachOnlyItsPerson(t *testing.T) {
	t.Parallel()
	stream := newBrowserStream()
	private := sessions.NewPrivateSessions()
	private.Add("sess_private", "usr_bob")
	alice := subscribeReachForTest(stream, personReachForTest("usr_alice", "ws_a"))
	bob := subscribeReachForTest(stream, personReachForTest("usr_bob", "ws_a"))

	work := newSessionWorkChanges(stream)
	work.private = private
	work.changed("ws_a", "sess_private")
	work.changed("ws_a", "sess_shared")
	if got := sessionWorkForTest(t, drainForTest(t, alice)); !slices.Equal(got, []string{"ws_a/sess_shared"}) {
		t.Fatalf("alice's work changes = %v", got)
	}
	if got := sessionWorkForTest(t, drainForTest(t, bob)); !slices.Contains(got, "ws_a/sess_private") {
		t.Fatalf("bob's work changes = %v", got)
	}

	chats := newChatListEvents(stream, nil, nil)
	chats.private = private
	chats.titlesChanged("ws_a", nil, []string{"sess_private", "sess_shared"})
	var aliceRemoved, bobRemoved []string
	for _, change := range titlesChangesForTest(t, drainForTest(t, alice)) {
		aliceRemoved = append(aliceRemoved, change.Removed...)
	}
	for _, change := range titlesChangesForTest(t, drainForTest(t, bob)) {
		bobRemoved = append(bobRemoved, change.Removed...)
	}
	if !slices.Equal(aliceRemoved, []string{"sess_shared"}) {
		t.Fatalf("alice's removed titles = %v", aliceRemoved)
	}
	slices.Sort(bobRemoved)
	if !slices.Equal(bobRemoved, []string{"sess_private", "sess_shared"}) {
		t.Fatalf("bob's removed titles = %v", bobRemoved)
	}
}

// Not knowing which chats are private never serves one as an ordinary chat:
// the start fails, and a session that cannot be read gets the read-only
// tools.
func TestPrivateSessionReadsFailClosed(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	db, shared := lineageFixture(t)
	private, err := db.CreateAgentSession(ctx, store.CreateAgentSessionInput{
		CreatedByUserID: "usr_bob", WorkspaceID: "ws_lineage", AgentID: "agent_lineage", Provider: "claude", Prompt: "private words", Source: store.SessionSourceChat, Private: true,
	})
	if err != nil {
		t.Fatal(err)
	}

	reads := &atomic.Int32{}
	failing := &Server{store: failingPrivateReads{Backend: db, reads: reads}, privateSessions: sessions.NewPrivateSessions()}
	if err := failing.loadPrivateSessions(ctx, []time.Duration{0, 0}); err == nil || reads.Load() != 3 {
		t.Fatalf("loading private chats from a failing store = %v after %d reads", err, reads.Load())
	}
	loaded := &Server{store: db, privateSessions: sessions.NewPrivateSessions()}
	if err := loaded.loadPrivateSessions(ctx, nil); err != nil {
		t.Fatal(err)
	}
	if owner, found := loaded.privateSessions.Owner(private.ID); !found || owner != "usr_bob" {
		t.Fatalf("the loaded private chat = %q %t", owner, found)
	}

	unread := Actor{Kind: ActorAgent, Identity: store.SessionTokenIdentity{SessionID: "sess_unread"}}
	if !failing.mcpCallerPrivate(ctx, unread) {
		t.Fatal("a session that cannot be read gets every tool")
	}
	available := failing.mcpToolAvailability(ctx, unread)
	if available("create_session") == nil || available("read_context") != nil {
		t.Fatalf("an unread session's tools: create_session %v, read_context %v", available("create_session"), available("read_context"))
	}
	ordinary := Actor{Kind: ActorAgent, Identity: store.SessionTokenIdentity{SessionID: shared.ID}}
	if loaded.mcpCallerPrivate(ctx, ordinary) {
		t.Fatal("an ordinary chat is taken for a private one")
	}
}

// A private chat's files are found by any name the device resolves to them.
func TestPrivateFileSessionNormalisesThePath(t *testing.T) {
	t.Parallel()
	server := &Server{privateSessions: sessions.NewPrivateSessions()}
	server.privateSessions.Add("sess_p", "usr_bob")
	workspace := store.WorkspaceProjection{LocalPath: "/ws"}
	attachments := attachmentsFolder(workspace.LocalPath)
	server.privateSessions.AddFiles("sess_p", attachments+"/photo.png")
	for _, path := range []string{
		attachments + "/frames/sess_p/1.png",
		attachments + "/frames/../frames/sess_p/1.png",
		attachments + "/./frames/sess_p/1.png",
		attachments + "//frames//sess_p/1.png",
		strings.ReplaceAll(attachments, "/", `\`) + `\frames\sess_p\1.png`,
		attachments + "/FRAMES/sess_p/1.png",
		attachments + "/photo.png",
		attachments + "/./photo.png",
		attachments + "/sub/../photo.png",
		attachments + "/PHOTO.png",
	} {
		if id, private := server.privateFileSession(workspace, path); !private || id != "sess_p" {
			t.Errorf("%s = %q %t, want the private chat's", path, id, private)
		}
	}
	for _, path := range []string{attachments + "/frames/sess_other/1.png", attachments + "/other.png", attachments + "/frames"} {
		if id, private := server.privateFileSession(workspace, path); private {
			t.Errorf("%s = %q, want no private chat", path, id)
		}
	}
}

// A failed private chat creates no Needs-you pending item, even when the
// retry path calls recordTurnFailure directly (outside sessions.Events).
func TestPrivateChatFailureCreatesNoPendingItem(t *testing.T) {
	t.Parallel()
	f := newAssistantFixture(t)
	ctx := context.Background()
	private := bobPrivateChat(t, f, "private secret prompt")
	if f.server.pendingKept(ctx, private) {
		t.Fatal("pendingKept accepted a private chat")
	}
	pendingReactions{f.server}.recordTurnFailure(ctx, private, "API Error: 422 gateway refused", "")
	items, err := f.server.store.ListPendingItems(ctx, f.bob, []string{store.PendingOpen}, "", 100)
	if err != nil {
		t.Fatal(err)
	}
	for _, item := range items {
		if item.SessionID == private.ID {
			t.Fatalf("failed private chat created pending item %+v", item)
		}
	}
}
