package httpapi

import (
	"context"
	"testing"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// An answer envelope settles only the question item it names: another open
// question of the same chat stays open.
func TestAnswerEnvelopeSettlesOnlyTheItemItNames(t *testing.T) {
	t.Parallel()
	f := newNeedsYouFixture(t)
	ctx := context.Background()
	questionEventOf(t, f, f.chat, "qc", "Which colour?", "")
	questionEventOf(t, f, f.chat, "qd", "Which size?", "")

	steer := store.AgentSessionEvent{
		ID: "evt_answer_qc", SessionID: f.chat.ID, At: formatPendingTime(time.Now()), Label: store.EventLabelSteeredIntoTurn,
		Detail: agentQuestionReplyText("item_qc", "Which colour?", "Blue"),
	}
	if _, err := f.db.RecordAgentSessionEvent(ctx, steer); err != nil {
		t.Fatal(err)
	}
	pendingReactions{f.server}.SessionEventRecorded(ctx, steer)

	answered := itemsInStates(t, f, store.PendingReplied)
	if item, ok := answered["Which colour?"]; !ok || len(answered) != 1 || item.Answer != "Blue" || item.AnsweredBy != store.PendingAnsweredByPerson {
		t.Fatalf("answered = %+v, want only Which colour? answered Blue by person", answered)
	}
	if open := openItemsOf(t, f); len(open) != 1 || open["Which size?"].ID == "" {
		t.Fatalf("open = %+v, want only Which size? still open", open)
	}
}

// A plain steer that is no answer envelope answers the session's open
// questions as before.
func TestPlainSteerAnswersEverySessionQuestion(t *testing.T) {
	t.Parallel()
	f := newNeedsYouFixture(t)
	ctx := context.Background()
	questionEventOf(t, f, f.chat, "qc", "Which colour?", "")
	questionEventOf(t, f, f.chat, "qd", "Which size?", "")

	steer := store.AgentSessionEvent{
		ID: "evt_plain", SessionID: f.chat.ID, At: formatPendingTime(time.Now()), Label: store.EventLabelSteeredIntoTurn,
		Detail: "Blue, medium",
	}
	if _, err := f.db.RecordAgentSessionEvent(ctx, steer); err != nil {
		t.Fatal(err)
	}
	pendingReactions{f.server}.SessionEventRecorded(ctx, steer)

	if answered := itemsInStates(t, f, store.PendingReplied); len(answered) != 2 || answered["Which size?"].Answer != "Blue, medium" {
		t.Fatalf("answered = %+v, want both questions answered by the plain steer", answered)
	}
}

func TestAnswerEnvelopeKeepsUnansweredQuestionsInSameCallOpen(t *testing.T) {
	f := newNeedsYouFixture(t)
	ctx := context.Background()
	event := store.AgentSessionEvent{
		ID: "evt_multi", SessionID: f.chat.ID, At: formatPendingTime(time.Now()),
		Message: &store.TranscriptMessage{ID: "turn/item_multi", Questions: []store.AgentQuestion{
			{Title: "First?"}, {Title: "Second?"}, {Title: "Third?"},
		}},
	}
	reactions := pendingReactions{f.server}
	reactions.SessionEventRecorded(ctx, event)
	if open := openItemsOf(t, f); len(open) != 3 || open["Second?"].QuestionIndex() != 1 {
		t.Fatalf("open before answer = %+v", open)
	}
	at := formatPendingTime(time.Now().Add(time.Second))
	reactions.answeredBy(ctx, f.chat, "", at, agentQuestionReplyAt("item_multi", 1, "Second?", "two"))
	if open := openItemsOf(t, f); len(open) != 2 || open["First?"].ID == "" || open["Third?"].ID == "" {
		t.Fatalf("open after partial answer = %+v", open)
	}
	reply := agentQuestionReplyOpen + `[
		{"questionItemId":"[\"request_user_input_async\",\"item_multi\",0]","answer":"one"},
		{"questionItemId":"[\"request_user_input_async\",\"item_multi\",2]","answer":"three"}
	]` + agentQuestionReplyClose
	reactions.answeredBy(ctx, f.chat, "", at, reply)
	answered := itemsInStates(t, f, store.PendingReplied)
	if len(answered) != 3 || answered["First?"].Answer != "one" ||
		answered["Second?"].Answer != "two" || answered["Third?"].Answer != "three" {
		t.Fatalf("answers = %+v", answered)
	}
}
