package httpapi

import (
	"context"
	"errors"
	"log"
	"net/http"
	"strings"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// A message one session sends another names its sender on its transcript
// event (AgentSessionEventMetadata.SentBySessionID): an input's event is
// written by the store (SessionInputEvents); a message steered into a
// running turn is written by its device, and named here when it arrives.

// messageSender is the session a caller sends as: its own, for a session
// token; none for a person.
func messageSender(actor Actor) string {
	if !actor.Agent() {
		return ""
	}
	return actor.Identity.SessionID
}

// withSteerSender names the session that sent a steered message on the
// event its device reports for it. Every report of the event names the
// same sender, so one sent again stays unchanged.
func (h *DaemonHub) withSteerSender(ctx context.Context, event store.AgentSessionEvent) store.AgentSessionEvent {
	inputID, steered := store.SessionInputIDOfEvent(event.ID)
	if event.Label != store.EventLabelSteeredIntoTurn || !steered {
		return event
	}
	sender, err := h.store.SessionInputSender(ctx, event.SessionID, inputID)
	if err != nil {
		log.Printf("read sender of steered message %s: %v", event.ID, err)
		return event
	}
	if sender == "" {
		return event
	}
	metadata := store.AgentSessionEventMetadata{}
	if event.Metadata != nil {
		metadata = *event.Metadata
	}
	metadata.SentBySessionID = sender
	// A child's report says so structurally, as the one that starts a turn
	// does: its text is written for the model.
	if item, found, err := h.store.SessionInboxItem(ctx, event.SessionID, inputID); err != nil {
		log.Printf("read source of steered message %s: %v", event.ID, err)
	} else if found && item.InputSource != nil && item.InputSource.Kind == "child_report" {
		metadata.InputSource = item.InputSource
	}
	event.Metadata = &metadata
	return event
}

// handleGetSessionLink names a session for a link to it (the session that
// started a chat or sent it a message), for a caller who may view it.
func (s *Server) handleGetSessionLink(w http.ResponseWriter, r *http.Request) {
	link, err := s.sessionLink(r.Context(), guardedSession(r))
	if err != nil {
		writeResult(w, nil, err)
		return
	}
	writeJSON(w, http.StatusOK, link)
}

// maxSessionLinkBatch bounds one batch read: the Web names the sessions one
// page lists, and a page lists far fewer.
const maxSessionLinkBatch = 100

type sessionLinkBatch struct {
	Links   map[string]store.SessionLink `json:"links"`
	Missing []string                     `json:"missing"`
}

// handleGetSessionLinks names many sessions in one request (ids=a,b,c): the
// link of each one the caller may view, and the ids it may not view or that do
// not exist as missing. The Web refreshes every linked session on a page each
// fifteen seconds; one request per session made that a request storm.
func (s *Server) handleGetSessionLinks(w http.ResponseWriter, r *http.Request) {
	ids := sessionLinkIDs(r.URL.Query().Get("ids"))
	if len(ids) > maxSessionLinkBatch {
		writeError(w, http.StatusBadRequest, "name at most 100 sessions in one request")
		return
	}
	scope, err := s.requestScope(r)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "resolve access")
		return
	}
	result := sessionLinkBatch{Links: map[string]store.SessionLink{}, Missing: []string{}}
	for _, id := range ids {
		session, err := s.store.GetAgentSessionSummary(r.Context(), id)
		if errors.Is(err, store.ErrNotFound) {
			result.Missing = append(result.Missing, id)
			continue
		}
		if err != nil {
			writeResult(w, nil, err)
			return
		}
		if workspaceRefusal(scope, session.WorkspaceID, store.WorkspaceRoleViewer) != nil || privateHiddenFrom(actorFromContext(r.Context()), session) {
			result.Missing = append(result.Missing, id)
			continue
		}
		link, err := s.sessionLink(r.Context(), session)
		if err != nil {
			writeResult(w, nil, err)
			return
		}
		result.Links[id] = link
	}
	writeJSON(w, http.StatusOK, result)
}

// sessionLink names a session as the chat list shows it: a rename or an AI
// title wins over the session's own title.
func (s *Server) sessionLink(ctx context.Context, session store.AgentSession) (store.SessionLink, error) {
	link := store.SessionLink{ID: session.ID, WorkspaceID: session.WorkspaceID, Title: session.Title, ArchivedAt: session.ArchivedAt}
	title, err := s.store.GetChatTitle(ctx, session.WorkspaceID, session.ID)
	if err != nil {
		return link, err
	}
	if strings.TrimSpace(title) != "" {
		link.Title = title
	}
	return link, nil
}

// sessionLinkIDs splits a comma-separated id list, dropping blanks and repeats.
func sessionLinkIDs(raw string) []string {
	seen := map[string]bool{}
	ids := []string{}
	for _, id := range strings.Split(raw, ",") {
		id = strings.TrimSpace(id)
		if id == "" || seen[id] {
			continue
		}
		seen[id] = true
		ids = append(ids, id)
	}
	return ids
}
