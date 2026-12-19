package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/modeladmission"
	"github.com/foundry-dev/foundry/apps/server/internal/sessions"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

func (s *Server) handleListAgentSessions(w http.ResponseWriter, r *http.Request) {
	workspaceID := requestedWorkspace(actorFromContext(r.Context()), r.URL.Query().Get("workspaceId"))
	view, err := requestedSessionView(r)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	timer := newPhaseTimer("session list")
	defer timer.logIfSlow(time.Second)
	timer.mark("list")
	var items []store.AgentSession
	if mode := r.URL.Query().Get("archived"); mode != "" {
		if mode != "exclude" && mode != "only" && mode != "include" {
			writeError(w, 400, "archived must be exclude, only or include")
			return
		}
		items, err = s.store.ListArchivedSessions(r.Context(), workspaceID, mode)
	} else {
		items, err = s.store.ListAgentSessionSummaries(r.Context(), workspaceID)
	}
	// issueId narrows the list to the sessions that worked for one Issue.
	if issueID := strings.TrimSpace(r.URL.Query().Get("issueId")); err == nil && issueID != "" {
		items = slices.DeleteFunc(items, func(session store.AgentSession) bool { return session.IssueID != issueID })
	}
	if err == nil {
		items = hidePrivateSessions(privateViewer(actorFromContext(r.Context())), items)
		timer.mark("ReconcileAll")
		items = summarizeAgentSessionsForList(s.sessionService.ReconcileAll(r.Context(), items))
		timer.mark("withWaitingChildCounts")
		items, err = s.withWaitingChildCounts(r.Context(), items)
		if err == nil {
			timer.mark("presentSessions")
			items = s.presentSessions(r.Context(), items)
		}
	}
	timer.mark("write")
	if err != nil || view != sessionViewList {
		writeResult(w, items, err)
		return
	}
	if items == nil {
		items = []store.AgentSession{}
	}
	body, err := json.Marshal(sessionListView(items, view, r.URL.Query().Get("archived") == "only"))
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeCacheableJSON(w, r, body)
}

// handleArchivedCount answers how many chats the archive view lists, so a
// badge shows it without reading the rows.
func (s *Server) handleArchivedCount(w http.ResponseWriter, r *http.Request) {
	workspaceID := requestedWorkspace(actorFromContext(r.Context()), r.URL.Query().Get("workspaceId"))
	count, err := s.store.CountArchived(r.Context(), workspaceID)
	writeCacheableResult(w, r, map[string]int{"count": count}, err)
}

func summarizeAgentSessionsForList(sessions []store.AgentSession) []store.AgentSession {
	for index := range sessions {
		sessions[index] = summarizeAgentSessionForList(sessions[index])
	}
	return sessions
}

func summarizeAgentSessionForList(session store.AgentSession) store.AgentSession {
	session.Input.ImportedContext = ""
	session.Input.ProfileTransitionNote = ""
	session.Response = ""
	session.Error = ""
	session.Events = nil
	return session
}

// withWaitingChildCounts stamps the one projection-only field shared by chat
// list and open-chat reads. The field is advisory: a failed count leaves the
// sessions readable with zero, rather than failing the whole read.
func (s *Server) withWaitingChildCounts(ctx context.Context, sessions []store.AgentSession) ([]store.AgentSession, error) {
	ids := make([]string, len(sessions))
	for index, session := range sessions {
		ids[index] = session.ID
	}
	counts, err := s.sessionService.WaitingChildCounts(ctx, ids)
	if err != nil {
		log.Printf("waiting child counts for %d sessions: %v", len(sessions), err)
		counts = nil
	}
	for index := range sessions {
		sessions[index].WaitingChildCount = counts[sessions[index].ID]
	}
	return sessions, nil
}

func (s *Server) handleGetAgentSession(w http.ResponseWriter, r *http.Request) {
	// A reader that missed stream events reads only those (session_events_after.go).
	if r.URL.Query().Has("eventsAfter") {
		s.handleGetAgentSessionEventsAfter(w, r)
		return
	}
	window, windowed, err := requestedEventWindow(r)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	// The route authorized the side-effect-free summary; only a permitted
	// caller may then trigger stale-session reconciliation.
	item, err := s.store.GetAgentSessionRecord(r.Context(), guardedSession(r).ID)
	if err != nil {
		writeResult(w, item, err)
		return
	}
	item, _, err = s.reconcileAgentSession(r.Context(), item)
	if err == nil && sessionEventsRequested(r) && !windowed {
		item, err = s.store.GetAgentSession(r.Context(), item.ID)
	}
	if err == nil {
		var counted []store.AgentSession
		counted, err = s.withWaitingChildCounts(r.Context(), []store.AgentSession{item})
		if err == nil {
			item = counted[0]
		}
	}
	item = s.presentSession(r.Context(), item)
	if err == nil && sessionEventsRequested(r) && windowed {
		window, pageErr := seekEventWindow(r.Context(), s.store, item.ID, window)
		if pageErr != nil {
			writeEventWindowError(w, pageErr)
			return
		}
		page, pageErr := s.sessionEventWindow(r.Context(), item, window)
		if pageErr != nil {
			writeEventWindowError(w, pageErr)
			return
		}
		writeResult(w, page, nil)
		return
	}
	writeResult(w, item, err)
}

func (s *Server) handleGetAgentSessionThread(w http.ResponseWriter, r *http.Request) {
	window, windowed, err := requestedEventWindow(r)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	if window.before != "" || window.through != "" {
		writeError(w, http.StatusBadRequest, "eventsBefore and eventsThrough page one session: read GET /api/agent-sessions/{id}")
		return
	}
	workspaceID := requestedWorkspace(actorFromContext(r.Context()), r.URL.Query().Get("workspaceId"))
	var items []store.AgentSession
	if windowed {
		items, err = s.store.ListAgentSessionThreadRecords(r.Context(), workspaceID, r.PathValue("id"))
	} else {
		items, err = s.store.ListAgentSessionThread(r.Context(), workspaceID, r.PathValue("id"))
	}
	if err != nil {
		writeResult(w, items, err)
		return
	}
	items, err = s.presentedRecords(r.Context(), items)
	if err != nil {
		writeResult(w, items, err)
		return
	}
	if !windowed {
		writeResult(w, items, nil)
		return
	}
	// Each session's newest events: older ones are paged per session.
	pages := make([]windowedAgentSession, 0, len(items))
	for _, item := range items {
		page, err := s.sessionEventWindow(r.Context(), item, window)
		if err != nil {
			writeEventWindowError(w, err)
			return
		}
		pages = append(pages, page)
	}
	writeResult(w, pages, nil)
}

// presentedRecords are session records as a transcript read shows them:
// reconciled, with their waiting child counts, presented.
func (s *Server) presentedRecords(ctx context.Context, items []store.AgentSession) ([]store.AgentSession, error) {
	items = s.sessionService.ReconcileAll(ctx, items)
	items, err := s.withWaitingChildCounts(ctx, items)
	if err != nil {
		return items, err
	}
	return s.presentSessions(ctx, items), nil
}

// issueExecutionsShown is how many of an Issue's latest executions its
// conversation reads.
const issueExecutionsShown = 20

// handleListIssueExecutions reads an Issue's latest executions as a chat
// reads its sessions (handleGetAgentSessionThread): each with its newest
// events (?eventsLimit=, by default the most a read returns); older ones are
// paged per session through GET /api/agent-sessions/{id}.
func (s *Server) handleListIssueExecutions(w http.ResponseWriter, r *http.Request) {
	window, _, err := requestedEventWindow(r)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	if window.before != "" || window.through != "" {
		writeError(w, http.StatusBadRequest, "eventsBefore and eventsThrough page one session: read GET /api/agent-sessions/{id}")
		return
	}
	if window.limit == 0 {
		window.limit = maxEventsWindow
	}
	issue, err := s.store.GetIssue(r.Context(), r.PathValue("id"))
	if err != nil {
		writeResult(w, nil, err)
		return
	}
	items, err := s.store.ListIssueExecutionRecords(r.Context(), issue.WorkspaceID, issue.ID, issueExecutionsShown)
	if err != nil {
		writeResult(w, nil, err)
		return
	}
	items, err = s.presentedRecords(r.Context(), items)
	if err != nil {
		writeResult(w, items, err)
		return
	}
	pages := make([]windowedAgentSession, 0, len(items))
	for _, item := range items {
		page, err := windowSessionEvents(r.Context(), s.store, item, window)
		if err != nil {
			writeEventWindowError(w, err)
			return
		}
		pages = append(pages, page)
	}
	writeResult(w, pages, nil)
}

func (s *Server) handleGetAgentSubagentTranscript(w http.ResponseWriter, r *http.Request) {
	taskID := strings.TrimSpace(r.PathValue("taskId"))
	if taskID == "" {
		writeError(w, http.StatusBadRequest, "session id and task id are required")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
	defer cancel()
	transcript, err := s.hub.ReadAgentSubagentTranscript(ctx, guardedSession(r), taskID)
	writeResult(w, transcript, err)
}

func (s *Server) handleListAgentSubagents(w http.ResponseWriter, r *http.Request) {
	session := guardedSession(r)
	// Readers read this list once per session view and then follow
	// agent_subagent_updated; it is served from the cache until a subagent
	// event arrives, and concurrent readers share one device round trip.
	// Chats read digests (?view=digest); agents, the whole list.
	ctx, cancel := context.WithTimeout(r.Context(), subagentReadWait)
	defer cancel()
	view := subagentListViewOf(r)
	body, err := s.hub.subagents.load(ctx, session.ID, view, store.IsActiveSessionStatus(session.Status), s.hub.subagentListFetch(session, view))
	if err != nil {
		writeResult(w, nil, err)
		return
	}
	writeCacheableJSON(w, r, body)
}

// handleCreateAgentSession starts a session (resolveNewSession). A request
// with an Idempotency-Key or an inputId already taken answers with the
// session it started.
func (s *Server) handleCreateAgentSession(w http.ResponseWriter, r *http.Request) {
	var input store.CreateAgentSessionInput
	if !decodeJSONRequest(w, r, &input) || !validRequestedInputID(w, input.InputID) {
		return
	}
	start, err := s.resolveNewSession(r.Context(), actorFromContext(r.Context()), &input, false)
	if err != nil {
		writeResult(w, nil, err)
		return
	}
	idempotent, handled := s.beginIdempotentRequest(w, r, "agent-sessions/create", input, http.StatusCreated)
	if handled {
		return
	}
	defer idempotent.release()
	sent := sentInput{id: input.InputID, workspaceID: input.WorkspaceID, status: http.StatusCreated}
	if s.replaySentInput(w, r, sent, idempotent) {
		return
	}
	session, err := s.sessionService.DispatchNew(r.Context(), input, sessions.StartOptions{Reconcile: true})
	if err != nil {
		var admission *modeladmission.Refusal
		switch {
		case errors.As(err, &admission):
			writeResult(w, nil, err)
		case errors.Is(err, store.ErrSessionInputExists) && s.replaySentInput(w, r, sent, idempotent):
		case session.ID != "":
			// Created, but its device could not take it: the failed session.
			writeJSON(w, errorStatus(err), s.presentSession(r.Context(), sessions.Slim(session)))
		default:
			writeResult(w, nil, err)
		}
		return
	}
	s.noteMemberRouting(r.Context(), session, start.note)
	session = s.presentSession(r.Context(), sessions.Slim(session))
	idempotent.record(r.Context(), session)
	writeJSON(w, http.StatusCreated, session)
}

func (s *Server) handleSendAgentSessionMessage(w http.ResponseWriter, r *http.Request) {
	actor := actorFromContext(r.Context())
	anchor := guardedSession(r)
	if anchor.ArchivedAt != "" {
		writeResult(w, nil, store.ErrSessionArchived)
		return
	}
	if !s.canControlSession(r.Context(), actor, anchor) {
		writeForbidden(w, "you cannot send messages to this session")
		return
	}
	var input store.SendAgentSessionInput
	if !decodeJSONRequest(w, r, &input) || !validRequestedInputID(w, input.InputID) {
		return
	}
	input.SentBySessionID = messageSender(actor)
	if s.refusePersonChannelInput(w, r, anchor.ID, input.SentBySessionID) {
		return
	}
	idempotent, handled := s.beginIdempotentRequest(w, r, "agent-sessions/messages:"+anchor.ID, input, http.StatusOK)
	if handled {
		return
	}
	defer idempotent.release()
	// A message this session already took is answered with the session,
	// before a now-running turn could refuse (requireIdle) or be steered.
	sent := sentInput{id: input.InputID, sessionID: anchor.ID, workspaceID: anchor.WorkspaceID, status: http.StatusOK}
	if s.replaySentInput(w, r, sent, idempotent) {
		return
	}
	wasActive := store.IsActiveSessionStatus(anchor.Status)
	session, err := s.sessionService.Send(r.Context(), anchor.ID, input, nil)
	if err != nil {
		if errors.Is(err, store.ErrSessionInputExists) && s.replaySentInput(w, r, sent, idempotent) {
			return
		}
		writeResult(w, nil, err)
		return
	}
	if wasActive {
		s.sessionService.AuditControl(r.Context(), session, "Steered by orchestrator", messageSender(actor))
	}
	session = s.presentSession(r.Context(), sessions.Slim(session))
	idempotent.record(r.Context(), session)
	writeResult(w, session, nil)
}

func (s *Server) handleCancelAgentSession(w http.ResponseWriter, r *http.Request) {
	actor := actorFromContext(r.Context())
	anchor := guardedSession(r)
	if !s.canControlSession(r.Context(), actor, anchor) {
		writeForbidden(w, "you cannot cancel this session")
		return
	}
	session, err := s.sessionService.Cancel(r.Context(), anchor.ID, messageSender(actor))
	writeResult(w, s.presentSession(r.Context(), sessions.Slim(session)), err)
}
