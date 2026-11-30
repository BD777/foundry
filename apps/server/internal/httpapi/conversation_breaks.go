package httpapi

import "net/http"

// GET /api/personal-agent/conversation-breaks (and /api/assistants/{assistant}/…):
// where the assistant's conversation went on in a fresh context and why,
// newest first, a break asked for and not yet taken among them (DEV-336).
func (s *Server) handleConversationBreaks(w http.ResponseWriter, r *http.Request) {
	agent, ok := s.personalAgentOf(w, r)
	if !ok {
		return
	}
	breaks, err := s.assistant.ConversationBreaks(r.Context(), agent)
	writeResult(w, breaks, err)
}

// POST /api/personal-agent/new-conversation: the person's "new topic" on the
// home; their next message there starts a fresh context.
func (s *Server) handleNewConversation(w http.ResponseWriter, r *http.Request) {
	agent, ok := s.personalAgentOf(w, r)
	if !ok {
		return
	}
	b, err := s.assistant.PersonNewConversation(r.Context(), agent)
	writeResult(w, b, err)
}
