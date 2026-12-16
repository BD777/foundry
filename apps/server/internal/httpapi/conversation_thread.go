package httpapi

import (
	"net/http"
	"slices"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// conversationThreadEvents is the event budget of a thread read without
// ?eventsLimit=: the web's transcript window.
const conversationThreadEvents = 200

// conversationThreadBatch is how many of the newest sessions a thread read
// reads at a time: most windows hold one to three.
const conversationThreadBatch = 3

// conversationThread is an assistant conversation (the home, or an item's)
// as its page first shows it (DEV-422, PA-31; the contract's
// PersonalAgentConversationThread, its sessions windowed): its newest sessions, each
// with its newest events, within one budget of events; the older sessions
// only named, each read when asked for.
type conversationThread struct {
	// Sessions are oldest first; only the oldest may hold older events
	// (eventsBefore), paged through GET /api/agent-sessions/{id}.
	Sessions []windowedAgentSession `json:"sessions"`
	// Earlier names the sessions before those, oldest first; each is read
	// with GET /api/agent-sessions/{id}?eventsLimit=.
	Earlier []store.PersonalAgentThreadSessionRef `json:"earlier"`
	// Children are the sessions those sessions started (the helpers their
	// turns handed work to), named without their transcripts.
	Children []store.AgentSession `json:"children,omitempty"`
}

// handleGetPersonalAgentItemThread answers GET
// /api/personal-agent/items/{id}/thread: the item's conversation, found from
// the item's own records (never the capped session list).
func (s *Server) handleGetPersonalAgentItemThread(w http.ResponseWriter, r *http.Request) {
	window, ok := conversationThreadWindow(w, r)
	if !ok {
		return
	}
	agent, ok := s.personalAgentOfItem(w, r)
	if !ok {
		return
	}
	ids, err := s.assistant.ItemConversationSessions(r.Context(), agent, r.PathValue("id"))
	if err != nil {
		writeResult(w, nil, err)
		return
	}
	refs, err := s.store.AgentSessionRefs(r.Context(), store.AgentSessionRefQuery{IDs: ids})
	if err != nil {
		writeResult(w, nil, err)
		return
	}
	s.writeConversationThread(w, r, refs, window)
}

// handleGetPersonalAgentHomeThread answers GET
// /api/personal-agent/home-thread: the assistant's home conversation, in
// its project and those it lived in before, without the item and message
// channel conversations that run there.
func (s *Server) handleGetPersonalAgentHomeThread(w http.ResponseWriter, r *http.Request) {
	window, ok := conversationThreadWindow(w, r)
	if !ok {
		return
	}
	agent, ok := s.personalAgentOf(w, r)
	if !ok {
		return
	}
	refs, err := s.assistant.HomeConversationSessions(r.Context(), agent)
	if err != nil {
		writeResult(w, nil, err)
		return
	}
	s.writeConversationThread(w, r, refs, window)
}

// conversationThreadWindow is the event budget a thread read asks for: at
// most ?eventsLimit= events, conversationThreadEvents without one.
func conversationThreadWindow(w http.ResponseWriter, r *http.Request) (eventWindow, bool) {
	window, _, err := requestedEventWindow(r)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return window, false
	}
	if window.before != "" || window.through != "" {
		writeError(w, http.StatusBadRequest, "eventsBefore and eventsThrough page one session: read GET /api/agent-sessions/{id}")
		return window, false
	}
	if r.URL.Query().Get("eventsLimit") == "" {
		window.limit = conversationThreadEvents
	}
	return window, true
}

// writeConversationThread answers with the conversation of refs (oldest
// first, named only): the person's conversation among them, its newest
// sessions read with at most window.limit events in all.
func (s *Server) writeConversationThread(w http.ResponseWriter, r *http.Request, refs []store.AgentSession, window eventWindow) {
	ctx := r.Context()
	refs = slices.DeleteFunc(s.presentSessions(ctx, refs), func(session store.AgentSession) bool {
		return !threadSession(session)
	})
	thread := conversationThread{Sessions: []windowedAgentSession{}, Earlier: []store.PersonalAgentThreadSessionRef{}}
	remaining, first := window.limit, len(refs)
	for first > 0 && remaining > 0 {
		batch := refs[max(first-conversationThreadBatch, 0):first]
		ids := make([]string, len(batch))
		for index, ref := range batch {
			ids[index] = ref.ID
		}
		records, err := s.store.AgentSessionRecords(ctx, ids)
		if err != nil {
			writeResult(w, nil, err)
			return
		}
		if records, err = s.presentedRecords(ctx, records); err != nil {
			writeResult(w, nil, err)
			return
		}
		byID := make(map[string]store.AgentSession, len(records))
		for _, record := range records {
			byID[record.ID] = record
		}
		for index := len(batch) - 1; index >= 0 && remaining > 0; index-- {
			first--
			record, found := byID[batch[index].ID]
			if !found || !threadSession(record) {
				continue
			}
			page, err := s.sessionEventWindow(ctx, record, eventWindow{limit: max(remaining, 1)})
			if err != nil {
				writeEventWindowError(w, err)
				return
			}
			thread.Sessions = append(thread.Sessions, page)
			remaining -= len(page.Events)
			if page.EventsBefore != "" {
				remaining = 0
			}
		}
	}
	slices.Reverse(thread.Sessions)
	for _, ref := range refs[:first] {
		thread.Earlier = append(thread.Earlier, store.PersonalAgentThreadSessionRef{ID: ref.ID, CreatedAt: ref.CreatedAt})
	}
	if len(thread.Sessions) > 0 {
		parents := make([]string, len(thread.Sessions))
		for index, session := range thread.Sessions {
			parents[index] = session.ID
		}
		children, err := s.store.AgentSessionRefs(ctx, store.AgentSessionRefQuery{ParentIDs: parents})
		if err != nil {
			writeResult(w, nil, err)
			return
		}
		thread.Children = children
	}
	writeResult(w, thread, nil)
}

// threadSession is a session an assistant conversation shows: the person's
// own with the assistant, never a message channel's.
func threadSession(session store.AgentSession) bool {
	return conversationRecord(session) && session.ChannelOrigin == nil && session.Input.ChannelOrigin == nil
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
