package httpapi

import (
	"cmp"
	"net/http"
	"slices"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// itemThreadEvents is the event budget of an item thread read without
// ?eventsLimit=: the web's transcript window.
const itemThreadEvents = 200

// itemThread is an item's conversation as its page first shows it (DEV-422):
// its newest sessions, each with its newest events, within one budget of
// events; the older sessions as list summaries, read when asked for.
type itemThread struct {
	// Sessions are oldest first; only the oldest may hold older events
	// (eventsBefore), paged through GET /api/agent-sessions/{id}.
	Sessions []windowedAgentSession `json:"sessions"`
	// Earlier are the sessions before those, oldest first, without events.
	Earlier []store.AgentSession `json:"earlier"`
}

// handleGetPersonalAgentItemThread answers GET
// /api/personal-agent/items/{id}/thread: the item's conversation sessions,
// found from the item's own records (never the capped session list), the
// newest of them with at most ?eventsLimit= events in all (default
// itemThreadEvents).
func (s *Server) handleGetPersonalAgentItemThread(w http.ResponseWriter, r *http.Request) {
	window, _, err := requestedEventWindow(r)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	if window.before != "" || window.through != "" {
		writeError(w, http.StatusBadRequest, "eventsBefore and eventsThrough page one session: read GET /api/agent-sessions/{id}")
		return
	}
	if r.URL.Query().Get("eventsLimit") == "" {
		window.limit = itemThreadEvents
	}
	agent, ok := s.personalAgentOfItem(w, r)
	if !ok {
		return
	}
	ctx := r.Context()
	ids, err := s.assistant.ItemConversationSessions(ctx, agent, r.PathValue("id"))
	if err != nil {
		writeResult(w, nil, err)
		return
	}
	records, err := s.store.AgentSessionRecords(ctx, ids)
	if err != nil {
		writeResult(w, nil, err)
		return
	}
	records, err = s.presentedRecords(ctx, records)
	if err != nil {
		writeResult(w, nil, err)
		return
	}
	// The person's conversation with the assistant about the item, never a
	// message channel's.
	records = slices.DeleteFunc(records, func(session store.AgentSession) bool {
		return !conversationRecord(session) || session.ChannelOrigin != nil || session.Input.ChannelOrigin != nil
	})
	slices.SortFunc(records, func(a, b store.AgentSession) int {
		return cmp.Or(cmp.Compare(a.CreatedAt, b.CreatedAt), cmp.Compare(a.ID, b.ID))
	})
	thread := itemThread{Sessions: []windowedAgentSession{}, Earlier: []store.AgentSession{}}
	remaining, first := window.limit, len(records)
	for index := len(records) - 1; index >= 0; index-- {
		page, err := s.sessionEventWindow(ctx, records[index], eventWindow{limit: max(remaining, 1)})
		if err != nil {
			writeEventWindowError(w, err)
			return
		}
		thread.Sessions = append(thread.Sessions, page)
		first = index
		remaining -= len(page.Events)
		if page.EventsBefore != "" || remaining <= 0 {
			break
		}
	}
	slices.Reverse(thread.Sessions)
	for _, session := range records[:first] {
		thread.Earlier = append(thread.Earlier, summarizeAgentSessionForList(session))
	}
	writeResult(w, thread, nil)
}

// conversationRecord is a session the assistant's conversation shows: its
// role says so, or, without one (a home the assistant has since left), the
// person started it in a chat.
func conversationRecord(session store.AgentSession) bool {
	if session.Role != "" {
		return session.Role == store.AgentSessionRolePersonalAgent
	}
	return session.ParentSessionID == "" && session.IssueID == "" && (session.Source == "" || session.Source == store.SessionSourceChat)
}
