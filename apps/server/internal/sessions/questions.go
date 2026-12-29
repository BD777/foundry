package sessions

import (
	"bytes"
	"encoding/json"
	"strings"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// QuestionReplyOpen opens the envelope an answer to a session's question
// travels in (@bd777/foundry-protocol agentQuestionReplyText).
const QuestionReplyOpen = "<send_user_message_question_reply>"

const QuestionReplyClose = "</send_user_message_question_reply>"

// LiteralText is text Codex must not read a skill or plugin mention in: as
// JSON it escapes `$` and `@`, as Codex's own apps do (0.180), and parses
// back to the same text. Only the answer can invoke something.
type LiteralText string

func (text LiteralText) MarshalJSON() ([]byte, error) {
	encoded, err := json.Marshal(string(text))
	if err != nil {
		return nil, err
	}
	encoded = bytes.ReplaceAll(encoded, []byte("$"), []byte(`\u0024`))
	return bytes.ReplaceAll(encoded, []byte("@"), []byte(`\u0040`)), nil
}

// FoundryAnswerPrompt normalizes old queued answers before delivery. Native
// runners only interpret their reply envelope for their own prompts.
func FoundryAnswerPrompt(prompt string, source *store.AgentSessionInputSource) string {
	if !isQuestionAnswer(source) {
		return prompt
	}
	before, body, found := strings.Cut(prompt, QuestionReplyOpen)
	if !found {
		return prompt
	}
	body, after, closed := strings.Cut(body, QuestionReplyClose)
	var replies []struct {
		Question LiteralText `json:"question"`
		Answer   string      `json:"answer"`
	}
	if closed && json.Unmarshal([]byte(body), &replies) == nil && len(replies) > 0 {
		// JSON escaping keeps literal native reply markers out of the message.
		encoded, _ := json.MarshalIndent(replies, "", "  ")
		prompt = before + "[Foundry] The person answered your questions in Needs you:\n" + string(encoded) + after
	}
	return strings.ReplaceAll(prompt, QuestionReplyOpen, "&lt;send_user_message_question_reply>")
}

func nativeQuestionReply(prompt string) bool {
	body, ok := strings.CutPrefix(prompt, QuestionReplyOpen)
	if !ok {
		return false
	}
	body, _, closed := strings.Cut(body, QuestionReplyClose)
	var replies []struct {
		QuestionItemID string `json:"questionItemId"`
	}
	if !closed || json.Unmarshal([]byte(body), &replies) != nil {
		return false
	}
	for _, reply := range replies {
		if reply.QuestionItemID != "" {
			return true
		}
	}
	return false
}

// QuestionEventWindow is how many of a session's latest events are read for
// the question it waits on.
const QuestionEventWindow = 200

// WaitingQuestion is the latest question among a session's events (oldest
// first) still waiting for an answer: one recorded since input, the session's
// latest, with no answer steered into the turn after it and not settled
// without one (timed out or interrupted while it held the turn).
func WaitingQuestion(events []store.AgentSessionEvent, input store.SessionInput) (store.TranscriptMessage, bool) {
	started, _ := time.Parse(time.RFC3339Nano, input.At)
	settled := map[string]bool{}
	for index := len(events) - 1; index >= 0; index-- {
		event := events[index]
		if at, err := time.Parse(time.RFC3339Nano, event.At); err == nil && !started.IsZero() && at.Before(started) {
			break
		}
		if event.Label == store.EventLabelSteeredIntoTurn && strings.Contains(event.Detail, QuestionReplyOpen) {
			break
		}
		if event.Label == store.EventLabelQuestionSettled {
			settled[nativeItemID(strings.TrimSpace(event.Detail))] = true
			continue
		}
		if message := event.Message; message != nil && len(message.Questions) > 0 && !settled[nativeItemID(message.ID)] {
			return *message, true
		}
	}
	return store.TranscriptMessage{}, false
}

// nativeItemID is the runtime's id of a transcript item: a Foundry id
// without the path it may carry.
func nativeItemID(id string) string {
	if at := strings.LastIndex(id, "/"); at >= 0 {
		return id[at+1:]
	}
	return id
}
