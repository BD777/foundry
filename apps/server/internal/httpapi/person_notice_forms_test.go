package httpapi

import (
	"context"
	"encoding/json"
	"net/http"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/feishu"
	"github.com/foundry-dev/foundry/apps/server/internal/personnotice"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// sentCardNotice queues the item's notice on the built-in bot and settles it
// as sent as card cardID, so a press on that card reaches it.
func sentCardNotice(t *testing.T, server *Server, item store.PendingItem, kind, cardID string) store.PersonNotice {
	t.Helper()
	ctx := context.Background()
	notice, created, err := server.personNotices.EnqueueNotice(ctx, item, personnotice.Route{
		SinkID: feishu.NoticeSinkID, Kind: kind, AllowFreeText: noticeTakesText(item), Link: noticeItemsOrigin + "/pending?item=" + item.ID,
	})
	if err != nil || !created {
		t.Fatalf("enqueue the card notice: created=%v err=%v", created, err)
	}
	if _, claimed, err := server.store.ClaimPersonNotice(ctx, notice.ID, time.Now().UTC()); err != nil || !claimed {
		t.Fatalf("claim the card notice: claimed=%v err=%v", claimed, err)
	}
	if _, err := server.store.SettlePersonNotice(ctx, notice.ID, store.PersonNoticeSettlement{
		State: store.NoticeSent, ProviderMessageID: cardID, At: time.Now().UTC(),
	}); err != nil {
		t.Fatal(err)
	}
	notices, err := server.store.PersonNoticesOfItem(ctx, item.ID)
	if err != nil || len(notices) != 1 {
		t.Fatalf("notices of %s = %+v (%v)", item.ID, notices, err)
	}
	return notices[0]
}

// formPress is a submit of the notice's card form with answers.
func formPress(notice store.PersonNotice, pressID string, answers map[int]feishu.NoticeQuestionAnswer) feishu.NoticePress {
	return feishu.NoticePress{
		UserID: notice.UserID, AssistantID: notice.AssistantID, NoticeID: notice.ID, CardMessageID: notice.ProviderMessageID,
		PressID: pressID, Form: true, Answers: answers,
	}
}

// What the card can answer follows the item and what its answer path takes.
func TestNoticeFormFollowsTheItem(t *testing.T) {
	t.Parallel()
	no := false
	cases := []struct {
		name      string
		item      store.PendingItem
		questions int
		locked    string
		text      bool
	}{
		{"assistant question set", store.PendingItem{Source: store.PendingSourceAssistantQuestion, Title: "A", Questions: []store.AgentQuestion{{Title: "A", Options: []string{"x"}}, {Title: "B", MultiSelect: true}}}, 2, "", false},
		{"assistant question in words", store.PendingItem{Source: store.PendingSourceAssistantQuestion, Title: "A"}, 1, "", true},
		{"item wait without other", store.PendingItem{Source: store.PendingSourceItemWait, Title: "W", WaitQuestion: &store.ItemWaitQuestion{Choices: []store.ItemWaitChoice{{Label: "a"}}, AllowOther: &no}}, 1, "", false},
		{"chat question", store.PendingItem{Source: store.PendingSourceQuestion, MessageID: "m", Title: "Q", Options: []string{"a", "b"}}, 1, "", true},
		{"approval", store.PendingItem{Source: store.PendingSourceQuestion, MessageID: "m", Title: "Q", Approval: true, Options: []string{"Approve", "Deny"}}, 0, "", true},
		{"connector write", store.PendingItem{Source: store.PendingSourceConnectorWrite, ConnectorWrite: &store.PendingConnectorWriteDetail{ProposalID: "p"}}, 0, "", true},
		{"quota failure", store.PendingItem{Source: store.PendingSourceTurnFailed}, 0, feishu.NoticeLockedFailure, false},
		{"question without its message", store.PendingItem{Source: store.PendingSourceQuestion, Title: "Q"}, 0, feishu.NoticeLockedViaAssistant, false},
	}
	for _, c := range cases {
		form, locked := noticeForm(c.item)
		count := 0
		if form != nil {
			count = len(form.Questions)
		}
		if count != c.questions || locked != c.locked || noticeTakesText(c.item) != c.text {
			t.Errorf("%s: form of %d questions, locked %q, text %v; want %d, %q, %v", c.name, count, locked, noticeTakesText(c.item), c.questions, c.locked, c.text)
		}
	}
	set, _ := noticeForm(cases[0].item)
	if !set.Questions[1].MultiSelect || !set.Questions[0].AllowOther || set.Questions[0].Choices[0].Label != "x" {
		t.Fatalf("assistant question set form = %+v", set)
	}
}

// The card answers an assistant's question set as the Web's Needs you card
// does: the same words reach the asking conversation, with the same
// selections. The card validates first, settles once, and a stranger's press
// is refused.
func TestNoticeFormAnswersAnAssistantQuestionAsTheWebDoes(t *testing.T) {
	t.Parallel()
	ask := map[string]any{"op": "ask", "questions": []map[string]any{
		{"question": "Which files?", "multiSelect": true, "options": []map[string]string{{"label": "Draft, v1"}, {"label": "Final"}}},
		{"question": "What next?", "options": []map[string]string{{"label": "Publish"}, {"label": "Review"}}},
		{"question": "When?", "options": []map[string]string{{"label": "Now"}, {"label": "Later"}}},
	}}
	asked := func(f needsYouFixture) store.PendingItem {
		if body, failed := f.needsYou(t, ask); failed {
			t.Fatalf("ask failed: %s", body)
		}
		list, _ := f.open(t)
		item, err := f.db.GetPendingItem(context.Background(), f.aliceID, list.Items[0].ID)
		if err != nil {
			t.Fatal(err)
		}
		return item
	}
	delivered := func(f needsYouFixture) (*store.AgentSessionInputSource, string) {
		messages := conversationInbox(t, f)
		if len(messages) != 1 || messages[0].InputSource == nil {
			t.Fatalf("inbox = %+v, want one answer", messages)
		}
		_, body, _ := strings.Cut(messages[0].Prompt, "\n")
		return messages[0].InputSource, body
	}

	web := newNeedsYouFixture(t)
	webItem := asked(web)
	answers := []string{"Draft, v1, Including figures", "Review", "Later"}
	if status, body := web.personPost(t, "/api/pending-items/"+webItem.ID+"/answer", map[string]any{
		"text": strings.Join(answers, "\n"), "answers": answers,
		"questionSelections": []store.ItemWaitSelection{{Indexes: []int{0}, Custom: "Including figures"}, {Indexes: []int{1}}, {Custom: "Later"}},
	}, "web"); status != http.StatusOK {
		t.Fatalf("web answer = %d %s", status, body)
	}
	webSource, webBody := delivered(web)

	card := newNeedsYouFixture(t)
	ctx := context.Background()
	item := asked(card)
	notice := sentCardNotice(t, card.server, item, "ask", "om_card_set")
	desk := feishuNoticeDesk{s: card.server}

	stranger := formPress(notice, "ev_stranger", nil)
	stranger.UserID = "someone_else"
	if _, err := desk.AnswerNotice(ctx, stranger); err == nil {
		t.Fatal("a stranger's press was settled")
	}
	if _, err := desk.AnswerNotice(ctx, formPress(notice, "ev_bad", map[int]feishu.NoticeQuestionAnswer{0: {Indexes: []int{7}}})); err == nil {
		t.Fatal("a choice the card never offered was settled")
	}
	missing, err := desk.AnswerNotice(ctx, formPress(notice, "ev_missing", map[int]feishu.NoticeQuestionAnswer{0: {Indexes: []int{0}}, 2: {Indexes: []int{1}}}))
	if err != nil {
		t.Fatal(err)
	}
	if missing.Problem == nil || *missing.Problem != (feishu.NoticeProblem{Question: 1, Reason: feishu.NoticeProblemMissing}) || missing.Notice.State != store.NoticeSent {
		t.Fatalf("a form without its second answer = %+v, want a problem on question 2 and the notice open", missing)
	}

	// The single choice is preselected on the card; the own words replace it.
	press := formPress(notice, "ev_answer", map[int]feishu.NoticeQuestionAnswer{
		0: {Indexes: []int{0}, Custom: " Including figures "}, 1: {Indexes: []int{1}}, 2: {Indexes: []int{0}, Custom: "Later"},
	})
	answered, err := desk.AnswerNotice(ctx, press)
	if err != nil {
		t.Fatal(err)
	}
	if answered.Outcome != feishu.NoticeAnswered || answered.Notice.State != store.NoticeAnswered ||
		answered.Notice.AnswerText != "1. Which files?：Draft, v1, Including figures\n2. What next?：Review\n3. When?：Later" {
		t.Fatalf("answered = %+v", answered)
	}
	press.PressID = "ev_again"
	if again, err := desk.AnswerNotice(ctx, press); err != nil || again.Notice.State != store.NoticeAnswered {
		t.Fatalf("a repeated press = %+v (%v), want the answered notice", again, err)
	}
	cardSource, cardBody := delivered(card)

	var webAnswers, cardAnswers []struct{ Question, Answer string }
	if json.Unmarshal([]byte(webBody), &webAnswers) != nil || json.Unmarshal([]byte(cardBody), &cardAnswers) != nil || !reflect.DeepEqual(webAnswers, cardAnswers) {
		t.Fatalf("model answers differ:\nweb  %s\ncard %s", webBody, cardBody)
	}
	if !reflect.DeepEqual(webSource.Answers, cardSource.Answers) || webSource.PersonWords != cardSource.PersonWords || webSource.NoticeKind != cardSource.NoticeKind {
		t.Fatalf("answer sources differ:\nweb  %+v\ncard %+v", webSource, cardSource)
	}
	stored, err := card.db.GetPendingItem(ctx, card.aliceID, item.ID)
	if err != nil || stored.State != store.PendingDone || stored.Answer != strings.Join(answers, "\n") || stored.AnsweredBy != store.PendingAnsweredByPerson {
		t.Fatalf("the item after the card's answer = %+v (%v)", stored, err)
	}
}

// A question answered on the Web before the card's press: the press ends the
// notice, and the card shows the answer given elsewhere.
func TestNoticeFormPressAfterAnAnswerElsewhere(t *testing.T) {
	t.Parallel()
	f := newNeedsYouFixture(t)
	ctx := context.Background()
	item, _, err := f.server.recordPendingItem(ctx, store.PendingItem{
		UserID: f.aliceID, WorkspaceID: f.conversation.WorkspaceID, SessionID: f.conversation.ID,
		Source: store.PendingSourceAssistantQuestion, Key: "elsewhere", Title: "What next?", Excerpt: "What next?",
		Context: "The draft is ready.", Handler: store.PendingHandlerPerson,
	})
	if err != nil {
		t.Fatal(err)
	}
	notice := sentCardNotice(t, f.server, item, "ask", "om_card_elsewhere")
	desk := feishuNoticeDesk{s: f.server}
	facts, err := desk.NoticeFacts(ctx, notice)
	if err != nil || facts.Form == nil || len(facts.Form.Questions) != 1 || facts.Context != "The draft is ready." {
		t.Fatalf("open facts = %+v (%v), want a one-question form and the item's background", facts, err)
	}
	if status, body := f.personPost(t, "/api/pending-items/"+item.ID+"/answer", map[string]any{"text": "Publish it"}, "web"); status != http.StatusOK {
		t.Fatalf("web answer = %d %s", status, body)
	}
	late, err := desk.AnswerNotice(ctx, formPress(notice, "ev_late", map[int]feishu.NoticeQuestionAnswer{0: {Custom: "Wait"}}))
	if err != nil {
		t.Fatal(err)
	}
	if late.Notice.State != store.NoticeSuperseded || late.Outcome != feishu.NoticeUnsettled {
		t.Fatalf("a press after the web's answer = %+v, want the notice superseded", late)
	}
	facts, err = desk.NoticeFacts(ctx, late.Notice)
	if err != nil || facts.Answer != "Publish it" || facts.Form != nil {
		t.Fatalf("closed facts = %+v (%v), want the web's answer", facts, err)
	}
	if card := feishu.BuildNoticeCard(late.Notice, facts, feishu.NoticeView{}, "zh"); !strings.Contains(card, "已在别处回答：Publish it") || strings.Contains(card, "notice_answer") {
		t.Fatalf("the card after an answer elsewhere = %s", card)
	}
	if messages := conversationInbox(t, f); len(messages) != 1 || strings.Contains(messages[0].Prompt, "Wait") {
		t.Fatalf("inbox = %+v, want only the web's answer", messages)
	}
}

// A chat question's set is answered from the card with the reply envelope the
// chat's own card sends: every question in one message.
func TestNoticeFormAnswersAChatQuestionSet(t *testing.T) {
	t.Parallel()
	f, agent := itemNoticeFixture(t, "question")
	ctx := context.Background()
	item := f.questionItem(agent, "q_set", false, "Left", "Right")
	item.Questions = []store.AgentQuestion{
		{Title: "Which way q_set?", Options: []string{"Left", "Right"}},
		{Title: "Which apps?", Options: []string{"Mail", "Maps", "Music"}, MultiSelect: true},
	}
	stored, _, err := f.server.store.RecordPendingItem(ctx, item)
	if err != nil {
		t.Fatal(err)
	}
	notice := sentCardNotice(t, f.server, stored, "question", "om_card_q_set")
	answered, err := feishuNoticeDesk{s: f.server}.AnswerNotice(ctx, formPress(notice, "ev_set", map[int]feishu.NoticeQuestionAnswer{
		0: {Indexes: []int{1}}, 1: {Indexes: []int{2, 0}},
	}))
	if err != nil || answered.Outcome != feishu.NoticeAnswered {
		t.Fatalf("answer = %+v (%v)", answered, err)
	}
	want, err := questionSetReply(stored.MessageID, stored.Questions, []string{"Right", "Mail, Music"}, 0)
	if err != nil {
		t.Fatal(err)
	}
	queue, err := f.server.store.ChatQueue(ctx, "ws_pending", f.session.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(queue.Items) != 1 || strings.TrimSpace(queue.Items[0].Text) != strings.TrimSpace(want) {
		t.Fatalf("the chat queue = %+v, want the set's reply envelope %q", queue.Items, want)
	}
}

// A structured wait is answered from the card as the Web answers it: its
// selection reaches the item's follower, and own words it does not take are a
// problem on the card.
func TestNoticeFormAnswersAnItemWaitAsTheWebDoes(t *testing.T) {
	t.Parallel()
	f := newAssistantFixture(t)
	ctx := context.Background()
	agent := defaultAssistantOf(t, f.server, f.aliceID)
	session := f.startSession(t, "ws_alice", "", itemWaitWords)
	token := f.mint(t, session.ID)
	const prompt = "Next batch?\nChoose the ones to rerun."
	plan := waitingPlan(prompt)
	plan["waitQuestion"] = map[string]any{"choices": []map[string]any{{"label": "Batch A"}, {"label": "Batch B"}}, "multiSelect": true, "allowOther": false}
	added, message, failed := f.updateItem(t, token, "add", map[string]any{"text": "Rerun the batch", "quote": "which batch before you rerun"})
	if failed {
		t.Fatalf("add: %s", message)
	}
	putLegacyWait(t, f, agent.ID, added.Item.ID, plan)
	if _, message, failed := f.updateItem(t, token, "claim", map[string]any{"id": added.Item.ID}); failed {
		t.Fatalf("claim: %s", message)
	}
	f.server.reconcileItemWaits(ctx, f.aliceID)
	open := itemWaitEntries(t, f, store.PendingOpen)
	if len(open) != 1 {
		t.Fatalf("open waits = %+v", open)
	}
	notice := sentCardNotice(t, f.server, open[0], "ask", "om_card_wait")
	desk := feishuNoticeDesk{s: f.server}
	facts, err := desk.NoticeFacts(ctx, notice)
	if err != nil || facts.Item != "Rerun the batch" || facts.Form == nil || facts.Form.Questions[0].AllowOther || !facts.Form.Questions[0].MultiSelect {
		t.Fatalf("facts = %+v (%v), want the item and a multi-select form without own words", facts, err)
	}
	refused, err := desk.AnswerNotice(ctx, formPress(notice, "ev_other", map[int]feishu.NoticeQuestionAnswer{0: {Custom: "Anything else"}}))
	if err != nil || refused.Problem == nil || refused.Problem.Reason != feishu.NoticeProblemNoOther {
		t.Fatalf("own words on a wait without other = %+v (%v), want a problem", refused, err)
	}
	answered, err := desk.AnswerNotice(ctx, formPress(notice, "ev_wait", map[int]feishu.NoticeQuestionAnswer{0: {Indexes: []int{1, 0}}}))
	if err != nil || answered.Outcome != feishu.NoticeAnswered || answered.Notice.AnswerText != "Batch A, Batch B" {
		t.Fatalf("answer = %+v (%v)", answered, err)
	}
	messages, err := f.server.store.SessionInboxItems(ctx, session.ID, time.Now().Add(-time.Hour), 50)
	if err != nil {
		t.Fatal(err)
	}
	delivered := 0
	for _, message := range messages {
		if strings.HasSuffix(message.Prompt, "Their answer:\nBatch A, Batch B") && strings.Contains(message.Prompt, "indexes (zero-based): [0 1]") {
			delivered++
			source := message.InputSource
			if source == nil || len(source.Answers) != 1 || strings.Join(source.Answers[0].Options, ", ") != "Batch A, Batch B" || source.Answers[0].Answer != "" {
				t.Fatalf("answer source = %+v", source)
			}
		}
	}
	if delivered != 1 {
		t.Fatalf("delivered %d structured answers, want 1: %+v", delivered, messages)
	}
}

// A card answer takes the Web's path, refusals included: an item no session
// follows whose computer cannot start its conversation (no bubblewrap) refuses
// the answer with a 409. The card shows why in red, the notice and the entry
// stay open, and once the Worker can, the same card answers it.
func TestNoticeFormShowsTheRefusalWhileTheComputerCannotStartTheConversation(t *testing.T) {
	t.Parallel()
	f := newDigestFixture(t)
	ctx := context.Background()
	agent := defaultAssistantOf(t, f.server, f.aliceID)
	listItem := addConversationItem(t, f, agent, f.aliceID, "Rotate the staging certificates", store.PersonalAgentItemOwnerAssistant)
	listItem.Plan = &store.PersonalAgentItemPlan{Mode: "record", Progress: "waiting", WaitingOn: store.ItemWaitingOnPerson, WaitingFor: "Rotate them now or after the release?"}
	if _, err := f.db.SavePersonalAgentItem(ctx, store.PersonalAgentActorFoundry, listItem); err != nil {
		t.Fatal(err)
	}
	f.server.reconcileItemWaits(ctx, f.aliceID)
	pending, err := f.db.ListPendingItems(ctx, f.aliceID, []string{store.PendingOpen}, "", 50)
	if err != nil {
		t.Fatal(err)
	}
	waits := slices.DeleteFunc(pending, func(entry store.PendingItem) bool { return entry.Source != store.PendingSourceItemWait })
	if len(waits) != 1 {
		t.Fatalf("open waits = %+v", waits)
	}
	entry := waits[0]
	notice := sentCardNotice(t, f.server, entry, "ask", "om_card_no_sandbox")
	conn := f.server.hub.connectionFor(agent.HomeDeviceID)
	conn.registrationMu.Lock()
	capabilities := conn.registration.Capabilities
	conn.registration.Capabilities = slices.DeleteFunc(slices.Clone(capabilities), func(capability string) bool {
		return capability == store.DaemonCapabilityReadOnlyAssistantItemSessions
	})
	conn.registrationMu.Unlock()
	desk := feishuNoticeDesk{s: f.server}
	const words = "After the release."

	refused, err := desk.AnswerNotice(ctx, formPress(notice, "ev_no_sandbox", map[int]feishu.NoticeQuestionAnswer{0: {Custom: words}}))
	if err != nil || refused.Outcome == feishu.NoticeAnswered || refused.Problem == nil || refused.Problem.Reason != feishu.NoticeProblemRefused ||
		!strings.Contains(refused.Problem.Detail, "bubblewrap") || refused.Notice.State != store.NoticeSent {
		t.Fatalf("answer = %+v (%v), want a refusal naming the sandbox and the notice still open", refused, err)
	}
	if open, err := f.db.GetPendingItem(ctx, f.aliceID, entry.ID); err != nil || open.State != store.PendingOpen {
		t.Fatalf("entry = %+v (%v), want it still open", open, err)
	}
	facts, err := desk.NoticeFacts(ctx, refused.Notice)
	if err != nil || facts.Form == nil {
		t.Fatalf("facts = %+v (%v), want the form still offered", facts, err)
	}
	card := feishu.BuildNoticeCard(refused.Notice, facts, feishu.NoticeView{Problem: refused.Problem}, "en")
	if !strings.Contains(card, `\u003cfont color='red'\u003eNot delivered; this still waits on you: no conversation follows this item`) || !strings.Contains(card, "bubblewrap") || !strings.Contains(card, "notice_form") {
		t.Fatalf("card = %s, want the refusal in red above the form", card)
	}

	conn.registrationMu.Lock()
	conn.registration.Capabilities = capabilities
	conn.registrationMu.Unlock()
	answered, err := desk.AnswerNotice(ctx, formPress(notice, "ev_sandbox_back", map[int]feishu.NoticeQuestionAnswer{0: {Custom: words}}))
	if err != nil || answered.Outcome != feishu.NoticeAnswered || answered.Problem != nil || answered.Notice.AnswerText != words {
		t.Fatalf("answer = %+v (%v), want it answered once the Worker can", answered, err)
	}
	run := f.daemon.nextChatRun()
	if source := run.Session.Input.InputSource; source == nil || source.PersonWords != words {
		t.Fatalf("new item conversation = %+v, want the card's answer as its input", run.Session)
	}
}
