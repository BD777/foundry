package httpapi

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/sessions"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// personPost sends a request as the person (alice) through the routes.
func (f needsYouFixture) personPost(t *testing.T, path string, body map[string]any, idempotencyKey string) (int, []byte) {
	t.Helper()
	raw, err := json.Marshal(body)
	if err != nil {
		t.Fatal(err)
	}
	request := httptest.NewRequest(http.MethodPost, path, strings.NewReader(string(raw)))
	request.Header.Set("Content-Type", "application/json")
	if idempotencyKey != "" {
		request.Header.Set("Idempotency-Key", idempotencyKey)
	}
	recorder := httptest.NewRecorder()
	f.server.testActor = &Actor{Kind: ActorAccount, Account: &store.User{ID: f.aliceID}}
	defer func() { f.server.testActor = nil }()
	f.server.Routes().ServeHTTP(recorder, request)
	return recorder.Code, recorder.Body.Bytes()
}

// conversationInbox is what the assistant's conversation has waiting in its inbox.
func conversationInbox(t *testing.T, f needsYouFixture) []store.SessionInboxItem {
	t.Helper()
	items, err := f.db.SessionInboxItems(context.Background(), f.conversation.ID, time.Now().Add(-time.Hour), 50)
	if err != nil {
		t.Fatalf("conversation inbox: %v", err)
	}
	return items
}

func askArgs(question string, labels ...string) map[string]any {
	options := make([]map[string]string, len(labels))
	for i, label := range labels {
		options[i] = map[string]string{"label": label}
	}
	return map[string]any{"op": "ask", "questions": []map[string]any{{"question": question, "options": options}}}
}

func TestAssistantAskRecordsOneItemForThePerson(t *testing.T) {
	t.Parallel()
	f := newNeedsYouFixture(t)
	const question = "Save the receipt to the Q3 folder, or to Travel?"
	options := []string{"Q3 folder", "Travel"}

	text, failed := f.needsYou(t, askArgs(question, options...))
	if failed || !strings.Contains(text, `"asked"`) || !strings.Contains(text, question) {
		t.Fatalf("ask = %s (failed %v)", text, failed)
	}
	if _, failed := f.needsYou(t, askArgs(question, options...)); failed {
		t.Fatal("repeating a question failed")
	}
	list, _ := f.open(t)
	if len(list.Items) != 1 {
		t.Fatalf("repeated question stacked: %+v", list.Items)
	}
	item := list.Items[0]
	if item.Source != store.PendingSourceAssistantQuestion || item.SessionID != f.conversation.ID ||
		item.AssistantID == "" || store.PendingHandledBy(item.PendingItem) != store.PendingHandlerPerson ||
		item.Title != question || strings.Join(item.Questions[0].Options, "|") != "Q3 folder|Travel" || item.Note != "" {
		t.Fatalf("ask item = %+v", item.PendingItem)
	}
	if list.Open != 1 || list.AssistantOpen != 0 {
		t.Fatalf("counts: open %d assistant %d", list.Open, list.AssistantOpen)
	}

	badTarget := askArgs(question, "a", "b")
	badTarget["itemId"] = item.ID
	refused := []map[string]any{
		askArgs("", "a", "b"),
		askArgs(question, "only one"),
		askArgs(question, "a", "b", "c", "d", "e"),
		askArgs(question, "a", " "),
		badTarget,
		{"op": "ask", "question": question, "options": []string{"legacy", "shape"}},
	}
	for _, args := range refused {
		if text, failed := f.needsYou(t, args); !failed {
			t.Fatalf("ask %v was accepted: %s", args, text)
		}
	}
	if list, _ := f.open(t); len(list.Items) != 1 {
		t.Fatalf("refused asks recorded items: %+v", list.Items)
	}
}

// An entry of the assistant's own conversation names that assistant, whatever
// its source: the conversation's title is only its first message. A helper's
// and an ordinary chat's entries name no conversation assistant.
func TestPendingEntriesOfAnAssistantConversationNameTheAssistant(t *testing.T) {
	t.Parallel()
	f := newNeedsYouFixture(t)
	ctx := context.Background()
	if _, failed := f.needsYou(t, askArgs("Cancel tomorrow's meeting?", "Keep", "Cancel")); failed {
		t.Fatal("ask failed")
	}
	for _, session := range []store.AgentSession{f.conversation, f.helper, f.chat} {
		if _, _, err := f.server.recordPendingItem(ctx, store.PendingItem{
			UserID: f.aliceID, WorkspaceID: session.WorkspaceID, SessionID: session.ID, Source: store.PendingSourceTurnFailed,
			Key: "failed:" + session.ID, Title: "The turn failed", Excerpt: "The turn failed",
		}); err != nil {
			t.Fatal(err)
		}
	}
	agent := defaultAssistantOf(t, f.server, f.aliceID)
	list, _ := f.open(t)
	named := map[string]int{}
	for _, item := range list.Items {
		switch item.SessionID {
		case f.conversation.ID:
			if item.ConversationAssistant == nil || item.ConversationAssistant.ID != agent.ID || !item.ConversationAssistant.IsDefault {
				t.Fatalf("%s of the conversation names %+v", item.Source, item.ConversationAssistant)
			}
			named[item.Source]++
		default:
			if item.ConversationAssistant != nil {
				t.Fatalf("%s of %s names %+v", item.Source, item.SessionID, item.ConversationAssistant)
			}
		}
	}
	if named[store.PendingSourceAssistantQuestion] != 1 || named[store.PendingSourceTurnFailed] != 1 {
		t.Fatalf("conversation entries = %v of %+v", named, list.Items)
	}
}

func TestHelperCannotAskThePerson(t *testing.T) {
	t.Parallel()
	f := newNeedsYouFixture(t)
	token, err := f.db.MintAgentSessionToken(context.Background(), f.helper.ID)
	if err != nil {
		t.Fatal(err)
	}
	asHelper := f
	asHelper.token = token
	if text, failed := asHelper.needsYou(t, askArgs("Which folder?", "Travel", "Q3")); !failed {
		t.Fatalf("a helper asked the person: %s", text)
	}
	if list, _ := f.open(t); len(list.Items) != 0 {
		t.Fatalf("a helper's ask recorded items: %+v", list.Items)
	}
}

// The person answers an assistant's question through its item. The answer
// reaches the conversation that asked as the person's own words, framed as a
// Foundry message that names the question; the item records the answer and
// who gave it. The request key makes a repeated answer replay the first.
func TestAnswerToAnAssistantQuestionReachesItsConversationAndIsRecorded(t *testing.T) {
	t.Parallel()
	f := newNeedsYouFixture(t)
	ctx := context.Background()
	const question = "Save the receipt to the Q3 folder, or to Travel?"
	const answer = "Q3 folder, please."
	if text, failed := f.needsYou(t, askArgs(question, "Q3 folder", "Travel")); failed {
		t.Fatalf("ask = %s", text)
	}
	list, _ := f.open(t)
	item := list.Items[0]
	path := "/api/pending-items/" + item.ID + "/answer"

	if status, raw := f.personPost(t, path, map[string]any{"text": answer, "answers": []string{answer}}, "answer-1"); status != http.StatusOK {
		t.Fatalf("answer = %d %s", status, raw)
	}

	var delivered []store.SessionInboxItem
	for _, message := range conversationInbox(t, f) {
		if strings.Contains(message.Prompt, answer) {
			delivered = append(delivered, message)
		}
	}
	if len(delivered) != 1 {
		t.Fatalf("the answer reached the conversation %d times: %+v", len(delivered), conversationInbox(t, f))
	}
	message := delivered[0]
	if strings.Contains(message.Prompt, agentQuestionReplyOpen) ||
		!strings.Contains(message.Prompt, question) || message.RequestedDelivery != store.DeliveryBoundary ||
		message.InputSource == nil || message.InputSource.NoticeKind != store.NoticeKindQuestionAnswer {
		t.Fatalf("answer message = %+v", message)
	}
	// Viewers read the question and the person's words from the source, never the frame.
	if source := message.InputSource; source.Question != question || source.PersonWords != answer || source.PendingItemID != item.ID ||
		!reflect.DeepEqual(source.Answers, []store.AgentSessionQuestionAnswer{{Question: question, Answer: answer}}) {
		t.Fatalf("answer source = %+v", source)
	}

	stored, err := f.db.GetPendingItem(ctx, f.aliceID, item.ID)
	if err != nil {
		t.Fatal(err)
	}
	if stored.State != store.PendingDone || stored.Outcome != store.PendingOutcomePersonAnswered ||
		stored.Answer != answer || stored.AnsweredBy != store.PendingAnsweredByPerson {
		t.Fatalf("answered item = %+v", stored)
	}
	if _, open := f.open(t); len(open) != 0 {
		t.Fatalf("answered question still open: %+v", open)
	}

	// The same request again replays the first answer: nothing more is delivered.
	if status, raw := f.personPost(t, path, map[string]any{"text": answer, "answers": []string{answer}}, "answer-1"); status != http.StatusOK {
		t.Fatalf("replayed answer = %d %s", status, raw)
	}
	// A new request about an answered item is refused.
	if status, raw := f.personPost(t, path, map[string]any{"text": "Travel"}, "answer-2"); status != http.StatusConflict {
		t.Fatalf("second answer = %d %s, want 409", status, raw)
	}
	count := 0
	for _, message := range conversationInbox(t, f) {
		if strings.Contains(message.Prompt, answer) {
			count++
		}
	}
	if count != 1 {
		t.Fatalf("the answer was delivered %d times", count)
	}
	if _, err := f.db.StartAgentSession(ctx, f.conversation.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := f.db.CompleteAgentSession(ctx, f.conversation.ID, "I asked the person.", ""); err != nil {
		t.Fatal(err)
	}
	f.server.sessionService.PumpInbox(ctx)
	next, err := f.db.GetAgentSessionRecord(ctx, f.conversation.ID)
	if err != nil {
		t.Fatal(err)
	}
	receipt, found, err := f.db.SessionInboxItem(ctx, f.conversation.ID, message.InputID)
	if err != nil || !found || receipt.State != store.InboxDelivered || receipt.DeliveredInputID != next.Input.ID ||
		!strings.Contains(next.Input.Prompt, answer) || strings.Contains(next.Input.Prompt, agentQuestionReplyOpen) {
		t.Fatalf("answer turn = %q, receipt = %+v (%v)", next.Input.Prompt, receipt, err)
	}
}

func TestAssistantQuestionAnswerDisplayKeepsGroupOrderAndChoices(t *testing.T) {
	t.Parallel()
	f := newNeedsYouFixture(t)
	if body, failed := f.needsYou(t, map[string]any{"op": "ask", "questions": []map[string]any{
		{"question": "Which files?", "multiSelect": true, "options": []map[string]string{{"label": "Draft, v1"}, {"label": "Final"}}},
		{"question": "What next?", "options": []map[string]string{{"label": "Publish"}, {"label": "Review"}}},
		{"question": "When?", "options": []map[string]string{{"label": "Now"}, {"label": "Later"}}},
	}}); failed {
		t.Fatalf("ask failed: %s", body)
	}
	list, _ := f.open(t)
	item := list.Items[0]
	path := "/api/pending-items/" + item.ID + "/answer"
	answers := []string{"Draft, v1, Including figures", "Review", "Later"}
	payload := map[string]any{
		"text": strings.Join(answers, "\n"), "answers": answers,
		"questionSelections": []store.ItemWaitSelection{{Indexes: []int{1}, Custom: "Including figures"}, {Indexes: []int{1}}, {Custom: "Later"}},
	}
	if status, body := f.personPost(t, path, payload, "bad-selections"); status != http.StatusBadRequest {
		t.Fatalf("mismatched selection = %d %s", status, body)
	}
	payload["questionSelections"] = []store.ItemWaitSelection{{Indexes: []int{0}, Custom: "Including figures"}, {Indexes: []int{1}}, {Custom: "Later"}}
	if status, body := f.personPost(t, path, payload, "good-selections"); status != http.StatusOK {
		t.Fatalf("answer = %d %s", status, body)
	}
	messages := conversationInbox(t, f)
	if len(messages) != 1 || messages[0].InputSource == nil {
		t.Fatalf("inbox = %+v", messages)
	}
	message := messages[0]
	_, body, found := strings.Cut(message.Prompt, "\n")
	var modelAnswers []struct{ Question, Answer string }
	if !found || strings.Contains(message.Prompt, agentQuestionReplyOpen) || json.Unmarshal([]byte(body), &modelAnswers) != nil || len(modelAnswers) != len(answers) {
		t.Fatalf("prompt is not a Foundry answer: %q", message.Prompt)
	}
	for i, reply := range modelAnswers {
		if reply.Question != item.Questions[i].Title || reply.Answer != answers[i] {
			t.Fatalf("model answer %d = %+v, want %q: %q", i, reply, item.Questions[i].Title, answers[i])
		}
	}
	want := []store.AgentSessionQuestionAnswer{
		{Question: "Which files?", Answer: "Including figures", Options: []string{"Draft, v1"}},
		{Question: "What next?", Options: []string{"Review"}},
		{Question: "When?", Answer: "Later"},
	}
	if source := message.InputSource; source.PendingItemID != item.ID || source.PersonWords != payload["text"] ||
		!reflect.DeepEqual(source.Answers, want) {
		t.Fatalf("source = %+v, want answers %+v", source, want)
	}
}

func TestAssistantQuestionAnswerDisplayKeepsPlainQuestion(t *testing.T) {
	t.Parallel()
	f := newNeedsYouFixture(t)
	ctx := context.Background()
	const prompt = "What should I do next?"
	item, _, err := f.server.recordPendingItem(ctx, store.PendingItem{
		UserID: f.aliceID, WorkspaceID: f.conversation.WorkspaceID, SessionID: f.conversation.ID,
		Source: store.PendingSourceAssistantQuestion, Key: "plain-question", Title: prompt, Handler: store.PendingHandlerPerson,
	})
	if err != nil {
		t.Fatal(err)
	}
	if status, body := f.personPost(t, "/api/pending-items/"+item.ID+"/answer", map[string]any{"text": "Draw a map."}, "plain-answer"); status != http.StatusOK {
		t.Fatalf("answer = %d %s", status, body)
	}
	messages := conversationInbox(t, f)
	if len(messages) != 1 || messages[0].InputSource == nil {
		t.Fatalf("inbox = %+v", messages)
	}
	source := messages[0].InputSource
	want := []store.AgentSessionQuestionAnswer{{Question: prompt, Answer: "Draw a map."}}
	if source.PendingItemID != item.ID || !reflect.DeepEqual(source.Answers, want) {
		t.Fatalf("source = %+v, want answers %+v", source, want)
	}
}

// Only an assistant's question is answered through the item. Any other item
// is answered in its own conversation, and a bad request is refused.
func TestAnswerRefusesOtherItemsAndBadRequests(t *testing.T) {
	t.Parallel()
	f := newNeedsYouFixture(t)
	f.ask(t, f.chat, "q-chat", "Which branch should the fix go to?")
	list, _ := f.open(t)
	if len(list.Items) != 1 {
		t.Fatalf("items = %+v", list.Items)
	}
	chatItem := list.Items[0]
	if chatItem.Source == store.PendingSourceAssistantQuestion {
		t.Fatalf("a chat's question is an assistant question: %+v", chatItem)
	}

	if status, raw := f.personPost(t, "/api/pending-items/"+chatItem.ID+"/answer", map[string]any{"text": "main"}, "answer-chat"); status != http.StatusConflict || !strings.Contains(string(raw), "answer this item in its conversation") {
		t.Fatalf("answer to a chat item = %d %s, want 409", status, raw)
	}
	if status, raw := f.personPost(t, "/api/pending-items/pnd_missing/answer", map[string]any{"text": "main"}, "answer-missing"); status != http.StatusNotFound {
		t.Fatalf("answer to a missing item = %d %s, want 404", status, raw)
	}
	if status, raw := f.personPost(t, "/api/pending-items/"+chatItem.ID+"/answer", map[string]any{"text": "  "}, "answer-empty"); status != http.StatusBadRequest {
		t.Fatalf("empty answer = %d %s, want 400", status, raw)
	}
	if _, open := f.open(t); len(open) != 1 {
		t.Fatalf("refused answers closed the item: %+v", open)
	}
	if inbox := conversationInbox(t, f); len(inbox) != 0 {
		t.Fatalf("refused answers delivered messages: %+v", inbox)
	}
}

func TestAssistantWithdrawsItsQuestionWithResolve(t *testing.T) {
	t.Parallel()
	f := newNeedsYouFixture(t)
	ctx := context.Background()
	if _, failed := f.needsYou(t, askArgs("Which computer?", "a", "b")); failed {
		t.Fatal("ask failed")
	}
	list, _ := f.open(t)
	if len(list.Items) != 1 {
		t.Fatalf("items = %+v", list.Items)
	}
	item := list.Items[0].PendingItem

	if text, failed := f.needsYou(t, map[string]any{"op": "resolve", "itemId": item.ID, "answer": "The laptop"}); !failed {
		t.Fatalf("resolve with an answer on a question of its own = %s", text)
	}
	if text, failed := f.needsYou(t, map[string]any{"op": "hand_over", "itemId": item.ID, "note": "please check"}); !failed {
		t.Fatalf("hand_over on a question of its own = %s", text)
	}

	if text, failed := f.needsYou(t, map[string]any{"op": "resolve", "itemId": item.ID}); failed || !strings.Contains(text, `"withdrawn"`) {
		t.Fatalf("resolve = %s (failed %v)", text, failed)
	}
	stored, err := f.db.GetPendingItem(ctx, f.aliceID, item.ID)
	if err != nil {
		t.Fatal(err)
	}
	if stored.State != store.PendingDone || stored.Outcome != store.PendingOutcomeWithdrawn {
		t.Fatalf("withdrawn question = %+v", stored)
	}
	if _, open := f.open(t); len(open) != 0 {
		t.Fatalf("withdrawn question still open: %+v", open)
	}
	if inbox := conversationInbox(t, f); len(inbox) != 0 {
		t.Fatalf("withdrawing delivered a message: %+v", inbox)
	}
}

// In the assistant's conversation the person hands over one unrelated thing
// after another: their next message is not taken as the answer to a question
// the conversation's runtime asked on its card. The question closes when the
// person answers it on its card (the reply envelope names it) or when the
// assistant withdraws it with needs_you resolve. A chat the person holds
// themselves keeps its rule: the next message answers.
func TestAssistantConversationQuestionWaitsForItsOwnAnswer(t *testing.T) {
	t.Parallel()
	f := newNeedsYouFixture(t)
	ctx := context.Background()
	reactions := pendingReactions{f.server}
	ask := func(session store.AgentSession, messageID, title string) store.PendingItem {
		t.Helper()
		reactions.SessionEventRecorded(ctx, store.AgentSessionEvent{
			ID: "evt_" + messageID, SessionID: session.ID, Label: "Response stream", Level: "info", At: time.Now().UTC().Format(time.RFC3339Nano),
			Message: &store.TranscriptMessage{ID: "turn/" + messageID, Kind: "assistant", Delivery: "async", Text: title,
				Questions: []store.AgentQuestion{{Title: title}}},
		})
		items, err := f.db.ListPendingItems(ctx, f.aliceID, []string{store.PendingOpen}, "", 100)
		if err != nil {
			t.Fatal(err)
		}
		for _, item := range items {
			if item.Title == title {
				return item
			}
		}
		t.Fatalf("no open item %q", title)
		return store.PendingItem{}
	}
	stateOf := func(id string) store.PendingItem {
		t.Helper()
		item, err := f.db.GetPendingItem(ctx, f.aliceID, id)
		if err != nil {
			t.Fatal(err)
		}
		return item
	}
	queue := func(session store.AgentSession, inputID, prompt string, at time.Time) {
		session.Input = store.SessionInput{ID: inputID, Prompt: prompt, At: at.UTC().Format(time.RFC3339Nano)}
		reactions.SessionChanged(ctx, sessions.Queued, session)
	}

	nas := ask(f.conversation, "call_nas", "Which app manages your NAS?")
	queue(f.conversation, "in_delete", "Delete notes/old-draft-test.txt, I am sure", time.Now().Add(time.Second))
	reactions.SessionEventRecorded(ctx, store.AgentSessionEvent{
		ID: "evt_steer", SessionID: f.conversation.ID, Label: store.EventLabelSteeredIntoTurn, At: time.Now().Add(2 * time.Second).UTC().Format(time.RFC3339Nano),
		Detail: "What day is December 8?",
	})
	if got := stateOf(nas.ID); got.State != store.PendingOpen {
		t.Fatalf("assistant question after unrelated messages = %s %+v, want open", got.State, got.Answer)
	}

	// Answered on its card: the envelope names it.
	queue(f.conversation, "in_card", agentQuestionReplyText(nas.MessageID, nas.Title, "Synology DSM"), time.Now().Add(3*time.Second))
	if got := stateOf(nas.ID); got.State != store.PendingReplied || got.Outcome != store.PendingOutcomePersonAnswered || got.Answer != "Synology DSM" {
		t.Fatalf("after the card answer = %s %s %+v", got.State, got.Outcome, got.Answer)
	}

	// The assistant sees a question of its own conversation and withdraws it.
	stale := ask(f.conversation, "call_photos", "Where is the new NAS?")
	if text, failed := f.needsYou(t, map[string]any{"op": "list"}); failed || !strings.Contains(text, stale.ID) {
		t.Fatalf("list = %s (failed %v), want the conversation's question", text, failed)
	}
	if text, failed := f.needsYou(t, map[string]any{"op": "resolve", "itemId": stale.ID, "answer": "10.0.0.2"}); !failed {
		t.Fatalf("resolve with an answer on its own question = %s", text)
	}
	if text, failed := f.needsYou(t, map[string]any{"op": "resolve", "itemId": stale.ID}); failed || !strings.Contains(text, `"withdrawn"`) {
		t.Fatalf("resolve = %s (failed %v)", text, failed)
	}
	if got := stateOf(stale.ID); got.State != store.PendingDone || got.Outcome != store.PendingOutcomeWithdrawn {
		t.Fatalf("withdrawn question = %s %s", got.State, got.Outcome)
	}
	if inbox := conversationInbox(t, f); len(inbox) != 0 {
		t.Fatalf("withdrawing delivered a message: %+v", inbox)
	}

	// A question in a chat the person holds themselves: their next message answers it.
	header := ask(f.chat, "call_header", "Keep the old header?")
	if text, failed := f.needsYou(t, map[string]any{"op": "resolve", "itemId": header.ID}); !failed {
		t.Fatalf("the assistant withdrew a question of the person's own chat: %s", text)
	}
	queue(f.chat, "in_chat", "Yes, keep it", time.Now().Add(4*time.Second))
	if got := stateOf(header.ID); got.State != store.PendingReplied || got.Answer != "Yes, keep it" {
		t.Fatalf("person's chat question after their message = %s %+v", got.State, got.Answer)
	}
}

func TestAssistantAskTargetsHelperAndUsesOneEnvelope(t *testing.T) {
	t.Parallel()
	f := newNeedsYouFixture(t)
	ctx := context.Background()
	args := askArgs("Which environment?", "PPE", "Local")
	args["sessionId"] = f.helper.ID
	args["questions"] = append(args["questions"].([]map[string]any),
		map[string]any{"question": "Which check?", "options": []map[string]string{{"label": "Logs"}, {"label": "Counts"}}})
	if result, failed := f.needsYou(t, args); failed {
		t.Fatalf("ask helper = %s", result)
	}
	const chatTitle = "退款对账演练：核对跨日差异与下一轮的工作范围"
	if _, err := f.db.RenameChat(ctx, f.conversation.ID, store.RenameChatInput{
		WorkspaceID: f.conversation.WorkspaceID, Title: chatTitle,
	}); err != nil {
		t.Fatal(err)
	}

	list, _ := f.open(t)
	if len(list.Items) != 1 || list.Items[0].AnswerSessionID != f.helper.ID {
		t.Fatalf("question goes to helper: %+v", list.Items)
	}
	entry := list.Items[0]
	if entry.WorkspaceID != f.helper.WorkspaceID || entry.SessionID != f.conversation.ID ||
		entry.SessionWorkspaceID != f.conversation.WorkspaceID || entry.SessionTitle != chatTitle {
		t.Fatalf("question must link to the asking conversation in its actual workspace: %+v", entry)
	}

	path := "/api/pending-items/" + list.Items[0].ID + "/answer"
	if status, _ := f.personPost(t, path, map[string]any{"text": "Local", "answers": []string{"Local"}}, "partial"); status != http.StatusBadRequest {
		t.Fatalf("partial answer status = %d", status)
	}
	if status, raw := f.personPost(t, path, map[string]any{"text": "Local\nLogs", "answers": []string{"Local", "Logs"}}, "all"); status != http.StatusOK {
		t.Fatalf("complete answer = %d %s", status, raw)
	}
	inbox, err := f.db.SessionInboxItems(ctx, f.helper.ID, time.Now().Add(-time.Hour), 50)
	if err != nil {
		t.Fatal(err)
	}
	if len(inbox) != 1 || inbox[0].InputSource == nil || inbox[0].InputSource.PendingItemID != entry.ID {
		t.Fatalf("helper inbox = %+v", inbox)
	}
	_, body, ok := strings.Cut(inbox[0].Prompt, "\n")
	var replies []struct{ Question, Answer string }
	if !ok || strings.Contains(inbox[0].Prompt, agentQuestionReplyOpen) ||
		json.Unmarshal([]byte(body), &replies) != nil || len(replies) != 2 ||
		replies[0].Question != "Which environment?" || replies[0].Answer != "Local" ||
		replies[1].Question != "Which check?" || replies[1].Answer != "Logs" {
		t.Fatalf("one Foundry answer with both questions = %q", inbox[0].Prompt)
	}
}

func TestAssistantProxyAnswerKeepsReasonAndRejectsIncompleteSet(t *testing.T) {
	t.Parallel()
	f := newNeedsYouFixture(t)
	ctx := context.Background()
	event := store.AgentSessionEvent{
		ID: "evt_proxy", SessionID: f.helper.ID, At: formatPendingTime(time.Now()),
		Message: &store.TranscriptMessage{ID: "turn/tool_proxy", Questions: []store.AgentQuestion{
			{Title: "Which environment?", Options: []string{"PPE", "Local"}},
			{Title: "Approve this plan?", Options: []string{"Approve", "Deny"}, Approval: true},
		}},
	}
	pendingReactions{f.server}.SessionEventRecorded(ctx, event)
	list, _ := f.open(t)
	if len(list.Items) != 1 || list.Items[0].Handler != store.PendingHandlerAssistant {
		t.Fatalf("assistant's pending questions = %+v", list.Items)
	}
	id := list.Items[0].ID
	args := map[string]any{"op": "answer", "itemId": id, "reason": "The test stays local.", "answers": []string{"Local"}}
	if _, failed := f.needsYou(t, args); !failed {
		t.Fatal("proxy accepted an incomplete set")
	}
	args["answers"] = []string{"Local", "Deny"}
	if text, failed := f.needsYou(t, args); failed {
		t.Fatalf("proxy answer = %s", text)
	}
	closed, err := f.db.GetPendingItem(ctx, f.aliceID, id)
	if err != nil || closed.Outcome != store.PendingOutcomeAssistantAnswered || closed.AnswerReason != "The test stays local." || closed.Answer != "Local\nDeny" {
		t.Fatalf("proxy history = %+v (%v)", closed, err)
	}
}
