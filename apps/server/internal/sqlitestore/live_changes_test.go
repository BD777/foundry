package sqlitestore

import (
	"context"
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
