package httpapi

import (
	"net/http"
	"strings"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// sessionAnswerSlack is how far after the asked time an answer may stand:
// a report reaches its reader a moment after the answer it carries.
const sessionAnswerSlack = 30 * time.Second

// handleGetAgentSessionAnswer answers with the session's final answer as it
// stood at `at` (RFC 3339): the last answer of its thread at or just before
// it, whole. A helper's report carries only the start of that answer; its
// row reads the rest here.
//
// With inputId it answers that turn's own final answer instead: the last
// answer after the input and before the next message (DEV-419), which a
// question card or a report names exactly.
func (s *Server) handleGetAgentSessionAnswer(w http.ResponseWriter, r *http.Request) {
	session := guardedSession(r)
	inputID := strings.TrimSpace(r.URL.Query().Get("inputId"))
	at, err := time.Parse(time.RFC3339Nano, r.URL.Query().Get("at"))
	if inputID == "" && err != nil {
		writeError(w, http.StatusBadRequest, "inputId names a turn, or at is an RFC 3339 time")
		return
	}
	thread, err := s.store.ListAgentSessionThread(r.Context(), session.WorkspaceID, session.ID)
	if err != nil {
		writeResult(w, nil, err)
		return
	}
	if inputID != "" {
		text, said, ok := turnAnswer(thread, inputID)
		if !ok {
			writeError(w, http.StatusNotFound, "no answer of that turn")
			return
		}
		writeResult(w, map[string]string{"text": text, "at": said}, nil)
		return
	}
	limit := at.Add(sessionAnswerSlack)
	var found *conversationMessage
	for _, part := range thread {
		for _, message := range sessionConversation(part, false) {
			if message.Role != "assistant" || message.Text == "" {
				continue
			}
			said, err := time.Parse(time.RFC3339, message.At)
			if err != nil || said.After(limit) {
				continue
			}
			if found == nil || !said.Before(parseInspectTime(found.At)) {
				found = &message
			}
		}
	}
	if found == nil {
		writeError(w, http.StatusNotFound, "no answer of this session at that time")
		return
	}
	writeResult(w, map[string]string{"text": found.Text, "at": found.At}, nil)
}

// turnAnswer is the final answer of the turn inputID started: an answer the
// runtime reported on completion, else the last answer between the input's
// event and the next message.
func turnAnswer(thread []store.AgentSession, inputID string) (text, at string, found bool) {
	start, completed := store.SessionInputEventID(inputID), store.SessionInputAnswerEventID(inputID)
	for _, part := range thread {
		inTurn := false
		for _, event := range sessionInspectEvents(part.Events) {
			if event.id == completed {
				return event.detail, inspectTime(event.at), true
			}
			if event.id == start {
				inTurn = true
				continue
			}
			if !inTurn {
				continue
			}
			if event.label == store.EventLabelUserMessage {
				inTurn = false
				continue
			}
			if event.label != store.EventLabelResponseStream {
				continue
			}
			answer := event.message
			if answer == "" {
				answer = event.detail
			}
			if answer == "" {
				continue
			}
			text, at, found = answer, inspectTime(event.at), true
		}
	}
	return text, at, found
}
