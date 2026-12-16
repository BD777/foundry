package feishu

import (
	"context"
	"encoding/json"
	"os"
	"reflect"
	"strings"
	"testing"

	"github.com/foundry-dev/foundry/apps/server/internal/feishuevents"
	"github.com/foundry-dev/foundry/apps/server/internal/feishuevents/feishueventstest"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// oneChoiceForm is a single-choice question with own words allowed (mockup a).
func oneChoiceForm() *NoticeForm {
	return &NoticeForm{Questions: []NoticeQuestion{{
		Title: "确认 openlark 已生效新版后，这件事接下来怎么处理？",
		Choices: []NoticeChoice{
			{Label: "网页已正常生效新版，先结项", Description: "确认网页版已生效新版，直接结项收口"},
			{Label: "挑一个 nwverse 贡献方向继续开做", Description: "从已梳理的方向里挑一个继续开工"},
			{Label: "网页还是旧版，帮我清 data/releases"},
		},
		AllowOther: true, Recommended: []int{0},
	}}}
}

// twoQuestionForm asks a multi-select and a single-choice question (mockup b).
func twoQuestionForm() *NoticeForm {
	return &NoticeForm{Questions: []NoticeQuestion{
		{
			Title:       "剩下这些荣耀 AI 工具哪些也停用？",
			Choices:     []NoticeChoice{{Label: "YOYO助理/语音", Description: "停用后语音唤醒不可用"}, {Label: "智慧视觉扫一扫"}, {Label: "荣耀全局搜索"}},
			MultiSelect: true, AllowOther: true,
		},
		{
			Title:      "熄屏显示要一起去掉吗？",
			Choices:    []NoticeChoice{{Label: "保留 AOD（推荐）"}, {Label: "也停用 AOD"}},
			AllowOther: true, Recommended: []int{0},
		},
	}}
}

// formNotice is a sent ask notice whose card carries a form.
func formNotice() store.PersonNotice {
	notice := openNotice("ask")
	notice.Options, notice.AllowFreeText = nil, false
	notice.Title = "确认 openlark 已生效新版后，这件事接下来怎么处理？"
	notice.State, notice.ProviderMessageID = store.NoticeSent, "card_form"
	return notice
}

// elementsOf lists a card's body elements, and those of its form.
func elementsOf(t *testing.T, card string) (body []map[string]any, form []map[string]any) {
	t.Helper()
	tree := noticeTestCard(t, card)
	for _, raw := range tree["body"].(map[string]any)["elements"].([]any) {
		element := raw.(map[string]any)
		body = append(body, element)
		if element["tag"] == "form" {
			for _, field := range element["elements"].([]any) {
				form = append(form, field.(map[string]any))
			}
		}
	}
	return body, form
}

// One single-choice question: one tap per choice (the recommended one
// filled), the choices listed with what they mean, a box for own words in a
// form, and Foundry as a link.
func TestNoticeFormOfOneSingleChoiceQuestion(t *testing.T) {
	t.Parallel()
	card := BuildNoticeCard(formNotice(), NoticeFacts{Assistant: "默认助理", Context: "OpenLark 两台机器都已切到最新镜像。", Form: oneChoiceForm()}, NoticeView{}, "zh")
	body, form := elementsOf(t, card)
	var choices []map[string]any
	for _, element := range body {
		if element["tag"] == "button" && element["behaviors"].([]any)[0].(map[string]any)["type"] == "callback" {
			choices = append(choices, element)
		}
	}
	if len(choices) != 3 || choices[0]["type"] != "primary_filled" || choices[1]["type"] != "default" || choices[0]["width"] != "fill" {
		t.Fatalf("choice buttons = %+v", choices)
	}
	value := choices[2]["behaviors"].([]any)[0].(map[string]any)["value"].(map[string]any)
	if value["option"] != "2" || value["form"] != "1" || value["op"] != cardActionNotice || value["noticeId"] != "pn_1" {
		t.Fatalf("third choice's value = %+v", value)
	}
	if len(form) != 2 || form[0]["name"] != "q0_other" || form[0]["input_type"] != "multiline_text" || form[1]["form_action_type"] != "submit" {
		t.Fatalf("own-words form = %+v", form)
	}
	for _, want := range []string{"1. **网页已正常生效新版，先结项**：确认网页版已生效新版", "OpenLark 两台机器", `"type":"primary_text"`, "在 Foundry 打开"} {
		if !strings.Contains(card, want) {
			t.Fatalf("card lacks %s:\n%s", want, card)
		}
	}
	if strings.Contains(card, `"name":"reply"`) {
		t.Fatalf("a form card still has the note box: %s", card)
	}
}

// Two questions: one form, a picker each (several for a multi-select, the
// recommended choice preselected), an own-words box each, one submit.
func TestNoticeFormOfTwoQuestions(t *testing.T) {
	t.Parallel()
	notice := formNotice()
	notice.Title = "剩下这些荣耀 AI 工具哪些也停用？"
	card := BuildNoticeCard(notice, NoticeFacts{Assistant: "默认助理", Form: twoQuestionForm()}, NoticeView{}, "zh")
	_, form := elementsOf(t, card)
	tags := []string{}
	for _, field := range form {
		tags = append(tags, field["tag"].(string))
	}
	want := []string{"markdown", "multi_select_static", "input", "markdown", "select_static", "input", "button"}
	if !reflect.DeepEqual(tags, want) {
		t.Fatalf("form fields = %v, want %v", tags, want)
	}
	if form[1]["name"] != "q0" || form[1]["selected_values"] != nil || form[4]["name"] != "q1" || form[4]["initial_option"] != "0" || form[5]["name"] != "q1_other" {
		t.Fatalf("pickers = %+v, %+v, %+v", form[1], form[4], form[5])
	}
	if !strings.Contains(card, "**1. 剩下这些荣耀 AI 工具哪些也停用？**") || !strings.Contains(card, "**2. 熄屏显示要一起去掉吗？**") {
		t.Fatalf("questions are not numbered:\n%s", card)
	}
	if strings.Count(card, `"form_action_type":"submit"`) != 1 {
		t.Fatalf("want one submit:\n%s", card)
	}

	problem := BuildNoticeCard(notice, NoticeFacts{Form: twoQuestionForm()}, NoticeView{Problem: &NoticeProblem{Question: 1, Reason: NoticeProblemMissing}}, "zh")
	if !strings.Contains(problem, "第 2 题还没有回答。") {
		t.Fatalf("problem card = %s", problem)
	}
}

// Answered with several answers: each on its line, no controls. A card that
// cannot answer says why in one line and offers Foundry as its action.
func TestNoticeFormAnsweredAndLockedCards(t *testing.T) {
	t.Parallel()
	answered := formNotice()
	answered.State, answered.AnswerText = store.NoticeAnswered, "1. 剩下这些荣耀 AI 工具哪些也停用？：YOYO助理/语音, 荣耀全局搜索\n2. 熄屏显示要一起去掉吗？：保留 AOD（推荐）"
	card := BuildNoticeCard(answered, NoticeFacts{Form: twoQuestionForm()}, NoticeView{}, "zh")
	if !strings.Contains(card, "已处理，你的回答：\\n1. 剩下这些") || strings.Contains(card, "notice_answer") || strings.Contains(card, `"tag":"form"`) {
		t.Fatalf("answered card = %s", card)
	}

	locked := BuildNoticeCard(formNotice(), NoticeFacts{Locked: NoticeLockedFailure}, NoticeView{}, "zh")
	if !strings.Contains(locked, "这件事要在 Foundry 里处理") || strings.Contains(locked, "notice_answer") || strings.Contains(locked, `"primary_text"`) {
		t.Fatalf("locked card = %s", locked)
	}
}

// A long context shows its first lines and folds the whole under them.
func TestNoticeFormFoldsALongContext(t *testing.T) {
	t.Parallel()
	context := "第一行\n第二行\n第三行\n第四行只在完整背景里"
	card := BuildNoticeCard(formNotice(), NoticeFacts{Context: context, Form: oneChoiceForm()}, NoticeView{}, "zh")
	if !strings.Contains(card, `"tag":"collapsible_panel"`) || !strings.Contains(card, "第四行只在完整背景里") || !strings.Contains(card, "完整背景") {
		t.Fatalf("card = %s", card)
	}
}

// A form's values become answers by question; a value the card never offered reads as -1.
func TestNoticeFormAnswersReadTheFormValues(t *testing.T) {
	t.Parallel()
	got := noticeFormAnswers(map[string]any{
		"q0": "1", "q1": []any{"0", "2"}, "q1_other": "也停用相机", "q2": "x", "reply": "ignored",
	})
	want := map[int]NoticeQuestionAnswer{
		0: {Indexes: []int{1}}, 1: {Indexes: []int{0, 2}, Custom: "也停用相机"}, 2: {Indexes: []int{-1}},
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("answers = %+v, want %+v", got, want)
	}
}

// pressForm submits the notice card's form, by operator in chat.
func (f assistantFixture) pressForm(eventID, operator string, value map[string]string, form map[string]any) {
	payload := feishueventstest.EventPayload("cli_x", eventID, cardActionTriggered, map[string]any{
		"operator": map[string]string{"open_id": operator},
		"action":   map[string]any{"tag": "button", "value": value, "form_value": form},
		"context":  map[string]string{"open_message_id": "card_form", "open_chat_id": "oc_dm"},
	})
	f.manager.HandleEvent(context.Background(), feishuevents.Event{AppID: "cli_x", ID: eventID, Type: cardActionTriggered, Payload: json.RawMessage(payload)})
}

// formDesk answers a form press with a problem first, then the answer.
type formDesk struct {
	fakeNoticeDesk
}

func (d *formDesk) NoticeFacts(context.Context, store.PersonNotice) (NoticeFacts, error) {
	return NoticeFacts{Assistant: "默认助理", Form: twoQuestionForm()}, nil
}

func (d *formDesk) AnswerNotice(_ context.Context, press NoticePress) (NoticeAnswer, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.presses = append(d.presses, press)
	if _, ok := press.Answers[1]; !ok {
		return NoticeAnswer{Notice: d.notice, Outcome: NoticeUnsettled, Problem: &NoticeProblem{Question: 1, Reason: NoticeProblemMissing}}, nil
	}
	d.notice.State, d.notice.AnswerText = store.NoticeAnswered, "1. A：x\n2. B：y"
	return NoticeAnswer{Notice: d.notice, Outcome: NoticeAnswered}, nil
}

// A form submit by the paired person reaches Foundry with its answers, and
// the card shows the problem or the answer; a stranger's submit reaches nothing.
func TestNoticeFormSubmitReachesFoundry(t *testing.T) {
	t.Parallel()
	f := newAssistantFixture(t)
	desk := &formDesk{}
	desk.notice = formNotice()
	f.manager.Notices = desk
	value := map[string]string{"foundry": cardActionMarker, "op": cardActionNotice, "noticeId": "pn_1", "option": "", "form": "1"}

	f.pressForm("ev_stranger", "ou_stranger", value, map[string]any{"q0": []any{"0"}, "q1": "1"})
	f.pressForm("ev_half", "ou_person", value, map[string]any{"q0": []any{"0"}})
	if patch := waitForPatches(t, f.bot, 1)[0]; !strings.Contains(patch.card, "第 2 题还没有回答。") || !strings.Contains(patch.card, `"tag":"form"`) {
		t.Fatalf("the card after a half answer = %s", patch.card)
	}
	f.pressForm("ev_full", "ou_person", value, map[string]any{"q0": []any{"0", "2"}, "q1": "1", "q1_other": " "})
	if patch := waitForPatches(t, f.bot, 1)[0]; !strings.Contains(patch.card, "已处理，你的回答：") || strings.Contains(patch.card, `"tag":"form"`) {
		t.Fatalf("the card after the answer = %s", patch.card)
	}
	if desk.pressCount() != 2 {
		t.Fatalf("presses = %+v, want the person's two (no stranger)", desk.presses)
	}
	full := desk.presses[1]
	if !full.Form || !reflect.DeepEqual(full.Answers, map[int]NoticeQuestionAnswer{0: {Indexes: []int{0, 2}}, 1: {Indexes: []int{1}, Custom: " "}}) {
		t.Fatalf("the full press = %+v", full)
	}
}

// TestNoticeFormMockups writes the mockup cards for review when
// FOUNDRY_NOTICE_MOCKUPS names a directory.
func TestNoticeFormMockups(t *testing.T) {
	dir := os.Getenv("FOUNDRY_NOTICE_MOCKUPS")
	if dir == "" {
		t.Skip("FOUNDRY_NOTICE_MOCKUPS is not set")
	}
	facts := NoticeFacts{Assistant: "默认助理", Project: "OpenLark", Context: "OpenLark 开发机与 NAS 均已切到最新镜像 sha-1ca43fb 并稳定运行。\n不回复则维持现状，不改动任何线上配置。", Form: oneChoiceForm()}
	answered := formNotice()
	answered.State, answered.AnswerText = store.NoticeAnswered, "1. 剩下这些荣耀 AI 工具哪些也停用？：YOYO助理/语音, 荣耀全局搜索\n2. 熄屏显示要一起去掉吗？：保留 AOD（推荐）"
	two := formNotice()
	two.Title = "剩下这些荣耀 AI 工具哪些也停用？"
	answered.Title = two.Title
	for name, card := range map[string]string{
		"a-single-choice.json": BuildNoticeCard(formNotice(), facts, NoticeView{}, "zh"),
		"b-two-questions.json": BuildNoticeCard(two, NoticeFacts{Assistant: "默认助理", Project: "手机清理", Context: "豆包保留；负一屏/锁屏画报已停。", Form: twoQuestionForm()}, NoticeView{}, "zh"),
		"c-answered.json":      BuildNoticeCard(answered, NoticeFacts{Assistant: "默认助理", Project: "手机清理"}, NoticeView{}, "zh"),
	} {
		if err := os.WriteFile(dir+"/"+name, []byte(card), 0o644); err != nil {
			t.Fatal(err)
		}
	}
}
