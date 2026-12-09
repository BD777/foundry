package httpapi

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/sessions"
	"github.com/foundry-dev/foundry/apps/server/internal/skillrepo"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
	"github.com/gorilla/websocket"
)

// CHAT-8: the server's shared locks cover reads and writes of their own
// records, never a device, a remote host or the reactions to an event.
// Each test holds the external call (or the reaction) open and checks that
// the lock is free meanwhile; before CHAT-8 each lock was held there, so
// any other request that needed it waited for the device or the host.

// changeObserverFunc observes session changes in a test.
type changeObserverFunc func(ctx context.Context, change sessions.Change, session store.AgentSession)

func (f changeObserverFunc) SessionChanged(ctx context.Context, change sessions.Change, session store.AgentSession) {
	f(ctx, change, session)
}

// A schedule's fire claims its run and writes its input under workMu; the
// input's reactions and its dispatch run after workMu is released, for a
// fire that continues its conversation and for one that starts a session.
func TestWorkFireReleasesWorkLockBeforeReactions(t *testing.T) {
	t.Parallel()
	for _, target := range []string{"", "new_session"} {
		t.Run("target="+target, func(t *testing.T) {
			t.Parallel()
			backing := newEmptyTestStore(t)
			ctx := context.Background()
			registerQueueDevice(t, backing, "claude")
			owner, err := backing.CreateAgentSession(ctx, store.CreateAgentSessionInput{WorkspaceID: "ws_queue", AgentID: "agent_queue", Provider: "claude", Prompt: "own", Source: "chat"})
			if err != nil {
				t.Fatal(err)
			}
			if _, err = backing.CompleteAgentSession(ctx, owner.ID, "ready", "native_owner"); err != nil {
				t.Fatal(err)
			}
			server := NewServer(backing)
			live := serveForTest(t, server)
			daemon := connectQueueDaemon(t, live.URL, "dev_queue", "ws_queue", "claude", []string{})
			client := queueClient{t: t, server: server, url: live.URL}
			path := "/api/agent-sessions/" + owner.ID + "/work"
			spec := `{"schedule":"0 9 * * *","prompt":"inspect"}`
			if target != "" {
				spec = `{"schedule":"0 9 * * *","target":"new_session","prompt":"inspect"}`
			}
			status, raw := client.call(http.MethodPost, path, `{"title":"inspection","spec":`+spec+`,"idempotencyKey":"timer"}`, "")
			if status != http.StatusOK {
				t.Fatalf("create %d %s", status, raw)
			}
			var work store.SessionWork
			if err = json.Unmarshal(raw, &work); err != nil {
				t.Fatal(err)
			}
			// The input's first reaction checks the work lock.
			var observed atomic.Int32
			var lockFree atomic.Bool
			sessionEventsForTest(server).Observe(sessions.Observers{Changes: []sessions.ChangeObserver{changeObserverFunc(func(_ context.Context, change sessions.Change, session store.AgentSession) {
				ours := (target == "" && change == sessions.Queued && session.ID == owner.ID) ||
					(target != "" && change == sessions.Created && session.ParentSessionID == owner.ID)
				if !ours || observed.Add(1) != 1 {
					return
				}
				if server.workMu.TryLock() {
					server.workMu.Unlock()
					lockFree.Store(true)
				}
			})}})
			fire := fmt.Sprintf(`{"id":%q,"generation":%d,"scheduledAt":"2026-10-17T01:00:00Z"}`, work.ID, work.Generation)
			status, raw = client.call(http.MethodPost, "/api/daemon/sessions/"+owner.ID+"/work-fire", fire, "")
			if status != http.StatusAccepted {
				t.Fatalf("fire %d %s", status, raw)
			}
			if observed.Load() == 0 {
				t.Fatal("the fire's input was never observed")
			}
			if !lockFree.Load() {
				t.Fatal("the fire held workMu while the input's reactions ran")
			}
			runs := daemon.waitForRuns(1)
			if runs[0].Input.TimerFire == nil && target == "" {
				t.Fatalf("unattributed run %+v", runs[0].Input)
			}
			var run store.WorkRun
			if err = json.Unmarshal(raw, &run); err != nil || run.Status != "running" || run.ExecutionSessionID != runs[0].ID {
				t.Fatalf("fire answered %s (%v), want the run running in %s", raw, err, runs[0].ID)
			}
			daemon.complete(runs[0], "done")
			waitFor(t, "the run settles", func() bool {
				saved, found, err := backing.GetWorkRun(ctx, work.ID, run.ID)
				return err == nil && found && saved.Status == "completed"
			})
		})
	}
}

// cancelHoldingDaemon is the device of TestDeviceWorkListStopsChildren
// OutsideWorkLock: it tells the test about each stop it is asked for and
// answers once the test says so.
type cancelHoldingDaemon struct {
	conn    *websocket.Conn
	writeMu sync.Mutex
	cancels chan string
	answer  chan struct{}
}

func connectCancelHoldingDaemon(t *testing.T, serverURL string, active []string) *cancelHoldingDaemon {
	t.Helper()
	conn, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(serverURL, "http")+"/api/daemon/ws", nil)
	if err != nil {
		t.Fatalf("dial daemon websocket: %v", err)
	}
	t.Cleanup(func() { conn.Close() })
	writeWSForTest(t, conn, "hello", map[string]any{
		"activeSessionIds": active,
		"device":           map[string]any{"id": "dev_queue", "label": "Queue Device", "status": "connected", "lastSeenLabel": "online"},
		"workspace":        map[string]any{"id": "ws_queue", "name": "Queue", "localPath": t.TempDir(), "baseline": "main"},
		"providerHealth":   []map[string]any{},
		"assets":           []map[string]any{},
		"agents": []map[string]any{{
			"id": "agent_queue", "workspaceId": "ws_queue", "deviceId": "dev_queue", "deviceLabel": "Queue Device",
			"provider": "claude", "status": "healthy", "authMode": "local_config", "secretStored": "local",
			"configScope": "workspace", "configLabel": "device local login", "lastSeenLabel": "online",
		}},
	})
	daemon := &cancelHoldingDaemon{conn: conn, cancels: make(chan string, 4), answer: make(chan struct{})}
	registered := make(chan struct{})
	go func() {
		for {
			var envelope struct {
				ID      string          `json:"id"`
				Type    string          `json:"type"`
				Payload json.RawMessage `json:"payload"`
			}
			if err := conn.ReadJSON(&envelope); err != nil {
				return
			}
			switch envelope.Type {
			case wsRegisteredType:
				close(registered)
			case wsCancelSessionType:
				var cancel wsCancelSessionPayload
				_ = json.Unmarshal(envelope.Payload, &cancel)
				daemon.cancels <- cancel.SessionID
				go func() {
					<-daemon.answer
					daemon.writeMu.Lock()
					defer daemon.writeMu.Unlock()
					_ = conn.WriteJSON(map[string]any{"id": envelope.ID, "type": wsSessionCanceledType, "payload": map[string]any{"sessionId": cancel.SessionID, "inputId": cancel.InputID}})
				}()
			}
		}
	}()
	select {
	case <-registered:
	case <-time.After(5 * time.Second):
		t.Fatal("daemon never registered")
	}
	return daemon
}

// A device poll stops the children whose work was stopped. The stop waits
// for the child's device (up to ControlTimeout each); workMu is free
// meanwhile, and the stopped child is settled once its device answered.
func TestDeviceWorkListStopsChildrenOutsideWorkLock(t *testing.T) {
	t.Parallel()
	backing := newEmptyTestStore(t)
	ctx := context.Background()
	registerQueueDevice(t, backing, "claude")
	parent, err := backing.CreateAgentSession(ctx, store.CreateAgentSessionInput{WorkspaceID: "ws_queue", AgentID: "agent_queue", Provider: "claude", Prompt: "orchestrate", Source: "chat"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err = backing.CompleteAgentSession(ctx, parent.ID, "delegated", "native_parent"); err != nil {
		t.Fatal(err)
	}
	child, err := backing.CreateAgentSession(ctx, store.CreateAgentSessionInput{WorkspaceID: "ws_queue", AgentID: "agent_queue", Provider: "claude", Prompt: "slice", Source: "agent", ParentSessionID: parent.ID})
	if err != nil {
		t.Fatal(err)
	}
	if _, err = backing.StartAgentSession(ctx, child.ID); err != nil {
		t.Fatal(err)
	}
	server := NewServer(backing)
	live := serveForTest(t, server)
	daemon := connectCancelHoldingDaemon(t, live.URL, []string{child.ID})
	client := queueClient{t: t, server: server, url: live.URL}
	path := "/api/agent-sessions/" + parent.ID + "/work"
	status, raw := client.call(http.MethodGet, path, "", "")
	if status != http.StatusOK {
		t.Fatalf("list %d %s", status, raw)
	}
	var list store.SessionWorkList
	if err = json.Unmarshal(raw, &list); err != nil {
		t.Fatal(err)
	}
	index := slices.IndexFunc(list.Items, func(item store.SessionWork) bool { return item.Kind == "agent" && item.SourceID == child.ID })
	if index < 0 {
		t.Fatalf("the child's work was not listed: %s", raw)
	}
	item := list.Items[index]
	status, raw = client.call(http.MethodPost, path+"/operations", fmt.Sprintf(`{"id":%q,"action":"stop","expectedRevision":%d,"idempotencyKey":"stop-child"}`, item.ID, item.Revision), "")
	if status != http.StatusOK {
		t.Fatalf("stop %d %s", status, raw)
	}

	polled := make(chan *httptest.ResponseRecorder, 1)
	go func() {
		request := httptest.NewRequest(http.MethodGet, "/api/daemon/session-work", nil).WithContext(actorInContext(ctx, Actor{Kind: ActorDaemon, DeviceID: "dev_queue", Account: server.testActor.Account}))
		response := httptest.NewRecorder()
		server.handleDeviceWork(response, request)
		polled <- response
	}()
	select {
	case stopped := <-daemon.cancels:
		if stopped != child.ID {
			t.Fatalf("the device was asked to stop %s, want the child %s", stopped, child.ID)
		}
	case <-time.After(5 * time.Second):
		close(daemon.answer)
		response := <-polled
		current, _ := backing.GetAgentSessionSummary(ctx, child.ID)
		t.Fatalf("the poll never asked the device to stop the child (%s, stop answered %s; poll %d %s)", current.Status, raw, response.Code, response.Body.String())
	}
	free := server.workMu.TryLock()
	if free {
		server.workMu.Unlock()
	}
	close(daemon.answer)
	if !free {
		t.Fatal("the device poll held workMu while the child's device was asked to stop it")
	}
	var response *httptest.ResponseRecorder
	select {
	case response = <-polled:
	case <-time.After(10 * time.Second):
		t.Fatal("the device poll never returned")
	}
	if response.Code != http.StatusOK {
		t.Fatalf("poll %d %s", response.Code, response.Body.String())
	}
	var answered store.SessionWorkList
	if err = json.Unmarshal(response.Body.Bytes(), &answered); err != nil {
		t.Fatal(err)
	}
	index = slices.IndexFunc(answered.Items, func(listed store.SessionWork) bool { return listed.ID == item.ID })
	if index < 0 || answered.Items[index].Observation.Status != "stopped" {
		t.Fatalf("the poll answered %s, want the child's work stopped", response.Body.String())
	}
	if stopped, err := backing.GetAgentSessionSummary(ctx, child.ID); err != nil || stopped.Status != "canceled" {
		t.Fatalf("child = %s (%v), want canceled", stopped.Status, err)
	}
}

// A summary reads its project's instruction files from the device before
// it starts. Another run of the summaries meanwhile does not wait for that
// read, and does not start the summary a second time.
func TestDigestSummaryStartDoesNotHoldOtherRuns(t *testing.T) {
	t.Parallel()
	f := newDigestFixture(t)
	ctx := context.Background()
	reads, release := f.daemon.holdReads()
	f.digest(t)
	select {
	case <-reads:
	case <-time.After(10 * time.Second):
		t.Fatal("the summary never read the project's instruction files")
	}
	other := make(chan struct{})
	go func() {
		f.server.runDigestSummaries(ctx, 0)
		close(other)
	}()
	select {
	case <-other:
	case <-time.After(3 * time.Second):
		close(release)
		t.Fatal("another run of the summaries waited for the device read of a summary being started")
	}
	close(release)
	run := f.daemon.nextRun()
	if run.Session.Source != store.SessionSourceDigest {
		t.Fatalf("run %+v, want the summary", run.Session)
	}
	select {
	case again := <-f.daemon.runs:
		t.Fatalf("the summary started twice: %+v", again.Session)
	case <-time.After(300 * time.Millisecond):
	}
	if record := f.digest(t); record.SummarySessionID != run.Session.ID {
		t.Fatalf("summary claimed by %q, want %s", record.SummarySessionID, run.Session.ID)
	}
	f.daemon.complete(run.Session, `{"l0":"Budget page","summary":"A budget page.","routeWhen":[],"notWhen":[]}`)
	waitForDigest(t, f, func(record store.WorkspaceDigestRecord) bool { return record.Digest.SummarizedAt != "" })
}

// gatedSource holds its next Fetch until the test releases it.
type gatedSource struct {
	skillrepo.Source
	armed    *atomic.Bool
	fetching chan struct{}
	release  chan struct{}
}

func (g gatedSource) Fetch(ctx context.Context, remote, ref string) (*skillrepo.Checkout, error) {
	if g.armed.CompareAndSwap(true, false) {
		close(g.fetching)
		<-g.release
	}
	return g.Source.Fetch(ctx, remote, ref)
}

// A check reads the repository's new release with repoMu free, so a
// rollback meanwhile does not wait for the read; and what the check read
// does not undo the rollback that came in between.
func TestSkillRepositoryCheckReadsOutsideRepoLock(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	repo := localRepo{t: t, dir: t.TempDir()}
	repo.git("init", "--quiet", "--initial-branch=main")
	repo.commit(map[string]string{"skills/review/SKILL.md": "---\nname: review\ndescription: Reviews\n---\nv1\n"})
	repo.git("tag", "v1.0.0")
	f.server.skillRepos = repo
	call := func(method, path, body string, want int) []byte {
		t.Helper()
		recorder := doAuthCall(t, f.handler, f.as(f.alice, method, path, body))
		expectStatus(t, recorder, want, method+" "+path)
		return recorder.Body.Bytes()
	}
	var added store.SkillRepositoryView
	_ = json.Unmarshal(call(http.MethodPost, "/api/skill-repositories", `{"url":"acme/skills","subpath":"skills","dirs":["skills/review"]}`, http.StatusCreated), &added)
	id := added.Repository.ID
	if id == "" {
		t.Fatal("the repository was not followed")
	}
	repo.commit(map[string]string{"skills/review/SKILL.md": "---\nname: review\ndescription: Reviews\n---\nv2\n"})
	repo.git("tag", "v1.1.0")

	gate := gatedSource{Source: repo, armed: &atomic.Bool{}, fetching: make(chan struct{}), release: make(chan struct{})}
	gate.armed.Store(true)
	f.server.skillRepos = gate
	// Requests run beside the test answer on channels; the test fails only
	// once each has returned.
	background := func(method, path, body string) chan *httptest.ResponseRecorder {
		done := make(chan *httptest.ResponseRecorder, 1)
		call := f.as(f.alice, method, path, body)
		go func() { done <- doAuthCall(t, f.handler, call) }()
		return done
	}
	var released sync.Once
	release := func() { released.Do(func() { close(gate.release) }) }
	defer release()
	checked := background(http.MethodPost, "/api/skill-repositories/"+id+"/check", ``)
	finish := func(why string) {
		t.Helper()
		release()
		<-checked
		t.Fatal(why)
	}
	select {
	case <-gate.fetching:
	case <-time.After(10 * time.Second):
		finish("the check never read the new release")
	}
	free := f.server.repoMu.TryLock()
	if free {
		f.server.repoMu.Unlock()
	} else {
		finish("the check held repoMu while it read the repository")
	}
	rolled := background(http.MethodPost, "/api/skill-repositories/"+id+"/rollback", `{"seq":1}`)
	select {
	case response := <-rolled:
		expectStatus(t, response, http.StatusOK, "rollback")
	case <-time.After(5 * time.Second):
		release()
		<-checked
		<-rolled
		t.Fatal("the rollback waited for the check's read")
	}
	release()
	expectStatus(t, <-checked, http.StatusOK, "check")
	var listed []store.SkillRepository
	_ = json.Unmarshal(call(http.MethodGet, "/api/skill-repositories", ``, http.StatusOK), &listed)
	index := slices.IndexFunc(listed, func(repository store.SkillRepository) bool { return repository.ID == id })
	if index < 0 {
		t.Fatalf("the repository is gone: %+v", listed)
	}
	current := listed[index]
	if !current.Paused || current.Version != "v1.0.0" {
		t.Fatalf("after the check that read v1.1.0 before the rollback: paused=%v version=%q, want the rollback to stand", current.Paused, current.Version)
	}
	if text, _ := skillContent(t, f.server.store, current.Skills[0].SkillID); !strings.Contains(text, "v1") {
		t.Fatalf("review is at %q after the rollback", text)
	}
}

// A dispatch the device cannot take fails the session under its dispatch
// lock, and tells the session's observers after releasing it: a reaction
// that dispatches the same session again does not wait for itself.
func TestDispatchFailureTellsObserversWithoutDispatchLock(t *testing.T) {
	t.Parallel()
	f := newDigestFixture(t)
	ctx := context.Background()
	agent := defaultAssistantOf(t, f.server, f.aliceID)
	item := addConversationItem(t, f, agent, f.aliceID, "Read the notes", store.PersonalAgentItemOwnerPerson)
	conn := f.server.hub.connectionFor(agent.HomeDeviceID)
	conn.registrationMu.Lock()
	conn.registration.Capabilities = slices.DeleteFunc(conn.registration.Capabilities, func(capability string) bool {
		return capability == store.DaemonCapabilityReadOnlyAssistantItemSessions
	})
	conn.registrationMu.Unlock()
	entry, err := f.server.assistant.CaptureInbox(ctx, agent, "web", store.PersonalAgentInboxCapture{
		MessageID: "lock-scope-item", Text: "Review these notes", ItemID: item.ID,
	})
	if err != nil {
		t.Fatal(err)
	}
	queued, err := f.db.CreateAgentSession(ctx, store.CreateAgentSessionInput{
		CreatedByUserID: f.aliceID, WorkspaceID: agent.WorkspaceID, Provider: "claude",
		Prompt: entry.Text, InputID: entry.InputID, Source: "chat", WorkspaceAccess: store.SessionWorkspaceAccessRead,
	})
	if err != nil {
		t.Fatal(err)
	}
	var observed atomic.Int32
	var lockFree atomic.Bool
	sessionEventsForTest(f.server).Observe(sessions.Observers{Changes: []sessions.ChangeObserver{changeObserverFunc(func(_ context.Context, change sessions.Change, session store.AgentSession) {
		if change != sessions.Completed || session.ID != queued.ID || observed.Add(1) != 1 {
			return
		}
		acquired := make(chan struct{})
		go func() {
			unlock := f.server.hub.dispatchLocks.Lock(queued.ID)
			unlock()
			close(acquired)
		}()
		select {
		case <-acquired:
			lockFree.Store(true)
		case <-time.After(2 * time.Second):
		}
	})}})
	if err := conn.dispatchAgentSession(ctx, queued); err != nil {
		t.Fatalf("dispatch: %v", err)
	}
	if observed.Load() == 0 {
		t.Fatal("the failed dispatch was never observed")
	}
	if !lockFree.Load() {
		t.Fatal("the session's observers ran under its dispatch lock")
	}
	if failed, err := f.db.GetAgentSession(ctx, queued.ID); err != nil || failed.Status != "failed" {
		t.Fatalf("session = %s (%v), want failed", failed.Status, err)
	}
}

// A new-session fire reconciles its workspace's sessions before it writes
// the execution, under workMu. A stale session failed there is told to its
// observers once workMu is released, not under it (CHAT-15): their
// reactions wait on devices and start other work.
func TestWorkFireTellsReconciledSessionsAfterTheWorkLock(t *testing.T) {
	t.Parallel()
	backing := newEmptyTestStore(t)
	ctx := context.Background()
	registerQueueDevice(t, backing, "claude")
	owner, err := backing.CreateAgentSession(ctx, store.CreateAgentSessionInput{WorkspaceID: "ws_queue", AgentID: "agent_queue", Provider: "claude", Prompt: "own", Source: "chat"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err = backing.CompleteAgentSession(ctx, owner.ID, "ready", "native_owner"); err != nil {
		t.Fatal(err)
	}
	// Running on the device, which does not report it: stale at once.
	stale, err := backing.CreateAgentSession(ctx, store.CreateAgentSessionInput{WorkspaceID: "ws_queue", AgentID: "agent_queue", Provider: "claude", Prompt: "orphan", Source: "chat"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err = backing.StartAgentSession(ctx, stale.ID); err != nil {
		t.Fatal(err)
	}
	options := DefaultServerOptions()
	options.AgentSessionStaleAfter = time.Nanosecond
	server := withTestOwner(NewServerWithOptions(backing, options))
	// No device connects: its hello would settle the orphan before the fire.
	live := serveForTest(t, server)
	client := queueClient{t: t, server: server, url: live.URL}
	path := "/api/agent-sessions/" + owner.ID + "/work"
	status, raw := client.call(http.MethodPost, path, `{"title":"inspection","spec":{"schedule":"0 9 * * *","target":"new_session","prompt":"inspect"},"idempotencyKey":"timer"}`, "")
	if status != http.StatusOK {
		t.Fatalf("create %d %s", status, raw)
	}
	var work store.SessionWork
	if err = json.Unmarshal(raw, &work); err != nil {
		t.Fatal(err)
	}
	var told atomic.Int32
	var lockFree atomic.Bool
	sessionEventsForTest(server).Observe(sessions.Observers{Changes: []sessions.ChangeObserver{changeObserverFunc(func(_ context.Context, change sessions.Change, session store.AgentSession) {
		if change != sessions.Completed || session.ID != stale.ID || told.Add(1) != 1 {
			return
		}
		if server.workMu.TryLock() {
			server.workMu.Unlock()
			lockFree.Store(true)
		}
	})}})
	fire := fmt.Sprintf(`{"id":%q,"generation":%d,"scheduledAt":"2026-10-17T01:00:00Z"}`, work.ID, work.Generation)
	status, raw = client.call(http.MethodPost, "/api/daemon/sessions/"+owner.ID+"/work-fire", fire, "")
	if status != http.StatusAccepted {
		t.Fatalf("fire %d %s", status, raw)
	}
	if told.Load() == 0 {
		failed, _ := backing.GetAgentSessionSummary(ctx, stale.ID)
		t.Fatalf("the stale session's failure was never told (it is %s)", failed.Status)
	}
	if !lockFree.Load() {
		t.Fatal("the stale session's failure was told while the fire held workMu")
	}
	var run store.WorkRun
	if err = json.Unmarshal(raw, &run); err != nil || run.ExecutionSessionID == "" || run.ExecutionSessionID == owner.ID {
		t.Fatalf("fire answered %s (%v), want a new execution session", raw, err)
	}
}
