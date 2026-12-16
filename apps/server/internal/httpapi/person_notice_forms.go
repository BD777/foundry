package httpapi

import (
	"context"
	"fmt"
	"slices"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/foundry-dev/foundry/apps/server/internal/feishu"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
	"github.com/foundry-dev/foundry/apps/server/internal/textcut"
)

// A notice card answers its item in the card (2026-12-16): the item's
// questions become the card's form, and the submitted answer takes the path
// the Web's Needs you card takes for the item's source. What the card can
// answer is derived from the item here, so the card, the reply path and the
// settlement agree.

// noticeAnswerRunes is the most one answer may hold, as a question set's reply
// allows (questionSetReply).
const noticeAnswerRunes = 2000

// noticeForm is how the item's notice card answers it in place: its questions
// as a form, or why the card cannot answer it (feishu.NoticeLocked*). An
// approval and an item's attention keep their buttons and note: nil and "".
func noticeForm(item store.PendingItem) (*feishu.NoticeForm, string) {
	switch {
	case item.Source == store.PendingSourceConnectorWrite, item.Source == store.PendingSourceItemAttention:
		return nil, ""
	case item.Approval && item.WaitQuestion == nil && len(item.Questions) <= 1:
		// As the Web's approval card: answered with its action row.
		return nil, ""
	case item.Source == store.PendingSourceTurnFailed:
		return nil, feishu.NoticeLockedFailure
	case item.Source == store.PendingSourceQuestion && item.MessageID == "":
		// A helper's question the assistant handed over from its answer: the
		// assistant answers it, from the person's message to it.
		return nil, feishu.NoticeLockedViaAssistant
	case item.Source == store.PendingSourceItemWait:
		return &feishu.NoticeForm{Questions: []feishu.NoticeQuestion{waitNoticeQuestion(item)}}, ""
	case item.Source == store.PendingSourceAssistantQuestion, item.Source == store.PendingSourceQuestion:
		if len(item.Questions) == 0 {
			return &feishu.NoticeForm{Questions: []feishu.NoticeQuestion{plainNoticeQuestion(item)}}, ""
		}
		questions := make([]feishu.NoticeQuestion, len(item.Questions))
		for i, question := range item.Questions {
			questions[i] = feishu.NoticeQuestion{
				Title: question.Title, Choices: noticeChoices(question.Options, question.Descriptions),
				MultiSelect: question.MultiSelect, AllowOther: true, Recommended: question.Recommended,
			}
		}
		return &feishu.NoticeForm{Questions: questions}, ""
	default:
		return nil, feishu.NoticeLockedFoundry
	}
}

// noticeTakesText reports whether a typed reply to the item's notice may
// answer it: a form of one question that takes the person's own words, or an
// approval's or attention's note.
func noticeTakesText(item store.PendingItem) bool {
	form, locked := noticeForm(item)
	if form != nil {
		return len(form.Questions) == 1 && form.Questions[0].AllowOther
	}
	return locked == ""
}

// plainNoticeQuestion is a question with no structured set: its text and the
// item's options.
func plainNoticeQuestion(item store.PendingItem) feishu.NoticeQuestion {
	question := feishu.NoticeQuestion{Title: strings.TrimSpace(item.Excerpt), AllowOther: true}
	if question.Title == "" {
		question.Title = item.Title
	}
	var descriptions []string
	if details := item.QuestionDetails; details != nil {
		descriptions, question.MultiSelect = details.Descriptions, details.MultiSelect
	}
	question.Choices = noticeChoices(item.Options, descriptions)
	if at := slices.Index(item.Options, item.Recommendation); item.Recommendation != "" && at >= 0 {
		question.Recommended = []int{at}
	}
	return question
}

// waitNoticeQuestion is what an item waits on the person for, with the
// choices it offers.
func waitNoticeQuestion(item store.PendingItem) feishu.NoticeQuestion {
	question := feishu.NoticeQuestion{Title: strings.TrimSpace(item.Excerpt), AllowOther: true}
	if question.Title == "" {
		question.Title = item.Title
	}
	if wait := item.WaitQuestion; wait != nil {
		for _, choice := range wait.Choices {
			question.Choices = append(question.Choices, feishu.NoticeChoice{Label: choice.Label, Description: choice.Description})
		}
		question.MultiSelect, question.AllowOther, question.Recommended = wait.MultiSelect, wait.AllowsOther(), wait.Recommended
	}
	return question
}

func noticeChoices(options, descriptions []string) []feishu.NoticeChoice {
	choices := make([]feishu.NoticeChoice, len(options))
	for i, option := range options {
		choices[i] = feishu.NoticeChoice{Label: option}
		if i < len(descriptions) {
			choices[i].Description = descriptions[i]
		}
	}
	return choices
}

// noticeFormReply is the person's answer to a notice's form as the Web's
// Needs you card gives it: per question the answer's text (the choices'
// labels, then their own words, joined by ", ") and the selection behind it.
type noticeFormReply struct {
	texts      []string
	selections []store.ItemWaitSelection
}

// readNoticeForm checks a submitted form against its questions. A problem is
// the person's to fix on the card (no answer, too long); an error is a value
// the card never offered.
func readNoticeForm(form feishu.NoticeForm, answers map[int]feishu.NoticeQuestionAnswer) (noticeFormReply, *feishu.NoticeProblem, error) {
	reply := noticeFormReply{texts: make([]string, len(form.Questions)), selections: make([]store.ItemWaitSelection, len(form.Questions))}
	for i, question := range form.Questions {
		answer := answers[i]
		indexes := slices.Clone(answer.Indexes)
		slices.Sort(indexes)
		indexes = slices.Compact(indexes)
		for _, index := range indexes {
			if index < 0 || index >= len(question.Choices) {
				return noticeFormReply{}, nil, fmt.Errorf("question %d has no choice %d", i, index)
			}
		}
		custom := strings.TrimSpace(answer.Custom)
		if custom != "" && !question.AllowOther {
			return noticeFormReply{}, &feishu.NoticeProblem{Question: i, Reason: feishu.NoticeProblemNoOther}, nil
		}
		if !question.MultiSelect {
			if custom != "" {
				// The card's single choice cannot be cleared: the person's own
				// words, when written, are the answer instead of a choice.
				indexes = nil
			}
			if len(indexes) > 1 {
				return noticeFormReply{}, nil, fmt.Errorf("question %d takes one choice", i)
			}
		}
		parts := make([]string, 0, len(indexes)+1)
		for _, index := range indexes {
			parts = append(parts, question.Choices[index].Label)
		}
		if custom != "" {
			parts = append(parts, custom)
		}
		text := strings.Join(parts, ", ")
		if text == "" {
			return noticeFormReply{}, &feishu.NoticeProblem{Question: i, Reason: feishu.NoticeProblemMissing}, nil
		}
		if utf8.RuneCountInString(text) > noticeAnswerRunes {
			return noticeFormReply{}, &feishu.NoticeProblem{Question: i, Reason: feishu.NoticeProblemTooLong}, nil
		}
		reply.texts[i] = text
		reply.selections[i] = store.ItemWaitSelection{Indexes: indexes, Custom: custom}
	}
	return reply, nil, nil
}

// pressAnswers is what a press on the form gives each question: the form's
// fields, and a choice pressed on a one-question card or the note box of a
// card sent before the form.
func pressAnswers(press feishu.NoticePress) map[int]feishu.NoticeQuestionAnswer {
	answers := map[int]feishu.NoticeQuestionAnswer{}
	for index, answer := range press.Answers {
		answers[index] = answer
	}
	if press.Option != "" {
		index, err := strconv.Atoi(press.Option)
		if err != nil {
			index = -1
		}
		answers[0] = feishu.NoticeQuestionAnswer{Indexes: []int{index}}
	} else if text := strings.TrimSpace(press.Text); text != "" && answers[0].Custom == "" {
		first := answers[0]
		first.Custom = text
		answers[0] = first
	}
	return answers
}

// replyAnswers reads a typed reply to a one-question form: a choice by its
// label or number, else the person's own words.
func replyAnswers(question feishu.NoticeQuestion, reply string) map[int]feishu.NoticeQuestionAnswer {
	text := strings.TrimSpace(reply)
	for index, choice := range question.Choices {
		if text == choice.Label || text == strconv.Itoa(index+1) {
			return map[int]feishu.NoticeQuestionAnswer{0: {Indexes: []int{index}}}
		}
	}
	return map[int]feishu.NoticeQuestionAnswer{0: {Custom: text}}
}

// noticeFormAnswerText is the answer a notice records and its card shows: the
// one answer, or each question's answer on its own line.
func noticeFormAnswerText(form feishu.NoticeForm, texts []string) string {
	if len(texts) == 1 {
		return texts[0]
	}
	lines := make([]string, len(texts))
	for i, text := range texts {
		lines[i] = fmt.Sprintf("%d. %s：%s", i+1, textcut.Excerpt(form.Questions[i].Title, 40), text)
	}
	return strings.Join(lines, "\n")
}

// settleNoticeForm answers the notice's item with a submitted form, once,
// through the path the Web's answer takes for the item's source. A problem is
// the person's to fix on the card, or why that path refused the answer.
func (s *Server) settleNoticeForm(ctx context.Context, notice store.PersonNotice, item store.PendingItem, form feishu.NoticeForm, answers map[int]feishu.NoticeQuestionAnswer) (noticeSettlement, *feishu.NoticeProblem, error) {
	reply, problem, err := readNoticeForm(form, answers)
	if err != nil || problem != nil {
		return noticeNotSettled, problem, err
	}
	settled, problem := s.answerNoticeOnce(ctx, notice, item, noticeFormAnswerText(form, reply.texts), func() error {
		return s.answerItemByForm(ctx, item, reply)
	})
	return settled, problem, nil
}

// answerItemByForm gives the item the form's answer as the Web's Needs you
// card does (handleAnswerPendingItem, and the chat answer for a question): an
// assistant's question with its answers and selections, a wait with its
// selection, a question as its reply envelope in the asking chat.
func (s *Server) answerItemByForm(ctx context.Context, item store.PendingItem, reply noticeFormReply) error {
	switch item.Source {
	case store.PendingSourceAssistantQuestion:
		if len(item.Questions) > 0 {
			_, err := s.answerAssistantQuestion(ctx, item, strings.Join(reply.texts, "\n"), reply.texts, reply.selections)
			return err
		}
		_, err := s.answerAssistantQuestion(ctx, item, reply.texts[0], nil, nil)
		return err
	case store.PendingSourceItemWait:
		input := store.PendingItemAnswerInput{Text: reply.texts[0]}
		if item.WaitQuestion != nil {
			selection := reply.selections[0]
			input.Selection = &selection
		}
		_, err := s.answerItemWait(ctx, item, input)
		return err
	case store.PendingSourceQuestion:
		if len(item.Questions) > 0 {
			if item.MessageID == "" {
				return fmt.Errorf("the question has no message to answer")
			}
			text, err := questionSetReply(item.MessageID, item.Questions, reply.texts, 0)
			if err != nil {
				return err
			}
			return s.sendQuestionReplyInChat(ctx, item, text)
		}
		return s.answerQuestionInChat(ctx, item, reply.texts[0])
	default:
		return fmt.Errorf("item %s of source %s takes no form", item.ID, item.Source)
	}
}
