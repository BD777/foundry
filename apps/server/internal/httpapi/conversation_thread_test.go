package httpapi

import (
	"cmp"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"reflect"
	"slices"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/foundry-dev/foundry/apps/server/internal/sqlitestore"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

type itemThreadForTest struct {
	Sessions []itemThreadSessionForTest            `json:"sessions"`
	Earlier  []store.PersonalAgentThreadSessionRef `json:"earlier"`
	Children []store.AgentSession                  `json:"children"`
}

type itemThreadSessionForTest struct {
	windowedSessionForTest
	Status   string `json:"status"`
	Response string `json:"response"`
}

// An item's thread is found from the item's own records, however many
// sessions it has (the session list stops at 80), and opens on its newest
// events within one budget: the newest sessions whole, the oldest of them
// cut with a cursor its older events page from, the rest as summaries.
func TestItemThreadWindowsTheNewestSessionsWithinOneBudget(t *testing.T) {
	t.Parallel()
	f := newAssistantFixture(t)
	ctx := context.Background()
	agent := mustAgent(t, f)
	item := addItem(t, f, agent, "Plan the offsite", store.PersonalAgentItemOwnerAssistant)
	empty := addItem(t, f, agent, "Nothing said yet", store.PersonalAgentItemOwnerAssistant)
	get := func(path string, status int) []byte {
		t.Helper()
		rec := doAuthCall(t, f.handler, f.as(f.alice, http.MethodGet, path, ""))
		expectStatus(t, rec, status, path)
		return rec.Body.Bytes()
	}
	threadOf := func(path string) itemThreadForTest {
		t.Helper()
		var thread itemThreadForTest
		if raw := get(path, http.StatusOK); json.Unmarshal(raw, &thread) != nil {
			t.Fatalf("%s = %s", path, raw)
		}
		return thread
	}
	if raw := strings.TrimSpace(string(get("/api/personal-agent/items/"+empty.ID+"/thread", http.StatusOK))); raw != `{"sessions":[],"earlier":[]}` {
		t.Fatalf("empty thread = %s", raw)
	}

	const parts = 85
	created := map[string]bool{}
	for index := range parts {
		session := f.startSession(t, "ws_pa", "", fmt.Sprintf("part %d", index))
		created[session.ID] = true
		entry, err := f.server.assistant.CaptureInbox(ctx, agent, "web", store.PersonalAgentInboxCapture{MessageID: fmt.Sprintf("m-%d", index), Text: "More", ItemID: item.ID})
		if err != nil {
			t.Fatal(err)
		}
		entry.SessionID, entry.Status = session.ID, "delivered"
		if _, err := f.server.store.SavePersonalAgentInbox(ctx, entry); err != nil {
			t.Fatal(err)
		}
		for event := range 3 {
			if err := f.server.store.AppendAgentSessionEvent(ctx, store.AgentSessionEvent{
				ID: fmt.Sprintf("evt_%s_%d", session.ID, event), SessionID: session.ID, Label: "Response stream", Detail: "answer", Level: "info",
			}); err != nil {
				t.Fatal(err)
			}
		}
	}
	// The newest part has ended with its answer: the thread keeps it, as a
	// chat's thread read does (only earlier summaries leave it out).
	var newest string
	for id := range created {
		newest = max(newest, id)
	}
	if _, err := f.server.store.CompleteAgentSession(ctx, newest, "Booked the venue.", "native_newest"); err != nil {
		t.Fatal(err)
	}
	// Another conversation of the assistant is not the item's.
	f.startSession(t, "ws_pa", "", "unrelated")

	stored := func(sessionID string) int {
		t.Helper()
		events, _, err := f.server.store.AgentSessionEventWindow(ctx, sessionID, "", 1000)
		if err != nil {
			t.Fatal(err)
		}
		return len(events)
	}
	for _, base := range []string{"/api/personal-agent", "/api/assistants/" + agent.ID} {
		// Each session holds its input and 3 events (the newest its answer
		// too): 10 events are the two newest sessions whole and the third cut.
		thread := threadOf(base + "/items/" + item.ID + "/thread?eventsLimit=10")
		if len(thread.Sessions) != 3 || len(thread.Earlier) != parts-3 {
			t.Fatalf("%s: %d sessions, %d earlier; want 3 and %d", base, len(thread.Sessions), len(thread.Earlier), parts-3)
		}
		total := 0
		all := slices.Clone(thread.Earlier)
		for index, session := range thread.Sessions {
			total += len(session.Events)
			if (session.EventsBefore != nil) != (index == 0) {
				t.Fatalf("session %d cursor = %v; only the oldest shown is cut", index, session.EventsBefore)
			}
			record, err := f.server.store.GetAgentSessionRecord(ctx, session.ID)
			if err != nil {
				t.Fatal(err)
			}
			all = append(all, store.PersonalAgentThreadSessionRef{ID: record.ID, CreatedAt: record.CreatedAt})
		}
		if last := thread.Sessions[2]; last.Status != "completed" || last.Response != "Booked the venue." {
			t.Fatalf("newest part = %s %q; want its answer kept", last.Status, last.Response)
		}
		if total != 10 || len(thread.Sessions[1].Events) != stored(thread.Sessions[1].ID) || len(thread.Sessions[2].Events) != stored(thread.Sessions[2].ID) {
			t.Fatalf("window holds %d events; want 10, the two newest sessions whole", total)
		}
		for _, session := range thread.Earlier {
			if session.CreatedAt == "" {
				t.Fatalf("earlier session = %+v; want it named with its creation", session)
			}
		}
		ids := map[string]bool{}
		for _, session := range all {
			ids[session.ID] = true
		}
		if !reflect.DeepEqual(ids, created) {
			t.Fatalf("thread names %d sessions; want the %d the item's messages reached", len(ids), len(created))
		}
		if !slices.IsSortedFunc(all, func(a, b store.PersonalAgentThreadSessionRef) int {
			return cmp.Or(cmp.Compare(a.CreatedAt, b.CreatedAt), cmp.Compare(a.ID, b.ID))
		}) {
			t.Fatal("thread is not oldest first")
		}
		oldest := thread.Sessions[0]
		var page windowedSessionForTest
		raw := get("/api/agent-sessions/"+oldest.ID+"?eventsBefore="+*oldest.EventsBefore+"&eventsLimit=200", http.StatusOK)
		if err := json.Unmarshal(raw, &page); err != nil || len(page.Events)+len(oldest.Events) != stored(oldest.ID) || page.EventsBefore != nil {
			t.Fatalf("older events of the cut session = %s (%v)", raw, err)
		}
	}
	// Without a limit the budget is the web's transcript window.
	thread := threadOf("/api/personal-agent/items/" + item.ID + "/thread")
	total := 0
	for _, session := range thread.Sessions {
		total += len(session.Events)
	}
	if total != conversationThreadEvents || len(thread.Sessions)+len(thread.Earlier) != parts {
		t.Fatalf("default window = %d events over %d+%d sessions", total, len(thread.Sessions), len(thread.Earlier))
	}
	get("/api/personal-agent/items/"+item.ID+"/thread?eventsBefore=x", http.StatusBadRequest)
	get("/api/personal-agent/items/"+item.ID+"/thread?eventsLimit=0", http.StatusBadRequest)
	get("/api/personal-agent/items/pai_missing/thread", http.StatusNotFound)
}

// An item's detail reads its model history only when the tab that shows it
// asks.
func TestItemDetailReadsModelHistoryOnlyWhenAsked(t *testing.T) {
	t.Parallel()
	f := newAssistantFixture(t)
	agent := mustAgent(t, f)
	item := addItem(t, f, agent, "Fix the build", store.PersonalAgentItemOwnerAssistant)
	session, _ := itemHelper(t, f, agent, item.ID, "Build fixer", false)
	tuned, err := f.server.store.CreateAgentSession(context.Background(), store.CreateAgentSessionInput{
		CreatedByUserID: f.aliceID, WorkspaceID: "ws_alice", AgentID: "agent_ws_alice", Provider: "claude", Model: "claude-opus-5-5",
		ClaudeEffort: "high", CodexReasoningEffort: "low", Prompt: "tuned helper", Source: "agent", ParentSessionID: f.conversation.ID,
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.server.store.CreatePersonalAgentTask(context.Background(), store.PersonalAgentActorAssistant, store.PersonalAgentTask{
		UserID: f.aliceID, AssistantID: agent.ID, WorkspaceID: "ws_alice", SessionID: tuned.ID, Title: "Tuned", ItemID: item.ID,
	}); err != nil {
		t.Fatal(err)
	}
	read := func(query string) store.PersonalAgentItemDetail {
		t.Helper()
		rec := doAuthCall(t, f.handler, f.as(f.alice, http.MethodGet, "/api/personal-agent/items/"+item.ID+query, ""))
		expectStatus(t, rec, http.StatusOK, query)
		var detail store.PersonalAgentItemDetail
		if err := json.Unmarshal(rec.Body.Bytes(), &detail); err != nil {
			t.Fatal(err)
		}
		return detail
	}
	plain := read("")
	if len(plain.ModelHistory) != 0 || plain.Item.AssistantID != agent.ID || len(plain.Item.Helpers) != 2 {
		t.Fatalf("plain detail = %+v", plain)
	}
	// The rows name each helper's model and effort without reading it.
	for _, helper := range plain.Item.Helpers {
		if helper.SessionID == tuned.ID && (helper.Model != "claude-opus-5-5" || helper.Effort != "high") {
			t.Fatalf("tuned helper = %+v", helper)
		}
	}
	asked := read("?modelHistory=1")
	histories := map[string]bool{}
	for _, history := range asked.ModelHistory {
		histories[history.SessionID] = true
	}
	if len(asked.ModelHistory) != 2 || !histories[session.ID] || !histories[tuned.ID] {
		t.Fatalf("model history = %+v", asked.ModelHistory)
	}
}

// presentCountingStore counts the per-session lookups presenting sessions
// used to make.
type presentCountingStore struct {
	*sqlitestore.Store
	assistantReads, channelSessionReads, originReads atomic.Int32
}

func (s *presentCountingStore) AssistantForWorkspace(ctx context.Context, workspaceID string) (store.PersonalAgent, error) {
	s.assistantReads.Add(1)
	return s.Store.AssistantForWorkspace(ctx, workspaceID)
}

func (s *presentCountingStore) GetMessageChannelSession(ctx context.Context, sessionID string) (store.MessageChannelSession, error) {
	s.channelSessionReads.Add(1)
	return s.Store.GetMessageChannelSession(ctx, sessionID)
}

func (s *presentCountingStore) MessageChannelSessionOrigin(ctx context.Context, sessionID string) (store.MessageChannelOriginSummary, error) {
	s.originReads.Add(1)
	return s.Store.MessageChannelSessionOrigin(ctx, sessionID)
}

// Presenting a list reads each workspace's assistant once and the channel
// facts of all its sessions at once, and says what presenting each alone
// says (DEV-422).
func TestPresentSessionsBatchesLookupsAndMatchesOneByOne(t *testing.T) {
	t.Parallel()
	f := newAssistantFixture(t)
	ctx := context.Background()
	agent := mustAgent(t, f)
	db := f.server.store.(*sqlitestore.Store)
	counting := &presentCountingStore{Store: db}
	server := NewServer(counting)
	const channelID = "mch_present"
	if err := db.SaveMessageChannel(ctx, store.MessageChannelRecord{UserID: f.aliceID, MessageChannel: store.MessageChannel{
		ID: channelID, AssistantID: agent.ID, WorkspaceID: "ws_alice", Name: "Ops", Enabled: true, SessionKey: "conversation",
		Source: store.MessageChannelSource{Kind: "openlark", AccountID: "xacc_present"},
	}}); err != nil {
		t.Fatal(err)
	}
	var sessions []store.AgentSession
	for index := range 3 {
		sessions = append(sessions, f.startSession(t, "ws_pa", "", fmt.Sprintf("home %d", index)))
	}
	sessions = append(sessions, f.startSession(t, "ws_alice", sessions[0].ID, "helper"), f.startSession(t, "ws_alice", "", "own chat"))
	for index := range 2 {
		channel, err := db.CreateAgentSession(ctx, store.CreateAgentSessionInput{
			CreatedByUserID: f.aliceID, WorkspaceID: "ws_alice", AgentID: "agent_ws_alice", Provider: "claude",
			Prompt: "channel turn", Source: "chat", WorkspaceAccess: store.SessionWorkspaceAccessRead,
		})
		if err != nil {
			t.Fatal(err)
		}
		if err := db.RecordMessageChannelSession(ctx, store.MessageChannelSession{SessionID: channel.ID, ChannelID: channelID, AssistantID: agent.ID, WorkspaceID: "ws_alice", SessionKey: "c:a"}); err != nil {
			t.Fatal(err)
		}
		delivery := store.MessageChannelDeliveryRecord{UserID: f.aliceID, AssistantID: agent.ID}
		delivery.ID, delivery.ChannelID, delivery.Status, delivery.CreatedAt = fmt.Sprintf("r_present_%d", index), channelID, store.MessageDeliveryDelivered, "2026-12-15T06:00:00Z"
		delivery.SessionKey, delivery.SessionID = "c:a", channel.ID
		delivery.Envelope = store.MessageEnvelope{ID: "env_" + delivery.ID, Kind: "message", Op: "new", MessageID: delivery.ID, Text: "hi",
			Conversation: store.MessageEnvelopeConversation{ID: "oc_a", Kind: "group", Name: "Ops"}}
		if _, err := db.RecordMessageChannelBatch(ctx, channelID, []store.MessageChannelDeliveryRecord{delivery}, fmt.Sprintf("c%d", index)); err != nil {
			t.Fatal(err)
		}
		sessions = append(sessions, channel)
	}
	var want []store.AgentSession
	for _, session := range sessions {
		record, err := db.GetAgentSessionRecord(ctx, session.ID)
		if err != nil {
			t.Fatal(err)
		}
		record.Role = server.assistant.SessionRole(ctx, record)
		if record.WorkspaceAccess == store.SessionWorkspaceAccessRead {
			origin, err := db.MessageChannelSessionOrigin(ctx, record.ID)
			if err != nil {
				t.Fatal(err)
			}
			record.ChannelOrigin = &origin
		}
		want = append(want, record)
	}
	roles := []string{store.AgentSessionRolePersonalAgent, store.AgentSessionRolePersonalAgent, store.AgentSessionRolePersonalAgent, "", "",
		store.AgentSessionRolePersonalAgent, store.AgentSessionRolePersonalAgent}
	for index, session := range want {
		if session.Role != roles[index] {
			t.Fatalf("session %d role = %q, want %q", index, session.Role, roles[index])
		}
	}
	records := make([]store.AgentSession, len(want))
	for index, session := range want {
		records[index] = session
		records[index].Role, records[index].ChannelOrigin = "", nil
	}
	counting.assistantReads.Store(0)
	counting.channelSessionReads.Store(0)
	counting.originReads.Store(0)
	got := server.presentSessions(ctx, records)
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("presented at once = %+v\nwant %+v", got, want)
	}
	if reads := counting.assistantReads.Load(); reads != 2 {
		t.Fatalf("assistant reads = %d, want one per workspace (2)", reads)
	}
	if counting.channelSessionReads.Load() != 0 || counting.originReads.Load() != 0 {
		t.Fatalf("per-session channel reads = %d, origin reads = %d; want none", counting.channelSessionReads.Load(), counting.originReads.Load())
	}
}

// The assistant's home is read as an item's conversation is (PA-31): from
// the sessions of its projects, the one it moved from too, however many
// there are (the session list stops at 80), without the item's, message
// channel's and archived ones and the helpers its turns started (those are
// named apart), its newest events within one budget.
func TestHomeThreadWindowsTheHomeAcrossItsProjects(t *testing.T) {
	t.Parallel()
	f := newAssistantFixture(t)
	ctx := context.Background()
	agent := mustAgent(t, f)
	home := map[string]bool{}
	part := func(workspaceID, parentID, prompt string) store.AgentSession {
		t.Helper()
		session := f.startSession(t, workspaceID, parentID, prompt)
		for event := range 3 {
			if err := f.server.store.AppendAgentSessionEvent(ctx, store.AgentSessionEvent{
				ID: fmt.Sprintf("evt_%s_%d", session.ID, event), SessionID: session.ID, Label: "Response stream", Detail: "answer", Level: "info",
			}); err != nil {
				t.Fatal(err)
			}
		}
		return session
	}
	if err := f.server.store.AppendAgentSessionEvent(ctx, store.AgentSessionEvent{
		ID: "evt_first", SessionID: f.conversation.ID, Label: "Response stream", Detail: "answer", Level: "info",
	}); err != nil {
		t.Fatal(err)
	}
	home[f.conversation.ID] = true
	for index := range 84 {
		home[part("ws_pa", "", fmt.Sprintf("part %d", index)).ID] = true
	}
	item := addItem(t, f, agent, "Plan the offsite", store.PersonalAgentItemOwnerAssistant)
	itemPart := part("ws_pa", "", "the item's part")
	entry, err := f.server.assistant.CaptureInbox(ctx, agent, "web", store.PersonalAgentInboxCapture{MessageID: "m-item", Text: "More", ItemID: item.ID})
	if err != nil {
		t.Fatal(err)
	}
	entry.SessionID, entry.Status = itemPart.ID, "delivered"
	if _, err := f.server.store.SavePersonalAgentInbox(ctx, entry); err != nil {
		t.Fatal(err)
	}
	channelPart := part("ws_pa", "", "a channel's part")
	if err := f.server.store.(store.MessageChannelStore).RecordMessageChannelSession(ctx, store.MessageChannelSession{
		SessionID: channelPart.ID, ChannelID: "mc_team", AssistantID: agent.ID, SessionKey: "team",
	}); err != nil {
		t.Fatal(err)
	}
	archived := part("ws_pa", "", "put away")
	if _, err := f.server.store.CompleteAgentSession(ctx, archived.ID, "Done.", "native_archived"); err != nil {
		t.Fatal(err)
	}
	if _, err := f.server.store.ArchiveChats(ctx, store.ArchiveChatsInput{WorkspaceID: "ws_pa", ChatIDs: []string{archived.ID}, ArchivedByUser: f.aliceID}, false); err != nil {
		t.Fatal(err)
	}
	part("ws_bob", "", "a project's own chat")
	// The assistant moves: ws_pa joins its former projects, and its newest
	// part runs in the new one and starts a helper elsewhere.
	if _, err := f.server.store.MovePersonalAgentHome(ctx, agent.ID, "ws_alice", "dev_alice"); err != nil {
		t.Fatal(err)
	}
	newest := part("ws_alice", "", "after the move")
	home[newest.ID] = true
	helper := part("ws_bob", newest.ID, "helper")

	threadOf := func(path string) itemThreadForTest {
		t.Helper()
		rec := doAuthCall(t, f.handler, f.as(f.alice, http.MethodGet, path, ""))
		expectStatus(t, rec, http.StatusOK, path)
		var thread itemThreadForTest
		if err := json.Unmarshal(rec.Body.Bytes(), &thread); err != nil {
			t.Fatalf("%s = %s", path, rec.Body.Bytes())
		}
		return thread
	}
	for _, base := range []string{"/api/personal-agent", "/api/assistants/" + agent.ID} {
		// Each part holds its input and 3 events: 10 events are the two
		// newest parts whole and the third cut.
		thread := threadOf(base + "/home-thread?eventsLimit=10")
		if len(thread.Sessions) != 3 || len(thread.Earlier) != len(home)-3 {
			t.Fatalf("%s: %d sessions, %d earlier; want 3 and %d", base, len(thread.Sessions), len(thread.Earlier), len(home)-3)
		}
		all := slices.Clone(thread.Earlier)
		total := 0
		for index, session := range thread.Sessions {
			total += len(session.Events)
			if (session.EventsBefore != nil) != (index == 0) {
				t.Fatalf("session %d cursor = %v; only the oldest shown is cut", index, session.EventsBefore)
			}
			record, err := f.server.store.GetAgentSessionRecord(ctx, session.ID)
			if err != nil {
				t.Fatal(err)
			}
			all = append(all, store.PersonalAgentThreadSessionRef{ID: record.ID, CreatedAt: record.CreatedAt})
		}
		if total != 10 || thread.Sessions[2].ID != newest.ID {
			t.Fatalf("window holds %d events ending at %s; want 10 ending at %s", total, thread.Sessions[2].ID, newest.ID)
		}
		ids := map[string]bool{}
		for _, session := range all {
			ids[session.ID] = true
		}
		if !reflect.DeepEqual(ids, home) {
			t.Fatalf("home names %d sessions; want its %d own", len(ids), len(home))
		}
		if !slices.IsSortedFunc(all, func(a, b store.PersonalAgentThreadSessionRef) int {
			return cmp.Or(cmp.Compare(a.CreatedAt, b.CreatedAt), cmp.Compare(a.ID, b.ID))
		}) {
			t.Fatal("home is not oldest first")
		}
		if len(thread.Children) != 1 || thread.Children[0].ID != helper.ID || thread.Children[0].ParentSessionID != newest.ID ||
			thread.Children[0].Prompt != "" || thread.Children[0].Title == "" {
			t.Fatalf("children = %+v; want the helper named without its transcript", thread.Children)
		}
	}
	thread := threadOf("/api/personal-agent/home-thread")
	total := 0
	for _, session := range thread.Sessions {
		total += len(session.Events)
	}
	if total != conversationThreadEvents {
		t.Fatalf("default window = %d events", total)
	}
	rec := doAuthCall(t, f.handler, f.as(f.alice, http.MethodGet, "/api/personal-agent/home-thread?eventsBefore=x", ""))
	expectStatus(t, rec, http.StatusBadRequest, "eventsBefore")
	rec = doAuthCall(t, f.handler, f.as(f.bob, http.MethodGet, "/api/assistants/"+agent.ID+"/home-thread", ""))
	expectStatus(t, rec, http.StatusNotFound, "another person's assistant")
}
