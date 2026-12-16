package assistant

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"

	"github.com/foundry-dev/foundry/apps/server/internal/personalagent"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// The person's words an agent may cite (PA-29). A conversation goes on in a
// new session after a break (DEV-336), a model switch or a failed run, and an
// item's conversation may be started afresh by one of its signals; an
// approval the person gave earlier still stands there. So their words are
// what they wrote in this session and the earlier parts of its conversation,
// in the item's other conversation sessions, and what the item's record keeps
// of them: the item's own quote, the decisions recorded on it, their answers
// to its Needs you requests and the words a steer passed on.

// PersonWords is one text of the person's own words and where Foundry has it.
type PersonWords struct {
	Text string
	// Input is the message, for words said in a conversation session.
	Input     store.SessionInput
	SessionID string
	// ItemID and EventID name the item record that keeps them; EventID is ""
	// for the item's own quote.
	ItemID  string
	EventID string
	At      string
}

// wordsScope is where visitPersonWords looks: the conversation of SessionID,
// whose current input is Turn, and, with ItemID, that item's conversation
// sessions and, with Record, its record.
type wordsScope struct {
	SessionID   string
	Turn        store.SessionInput
	AssistantID string
	UserID      string
	ItemID      string
	Record      bool
}

// maxWordsSessions bounds the earlier parts and item sessions read.
const maxWordsSessions = 50

// words is scope's wordsScope for an item of assistantID's list ("" for the
// conversation's own item, if any).
func (p Scope) words(assistantID, itemID string, record bool) wordsScope {
	return wordsScope{SessionID: p.SessionID, Turn: p.Turn, AssistantID: cmp.Or(assistantID, p.Agent.ID), UserID: p.Agent.UserID,
		ItemID: cmp.Or(itemID, p.ItemID), Record: record}
}

// visitPersonWords calls visit with the person's words a group at a time,
// nearest first, until it returns true: the current input and this session's
// messages (newest first), each earlier part of the conversation, the item's
// record, then the item's other conversation sessions.
func (s *Service) visitPersonWords(ctx context.Context, w wordsScope, visit func([]PersonWords) bool) error {
	seen := map[string]bool{}
	var current []PersonWords
	if text, ok := personalagent.PersonWords(w.Turn); ok {
		current = append(current, PersonWords{Text: withoutTurnContext(text), Input: w.Turn, SessionID: w.SessionID, At: w.Turn.At})
	}
	if w.SessionID != "" {
		seen[w.SessionID] = true
		said, err := s.sessionWords(ctx, w.SessionID)
		if err != nil {
			return err
		}
		current = append(current, said...)
	}
	if visit(current) {
		return nil
	}
	part := w.SessionID
	for range maxWordsSessions {
		if part == "" {
			break
		}
		b, err := s.store.ConversationBreakBefore(ctx, part)
		if err != nil || b.SessionID == "" || seen[b.SessionID] {
			break
		}
		part, seen[b.SessionID] = b.SessionID, true
		said, err := s.sessionWords(ctx, part)
		if err != nil {
			return err
		}
		if visit(said) {
			return nil
		}
	}
	if w.ItemID == "" || w.AssistantID == "" {
		return nil
	}
	if w.Record {
		record, err := s.itemRecordWords(ctx, w.AssistantID, w.ItemID)
		if err != nil {
			return err
		}
		if visit(record) {
			return nil
		}
	}
	sessions, err := s.store.PersonalAgentItemConversationSessions(ctx, w.AssistantID, w.UserID, w.ItemID)
	if err != nil {
		return err
	}
	ids := make([]string, 0, len(sessions))
	for id := range sessions {
		if !seen[id] {
			ids = append(ids, id)
		}
	}
	slices.Sort(ids)
	slices.Reverse(ids)
	for i, id := range ids {
		if i >= maxWordsSessions {
			break
		}
		said, err := s.sessionWords(ctx, id)
		if err != nil {
			return err
		}
		if visit(said) {
			return nil
		}
	}
	return nil
}

// sessionWords are the person's messages in a session, newest first; none
// for a session that is gone.
func (s *Service) sessionWords(ctx context.Context, sessionID string) ([]PersonWords, error) {
	session, err := s.store.GetAgentSession(ctx, sessionID)
	if errors.Is(err, store.ErrNotFound) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var said []PersonWords
	for i := len(session.Events) - 1; i >= 0; i-- {
		event := session.Events[i]
		var input store.SessionInput
		switch {
		case event.Label == store.EventLabelUserMessage && event.Message != nil && event.Message.Kind == "user":
			input = store.SessionInput{ID: event.Message.ID, Prompt: event.Message.Text, At: event.At}
		case event.Label == store.EventLabelSteeredIntoTurn:
			inputID, _ := store.SessionInputIDOfEvent(event.ID)
			input = store.SessionInput{ID: inputID, Prompt: event.Detail, At: event.At}
		default:
			continue
		}
		if event.Metadata != nil {
			input.SentBySessionID = event.Metadata.SentBySessionID
			input.TimerFire = event.Metadata.TimerFire
			input.InputSource = event.Metadata.InputSource
		}
		if text, ok := personalagent.PersonWords(input); ok {
			said = append(said, PersonWords{Text: withoutTurnContext(text), Input: input, SessionID: sessionID, At: input.At})
		}
	}
	return said, nil
}

// itemRecordWords are the person's words the item's record keeps, newest
// first, the item's own quote last.
func (s *Service) itemRecordWords(ctx context.Context, assistantID, itemID string) ([]PersonWords, error) {
	item, err := s.store.GetPersonalAgentItem(ctx, assistantID, itemID)
	if errors.Is(err, store.ErrNotFound) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	events, err := s.store.ListPersonalAgentItemEvents(ctx, assistantID, itemID)
	if err != nil {
		return nil, err
	}
	var said []PersonWords
	for i := len(events) - 1; i >= 0; i-- {
		event := events[i]
		if event.Detail == nil || event.Detail.Quote == "" {
			continue
		}
		switch event.Kind {
		case store.PersonalAgentItemEventDecided, store.PersonalAgentItemEventNeedsYouAnswered, store.PersonalAgentItemEventSteered:
			said = append(said, PersonWords{Text: event.Detail.Quote, ItemID: itemID, EventID: event.ID, At: event.At})
		}
	}
	if item.Quote != "" {
		said = append(said, PersonWords{Text: item.Quote, ItemID: itemID, At: item.CreatedAt})
	}
	return said, nil
}

// quoteGrounded reports whether quote is the person's words where w looks
// (personalagent.QuoteGrounded over all of them), and whether any of their
// words were found at all.
func (s *Service) quoteGrounded(ctx context.Context, w wordsScope, quote string) (grounded, anyWords bool, err error) {
	var said []string
	err = s.visitPersonWords(ctx, w, func(group []PersonWords) bool {
		for _, words := range group {
			said = append(said, words.Text)
		}
		grounded = len(group) > 0 && personalagent.QuoteGrounded(quote, said)
		return grounded
	})
	return grounded, len(said) > 0, err
}

// findPersonWords is the nearest one text of the person's words where w looks
// that holds the whole quote; relay also takes a one-character reply in full.
// withInput keeps only words said in a message.
func (s *Service) findPersonWords(ctx context.Context, w wordsScope, quote string, relay, withInput bool) (PersonWords, bool, error) {
	var found PersonWords
	ok := false
	err := s.visitPersonWords(ctx, w, func(group []PersonWords) bool {
		for _, words := range group {
			if withInput && words.Input.ID == "" {
				continue
			}
			matched := personalagent.QuoteGrounded(quote, []string{words.Text})
			if relay {
				matched = personalagent.RelayQuoteGrounded(quote, words.Text)
			}
			if matched {
				found, ok = words, true
				return true
			}
		}
		return false
	})
	return found, ok, err
}

// itemRecordFacts are the item facts of its record (PA-29, DEV-422 B4): the
// decisions recorded on it, the person's answers to its requests, the words
// a steer passed on, and the items it came from or started.
func (s *Service) itemRecordFacts(ctx context.Context, agent store.PersonalAgent, item store.PersonalAgentListItem) (string, error) {
	events, err := s.store.ListPersonalAgentItemEvents(ctx, item.AssistantID, item.ID)
	if err != nil {
		return "", err
	}
	location := s.PersonLocation(ctx, agent)
	var out strings.Builder
	if item.Origin != nil && item.Origin.FromItemID != "" {
		title := item.Origin.FromItemID
		for _, event := range events {
			if event.Kind == store.PersonalAgentItemEventSpawnedFrom && event.Detail != nil && event.Detail.Title != "" {
				title = event.Detail.Title
			}
		}
		fmt.Fprintf(&out, "Started from: item %s %q, by its conversation (read_list id %s reads it)\n", item.Origin.FromItemID, title, item.Origin.FromItemID)
	}
	if decisions := itemDecisions(events, location); len(decisions) > 0 {
		out.WriteString("Decisions (the person's, recorded on this item; a struck one was superseded):\n")
		out.WriteString(strings.Join(decisions, "\n") + "\n")
	}
	var answers, steers, started []string
	for _, event := range events {
		if event.Detail == nil {
			continue
		}
		switch {
		case event.Kind == store.PersonalAgentItemEventNeedsYouAnswered && event.Detail.Quote != "":
			answers = append(answers, fmt.Sprintf("- %s · %q", zonedTime(event.At, location), itemFileLine(event.Detail.Quote)))
		case event.Kind == store.PersonalAgentItemEventSteered && event.Detail.Quote != "":
			steers = append(steers, fmt.Sprintf("- %s · %q", zonedTime(event.At, location), itemFileLine(event.Detail.Quote)))
		case event.Kind == store.PersonalAgentItemEventSpawnedItem:
			started = append(started, fmt.Sprintf("- %s %q", event.Detail.RelatedItemID, itemFileLine(event.Detail.Title)))
		}
	}
	for _, group := range []struct {
		heading string
		lines   []string
	}{
		{"The person's answers to this item's requests:", answers},
		{"The person's words the assistant's main conversation passed on with its instructions:", steers},
		{"Items this item's conversation started (each has its own conversation):", started},
	} {
		if len(group.lines) > 0 {
			out.WriteString(group.heading + "\n" + strings.Join(group.lines, "\n") + "\n")
		}
	}
	return out.String(), nil
}
