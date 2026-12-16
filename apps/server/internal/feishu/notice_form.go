package feishu

import (
	"fmt"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"github.com/foundry-dev/foundry/apps/server/internal/textcut"
)

// A notice card answers its item in the card (DEV-300 follow-up, 2026-12-16):
// the item's questions become a form, one question with a few single choices
// one tap per choice. The person answers on the phone, where Foundry is
// usually not signed in, so the card is the answer and "Open in Foundry" only
// a link beside it.

// NoticeForm is what a notice card asks to answer its item: its questions in
// order, answered together.
type NoticeForm struct {
	Questions []NoticeQuestion
}

// NoticeQuestion is one question of a notice's form.
type NoticeQuestion struct {
	// Title is the question's full text.
	Title   string
	Choices []NoticeChoice
	// MultiSelect lets the person pick several choices.
	MultiSelect bool
	// AllowOther lets the person write their own answer, beside a choice on
	// a multi-select question and instead of one otherwise.
	AllowOther bool
	// Recommended are the choices the card starts selected, as the Web does.
	Recommended []int
}

// NoticeChoice is one choice of a question.
type NoticeChoice struct {
	Label       string
	Description string
}

// NoticeQuestionAnswer is what a press gives one question: the choices by
// index and the person's own words. An index the press named but could not
// read is -1, which Foundry refuses.
type NoticeQuestionAnswer struct {
	Indexes []int
	Custom  string
}

// NoticeProblem is why a submitted answer was not taken: Question is the
// question's index, Reason one of the NoticeProblem* reasons, and Detail
// Foundry's own words for a refusal (NoticeProblemRefused).
type NoticeProblem struct {
	Question int
	Reason   string
	Detail   string
}

// Why a submitted form was not taken.
const (
	NoticeProblemMissing = "missing"
	NoticeProblemTooLong = "too_long"
	NoticeProblemNoOther = "no_other"
	// NoticeProblemRefused: the answer's path refused it, as it refuses the
	// Web's (an item whose computer cannot start its conversation).
	NoticeProblemRefused = "refused"
)

// Why a notice card cannot answer its item in the card (NoticeFacts.Locked).
const (
	NoticeLockedFailure      = "failure"
	NoticeLockedViaAssistant = "via_assistant"
	NoticeLockedChannel      = "channel"
	NoticeLockedFoundry      = "foundry"
)

// noticeTapChoices is how many single choices one question may have to be
// one tap each; more go in a picker.
const noticeTapChoices = 5

// Limits of what a form shows of the model's words.
const (
	noticeQuestionRunes    = 600
	noticeChoiceButtonRune = 40
	noticeChoiceTextRunes  = 80
	noticeDescriptionRunes = 160
	noticeOtherMaxLength   = 1000
	noticeProblemRunes     = 600
)

// noticeFormName names the form; noticeFormMarker in a press's value says it
// came from the form or a choice of it.
const (
	noticeFormName   = "notice_form"
	noticeFormMarker = "form"
)

// noticeChoiceField and noticeOtherField name question i's fields in the form.
func noticeChoiceField(i int) string { return "q" + strconv.Itoa(i) }
func noticeOtherField(i int) string  { return "q" + strconv.Itoa(i) + "_other" }

var noticeFieldPattern = regexp.MustCompile(`^q(\d+)(_other)?$`)

// tapsChoices reports whether the form is one single-choice question whose
// choices are one tap each.
func (form NoticeForm) tapsChoices() bool {
	if len(form.Questions) != 1 {
		return false
	}
	question := form.Questions[0]
	return !question.MultiSelect && len(question.Choices) > 0 && len(question.Choices) <= noticeTapChoices
}

// noticeFormElements are the card's controls for the form, in language, and
// the question text the card shows above them unless the card's title says it.
func noticeFormElements(noticeID, title string, form NoticeForm, language string) []CardElement {
	say := func(key string, args ...any) string { return noticeText(language, key, args...) }
	submit := map[string]string{"op": cardActionNotice, "noticeId": noticeID, "option": "", noticeFormMarker: "1"}
	if form.tapsChoices() {
		question := form.Questions[0]
		var elements []CardElement
		if words := questionWords(question, title, false, 0); words != "" {
			elements = append(elements, markdownElement(words))
		}
		for index, choice := range question.Choices {
			kind := "default"
			if slices.Contains(question.Recommended, index) {
				kind = "primary_filled"
			}
			label := textcut.Excerpt(choice.Label, noticeChoiceButtonRune)
			if question.listsChoices() {
				label = strconv.Itoa(index+1) + ". " + label
			}
			button := cardButton(label, kind, map[string]string{
				"op": cardActionNotice, "noticeId": noticeID, "option": strconv.Itoa(index), noticeFormMarker: "1",
			}).(map[string]any)
			button["width"] = "fill"
			elements = append(elements, button)
		}
		if question.AllowOther {
			elements = append(elements, noticeForm(say, submit, []CardElement{
				otherInput(0, say("otherInstead"), false),
			}, "send"))
		}
		return elements
	}
	var fields []CardElement
	numbered := len(form.Questions) > 1
	for index, question := range form.Questions {
		if words := questionWords(question, title, numbered, index); words != "" {
			fields = append(fields, markdownElement(words))
		}
		if len(question.Choices) > 0 {
			fields = append(fields, choicePicker(index, question, say))
		}
		if question.AllowOther {
			placeholder := say("otherAnswer")
			switch {
			case len(question.Choices) == 0:
				placeholder = say("yourAnswer")
			case question.MultiSelect:
				placeholder = say("otherBeside")
			default:
				placeholder = say("otherInstead")
			}
			fields = append(fields, otherInput(index, placeholder, len(question.Choices) == 0))
		}
	}
	return []CardElement{noticeForm(say, submit, fields, "submit")}
}

// listsChoices reports whether a question's choices need a list above them:
// they explain themselves, or a label is longer than a button shows.
func (question NoticeQuestion) listsChoices() bool {
	return slices.ContainsFunc(question.Choices, func(choice NoticeChoice) bool {
		return strings.TrimSpace(choice.Description) != "" || len([]rune(strings.TrimSpace(choice.Label))) > noticeChoiceButtonRune
	})
}

// questionWords is the markdown above a question's controls: its text (unless
// the card's title already is it), numbered when the form asks several, and
// its choices with what each means when they need a list.
func questionWords(question NoticeQuestion, title string, numbered bool, index int) string {
	var lines []string
	text := strings.TrimSpace(question.Title)
	if numbered {
		lines = append(lines, fmt.Sprintf("**%d. %s**", index+1, textcut.Excerpt(text, noticeQuestionRunes)))
	} else if text != "" && text != strings.TrimSpace(title) {
		lines = append(lines, textcut.Excerpt(text, noticeQuestionRunes))
	}
	if question.listsChoices() {
		for at, choice := range question.Choices {
			line := fmt.Sprintf("%d. **%s**", at+1, textcut.Excerpt(choice.Label, noticeQuestionRunes))
			if description := strings.TrimSpace(choice.Description); description != "" {
				line += "：" + textcut.Excerpt(description, noticeDescriptionRunes)
			}
			lines = append(lines, line)
		}
	}
	return strings.Join(lines, "\n")
}

// choicePicker is a question's choices as a picker: one of them, or several.
// It starts on the recommended choices, as the Web form does.
func choicePicker(index int, question NoticeQuestion, say func(string, ...any) string) CardElement {
	options := make([]map[string]any, len(question.Choices))
	for at, choice := range question.Choices {
		text := textcut.Excerpt(choice.Label, noticeChoiceTextRunes)
		if question.listsChoices() {
			text = strconv.Itoa(at+1) + ". " + text
		}
		options[at] = map[string]any{"text": map[string]string{"tag": "plain_text", "content": text}, "value": strconv.Itoa(at)}
	}
	picker := map[string]any{
		"tag": "select_static", "name": noticeChoiceField(index), "width": "fill", "options": options,
		"placeholder": map[string]string{"tag": "plain_text", "content": say("pickOne")},
	}
	var recommended []string
	for _, at := range question.Recommended {
		if at >= 0 && at < len(question.Choices) {
			recommended = append(recommended, strconv.Itoa(at))
		}
	}
	if question.MultiSelect {
		picker["tag"] = "multi_select_static"
		picker["placeholder"] = map[string]string{"tag": "plain_text", "content": say("pickSome")}
		if len(recommended) > 0 {
			picker["selected_values"] = recommended
		}
	} else if len(recommended) > 0 {
		picker["initial_option"] = recommended[0]
	}
	return picker
}

// otherInput is the box for a question's own answer.
func otherInput(index int, placeholder string, required bool) CardElement {
	input := map[string]any{
		"tag": "input", "name": noticeOtherField(index), "input_type": "multiline_text",
		"rows": 1, "auto_resize": true, "max_rows": 5, "max_length": noticeOtherMaxLength, "width": "fill",
		"placeholder": map[string]string{"tag": "plain_text", "content": placeholder},
	}
	if required {
		input["required"] = true
	}
	return input
}

// noticeForm wraps fields in the card's form with its one submit button.
func noticeForm(say func(string, ...any) string, value map[string]string, fields []CardElement, sendKey string) CardElement {
	callback := map[string]string{"foundry": cardActionMarker}
	for key, item := range value {
		callback[key] = item
	}
	kind := "primary_filled"
	if sendKey == "send" {
		// Beside one-tap choices, the box's send is the lesser action.
		kind = "primary"
	}
	button := map[string]any{
		"tag": "button", "name": "notice_submit", "type": kind, "width": "fill",
		"text":             map[string]string{"tag": "plain_text", "content": say(sendKey)},
		"form_action_type": "submit",
		"behaviors":        []map[string]any{{"type": "callback", "value": callback}},
	}
	return map[string]any{"tag": "form", "name": noticeFormName, "elements": append(fields, button)}
}

// noticeFormAnswers reads a press's form values as answers by question: a
// picker's value (one index, or several) and an own-answer box. A value that
// is not an index the card offered reads as -1.
func noticeFormAnswers(values map[string]any) map[int]NoticeQuestionAnswer {
	answers := map[int]NoticeQuestionAnswer{}
	for name, value := range values {
		match := noticeFieldPattern.FindStringSubmatch(name)
		if match == nil {
			continue
		}
		index, err := strconv.Atoi(match[1])
		if err != nil {
			continue
		}
		answer := answers[index]
		if match[2] != "" {
			text, _ := value.(string)
			answer.Custom = text
		} else {
			answer.Indexes = append(answer.Indexes, choiceIndexes(value)...)
		}
		answers[index] = answer
	}
	return answers
}

// choiceIndexes reads a picker's value: one index, or a list of them.
func choiceIndexes(value any) []int {
	var raw []string
	switch v := value.(type) {
	case string:
		if v != "" {
			raw = []string{v}
		}
	case []any:
		for _, item := range v {
			text, _ := item.(string)
			raw = append(raw, text)
		}
	case []string:
		raw = v
	default:
		return []int{-1}
	}
	indexes := make([]int, 0, len(raw))
	for _, text := range raw {
		index, err := strconv.Atoi(text)
		if err != nil || index < 0 {
			index = -1
		}
		indexes = append(indexes, index)
	}
	return indexes
}

// problemLine says why a submitted answer was not taken.
func problemLine(problem NoticeProblem, questions int, language string) string {
	if problem.Reason == NoticeProblemRefused {
		return noticeText(language, "problem_refused", textcut.Excerpt(problem.Detail, noticeProblemRunes))
	}
	key := "problem_" + problem.Reason
	if _, ok := noticeTexts[key]; !ok {
		key = "problem_missing"
	}
	if questions > 1 {
		return noticeText(language, key+"_n", problem.Question+1)
	}
	return noticeText(language, key)
}
