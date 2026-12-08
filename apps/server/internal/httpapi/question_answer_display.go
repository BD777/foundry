package httpapi

import (
	"fmt"
	"strings"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// questionAnswersForDisplay keeps selection metadata separate from the model's
// reply text. Older callers supply only text, which stays intact in the card.
// The caller validates the number and length of answers with questionSetReply.
func questionAnswersForDisplay(title string, questions []store.AgentQuestion, answer string, answers []string, selections []store.ItemWaitSelection) ([]store.AgentSessionQuestionAnswer, error) {
	if len(selections) != 0 && (len(questions) == 0 || len(selections) != len(questions)) {
		return nil, fmt.Errorf("supply one question selection per answer")
	}
	if len(questions) == 0 {
		return []store.AgentSessionQuestionAnswer{{Question: title, Answer: strings.TrimSpace(answer)}}, nil
	}
	display := make([]store.AgentSessionQuestionAnswer, len(questions))
	for i, question := range questions {
		text := strings.TrimSpace(answers[i])
		entry := store.AgentSessionQuestionAnswer{Question: question.Title, Answer: text}
		if len(selections) != 0 {
			selection := selections[i]
			entry.Answer = strings.TrimSpace(selection.Custom)
			previous := -1
			for _, index := range selection.Indexes {
				if index <= previous || index >= len(question.Options) {
					return nil, fmt.Errorf("questionSelections[%d] needs distinct option indexes in order", i)
				}
				entry.Options = append(entry.Options, question.Options[index])
				previous = index
			}
			parts := append([]string(nil), entry.Options...)
			if entry.Answer != "" {
				parts = append(parts, entry.Answer)
			}
			if (!question.MultiSelect && len(parts) != 1) || strings.Join(parts, ", ") != text {
				return nil, fmt.Errorf("questionSelections[%d] must match its answer", i)
			}
		}
		display[i] = entry
	}
	return display, nil
}
