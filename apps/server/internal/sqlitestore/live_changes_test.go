package sqlitestore

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// liveObserverForTest records what the store tells, as "user/workspace:data"
// and "work workspace/session".
type liveObserverForTest struct {
	mu   sync.Mutex
	told []string
}

func (o *liveObserverForTest) AccountDataChanged(userID, workspaceID string, data ...store.AccountData) {
	names := make([]string, len(data))
	for i, name := range data {
		names[i] = string(name)
	}
	slices.Sort(names)
	o.mu.Lock()
	defer o.mu.Unlock()
	o.told = append(o.told, userID+"/"+workspaceID+":"+strings.Join(names, ","))
}

func (o *liveObserverForTest) AssistantItemsSeen(userID string, itemIDs ...string) {
	o.mu.Lock()
	defer o.mu.Unlock()
	o.told = append(o.told, "seen "+userID+":"+strings.Join(itemIDs, ","))
}

func (o *liveObserverForTest) SessionWorkChanged(workspaceID, sessionID string) {
	o.mu.Lock()
	defer o.mu.Unlock()
	o.told = append(o.told, "work "+workspaceID+"/"+sessionID)
}

func (o *liveObserverForTest) take() []string {
	o.mu.Lock()
	defer o.mu.Unlock()
	told := o.told
	o.told = nil
	slices.Sort(told)
	return told
}

func observeLiveForTest(t *testing.T) (*Store, *liveObserverForTest) {
	t.Helper()
	db := newTestStore(t)
	observer := &liveObserverForTest{}
	db.ObserveLiveChanges(observer)
	return db, observer
}

func expectToldForTest(t *testing.T, observer *liveObserverForTest, why string, want ...string) {
	t.Helper()
	slices.Sort(want)
	if got := observer.take(); !slices.Equal(got, want) {
		t.Fatalf("%s: told %q, want %q", why, got, want)
	}
}

// Every write of a pending item tells its person once, in its workspace;
// a report that changes nothing, a resolution of nothing and a refused
// write tell nothing; one transaction resolving several items tells once.
func TestPendingItemWritesTellTheirPersonOnce(t *testing.T) {
	t.Parallel()
	db, observer := observeLiveForTest(t)
	ctx := context.Background()
	record := func(key, title string) store.PendingItem {
		t.Helper()
		item, _, err := db.RecordPendingItem(ctx, store.PendingItem{UserID: "user_a", WorkspaceID: "ws_a", SessionID: "sess_a",
			Source: store.PendingSourceQuestion, Key: key, Title: title, Excerpt: title})
		if err != nil {
			t.Fatal(err)
		}
		return item
	}
	first := record("question:a", "Which branch?")
	expectToldForTest(t, observer, "a new item", "user_a/ws_a:pendingItems")
	record("question:a", "Which branch?")
	expectToldForTest(t, observer, "the same report again")
	record("question:a", "Which release branch?")
	expectToldForTest(t, observer, "a changed report", "user_a/ws_a:pendingItems")
	record("question:b", "Ship it?")
	observer.take()

	if _, err := db.SetPendingItemState(ctx, "user_a", first.ID, store.PendingDone); err != nil {
		t.Fatal(err)
	}
	expectToldForTest(t, observer, "a person's resolution", "user_a/ws_a:pendingItems")
	if _, err := db.SetPendingItemState(ctx, "user_a", first.ID, store.PendingDone); err != nil {
		t.Fatal(err)
	}
	expectToldForTest(t, observer, "the same resolution again")
	if _, err := db.SetPendingItemState(ctx, "user_b", first.ID, store.PendingOpen); err == nil {
		t.Fatal("another person reopened the item")
	}
	expectToldForTest(t, observer, "a refused write")

	record("question:c", "Merge?")
	observer.take()
	resolved, err := db.ResolvePendingItems(ctx, store.PendingResolution{SessionID: "sess_a", State: store.PendingDone})
	if err != nil || resolved != 2 {
		t.Fatalf("resolved %d, %v", resolved, err)
	}
	expectToldForTest(t, observer, "one transaction resolving two items", "user_a/ws_a:pendingItems")
	if _, err := db.ResolvePendingItems(ctx, store.PendingResolution{SessionID: "sess_a", State: store.PendingDone}); err != nil {
		t.Fatal(err)
	}
	expectToldForTest(t, observer, "resolving nothing")
}

// Writing a chat's read state tells its reader, in the chat's workspace,
// unless the write leaves the state as it was.
func TestChatReadStateWritesTellTheirReader(t *testing.T) {
	t.Parallel()
	db, observer := observeLiveForTest(t)
	ctx := context.Background()
	registerAgentSessionTestDaemon(t, db, "ws_read", "agent_read")
	chat, err := db.CreateAgentSession(ctx, store.CreateAgentSessionInput{WorkspaceID: "ws_read", AgentID: "agent_read", Provider: "codex",
		Prompt: "read state fixture", Source: store.SessionSourceChat, CreatedByUserID: "user_a"})
	if err != nil {
		t.Fatal(err)
	}
	observer.take()
	if _, err := db.SetWorkspaceChatReadState(ctx, "user_a", chat.ID, "", true, false); err != nil {
		t.Fatal(err)
	}
	expectToldForTest(t, observer, "marked unread", "user_a/ws_read:chatReadState")
	if _, err := db.SetWorkspaceChatReadState(ctx, "user_a", chat.ID, "", true, false); err != nil {
		t.Fatal(err)
	}
	expectToldForTest(t, observer, "marked unread again")
	if _, err := db.SetWorkspaceChatReadState(ctx, "user_b", chat.ID, "", true, false); err == nil {
		t.Fatal("another person marked the chat")
	}
	expectToldForTest(t, observer, "a refused write")
}

// The home conversation's answer and the person's look at it tell the
// assistant's owner; looking again at what was seen tells nothing.
func TestAssistantHomeUnreadWritesTellTheOwner(t *testing.T) {
	t.Parallel()
	db, observer := observeLiveForTest(t)
	ctx := context.Background()
	if _, err := db.conn().ExecContext(ctx, `INSERT INTO assistants (id, owner_user_id, is_default, home_workspace_id, home_device_id, state, settings_json, created_at, updated_at)
		VALUES ('asst_home', 'user_a', 1, 'ws_home', 'dev_home', 'active', '{}', '', '')`); err != nil {
		t.Fatal(err)
	}
	at := time.Now().UTC()
	if err := db.MarkAssistantHomeAnswer(ctx, "asst_home", at.Format(time.RFC3339Nano)); err != nil {
		t.Fatal(err)
	}
	expectToldForTest(t, observer, "an answer", "user_a/:assistantUnread")
	if err := db.MarkAssistantHomeAnswer(ctx, "asst_home", at.Add(-time.Minute).Format(time.RFC3339Nano)); err != nil {
		t.Fatal(err)
	}
	expectToldForTest(t, observer, "an older answer")
	if err := db.MarkAssistantHomeSeen(ctx, "asst_home"); err != nil {
		t.Fatal(err)
	}
	expectToldForTest(t, observer, "seen", "user_a/:assistantUnread")
	if err := db.MarkAssistantHomeSeen(ctx, "asst_home"); err != nil {
		t.Fatal(err)
	}
	expectToldForTest(t, observer, "seen again")
}

// Inbox writes tell the person who sent the message: its capture (once,
// however often it is captured), each saved step, a retry's two rows once,
// a dismissal, and a release of the busy wait only when one waited.
func TestAssistantInboxWritesTellTheSender(t *testing.T) {
	t.Parallel()
	db, observer := observeLiveForTest(t)
	ctx := context.Background()
	entry := inboxFixture("user_a", "web", "message-live")
	entry.ItemID = "item_live"
	saved, err := db.CapturePersonalAgentInbox(ctx, entry)
	if err != nil {
		t.Fatal(err)
	}
	expectToldForTest(t, observer, "captured", "user_a/:assistantInbox")
	if _, err := db.CapturePersonalAgentInbox(ctx, entry); err != nil {
		t.Fatal(err)
	}
	expectToldForTest(t, observer, "captured again")

	saved.Status, saved.WaitingReason, saved.LeaseUntil = "waiting", "assistant_busy", time.Now().Add(time.Minute).UTC().Format(time.RFC3339Nano)
	if saved, err = db.SavePersonalAgentInbox(ctx, saved); err != nil {
		t.Fatal(err)
	}
	expectToldForTest(t, observer, "waiting", "user_a/:assistantInbox")
	if err := db.ReleasePersonalAgentInboxBusy(ctx, "asst_user_a", "item_live"); err != nil {
		t.Fatal(err)
	}
	expectToldForTest(t, observer, "released", "user_a/:assistantInbox")
	if err := db.ReleasePersonalAgentInboxBusy(ctx, "asst_user_a", "item_live"); err != nil {
		t.Fatal(err)
	}
	expectToldForTest(t, observer, "nothing left to release")

	if saved, err = db.GetPersonalAgentInbox(ctx, "asst_user_a", saved.ID); err != nil {
		t.Fatal(err)
	}
	retry := inboxFixture("user_a", "web", "message-live-retry")
	if _, err := db.RetryPersonalAgentInbox(ctx, "asst_user_a", saved.ID, saved.Revision, retry); err != nil {
		t.Fatal(err)
	}
	expectToldForTest(t, observer, "a retry", "user_a/:assistantInbox")
	again, err := db.GetPersonalAgentInbox(ctx, "asst_user_a", retry.ID)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.DismissPersonalAgentInbox(ctx, "asst_user_a", again.ID, again.Revision, "user_a"); err != nil {
		t.Fatal(err)
	}
	expectToldForTest(t, observer, "dismissed", "user_a/:assistantInbox")
}

// Operation writes tell the assistant's owner: a saved step, and stopping
// the assistant cancels its undispatched ones with one announcement.
func TestAssistantOperationWritesTellTheOwner(t *testing.T) {
	t.Parallel()
	db, observer := observeLiveForTest(t)
	ctx := context.Background()
	insert := func(id string) store.PersonalAgentOperation {
		t.Helper()
		op := store.PersonalAgentOperation{ID: id, UserID: "user_a", AssistantID: "asst_ops", ItemID: "item_" + id, IntentRevision: 1, StepKey: "step",
			InputID: "input_" + id, Status: "pending", Revision: 1, CreatedAt: paNow(), UpdatedAt: paNow(), RequestHash: "hash", Prompt: "p", WorkspaceID: "ws_a", SourceSessionID: "sess_a"}
		raw, err := json.Marshal(op)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := db.conn().ExecContext(ctx, `INSERT INTO pa_operations(id,user_id,assistant_id,item_id,intent_revision,step_key,input_id,status,revision,created_at,updated_at,request_hash,payload_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
			op.ID, op.UserID, op.AssistantID, op.ItemID, op.IntentRevision, op.StepKey, op.InputID, op.Status, op.Revision, op.CreatedAt, op.UpdatedAt, op.RequestHash, string(raw)); err != nil {
			t.Fatal(err)
		}
		return op
	}
	op := insert("op_a")
	insert("op_b")
	insert("op_c")
	op.Status, op.Reason = "cancelled", "test"
	if _, err := db.SavePersonalAgentOperation(ctx, op); err != nil {
		t.Fatal(err)
	}
	expectToldForTest(t, observer, "a saved step", "user_a/:assistantOperations")
	if err := db.CancelUndispatchedPersonalAgentOperations(ctx, "asst_ops"); err != nil {
		t.Fatal(err)
	}
	expectToldForTest(t, observer, "two cancelled", "user_a/:assistantOperations")
	if err := db.CancelUndispatchedPersonalAgentOperations(ctx, "asst_ops"); err != nil {
		t.Fatal(err)
	}
	expectToldForTest(t, observer, "nothing left to cancel")
}

// Every item change tells the item's person.
func TestAssistantItemWritesTellThePerson(t *testing.T) {
	t.Parallel()
	db, observer := observeLiveForTest(t)
	ctx := context.Background()
	item, err := db.AddPersonalAgentItem(ctx, store.PersonalAgentActorAssistant, store.PersonalAgentListItem{UserID: "user_a", AssistantID: "asst_items", Text: "Ship the release", HomeWorkspaceID: "ws_a"})
	if err != nil {
		t.Fatal(err)
	}
	expectToldForTest(t, observer, "added", "user_a/:assistantItems")
	item.Text = "Ship the release today"
	if _, err := db.SavePersonalAgentItem(ctx, store.PersonalAgentActorAssistant, item); err != nil {
		t.Fatal(err)
	}
	expectToldForTest(t, observer, "edited", "user_a/:assistantItems")
}

// A write of session work tells every session whose list shows it, before
// and after (its thread, its session and the sessions linked to it), each in
// its own workspace; a report that changes nothing tells nothing; a work
// control tells its thread once.
func TestSessionWorkWritesTellTheSessionsListingIt(t *testing.T) {
	t.Parallel()
	db, observer := observeLiveForTest(t)
	ctx := context.Background()
	session := func(workspaceID string) store.AgentSession {
		t.Helper()
		registerAgentSessionTestDaemon(t, db, workspaceID, "agent_"+workspaceID)
		created, err := db.CreateAgentSession(ctx, store.CreateAgentSessionInput{WorkspaceID: workspaceID, AgentID: "agent_" + workspaceID, Provider: "codex", Prompt: "work fixture"})
		if err != nil {
			t.Fatal(err)
		}
		return created
	}
	owner, linked := session("ws_a"), session("ws_b")
	observer.take()
	work, err := db.SaveSessionWork(ctx, store.SessionWork{ID: "work_live", SessionID: owner.ID, ThreadID: owner.ID, WorkspaceID: "ws_a", DeviceID: "dev_a",
		Kind: "service", Source: "process", SourceID: "srv", Management: "managed", DesiredState: "enabled", AllowedActions: []string{"stop"},
		Observation: store.WorkObservation{Status: "running", At: time.Now().UTC().Format(time.RFC3339Nano)}})
	if err != nil {
		t.Fatal(err)
	}
	expectToldForTest(t, observer, "new work", "work ws_a/"+owner.ID)
	if err := db.ObserveSessionWork(ctx, work.ID, work.Observation); err != nil {
		t.Fatal(err)
	}
	expectToldForTest(t, observer, "the same observation")
	observed := work.Observation
	observed.Status, observed.At = "failed", time.Now().UTC().Format(time.RFC3339Nano)
	if err := db.ObserveSessionWork(ctx, work.ID, observed); err != nil {
		t.Fatal(err)
	}
	expectToldForTest(t, observer, "a new observation", "work ws_a/"+owner.ID)

	work.RelatedSessionIDs = []string{linked.ID}
	if err := db.writeWork(ctx, work); err != nil {
		t.Fatal(err)
	}
	expectToldForTest(t, observer, "linked", "work ws_a/"+owner.ID, "work ws_b/"+linked.ID)
	work.RelatedSessionIDs = nil
	if err := db.writeWork(ctx, work); err != nil {
		t.Fatal(err)
	}
	expectToldForTest(t, observer, "unlinked: the linked session no longer lists it", "work ws_a/"+owner.ID, "work ws_b/"+linked.ID)

	if _, err := db.ControlSessionWork(ctx, owner.ID, owner.ID, store.WorkControlInput{Action: "stop_all", IdempotencyKey: "stop"}); err != nil {
		t.Fatal(err)
	}
	expectToldForTest(t, observer, "stop all", "work ws_a/"+owner.ID)
	if _, err := db.ControlSessionWork(ctx, owner.ID, owner.ID, store.WorkControlInput{Action: "stop_all", IdempotencyKey: "stop"}); err != nil {
		t.Fatal(err)
	}
	expectToldForTest(t, observer, "the same control again")
}

// A transaction that rolls back tells nothing.
func TestRolledBackWritesTellNothing(t *testing.T) {
	t.Parallel()
	db, observer := observeLiveForTest(t)
	ctx := context.Background()
	err := db.withTx(ctx, func(tx *Store) error {
		tx.accountDataChanged("user_a", "", store.AccountDataPendingItems)
		return fmt.Errorf("refused")
	})
	if err == nil {
		t.Fatal("the transaction committed")
	}
	expectToldForTest(t, observer, "rolled back")
}

// A device's coverage report tells the sessions listing a schedule or an
// agent on it when what their lists show of it changed: its first report, a
// changed field, a heartbeat after a stale one. A heartbeat alone, or a
// session listing only processes, is not told.
func TestWorkCoverageTellsTheSessionsShowingIt(t *testing.T) {
	t.Parallel()
	db, observer := observeLiveForTest(t)
	ctx := context.Background()
	registerAgentSessionTestDaemon(t, db, "ws_cov", "agent_ws_cov")
	session := func() store.AgentSession {
		t.Helper()
		created, err := db.CreateAgentSession(ctx, store.CreateAgentSessionInput{WorkspaceID: "ws_cov", AgentID: "agent_ws_cov", Provider: "codex", Prompt: "coverage fixture"})
		if err != nil {
			t.Fatal(err)
		}
		return created
	}
	shown, processOnly := session(), session()
	device := shown.DeviceID
	if device == "" {
		t.Fatal("the session has no device")
	}
	save := func(owner store.AgentSession, kind, sourceID string) {
		t.Helper()
		if _, err := db.SaveSessionWork(ctx, store.SessionWork{ID: "work_" + sourceID, SessionID: owner.ID, ThreadID: owner.ID, WorkspaceID: "ws_cov", DeviceID: device,
			Kind: kind, Source: "foundry", SourceID: sourceID, Management: "observed", DesiredState: "enabled", AllowedActions: []string{},
			Observation: store.WorkObservation{Status: "running", At: time.Now().UTC().Format(time.RFC3339Nano)}}); err != nil {
			t.Fatal(err)
		}
	}
	save(shown, "agent", "child")
	save(processOnly, "process", "cmd")
	observer.take()
	if listed, err := db.SessionsShowingDeviceWork(ctx, device); err != nil || len(listed) != 1 || listed[0].ID != shown.ID || listed[0].WorkspaceID != "ws_cov" {
		t.Fatalf("sessions showing the device's work = %+v, %v", listed, err)
	}

	report := func(at time.Time, hostSchedules string) {
		t.Helper()
		if err := db.SaveWorkCoverage(ctx, device, map[string]string{"observedAt": at.UTC().Format(time.RFC3339Nano), "hostSchedules": hostSchedules, "processes": "managed_native_and_attributed"}); err != nil {
			t.Fatal(err)
		}
	}
	now := time.Now()
	report(now.Add(-2*time.Second), "observed")
	expectToldForTest(t, observer, "first report", "work ws_cov/"+shown.ID)
	report(now.Add(-time.Second), "observed")
	expectToldForTest(t, observer, "a heartbeat")
	report(now, "unverified")
	expectToldForTest(t, observer, "a changed field", "work ws_cov/"+shown.ID)
	if _, err := db.conn().ExecContext(ctx, `UPDATE session_work_coverage SET payload_json = json_set(payload_json, '$.observedAt', ?) WHERE device_id = ?`,
		now.Add(-2*store.WorkSchedulerHeartbeat).UTC().Format(time.RFC3339Nano), device); err != nil {
		t.Fatal(err)
	}
	report(now, "unverified")
	expectToldForTest(t, observer, "a heartbeat after a stale one", "work ws_cov/"+shown.ID)
}

// Replacing a native task's row stored under the wrong source tells the
// sessions that listed the replaced row.
func TestMisattributedNativeWorkRemovalTellsItsSessions(t *testing.T) {
	t.Parallel()
	db, observer := observeLiveForTest(t)
	ctx := context.Background()
	registerAgentSessionTestDaemon(t, db, "ws_native", "agent_ws_native")
	registerAgentSessionTestDaemon(t, db, "ws_linked", "agent_ws_linked")
	owner, err := db.CreateAgentSession(ctx, store.CreateAgentSessionInput{WorkspaceID: "ws_native", AgentID: "agent_ws_native", Provider: "codex", Prompt: "native fixture"})
	if err != nil {
		t.Fatal(err)
	}
	linked, err := db.CreateAgentSession(ctx, store.CreateAgentSessionInput{WorkspaceID: "ws_linked", AgentID: "agent_ws_linked", Provider: "codex", Prompt: "linked fixture"})
	if err != nil {
		t.Fatal(err)
	}
	sum := sha256.Sum256([]byte(owner.ID + "\x00claude\x00task_1"))
	native := &store.NativeWorkInfo{Runtime: "codex", Version: "unknown", SessionID: "native_1", TaskID: "task_1", Controls: map[string]string{}}
	at := time.Now().UTC().Format(time.RFC3339Nano)
	legacy := store.SessionWork{ID: "work_" + hex.EncodeToString(sum[:16]), SessionID: owner.ID, ThreadID: owner.ID, WorkspaceID: "ws_native", DeviceID: owner.DeviceID,
		Kind: "process", Source: "claude", SourceID: "task_1", Native: native, Management: "observed", DesiredState: "enabled", AllowedActions: []string{},
		RelatedSessionIDs: []string{linked.ID}, Observation: store.WorkObservation{Status: "running", At: at}}
	if err := db.writeWork(ctx, legacy); err != nil {
		t.Fatal(err)
	}
	observer.take()
	replacement := legacy
	replacement.ID, replacement.Source, replacement.RelatedSessionIDs = "work_native_codex", "codex", nil
	if _, err := db.SaveSessionWork(ctx, replacement); err != nil {
		t.Fatal(err)
	}
	expectToldForTest(t, observer, "the replaced row's sessions", "work ws_native/"+owner.ID, "work ws_linked/"+linked.ID)
}

// A reminder going out tells the item's person once.
func TestReminderClaimTellsThePerson(t *testing.T) {
	t.Parallel()
	db, observer := observeLiveForTest(t)
	ctx := context.Background()
	past := time.Now().Add(-time.Minute).UTC().Format(time.RFC3339)
	item, err := db.AddPersonalAgentItem(ctx, store.PersonalAgentActorAssistant, store.PersonalAgentListItem{UserID: "user_a", AssistantID: "asst_a", Text: "Call back", At: past, Remind: true})
	if err != nil {
		t.Fatal(err)
	}
	observer.take()
	if claimed, err := db.ClaimPersonalAgentReminder(ctx, "asst_a", item.ID, past); err != nil || !claimed {
		t.Fatalf("claim = %v, %v", claimed, err)
	}
	expectToldForTest(t, observer, "reminded", "user_a/:assistantItems")
	if claimed, err := db.ClaimPersonalAgentReminder(ctx, "asst_a", item.ID, past); err != nil || claimed {
		t.Fatalf("second claim = %v, %v", claimed, err)
	}
	expectToldForTest(t, observer, "reminded again")
}

// Each change of a request's notice tells the request's person in its
// workspace; a change refused by the notice's state tells nothing.
func TestPersonNoticeStateTellsTheRequestsPerson(t *testing.T) {
	t.Parallel()
	db, observer := observeLiveForTest(t)
	ctx := context.Background()
	pending, _, err := db.RecordPendingItem(ctx, store.PendingItem{UserID: "user_1", WorkspaceID: "ws_n", SessionID: "sess_n",
		Source: store.PendingSourceQuestion, Key: "question:notice", Title: "Which way?", Excerpt: "Which way?"})
	if err != nil {
		t.Fatal(err)
	}
	observer.take()
	told := "user_1/ws_n:pendingItems"
	if _, created, err := db.CreatePersonNotice(ctx, queuedNotice("notice_live", pending.ID)); err != nil || !created {
		t.Fatalf("create = %v, %v", created, err)
	}
	expectToldForTest(t, observer, "created", told)
	if _, created, err := db.CreatePersonNotice(ctx, queuedNotice("notice_other", pending.ID)); err != nil || created {
		t.Fatalf("second create = %v, %v", created, err)
	}
	expectToldForTest(t, observer, "one active already")
	if _, claimed, err := db.ClaimPersonNotice(ctx, "notice_live", noticeTestTime); err != nil || !claimed {
		t.Fatalf("claim = %v, %v", claimed, err)
	}
	expectToldForTest(t, observer, "claimed", told)
	if _, claimed, err := db.ClaimPersonNotice(ctx, "notice_live", noticeTestTime); err != nil || claimed {
		t.Fatalf("second claim = %v, %v", claimed, err)
	}
	expectToldForTest(t, observer, "claimed again")
	if settled, err := db.SettlePersonNotice(ctx, "notice_live", store.PersonNoticeSettlement{State: store.NoticeSent, ProviderMessageID: "msg", At: noticeTestTime}); err != nil || !settled {
		t.Fatalf("settle = %v, %v", settled, err)
	}
	expectToldForTest(t, observer, "sent", told)
	if failed, err := db.FailPersonNotice(ctx, "notice_live", "late", noticeTestTime); err != nil || failed {
		t.Fatalf("fail a sent notice = %v, %v", failed, err)
	}
	expectToldForTest(t, observer, "a refused failure")
	if answered, err := db.AnswerPersonNotice(ctx, "notice_live", "user_1", "Left", noticeTestTime); err != nil || !answered {
		t.Fatalf("answer = %v, %v", answered, err)
	}
	expectToldForTest(t, observer, "answered", told)
	if reopened, err := db.ReopenPersonNotice(ctx, "notice_live", noticeTestTime); err != nil || !reopened {
		t.Fatalf("reopen = %v, %v", reopened, err)
	}
	expectToldForTest(t, observer, "reopened", told)
	if n, err := db.SupersedePersonNotices(ctx, pending.ID, noticeTestTime); err != nil || n != 1 {
		t.Fatalf("supersede = %d, %v", n, err)
	}
	expectToldForTest(t, observer, "superseded", told)
	if n, err := db.SupersedePersonNotices(ctx, pending.ID, noticeTestTime); err != nil || n != 0 {
		t.Fatalf("supersede again = %d, %v", n, err)
	}
	expectToldForTest(t, observer, "nothing left to supersede")
}

// An assistant's removal, rename and move tell its owner what they change;
// a rename to the same name and a move to the same home tell nothing.
func TestAssistantChangesTellTheOwner(t *testing.T) {
	t.Parallel()
	db, observer := observeLiveForTest(t)
	ctx := context.Background()
	registerAgentSessionTestDaemon(t, db, "ws_home_a", "agent_ws_home_a")
	registerAgentSessionTestDaemon(t, db, "ws_home_b", "agent_ws_home_b")
	if _, err := db.conn().ExecContext(ctx, `INSERT INTO assistants (id, owner_user_id, name, is_default, home_workspace_id, home_device_id, state, settings_json, created_at, updated_at)
		VALUES ('asst_extra', 'user_a', 'Helper', 0, 'ws_home_a', 'dev_ws_home_a', 'active', '{}', '', '')`); err != nil {
		t.Fatal(err)
	}
	if _, err := db.RenameAssistant(ctx, "asst_extra", "Helper"); err != nil {
		t.Fatal(err)
	}
	expectToldForTest(t, observer, "the same name")
	if _, err := db.RenameAssistant(ctx, "asst_extra", "Scout"); err != nil {
		t.Fatal(err)
	}
	expectToldForTest(t, observer, "renamed", "user_a/:pendingItems")
	if _, err := db.MovePersonalAgentHome(ctx, "asst_extra", "ws_home_a", "dev_ws_home_a"); err != nil {
		t.Fatal(err)
	}
	expectToldForTest(t, observer, "the same home")
	if _, err := db.MovePersonalAgentHome(ctx, "asst_extra", "ws_home_b", "dev_ws_home_b"); err != nil {
		t.Fatal(err)
	}
	expectToldForTest(t, observer, "moved", "user_a/:assistantItems,chatReadState")
	if err := db.DeleteAssistant(ctx, "asst_extra"); err != nil {
		t.Fatal(err)
	}
	expectToldForTest(t, observer, "removed", "user_a/:assistantInbox,assistantItems,assistantOperations,assistantUnread,pendingItems")
}

// A helper's change tells its item's person, also when it leaves the item;
// a task that helps no item, or an update that changes nothing, tells
// nothing.
func TestHelperTaskChangesTellTheItemsPerson(t *testing.T) {
	t.Parallel()
	db, observer := observeLiveForTest(t)
	ctx := context.Background()
	item, err := db.AddPersonalAgentItem(ctx, store.PersonalAgentActorAssistant, store.PersonalAgentListItem{UserID: "user_a", AssistantID: "asst_a", Text: "Ship it"})
	if err != nil {
		t.Fatal(err)
	}
	now := paNow()
	if _, err := db.conn().ExecContext(ctx, `INSERT INTO pa_tasks (id, user_id, assistant_id, conversation_session_id, session_id, workspace_id, title, status, read_only, created_at, updated_at, last_event_at, ended_at, stuck_since, item_id)
		VALUES ('task_live', 'user_a', 'asst_a', 'sess_conv', 'sess_helper', 'ws_a', 'Build', 'running', 0, ?, ?, '', '', '', ?)`, now, now, item.ID); err != nil {
		t.Fatal(err)
	}
	observer.take()
	task := store.PersonalAgentTask{ID: "task_live", AssistantID: "asst_a", ConversationSessionID: "sess_conv", SessionID: "sess_helper", Title: "Build", Status: "running", ItemID: item.ID}
	update := func(why string, want ...string) {
		t.Helper()
		if err := db.UpdatePersonalAgentTask(ctx, store.PersonalAgentActorFoundry, task); err != nil {
			t.Fatal(err)
		}
		expectToldForTest(t, observer, why, want...)
	}
	update("unchanged")
	task.Title = "Build and test"
	update("retitled", "user_a/:assistantItems")
	task.ItemID = ""
	update("left the item", "user_a/:assistantItems")
	task.Title = "Build alone"
	update("helps no item")
}
