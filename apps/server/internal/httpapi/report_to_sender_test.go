package httpapi

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/personalagent/assistant"
	itemactivity "github.com/foundry-dev/foundry/apps/server/internal/personalagent/item"
	"github.com/foundry-dev/foundry/apps/server/internal/sessions"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// DEV-427: a helper's turn reports to the conversation that sent that turn.
// itemId ties a helper to an item (its timeline, helpers and activity); it
// does not readdress the answer the assistant's home asked for. What the
// item's side sent, and facts of no turn, keep the item's routing and never
// wake the home (DEV-357).

// senderFixture is an item claimed by a live workspace session (its holder)
// and the assistant's home conversation (f.conversation).
type senderFixture struct {
	assistantFixture
	agent  store.PersonalAgent
	item   store.PersonalAgentListItem
	holder store.AgentSession
}

func newSenderFixture(t *testing.T) senderFixture {
	t.Helper()
	f := newAssistantFixture(t)
	ctx := context.Background()
	agent := defaultAssistantOf(t, f.server, f.aliceID)
	item := addItem(t, f, agent, "Switch the task module to production resources", store.PersonalAgentItemOwnerAssistant)
	item.HomeWorkspaceID, item.Revision = "ws_alice", 0
	if _, err := f.server.store.SavePersonalAgentItem(ctx, store.PersonalAgentActorPerson, item); err != nil {
		t.Fatal(err)
	}
	holder := f.startSession(t, "ws_alice", "", "follow the production resources")
	if _, text, failed := f.updateItem(t, f.mint(t, holder.ID), "claim", map[string]any{"id": item.ID}); failed {
		t.Fatalf("claim: %s", text)
	}
	// Idle between its turns: the item's activity shows its helpers.
	endTurn(t, f.server, holder.ID, "Following it.")
	return senderFixture{assistantFixture: f, agent: agent, item: item, holder: holder}
}

// homeHelper starts a helper of the home's (create_session) tied to the
// item, or to none with itemID "".
func (f senderFixture) homeHelper(t *testing.T, itemID, prompt string) store.AgentSession {
	t.Helper()
	helper := f.startSession(t, "ws_alice", f.conversation.ID, prompt)
	f.server.assistant.RecordTask(context.Background(), f.agent, f.conversation.ID, helper, itemID)
	return helper
}

// observeChange tells the assistant's observers that the session changed,
// as the session service would (its task, its item's helper events).
func (f senderFixture) observeChange(t *testing.T, change sessions.Change, sessionID string) {
	t.Helper()
	ctx := context.Background()
	session, err := f.server.store.GetAgentSessionSummary(ctx, sessionID)
	if err != nil {
		t.Fatal(err)
	}
	for _, observer := range f.server.assistant.Observers() {
		observer.SessionChanged(ctx, change, sessions.Slim(session))
	}
}

// endObservedTurn ends the session's turn as endTurn does and tells the
// assistant's observers too.
func (f senderFixture) endObservedTurn(t *testing.T, sessionID, answer string) {
	t.Helper()
	endTurn(t, f.server, sessionID, answer)
	f.observeChange(t, sessions.Completed, sessionID)
}

// inboxFrom lists every inbox item sender put in recipient's inbox.
func (f senderFixture) inboxFrom(t *testing.T, recipientID, senderID string) []store.SessionInboxItem {
	t.Helper()
	items, err := f.server.store.SessionInboxItems(context.Background(), recipientID, time.Now().Add(-time.Hour), 100)
	if err != nil {
		t.Fatal(err)
	}
	var from []store.SessionInboxItem
	for _, item := range items {
		if item.SenderSessionID == senderID {
			from = append(from, item)
		}
	}
	return from
}

func (f senderFixture) eventKinds(t *testing.T, sessionID string) []string {
	t.Helper()
	var kinds []string
	for _, event := range f.itemEvents(t, f.agent.ID, f.item.ID) {
		if event.Detail != nil && event.Detail.SessionID == sessionID {
			kinds = append(kinds, event.Kind)
		}
	}
	return kinds
}

// The home's create_session itemId: the turn it sent reports to the home
// alone; the item's holder is not woken and nothing waiting on the item goes
// to the home, while the item still records the helper's end.
func TestHomeSentTurnReportsToTheHomeOnly(t *testing.T) {
	t.Parallel()
	f := newSenderFixture(t)
	ctx := context.Background()
	if err := f.server.assistant.QueueItemSignal(ctx, assistant.SignalTarget{AssistantID: f.agent.ID, ItemID: f.item.ID},
		store.SessionInboxItem{InputID: "11111111-1111-4111-8111-111111111111", SenderSessionID: "sess_other", Prompt: "an older item signal", RequestedDelivery: store.DeliveryTurnEnd}, ""); err != nil {
		t.Fatal(err)
	}
	helper := f.homeHelper(t, f.item.ID, "list the production topics")
	child, err := f.server.store.GetAgentSessionSummary(ctx, helper.ID)
	if err != nil {
		t.Fatal(err)
	}
	if target := f.server.assistant.SignalTarget(ctx, child, child.ParentSessionID, true); target.SessionID != f.conversation.ID ||
		target.Via != assistant.SignalViaSender || target.ItemID != f.item.ID || target.TookOver {
		t.Fatalf("signal target of the home's turn = %+v, want the home %s", target, f.conversation.ID)
	}

	f.endObservedTurn(t, helper.ID, "Three production topics exist.")
	if got := reportsFrom(t, f.server, f.conversation.ID, helper.ID); len(got) != 1 || !strings.Contains(got[0].Prompt, "Three production topics") {
		t.Fatalf("the home's reports = %+v", got)
	}
	if got := f.inboxFrom(t, f.holder.ID, helper.ID); len(got) != 0 {
		t.Fatalf("the holder was told of the home's turn: %+v", got)
	}
	if got := f.inboxFrom(t, f.conversation.ID, "sess_other"); len(got) != 0 {
		t.Fatalf("the home took a signal that waited on the item: %+v", got)
	}
	if kinds := f.eventKinds(t, helper.ID); len(kinds) != 2 || kinds[0] != store.PersonalAgentItemEventHelperStarted || kinds[1] != store.PersonalAgentItemEventHelperEnded {
		t.Fatalf("the helper's item events = %v, want started then ended", kinds)
	}
}

// What the item's side sends, and facts of no turn, keep the item's routing:
// a turn the holder sent reports to the holder, a helper the holder
// dispatched reports to it, and a supervision fact about a helper whose turn
// the home sent still goes to the holder. The home hears none of them.
func TestItemSideTurnsAndFactsNeverReachTheHome(t *testing.T) {
	t.Parallel()
	f := newSenderFixture(t)
	ctx := context.Background()
	helper := f.homeHelper(t, f.item.ID, "list the production topics")
	child, err := f.server.store.GetAgentSessionSummary(ctx, helper.ID)
	if err != nil {
		t.Fatal(err)
	}
	if target := f.server.assistant.SignalTarget(ctx, child, f.conversation.ID, false); target.SessionID != f.holder.ID || target.Via != assistant.SignalViaHolder {
		t.Fatalf("a supervision fact's target = %+v, want the holder %s", target, f.holder.ID)
	}
	f.endObservedTurn(t, helper.ID, "Three production topics exist.")

	if _, err := f.server.store.SendAgentSessionInput(ctx, helper.ID, store.SendAgentSessionInput{Prompt: "and their partitions?", SentBySessionID: f.holder.ID}); err != nil {
		t.Fatal(err)
	}
	f.endObservedTurn(t, helper.ID, "Each has 8 partitions.")
	if got := reportsFrom(t, f.server, f.holder.ID, helper.ID); len(got) != 1 || !strings.Contains(got[0].Prompt, "8 partitions") {
		t.Fatalf("the holder's reports = %+v", got)
	}

	dispatched := f.startSession(t, "ws_alice", f.holder.ID, "check the mirror")
	if err := f.server.store.LinkPersonalAgentItemHelper(ctx, store.PersonalAgentActorSession, f.agent.ID, f.item.ID, dispatched.ID, false); err != nil {
		t.Fatal(err)
	}
	endTurn(t, f.server, dispatched.ID, "The mirror is not built yet.")
	if got := reportsFrom(t, f.server, f.holder.ID, dispatched.ID); len(got) != 1 {
		t.Fatalf("the holder's reports of its own helper = %+v", got)
	}

	if got := reportsFrom(t, f.server, f.conversation.ID, helper.ID); len(got) != 1 || strings.Contains(got[0].Prompt, "8 partitions") {
		t.Fatalf("the home's reports = %+v, want only the one of its own turn", got)
	}
	if got := f.inboxFrom(t, f.conversation.ID, dispatched.ID); len(got) != 0 {
		t.Fatalf("the home heard of the holder's helper: %+v", got)
	}
}

// The home rolled over (DEV-336): the turn its earlier part sent reports to
// the part that goes on. A home that was archived since it sent the turn
// takes nothing: the report follows the item again.
func TestHomeTurnReportFollowsItsNextPartOrTheItem(t *testing.T) {
	t.Parallel()
	f := newSenderFixture(t)
	ctx := context.Background()
	helper := f.homeHelper(t, f.item.ID, "list the production topics")
	next := f.startSession(t, "ws_pa", "", "go on with the production resources")
	if _, err := f.server.store.RecordConversationBreak(ctx, store.ConversationBreak{SessionID: f.conversation.ID, AssistantID: f.agent.ID, Reason: "idle", NextSessionID: next.ID}); err != nil {
		t.Fatal(err)
	}
	child, err := f.server.store.GetAgentSessionSummary(ctx, helper.ID)
	if err != nil {
		t.Fatal(err)
	}
	if target := f.server.assistant.SignalTarget(ctx, child, child.ParentSessionID, true); target.SessionID != next.ID || target.Via != assistant.SignalViaSender || !target.TookOver {
		t.Fatalf("signal target = %+v, want the home's next part %s", target, next.ID)
	}
	f.endObservedTurn(t, helper.ID, "Three production topics exist.")
	if got := reportsFrom(t, f.server, next.ID, helper.ID); len(got) != 1 || !strings.Contains(got[0].Prompt, "to which this conversation sent this turn") {
		t.Fatalf("the next part's reports = %+v", got)
	}
	if got := f.inboxFrom(t, f.holder.ID, helper.ID); len(got) != 0 {
		t.Fatalf("the holder was told of the home's turn: %+v", got)
	}

	if _, err := f.server.store.SendAgentSessionInput(ctx, helper.ID, store.SendAgentSessionInput{Prompt: "and their partitions?", SentBySessionID: next.ID}); err != nil {
		t.Fatal(err)
	}
	archiveSession(t, f.server, next)
	f.endObservedTurn(t, helper.ID, "Each has 8 partitions.")
	if got := reportsFrom(t, f.server, f.holder.ID, helper.ID); len(got) != 1 || !strings.Contains(got[0].Prompt, "8 partitions") {
		t.Fatalf("the holder's reports after the home was archived = %+v", got)
	}
}

// A question or an approval raised in a turn the home sent goes to the home
// that sent it, here the home's next part, which is not the helper's
// creator; its plain answer is the answer. The holder hears neither.
func TestQuestionsOfAHomeTurnGoToTheHome(t *testing.T) {
	t.Parallel()
	f := newSenderFixture(t)
	ctx := context.Background()
	helper := f.homeHelper(t, f.item.ID, "list the production topics")
	f.endObservedTurn(t, helper.ID, "Three production topics exist.")
	next := f.startSession(t, "ws_pa", "", "go on with the production resources")
	if _, err := f.server.store.RecordConversationBreak(ctx, store.ConversationBreak{SessionID: f.conversation.ID, AssistantID: f.agent.ID, Reason: "idle", NextSessionID: next.ID}); err != nil {
		t.Fatal(err)
	}
	if _, err := f.server.store.SendAgentSessionInput(ctx, helper.ID, store.SendAgentSessionInput{Prompt: "apply for the topics", SentBySessionID: next.ID}); err != nil {
		t.Fatal(err)
	}
	if _, err := f.server.store.StartAgentSession(ctx, helper.ID); err != nil {
		t.Fatal(err)
	}
	for index, question := range []store.AgentQuestion{
		{Title: "Which cluster?", Options: []string{"cn6", "cn1"}},
		{Title: "Apply for the topic?", Options: []string{"Approve", "Deny"}, Approval: true},
	} {
		id := []string{"q_cluster", "q_apply"}[index]
		event := store.AgentSessionEvent{
			ID: "evt_" + id, SessionID: helper.ID, At: time.Now().UTC().Format(time.RFC3339Nano), Label: "Response stream",
			Message: &store.TranscriptMessage{ID: id, Kind: "assistant", Text: question.Title, Delivery: questionDeliveryAsync, Questions: []store.AgentQuestion{question}},
		}
		if _, err := f.server.store.RecordAgentSessionEvent(ctx, event); err != nil {
			t.Fatal(err)
		}
		childQuestionReactions{f.server}.SessionEventRecorded(ctx, event)
	}
	relayed := map[string]bool{}
	for _, item := range f.inboxFrom(t, next.ID, helper.ID) {
		if item.InputSource != nil && len(item.InputSource.Notices) == 1 {
			relayed[item.InputSource.Notices[0].Kind] = true
		}
	}
	if len(relayed) != 2 || !relayed["relayed_question"] || !relayed["relayed_approval"] {
		t.Fatalf("the home's relayed questions = %v, want the question and the approval", relayed)
	}
	if got := f.inboxFrom(t, f.holder.ID, helper.ID); len(got) != 0 {
		t.Fatalf("the holder was asked: %+v", got)
	}
	running, err := f.server.store.GetAgentSessionSummary(ctx, helper.ID)
	if err != nil {
		t.Fatal(err)
	}
	if got := f.server.answerWaitingQuestion(ctx, next.ID, running, "Approve"); !strings.Contains(got, agentQuestionReplyOpen) {
		t.Fatalf("the home's answer = %q, want the reply envelope", got)
	}
	if got := f.server.answerWaitingQuestion(ctx, f.holder.ID, running, "Approve"); got != "Approve" {
		t.Fatalf("the holder's message = %q, want it left as it is", got)
	}
}

// The 2026-12-22 case: the home sends its idle helper more work with itemId.
// The helper joins the item running: helper_started without an end as it
// joins, the item's activity runs while the turn does, helper_ended once it
// ends, and the report goes to the home.
func TestAnIdleHelperMovedToAnItemJoinsRunning(t *testing.T) {
	t.Parallel()
	f := newSenderFixture(t)
	ctx := context.Background()
	helper := f.homeHelper(t, "", "read the chat with the resource owner")
	f.endObservedTurn(t, helper.ID, "He applied for three topics.")
	if got := reportsFrom(t, f.server, f.conversation.ID, helper.ID); len(got) != 1 {
		t.Fatalf("the home's reports before the move = %+v", got)
	}

	record, err := f.server.store.GetAgentSessionRecord(ctx, f.conversation.ID)
	if err != nil {
		t.Fatal(err)
	}
	scope, err := f.server.assistant.ScopeFor(ctx, f.agent, record.ID, record.Input)
	if err != nil {
		t.Fatal(err)
	}
	if err := f.server.assistant.MoveHelper(ctx, scope, helper.ID, f.item.ID); err != nil {
		t.Fatal(err)
	}
	if kinds := f.eventKinds(t, helper.ID); len(kinds) != 1 || kinds[0] != store.PersonalAgentItemEventHelperStarted {
		t.Fatalf("the helper's item events as it joins = %v, want only helper_started", kinds)
	}
	if tasks, _ := f.server.store.ListPersonalAgentTasks(ctx, f.agent.ID, nil); len(tasks) != 1 || tasks[0].Status != store.PersonalAgentTaskRunning || tasks[0].EndedAt != "" {
		t.Fatalf("the moved task = %+v, want running", tasks)
	}

	if _, err := f.server.store.SendAgentSessionInput(ctx, helper.ID, store.SendAgentSessionInput{Prompt: "which can the task module use?", SentBySessionID: f.conversation.ID}); err != nil {
		t.Fatal(err)
	}
	if _, err := f.server.store.StartAgentSession(ctx, helper.ID); err != nil {
		t.Fatal(err)
	}
	f.observeChange(t, sessions.Started, helper.ID)
	listItem, err := f.server.store.GetPersonalAgentItem(ctx, f.agent.ID, f.item.ID)
	if err != nil {
		t.Fatal(err)
	}
	helpers, err := f.server.store.ListPersonalAgentItemHelpers(ctx, f.agent.ID, f.item.ID)
	if err != nil {
		t.Fatal(err)
	}
	runtimes, err := f.server.assistant.ItemRuntimes(ctx, f.aliceID, []store.PersonalAgentListItem{listItem}, map[string][]store.PersonalAgentTask{f.item.ID: helpers}, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	if activity := runtimes[f.item.ID].Activity; activity.Tier != itemactivity.TierRunning || activity.SessionID != helper.ID {
		t.Fatalf("the item's activity while the helper runs = %+v, want running on %s", activity, helper.ID)
	}

	f.endObservedTurn(t, helper.ID, "All three fit the task module.")
	if kinds := f.eventKinds(t, helper.ID); len(kinds) != 2 || kinds[1] != store.PersonalAgentItemEventHelperEnded {
		t.Fatalf("the helper's item events after its turn = %v, want started then ended", kinds)
	}
	if got := reportsFrom(t, f.server, f.conversation.ID, helper.ID); len(got) != 2 || !strings.Contains(got[1].Prompt+got[0].Prompt, "All three fit") {
		t.Fatalf("the home's reports after the move = %+v", got)
	}
	if got := f.inboxFrom(t, f.holder.ID, helper.ID); len(got) != 0 {
		t.Fatalf("the holder was told of the home's turn: %+v", got)
	}
}
