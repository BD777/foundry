package httpapi

import (
	"context"
	"encoding/json"
	"net/http"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/personalagent/item"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// The person's reply to an item's attention entry (DEV-422, item_attention)
// takes the item_wait answer path (deliverItemAnswer): their words reach the
// session following the item, or start the item's own conversation when its
// holder failed, and the entry closes as answered.

// openAttentionEntry records an item_attention entry as the item watch
// opened them before PA-37; such entries stay answerable.
func openAttentionEntry(t *testing.T, db interface {
	RecordPendingItem(context.Context, store.PendingItem) (store.PendingItem, bool, error)
}, userID string, listItem store.PersonalAgentListItem, reason, sessionID string) store.PendingItem {
	t.Helper()
	since := time.Now().UTC().Add(-time.Hour).Format(time.RFC3339Nano)
	key := store.ItemAttentionPendingKey(listItem.ID, reason, since)
	entry, _, err := db.RecordPendingItem(context.Background(), store.PendingItem{
		UserID: userID, AssistantID: listItem.AssistantID, WorkspaceID: "ws_alice", SessionID: sessionID,
		Source: store.PendingSourceItemAttention, Key: key, EventID: key, Rule: reason,
		Title: listItem.Text, Excerpt: "The conversation following this item failed its last turn. Its follower was told and it is still not back on track.",
		Context: listItem.Text, WaitItemID: listItem.ID, Handler: store.PendingHandlerPerson,
	})
	if err != nil {
		t.Fatal(err)
	}
	return entry
}

func attentionAnswerPath(entry store.PendingItem) string {
	return "/api/pending-items/" + entry.ID + "/answer"
}

// A live holder takes the person's reply as their words; the item's timeline
// records them, the entry closes as answered and takes no second reply. A
// reply with a selection is refused; a second episode is dismissed as before.
func TestItemAttentionReplyReachesTheFollowerAndResolves(t *testing.T) {
	t.Parallel()
	f := newAssistantFixture(t)
	ctx := context.Background()
	agent := defaultAssistantOf(t, f.server, f.aliceID)
	listItem := addItem(t, f, agent, "Refresh the report", store.PersonalAgentItemOwnerAssistant)
	holder := endedSession(t, f, "refresh the report")
	if _, _, err := f.server.store.ClaimPersonalAgentItem(ctx, store.PersonalAgentActorSession, agent.ID, listItem.ID, holder.ID); err != nil {
		t.Fatal(err)
	}
	entry := openAttentionEntry(t, f.server.store, f.aliceID, listItem, item.ReasonClaimedWorkingIdle, holder.ID)
	person := needsYouFixture{digestFixture: digestFixture{server: f.server, aliceID: f.aliceID}}

	if status, raw := person.personPost(t, attentionAnswerPath(entry), map[string]any{"text": "A", "selection": map[string]any{"indexes": []int{0}}}, "attention-selection"); status != 400 {
		t.Fatalf("selection = %d %s, want 400", status, raw)
	}
	const words = "Hold the rerun until I confirm the numbers."
	status, raw := person.personPost(t, attentionAnswerPath(entry), map[string]any{"text": words}, "attention-reply")
	var answered store.PendingItem
	if status != 200 || json.Unmarshal(raw, &answered) != nil || answered.State != store.PendingDone ||
		answered.Outcome != store.PendingOutcomePersonAnswered || answered.Answer != words {
		t.Fatalf("answer = %d %s, want the entry answered", status, raw)
	}
	var delivered *store.SessionInboxItem
	inbox, err := f.server.store.SessionInboxItems(ctx, holder.ID, time.Now().Add(-time.Hour), 50)
	if err != nil {
		t.Fatal(err)
	}
	for index := range inbox {
		if strings.Contains(inbox[index].Prompt, "replied in Needs you about item "+listItem.ID) {
			delivered = &inbox[index]
		}
	}
	if delivered == nil || !strings.HasSuffix(delivered.Prompt, "Their answer:\n"+words) || !strings.Contains(delivered.Prompt, "("+item.ReasonClaimedWorkingIdle+")") ||
		delivered.InputSource == nil || delivered.InputSource.NoticeKind != store.NoticeKindQuestionAnswer ||
		delivered.InputSource.PersonWords != words || delivered.InputSource.PendingItemID != entry.ID || delivered.InputSource.Question != entry.Excerpt {
		t.Fatalf("the holder's inbox = %+v, want the person's reply", inbox)
	}
	if said := eventsOfKind(t, f, agent.ID, listItem.ID, store.PersonalAgentItemEventNeedsYouAnswered); len(said) != 1 ||
		said[0].Actor != store.PersonalAgentActorPerson || said[0].Detail == nil || said[0].Detail.Quote != words || said[0].Detail.NeedsYouID != entry.ID {
		t.Fatalf("needs_you_answered events = %+v", said)
	}
	if status, raw := person.personPost(t, attentionAnswerPath(entry), map[string]any{"text": "again"}, "attention-again"); status != 409 {
		t.Fatalf("second reply = %d %s, want 409", status, raw)
	}

	second := openAttentionEntry(t, f.server.store, f.aliceID, listItem, item.ReasonHelperFailed, holder.ID)
	if status, raw := person.personPost(t, "/api/pending-items/"+second.ID+"/state", map[string]any{"state": store.PendingDismissed}, ""); status != 200 {
		t.Fatalf("dismiss = %d %s", status, raw)
	}
	if dismissed, err := f.server.store.GetPendingItem(ctx, f.aliceID, second.ID); err != nil || dismissed.State != store.PendingDismissed {
		t.Fatalf("dismissed entry = %+v (%v)", dismissed, err)
	}
	if after, _ := f.server.store.SessionInboxItems(ctx, holder.ID, time.Now().Add(-time.Hour), 50); len(after) != len(inbox) {
		t.Fatalf("dismissing told the holder: %+v", after)
	}
}

// pai_7cecd814: the holder's last turn failed. The person's reply does not go
// to it: it starts the item's own conversation on the current coordinator,
// with their words as its input, and the entry closes.
func TestItemAttentionReplyStartsANewConversationForAFailedHolder(t *testing.T) {
	t.Parallel()
	f := newDigestFixture(t)
	ctx := context.Background()
	agent := defaultAssistantOf(t, f.server, f.aliceID)
	listItem := addConversationItem(t, f, agent, f.aliceID, "Grade the essays", store.PersonalAgentItemOwnerAssistant)
	conversation := s2ItemRun(t, f, agent, "m-item-1", "Grade the essays with the new model", listItem.ID)
	if _, err := f.db.FailAgentSession(ctx, conversation.ID, "provider returned 400"); err != nil {
		t.Fatal(err)
	}
	entry := openAttentionEntry(t, f.db, f.aliceID, listItem, item.ReasonHolderFailed, conversation.ID)
	person := needsYouFixture{digestFixture: f}
	const words = "Use the older model for this one."
	if status, raw := person.personPost(t, attentionAnswerPath(entry), map[string]any{"text": words}, "attention-failed-holder"); status != 200 {
		t.Fatalf("answer = %d %s", status, raw)
	}
	run := f.daemon.nextChatRun()
	if run.Session.ID == conversation.ID {
		t.Fatalf("the reply went to the failed conversation %s", conversation.ID)
	}
	if source := run.Session.Input.InputSource; source == nil || source.NoticeKind != store.NoticeKindQuestionAnswer || source.PersonWords != words ||
		!strings.Contains(run.Session.Input.Prompt, "Their answer:\n"+words) || run.Session.WorkspaceAccess != store.SessionWorkspaceAccessRead {
		t.Fatalf("new item conversation = %+v, want the person's reply as its input", run.Session)
	}
	if answered, err := f.db.GetPendingItem(ctx, f.aliceID, entry.ID); err != nil || answered.State != store.PendingDone || answered.Outcome != store.PendingOutcomePersonAnswered {
		t.Fatalf("entry = %+v (%v), want answered", answered, err)
	}
	if waiting, err := f.db.WaitingPersonalAgentItemSignals(ctx, agent.ID, listItem.ID); err != nil || len(waiting) != 0 {
		t.Fatalf("signals still waiting = %+v (%v)", waiting, err)
	}
}

// The CI e2e of PR 405: no session follows the item and the assistant's
// computer is connected with a Worker that cannot run read-only sessions (no
// bubblewrap). The reply cannot start the item's conversation, so it is
// refused and the entry stays open, instead of closing as answered while the
// words wait unseen on the item. Once the Worker can, the reply goes through.
func TestItemAttentionReplyRefusedWhileTheComputerCannotStartTheConversation(t *testing.T) {
	t.Parallel()
	f := newDigestFixture(t)
	ctx := context.Background()
	agent := defaultAssistantOf(t, f.server, f.aliceID)
	listItem := addConversationItem(t, f, agent, f.aliceID, "Rotate the staging certificates", store.PersonalAgentItemOwnerAssistant)
	entry := openAttentionEntry(t, f.db, f.aliceID, listItem, item.ReasonDispatchCancelled, "")
	conn := f.server.hub.connectionFor(agent.HomeDeviceID)
	conn.registrationMu.Lock()
	capabilities := conn.registration.Capabilities
	conn.registration.Capabilities = slices.DeleteFunc(slices.Clone(capabilities), func(capability string) bool {
		return capability == store.DaemonCapabilityReadOnlyAssistantItemSessions
	})
	conn.registrationMu.Unlock()
	person := needsYouFixture{digestFixture: f}
	const words = "Rotate them after the release instead."

	status, raw := person.personPost(t, attentionAnswerPath(entry), map[string]any{"text": words}, "attention-no-sandbox")
	if status != http.StatusConflict || !strings.Contains(string(raw), "bubblewrap") {
		t.Fatalf("answer = %d %s, want 409 naming the sandbox", status, raw)
	}
	if open, err := f.db.GetPendingItem(ctx, f.aliceID, entry.ID); err != nil || open.State != store.PendingOpen {
		t.Fatalf("entry = %+v (%v), want it still open", open, err)
	}
	if waiting, err := f.db.WaitingPersonalAgentItemSignals(ctx, agent.ID, listItem.ID); err != nil || len(waiting) != 0 {
		t.Fatalf("signals waiting = %+v (%v), want the reply not kept", waiting, err)
	}
	events, err := f.db.ListPersonalAgentItemEvents(ctx, agent.ID, listItem.ID)
	if err != nil {
		t.Fatal(err)
	}
	for _, event := range events {
		if event.Kind == store.PersonalAgentItemEventNeedsYouAnswered {
			t.Fatalf("item events = %+v, want no answer recorded", events)
		}
	}

	conn.registrationMu.Lock()
	conn.registration.Capabilities = capabilities
	conn.registrationMu.Unlock()
	if status, raw := person.personPost(t, attentionAnswerPath(entry), map[string]any{"text": words}, "attention-sandbox-back"); status != http.StatusOK {
		t.Fatalf("answer = %d %s", status, raw)
	}
	run := f.daemon.nextChatRun()
	if source := run.Session.Input.InputSource; source == nil || source.PersonWords != words || run.Session.WorkspaceAccess != store.SessionWorkspaceAccessRead {
		t.Fatalf("new item conversation = %+v, want the person's reply as its input", run.Session)
	}
}

// An item's attention notice (still off: "attention" is in no sink's kinds
// until the person approves its card) opens the item, offers asking the
// assistant to go on unless only a computer coming back helps, and takes a
// note that reaches the item's follower like an item_wait answer.
func TestItemAttentionNoticeRouteStaysOffAndOpensTheItem(t *testing.T) {
	t.Parallel()
	entry := store.PendingItem{ID: "pi_1", Source: store.PendingSourceItemAttention, State: store.PendingOpen, Handler: store.PendingHandlerPerson,
		Rule: item.ReasonHolderFailed, Title: "Grade the essays", Excerpt: "The conversation following this item failed its last turn.", WaitItemID: "pai_7cecd814"}
	if kind, earns := personNoticeKind(entry); kind != noticeKindAttention || earns {
		t.Fatalf("notice kind = %q, %v; want attention, off", kind, earns)
	}
	route := noticeRoute(entry, noticeKindAttention, "asst_1", "https://foundry.example")
	if route.Link != "https://foundry.example/items/pai_7cecd814" || !route.AllowFreeText || len(route.Options) != 1 || route.Options[0] != "让助理继续" ||
		route.Title != entry.Title || route.Text != entry.Excerpt {
		t.Fatalf("route = %+v", route)
	}
	entry.Rule = item.ReasonDeviceOffline
	if route := noticeRoute(entry, noticeKindAttention, "asst_1", "https://foundry.example"); len(route.Options) != 0 || !route.AllowFreeText {
		t.Fatalf("device_offline route = %+v, want a note box and no go-on button", route)
	}
}
