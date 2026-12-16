package feishu

import (
	"encoding/json"
	"fmt"
	"slices"
	"strconv"
	"strings"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
	"github.com/foundry-dev/foundry/apps/server/internal/textcut"
)

// A notice card is how the person hears of an item that waits for them
// (DEV-300): a card in their direct chat with the Foundry bot, with the item's
// question, its context, the choices, a note box, and a way to open the item.
// Its buttons and note box answer the notice; once it is answered or superseded
// the card shows that instead.

// noticeTexts are the card's words, [Chinese, English] (noticeText).
var noticeTexts = map[string][2]string{
	"kindQuestion":         {"需要你决定", "Needs your decision"},
	"kindApproval":         {"需要你批准", "Needs your approval"},
	"kindAsk":              {"助理问你", "Your assistant asks"},
	"kindHandOver":         {"交给你处理", "Handed to you"},
	"kindAttention":        {"事项需要你看一下", "An item needs a look"},
	"context":              {"背景", "Context"},
	"situation":            {"情况", "What happened"},
	"command":              {"要做的事", "What it will do"},
	"chosen":               {"已处理：你选了 %s", "Done: you chose %s"},
	"replied":              {"已处理：%s", "Done: %s"},
	"closed":               {"已在别处处理", "Handled elsewhere"},
	"noted":                {"已记为补充说明：%s。还没有决定，仍可点按钮决定。", "Noted: %s. Not decided yet; the buttons still work."},
	"unsettled":            {"没能记下这次回答，请再点一次，或在 Foundry 中处理。", "Couldn't record that answer. Press again or handle it in Foundry."},
	"placeholder":          {"补充说明", "Add a note"},
	"send":                 {"发送", "Send"},
	"open":                 {"在 Foundry 打开", "Open in Foundry"},
	"openItem":             {"打开事项", "Open the item"},
	"item":                 {"事项", "Item"},
	"moreContext":          {"完整背景", "Full context"},
	"elsewhere":            {"已在别处回答：%s", "Answered elsewhere: %s"},
	"repliedMany":          {"已处理，你的回答：", "Done. Your answers:"},
	"submit":               {"提交回答", "Submit"},
	"pickOne":              {"选择一项", "Pick one"},
	"pickSome":             {"可多选", "Pick any"},
	"yourAnswer":           {"你的回答", "Your answer"},
	"otherAnswer":          {"其他回答", "Another answer"},
	"otherInstead":         {"或写下你的回答（填写后以此为准）", "Or write your own answer (used instead)"},
	"otherBeside":          {"补充你的回答（可选）", "Add your own answer (optional)"},
	"problem_missing":      {"请先选择或写下回答。", "Pick or write an answer first."},
	"problem_missing_n":    {"第 %d 题还没有回答。", "Question %d has no answer yet."},
	"problem_too_long":     {"回答太长了，请控制在 2000 字以内。", "That answer is too long; keep it under 2000 characters."},
	"problem_too_long_n":   {"第 %d 题的回答太长了，请控制在 2000 字以内。", "The answer to question %d is too long; keep it under 2000 characters."},
	"problem_no_other":     {"这道题只能从选项里选。", "This question takes one of its choices only."},
	"problem_no_other_n":   {"第 %d 题只能从选项里选。", "Question %d takes one of its choices only."},
	"problem_refused":      {"没能交给助理，事项仍待你处理：%s", "Not delivered; this still waits on you: %s"},
	"locked_failure":       {"这件事要在 Foundry 里处理：换一个账号，或等额度恢复。", "Handle this in Foundry: switch accounts or wait for the quota."},
	"locked_via_assistant": {"这个问题由助理转交：直接在这个对话里回复助理，它会转达。", "Your assistant passed this on: reply to it in this chat and it will forward your answer."},
	"locked_channel":       {"这个问题来自外部渠道的对话，只能在那个渠道里回答。", "This question came from a conversation in another channel; answer it there."},
	"locked_foundry":       {"这类请求不能在卡片里回答，请在 Foundry 中处理。", "This request can't be answered in the card; handle it in Foundry."},
}

// noticeContextLines and noticeContextRunes bound the context an item adds:
// two or three lines of its own words.
const (
	noticeContextLines = 3
	noticeContextRunes = 240
	noticeCommandRunes = 600
	noticeTitleRunes   = 200
	// noticeFullContextRunes bounds the folded whole context, noticeItemRunes
	// the item a wait is about, noticeAnswerRunes the answers an answered
	// card shows.
	noticeFullContextRunes = 2000
	noticeItemRunes        = 120
	noticeAnswerRunes      = 1200
)

// noticeFormField names the note box's value in the card's form.
const noticeFormField = "reply"

// noticeText is noticeTexts' key in language ("zh" or "en"), with args filled in.
func noticeText(language, key string, args ...any) string {
	index := 0
	if language == "en" {
		index = 1
	}
	text := noticeTexts[key][index]
	if len(args) > 0 {
		return fmt.Sprintf(text, args...)
	}
	return text
}

// NoticeFacts is what a notice card shows beside the notice's own question:
// whose assistant asks, about which project, and the item's context.
type NoticeFacts struct {
	// Assistant and Project name the assistant and the project of the item.
	Assistant string
	Project   string
	// Context is the item's own words: a hand-over's note, a helper's
	// question context, an ask's question.
	Context string
	// Command is what an approval asks the person to allow, shown as code.
	Command string
	// Item is the list item a wait is about.
	Item string
	// Form is how the card answers the item in place; nil when its answer is
	// an approval's buttons and note, or when Locked says why it cannot.
	Form *NoticeForm
	// Locked is why the card cannot answer the item (NoticeLocked*).
	Locked string
	// Answer is what the item was answered with elsewhere, once it is closed.
	Answer string
}

// NoticeView is the part of a notice card that is not the notice's own state:
// what the person's last press left on it while the notice is still open.
type NoticeView struct {
	// Note is text the person typed on an approval: information, not a decision.
	Note string
	// Unsettled says the last press could not be recorded.
	Unsettled bool
	// Problem says why the last submitted form was not taken.
	Problem *NoticeProblem
}

// BuildNoticeCard renders a notice in language ("zh" or "en"): the card while
// it waits for an answer, and what became of it once it is answered or superseded.
func BuildNoticeCard(notice store.PersonNotice, facts NoticeFacts, view NoticeView, language string) string {
	say := func(key string, args ...any) string { return noticeText(language, key, args...) }
	header := []string{say(noticeKindKey(notice.Kind))}
	if facts.Assistant != "" {
		header = append(header, facts.Assistant)
	}
	if facts.Project != "" {
		header = append(header, facts.Project)
	}
	title := textcut.Excerpt(notice.Title, noticeTitleRunes)
	switch notice.State {
	case store.NoticeAnswered:
		return buildNoticeCardJSON(strings.Join(header, " · "), "green", []CardElement{
			markdownElement("**" + title + "**\n\n" + answeredLine(notice, language)),
		})
	case store.NoticeSuperseded:
		closed := say("closed")
		if facts.Answer != "" {
			closed = say("elsewhere", textcut.Excerpt(facts.Answer, noticeAnswerRunes))
		}
		return buildNoticeCardJSON(strings.Join(header, " · "), "grey", []CardElement{
			markdownElement("**" + title + "**\n\n" + closed),
		})
	}
	contextKey, openKey := "context", "open"
	if notice.Kind == "attention" {
		// An item's attention (DEV-422): what happened to it and what was
		// tried already; its button opens the item itself.
		contextKey, openKey = "situation", "openItem"
	}
	body := "**" + title + "**"
	if facts.Item != "" {
		body += "\n<font color='grey'>" + say("item") + "：" + textcut.Excerpt(firstLines(facts.Item, 1), noticeItemRunes) + "</font>"
	}
	shortContext := ""
	if context := firstLines(facts.Context, noticeContextLines); context != "" {
		shortContext = textcut.Excerpt(context, noticeContextRunes)
		body += "\n\n" + say(contextKey) + "：\n" + shortContext
	}
	if facts.Command != "" {
		body += "\n\n" + say("command") + "：\n" + fencedCode(textcut.Excerpt(facts.Command, noticeCommandRunes))
	}
	if view.Note != "" {
		body += "\n\n" + say("noted", textcut.Excerpt(view.Note, noticeContextRunes))
	}
	if view.Unsettled {
		body += "\n\n" + say("unsettled")
	}
	open := noticeIsOpen(notice.State)
	if open && view.Problem != nil {
		questions := 1
		if facts.Form != nil {
			questions = len(facts.Form.Questions)
		}
		body += "\n\n<font color='red'>" + problemLine(*view.Problem, questions, language) + "</font>"
	}
	if open && facts.Form == nil && facts.Locked != "" {
		body += "\n\n<font color='grey'>" + say("locked_"+facts.Locked) + "</font>"
	}
	elements := []CardElement{markdownElement(body)}
	if full := strings.TrimSpace(facts.Context); shortContext != "" && full != shortContext {
		elements = append(elements, contextPanel(say("moreContext"), textcut.Excerpt(full, noticeFullContextRunes)))
	}
	answers := false
	if open {
		switch {
		case facts.Form != nil:
			elements = append(elements, noticeFormElements(notice.ID, notice.Title, *facts.Form, language)...)
			answers = true
		case facts.Locked == "":
			actions := noticeActions(notice, language)
			elements = append(elements, actions...)
			answers = len(actions) > 0
		}
	}
	if notice.Link != "" {
		elements = append(elements, openButtonRow(say(openKey), notice.Link, answers))
	}
	return buildNoticeCardJSON(strings.Join(header, " · "), noticeTemplate(notice.Kind), elements)
}

// contextPanel is the item's whole context, folded under the short one.
func contextPanel(title, content string) CardElement {
	return map[string]any{
		"tag": "collapsible_panel", "expanded": false,
		"header": map[string]any{
			"title":         map[string]string{"tag": "markdown", "content": "<font color='grey'>" + title + "</font>"},
			"icon":          map[string]any{"tag": "standard_icon", "token": "down-small-ccm_outlined", "color": "grey", "size": "16px 16px"},
			"icon_position": "right", "icon_expanded_angle": -180,
		},
		"elements": []CardElement{markdownElement(content)},
	}
}

// answeredLine says what the person chose, or what they wrote.
func answeredLine(notice store.PersonNotice, language string) string {
	answer := notice.AnswerText
	if strings.Contains(strings.TrimSpace(answer), "\n") {
		return noticeText(language, "repliedMany") + "\n" + textcut.Excerpt(answer, noticeAnswerRunes)
	}
	if slices.ContainsFunc(notice.Options, func(option store.PersonNoticeOption) bool { return option.Label == answer }) {
		return noticeText(language, "chosen", answer)
	}
	return noticeText(language, "replied", textcut.Excerpt(answer, noticeAnswerRunes))
}

// noticeIsOpen reports whether a notice still takes presses: sent or on its way.
func noticeIsOpen(state string) bool {
	return slices.Contains(store.NoticeActiveStates, state)
}

// noticeActions are the choices and the note box of an open notice: one button
// per option, then the note box when the person may write any text.
func noticeActions(notice store.PersonNotice, language string) []CardElement {
	var actions []CardElement
	if len(notice.Options) > 0 {
		buttons := make([]CardElement, 0, len(notice.Options))
		for index, option := range notice.Options {
			kind := "default"
			if index == 0 {
				kind = "primary_filled"
			}
			buttons = append(buttons, cardButton(option.Label, kind, map[string]string{
				"op": cardActionNotice, "noticeId": notice.ID, "option": strconv.Itoa(index),
			}))
		}
		actions = append(actions, cardButtons(buttons...))
	}
	if notice.AllowFreeText {
		actions = append(actions, noticeReplyForm(notice.ID, language))
	}
	return actions
}

// noticeReplyForm is the note box: an input and the button that sends it. The
// button's press carries the input's value in the form.
func noticeReplyForm(noticeID, language string) CardElement {
	return map[string]any{
		"tag":  "form",
		"name": "notice_reply",
		"elements": []any{
			map[string]any{
				"tag":         "input",
				"name":        noticeFormField,
				"placeholder": map[string]string{"tag": "plain_text", "content": noticeText(language, "placeholder")},
			},
			map[string]any{
				"tag":              "button",
				"name":             "notice_send",
				"text":             map[string]string{"tag": "plain_text", "content": noticeText(language, "send")},
				"type":             "primary",
				"form_action_type": "submit",
				"behaviors": []map[string]any{{"type": "callback", "value": map[string]string{
					"foundry": cardActionMarker, "op": cardActionNotice, "noticeId": noticeID, "option": "",
				}}},
			},
		},
	}
}

// openButtonRow is the button that opens the item in Foundry: beside answer
// controls a link-styled one, else the card's one action.
func openButtonRow(text, link string, secondary bool) CardElement {
	button := map[string]any{
		"tag":       "button",
		"text":      map[string]string{"tag": "plain_text", "content": text},
		"type":      "default",
		"behaviors": []map[string]any{{"type": "open_url", "default_url": link}},
	}
	if secondary {
		button["type"], button["size"] = "primary_text", "small"
	}
	return button
}

func noticeKindKey(kind string) string {
	switch kind {
	case "approval":
		return "kindApproval"
	case "ask":
		return "kindAsk"
	case "hand_over":
		return "kindHandOver"
	case "attention":
		return "kindAttention"
	default:
		return "kindQuestion"
	}
}

func noticeTemplate(kind string) string {
	switch kind {
	case "approval":
		return "orange"
	case "ask":
		return "turquoise"
	case "hand_over":
		return "purple"
	case "attention":
		return "red"
	default:
		return "blue"
	}
}

func markdownElement(content string) CardElement {
	return MarkdownElement{Tag: "markdown", Content: NormalizeFeishuMarkdown(content)}
}

func buildNoticeCardJSON(title, template string, elements []CardElement) string {
	card := FeishuCard{
		Schema: "2.0",
		Config: CardConfig{WideScreenMode: true, UpdateMulti: true},
		Header: CardHeader{Title: CardTitle{Tag: "plain_text", Content: title}, Template: template},
		Body:   CardBody{Elements: elements},
	}
	data, _ := json.Marshal(card)
	return string(data)
}

// firstLines keeps the first count lines of text, trimmed.
func firstLines(text string, count int) string {
	lines := strings.Split(strings.TrimSpace(text), "\n")
	if len(lines) > count {
		lines = lines[:count]
	}
	return strings.TrimSpace(strings.Join(lines, "\n"))
}

// fencedCode sets text as a monospaced block; a fence inside it would end the block.
func fencedCode(text string) string {
	return "```\n" + strings.ReplaceAll(text, "```", "'''") + "\n```"
}
