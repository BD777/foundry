package httpapi

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/http"
	"reflect"
	"slices"
	"strings"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/sessions"
	"github.com/foundry-dev/foundry/apps/server/internal/sessionwork"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

func (s *Server) importSessionWork(ctx context.Context, session store.AgentSession) error {
	if session.Scheduled != nil {
		var tasks []store.AgentScheduledTask
		for _, e := range session.Events {
			if e.Metadata != nil && e.Metadata.TimerSnapshot != nil {
				tasks = *e.Metadata.TimerSnapshot
			}
		}
		for _, timer := range session.Scheduled.Timers {
			index := slices.IndexFunc(tasks, func(t store.AgentScheduledTask) bool { return t.ID == timer.ID })
			if index < 0 {
				continue
			}
			if _, err := s.store.SaveSessionWork(ctx, sessionwork.Timer(session, store.SessionKeptTimer{AgentScheduledTask: tasks[index], FirstSeenAt: timer.FirstSeenAt})); err != nil {
				return err
			}
		}
	}
	for _, item := range sessionwork.FromEvents(session) {
		if _, err := s.store.SaveSessionWork(ctx, item); err != nil {
			return err
		}
	}
	return nil
}

// importThreadWork imports the work the thread's readable sessions record in
// their events, schedules and child sessions.
func (s *Server) importThreadWork(ctx context.Context, session store.AgentSession) error {
	thread, err := s.store.SessionWorkSources(ctx, sessionwork.Thread(session))
	if err != nil {
		return err
	}
	for _, member := range thread {
		if !s.canReadSession(ctx, actorFromContext(ctx), member) {
			continue
		}
		member.Events, err = s.store.AgentSessionStateEvents(ctx, member.ID, "")
		if err != nil {
			return err
		}
		// Importing writes only what is new. A database another process
		// holds locked past the busy timeout delays that import to the next
		// read; it does not fail this one.
		if err = s.importSessionWork(ctx, member); err != nil {
			if !store.IsBusy(err) {
				return err
			}
			log.Printf("session work: import for %s deferred: %v", member.ID, err)
		}
		if err = s.importWorkChildren(ctx, member); err != nil {
			if !store.IsBusy(err) {
				return err
			}
			log.Printf("session work: child import for %s deferred: %v", member.ID, err)
		}
	}
	return nil
}

func (s *Server) sessionWorkList(ctx context.Context, session store.AgentSession) (store.SessionWorkList, error) {
	if err := s.importThreadWork(ctx, session); err != nil {
		return store.SessionWorkList{}, err
	}
	list, err := s.store.ListSessionWork(ctx, sessionwork.Thread(session), "")
	if err == nil {
		// A thread's items share a few sessions: each is read, and its
		// access checked, once per list. Read per item, they were the read
		// pool's second busiest caller (DEV-399).
		type readable struct {
			session store.AgentSession
			ok      bool
		}
		seen := map[string]readable{}
		read := func(id string) (store.AgentSession, bool) {
			if known, ok := seen[id]; ok {
				return known.session, known.ok
			}
			found, readErr := s.store.GetAgentSessionSummary(ctx, id)
			known := readable{found, readErr == nil && s.canReadSession(ctx, actorFromContext(ctx), found)}
			seen[id] = known
			return known.session, known.ok
		}
		visible := list.Items[:0]
		for _, item := range list.Items {
			if !store.StandaloneSessionWork(item) {
				continue
			}
			if _, ok := read(item.SessionID); ok {
				item.SharedSessionCount = len(item.RelatedSessionIDs)
				refs := []string{}
				for _, id := range item.RelatedSessionIDs {
					if related, ok := read(id); ok {
						refs = append(refs, id)
						item.RelatedSessions = append(item.RelatedSessions, store.WorkSessionReference{ID: id, Title: related.Title, WorkspaceID: related.WorkspaceID})
					}
				}
				item.RelatedSessionIDs = refs
				visible = append(visible, item)
			}
		}
		list.Items = visible
		for _, item := range list.Items {
			if !strings.HasPrefix(item.SourceID, "coverage:") {
				continue
			}
			if item.Observation.Error == "" {
				list.Coverage[strings.TrimPrefix(item.SourceID, "coverage:")] = item.Observation.Status
			} else {
				list.Coverage[strings.TrimPrefix(item.SourceID, "coverage:")] = item.Observation.Error
			}
		}
	}
	if err == nil {
		projectWorkSchedulerReadiness(&list, time.Now().UTC())
	}
	return list, err
}

// Readiness is a read-time diagnostic. Device connectivity and the daemon's
// package version do not prove that its resident execution host has a scheduler.
// Never acknowledge controls or change stored device observations here.
func projectWorkSchedulerReadiness(list *store.SessionWorkList, now time.Time) {
	if list.Coverage == nil {
		list.Coverage = map[string]string{}
	}
	status := store.WorkSchedulerState(list.Coverage["observedAt"], now)
	reason := ""
	switch status {
	case "not_observed":
		reason = "The device has not confirmed a work scheduler. Update this device's Worker and let its execution service switch when idle; registering work does not activate scheduling."
	case "stale":
		reason = "The work scheduler heartbeat is stale. Future wake-ups are unconfirmed until the device's execution service reconnects."
	}
	list.Coverage["scheduler"] = status
	if reason != "" {
		list.Coverage["schedulerError"] = reason
	} else {
		delete(list.Coverage, "schedulerError")
	}
	for i := range list.Items {
		item := &list.Items[i]
		if reason != "" && item.Kind == "schedule" && item.Management == "managed" && item.DesiredState == "enabled" && item.Observation.Error == "" &&
			(!slices.Contains([]string{"completed", "stopped", "failed"}, item.Observation.Status) || item.Observation.ConfirmedRevision < item.Revision) {
			item.Observation.Error = reason
		}
	}
}

// workPanelItem is what the chat's work panel draws: the schedule and agent
// rows it presents (the web's isSidebarWork), and the Foundry child-agent
// rows its waiting-children mark counts even once removed.
func workPanelItem(item store.SessionWork) bool {
	if item.Kind == "agent" && item.Source == "foundry" && item.SourceID != "" {
		return true
	}
	return item.DesiredState != "removed" && store.StandaloneSessionWork(item) &&
		(item.Kind == "schedule" || item.Kind == "agent")
}

// handleListSessionWork answers the thread's whole work list, or with
// view=panel only the items the chat's work panel draws (a thread's finished
// background commands run to the thousand and the panel shows none of them).
// The panel view is conditional: an unchanged list answers 304.
func (s *Server) handleListSessionWork(w http.ResponseWriter, r *http.Request) {
	view := r.URL.Query().Get("view")
	if view != "" && view != "panel" {
		writeError(w, http.StatusBadRequest, "view must be panel or omitted")
		return
	}
	list, err := s.sessionWorkList(r.Context(), guardedSession(r))
	if view == "" {
		writeResult(w, list, err)
		return
	}
	if err == nil {
		list.Items = slices.DeleteFunc(list.Items, func(item store.SessionWork) bool { return !workPanelItem(item) })
	}
	writeCacheableResult(w, r, list, err)
}
func (s *Server) handleControlSessionWork(w http.ResponseWriter, r *http.Request) {
	session := guardedSession(r)
	if !s.canControlSession(r.Context(), actorFromContext(r.Context()), session) {
		writeForbidden(w, "you cannot control this session's work")
		return
	}
	var input store.WorkControlInput
	if !decodeJSONRequest(w, r, &input) {
		return
	}
	result, err := s.controlWork(r.Context(), session, input)
	writeResult(w, result, err)
}
func (s *Server) controlWork(ctx context.Context, session store.AgentSession, input store.WorkControlInput) (store.WorkOperation, error) {
	op, err := s.controlWorkLocked(ctx, session, input)
	if err == nil {
		// Desired state is durable before an event is published or any
		// device acts; the event's reactions run outside the work lock.
		s.workAudit(ctx, session, "Work control requested", op)
	}
	return op, err
}

func (s *Server) controlWorkLocked(ctx context.Context, session store.AgentSession, input store.WorkControlInput) (store.WorkOperation, error) {
	s.workMu.Lock()
	defer s.workMu.Unlock()
	if input.Action == "adopt" && actorFromContext(ctx).Agent() {
		return store.WorkOperation{}, &statusError{http.StatusForbidden, errors.New("an unconfirmed OS task must be associated by the person before an agent may control it")}
	}
	if input.IdempotencyKey == "" || len(input.IdempotencyKey) > 160 {
		return store.WorkOperation{}, &statusError{http.StatusBadRequest, errors.New("idempotencyKey (at most 160 characters) required")}
	}
	if !slices.Contains([]string{"pause", "resume", "stop", "remove", "run", "adopt", "stop_all", "pause_all", "link", "unlink"}, input.Action) {
		return store.WorkOperation{}, &statusError{http.StatusBadRequest, errors.New("unknown work action")}
	}
	if input.Action == "link" || input.Action == "unlink" {
		related, err := s.store.GetAgentSessionSummary(ctx, input.RelatedSessionID)
		if err != nil || related.WorkspaceID != session.WorkspaceID || !s.canControlSession(ctx, actorFromContext(ctx), related) {
			return store.WorkOperation{}, &statusError{http.StatusForbidden, errors.New("you cannot associate this session with a service")}
		}
	}
	list, err := s.sessionWorkList(ctx, session)
	if err != nil {
		return store.WorkOperation{}, err
	}
	list, err = s.store.ListSessionWork(ctx, sessionwork.Thread(session), "")
	if err != nil {
		return store.WorkOperation{}, err
	}
	for _, item := range list.Items {
		if input.Action == "stop_all" || input.Action == "pause_all" {
			action := "stop"
			if input.Action == "pause_all" {
				action = "pause"
			}
			if len(item.RelatedSessionIDs) > 0 || !slices.Contains(item.AllowedActions, action) {
				continue
			}
		}
		if input.Action != "stop_all" && input.Action != "pause_all" && input.ID != "" && input.ID != item.ID {
			continue
		}
		owner, readErr := s.store.GetAgentSessionSummary(ctx, item.SessionID)
		if readErr != nil || !s.canControlWorkSource(ctx, actorFromContext(ctx), item, owner) {
			return store.WorkOperation{}, &statusError{http.StatusForbidden, errors.New("you cannot control a descendant session's work")}
		}
	}

	if actor := actorFromContext(ctx); actor.Agent() {
		input.RequestedBySessionID = actor.Identity.SessionID
	}
	op, err := s.store.ControlSessionWork(ctx, sessionwork.Thread(session), session.ID, input)
	if err != nil {
		return op, &statusError{http.StatusConflict, err}
	}
	return op, nil
}
func (s *Server) canControlWorkSource(ctx context.Context, actor Actor, item store.SessionWork, owner store.AgentSession) bool {
	if item.Source == "foundry" && item.Kind == "process" {
		scope, err := s.contextScope(ctx, actor)
		if err == nil && scope.issueID == "" && scope.can(item.WorkspaceID, store.WorkspaceRoleMember) {
			return true
		}
	}
	return s.canControlSession(ctx, actor, owner)
}

func (s *Server) workAudit(ctx context.Context, session store.AgentSession, label string, value any) {
	raw, _ := json.Marshal(value)
	event := store.AgentSessionEvent{ID: fmt.Sprintf("evt_work_%d", time.Now().UnixNano()), SessionID: session.ID, At: time.Now().UTC().Format(time.RFC3339Nano), Label: label, Detail: string(raw), Level: "info"}
	if s.store.AppendAgentSessionEvent(ctx, event) == nil {
		s.sessions.Recorded(ctx, session.WorkspaceID, event)
	}
}

type createWorkInput struct {
	Title          string         `json:"title"`
	Spec           store.WorkSpec `json:"spec"`
	IdempotencyKey string         `json:"idempotencyKey"`
	Kind           string         `json:"kind"`
}

func (s *Server) createWork(ctx context.Context, session store.AgentSession, input createWorkInput) (store.SessionWork, error) {
	if session.ArchivedAt != "" {
		return store.SessionWork{}, store.ErrSessionArchived
	}
	if input.IdempotencyKey == "" || len(input.IdempotencyKey) > 160 {
		return store.SessionWork{}, &statusError{http.StatusBadRequest, errors.New("idempotencyKey required")}
	}
	if input.Title == "" || len(input.Title) > 300 {
		return store.SessionWork{}, &statusError{http.StatusBadRequest, errors.New("title (at most 300 characters) required")}
	}
	kind := input.Kind
	if kind == "" {
		kind = "schedule"
	}
	if kind != "schedule" && kind != "process" {
		return store.SessionWork{}, &statusError{http.StatusBadRequest, errors.New("kind must be schedule or process")}
	}
	if input.Spec.ManualRunAt != "" || input.Spec.NativeSessionID != "" || input.Spec.ExpiresAt != "" {
		return store.SessionWork{}, &statusError{http.StatusBadRequest, errors.New("manualRunAt, nativeSessionId and expiresAt are server-owned fields")}
	}
	if kind == "schedule" {
		if input.Spec.Prompt == "" || len(input.Spec.Prompt) > 64000 {
			return store.SessionWork{}, &statusError{http.StatusBadRequest, errors.New("prompt (at most 64000 characters) required")}
		}
		if (input.Spec.At == "") == (input.Spec.Schedule == "") {
			return store.SessionWork{}, &statusError{http.StatusBadRequest, errors.New("specify exactly one of schedule or at")}
		}
		if input.Spec.At != "" {
			if _, err := time.Parse(time.RFC3339Nano, input.Spec.At); err != nil {
				return store.SessionWork{}, &statusError{http.StatusBadRequest, errors.New("at must be an RFC3339 instant")}
			}
		}
		if input.Spec.Schedule != "" && !sessionwork.ValidCron(input.Spec.Schedule) {
			return store.SessionWork{}, &statusError{http.StatusBadRequest, errors.New("schedule must be a five-field cron")}
		}
		if input.Spec.TimeZone == "" {
			input.Spec.TimeZone = "UTC"
		}
		if _, err := time.LoadLocation(input.Spec.TimeZone); err != nil {
			return store.SessionWork{}, &statusError{http.StatusBadRequest, errors.New("unknown IANA time zone")}
		}
		if input.Spec.Target != "" && input.Spec.Target != "continue_thread" && input.Spec.Target != "new_session" {
			return store.SessionWork{}, &statusError{http.StatusBadRequest, errors.New("unknown schedule target")}
		}
		input.Spec.Recurring = input.Spec.Schedule != ""
	} else if len(input.Spec.Argv) == 0 {
		return store.SessionWork{}, &statusError{http.StatusBadRequest, errors.New("argv required")}
	}
	w := sessionwork.Base(session, kind, "foundry", input.IdempotencyKey, input.Title)
	w.Spec = input.Spec
	definition := w
	w.AllowedActions = []string{"stop", "remove", "resume", "pause"}
	if kind == "schedule" {
		w.AllowedActions = append(w.AllowedActions, "run")
	}
	w, err := s.store.SaveSessionWork(ctx, w)
	if err == nil {
		storedSpec := w.Spec
		storedSpec.ManualRunAt = "" // Controls do not change the creation definition.
		if w.Title != definition.Title || w.Kind != definition.Kind || !reflect.DeepEqual(storedSpec, definition.Spec) {
			return w, &statusError{http.StatusConflict, errors.New("idempotency key already used for a different work definition")}
		}
		s.workAudit(ctx, session, "Work registered", map[string]string{"id": w.ID, "title": w.Title})
		if list, readErr := s.store.ListSessionWork(ctx, sessionwork.Thread(session), ""); readErr == nil {
			list.Items = []store.SessionWork{w}
			projectWorkSchedulerReadiness(&list, time.Now().UTC())
			w = list.Items[0]
		}
	}
	return w, err
}
func (s *Server) handleCreateSessionWork(w http.ResponseWriter, r *http.Request) {
	session := guardedSession(r)
	if !s.canControlSession(r.Context(), actorFromContext(r.Context()), session) {
		writeForbidden(w, "you cannot create work for this session")
		return
	}
	var input createWorkInput
	if !decodeJSONRequest(w, r, &input) {
		return
	}
	item, err := s.createWork(r.Context(), session, input)
	writeResult(w, item, err)
}

// Device sync is intentionally HTTP: execution-host owns one reconciler across
// daemon reconnects, and controls survive even when there is no open session turn.
func (s *Server) handleDeviceWork(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	actor := actorFromContext(ctx)
	deviceID := actor.DeviceID
	if r.Method == http.MethodPost {
		var body struct {
			Items    []store.SessionWork `json:"items"`
			Coverage map[string]string   `json:"coverage"`
		}
		if !decodeJSONRequest(w, r, &body) {
			return
		}
		if len(body.Items) > 500 {
			writeError(w, http.StatusBadRequest, "at most 500 observations")
			return
		}
		for _, item := range body.Items {
			session, err := s.store.GetAgentSessionSummary(ctx, item.SessionID)
			if err != nil || !actor.ActsAsDevice(session.DeviceID) {
				writeError(w, http.StatusNotFound, "not found")
				return
			}
			deviceID = session.DeviceID
			if item.ID != sessionwork.ID(session.ID, item.Source, item.SourceID) {
				writeError(w, http.StatusBadRequest, "invalid work identity")
				return
			}
			item.SessionID = session.ID
			item.ThreadID = sessionwork.Thread(session)
			item.WorkspaceID = session.WorkspaceID
			item.DeviceID = session.DeviceID
			observation := item.Observation
			// Registering a newly discovered definition cannot persist an ACK
			// before its revision has been checked against server-owned intent.
			item.Observation.ConfirmedRevision = 0
			saved, saveErr := s.store.SaveSessionWork(ctx, item)
			if saveErr != nil {
				writeResult(w, nil, saveErr)
				return
			}
			if observation.ConfirmedRevision > saved.Revision {
				writeError(w, http.StatusBadRequest, "observation names a future control revision")
				return
			}
			if err := s.store.ObserveSessionWork(ctx, item.ID, observation); err != nil {
				writeResult(w, nil, err)
				return
			}
		}
		if deviceID != "" && body.Coverage != nil {
			if err := s.store.SaveWorkCoverage(ctx, deviceID, body.Coverage); err != nil {
				writeResult(w, nil, err)
				return
			}
			s.workSchedulers.observed(deviceID, body.Coverage["observedAt"])
		}
	}
	if deviceID == "" {
		writeError(w, http.StatusForbidden, "device credential required")
		return
	}
	// Session timers are imported without loading the full transcript: a
	// session a sandboxed host runs reports them only in its events.
	if sessions, err := s.store.DeviceSessionTimers(ctx, deviceID, time.Now().UTC()); err == nil && len(sessions) > 0 {
		ids := make([]string, 0, len(sessions))
		for _, timers := range sessions {
			ids = append(ids, timers.SessionID)
		}
		owners, err := s.store.GetAgentSessionSummaries(ctx, ids)
		if err != nil {
			writeResult(w, nil, err)
			return
		}
		for _, timers := range sessions {
			session, found := owners[timers.SessionID]
			if !found {
				continue
			}
			for _, timer := range timers.Timers {
				if _, err = s.store.SaveSessionWork(ctx, sessionwork.Timer(session, timer)); err != nil {
					writeResult(w, nil, err)
					return
				}
			}
		}
	}
	if cursor, incremental := r.URL.Query()["cursor"]; incremental {
		s.writeDeviceWorkChanges(w, r, deviceID, cursor[0])
		return
	}
	list, err := s.store.ListSessionWork(ctx, "", deviceID)
	if err == nil {
		err = s.prepareDeviceWork(r, deviceID, &list)
	}
	if err == nil {
		stops := map[int]store.SessionWork{}
		s.workMu.Lock()
		for index, item := range list.Items {
			if item.Source == "foundry" && item.Kind == "agent" {
				var stop bool
				if list.Items[index], stop = s.settleWorkChild(ctx, item); stop {
					stops[index] = list.Items[index]
				}
				continue
			}
			if item.Kind != "schedule" || item.Observation.RunID == "" {
				continue
			}
			list.Items[index], err = s.settleScheduledWork(ctx, item, nil)
			if err != nil {
				break
			}
		}
		s.workMu.Unlock()
		if err == nil {
			for index, item := range s.stopWorkChildren(ctx, stops) {
				list.Items[index] = item
			}
		}
	}
	writeResult(w, list, err)
}

// deviceWorkPageSize bounds one incremental read: about 100 KB of JSON
// before compression, which a slow link moves within the request timeout.
const deviceWorkPageSize = 100

// writeDeviceWorkChanges answers a reconciler that keeps its own inventory
// with what changed after its cursor (DEV-085). The work whose state follows
// other records is settled first; what that changes is written, so it is
// part of the changes read next.
func (s *Server) writeDeviceWorkChanges(w http.ResponseWriter, r *http.Request, deviceID, cursor string) {
	ctx := r.Context()
	stops := map[int]store.SessionWork{}
	err := func() error {
		s.workMu.Lock()
		defer s.workMu.Unlock()
		settle, err := s.store.DeviceSessionWorkToSettle(ctx, deviceID)
		if err != nil {
			return err
		}
		for index, item := range settle {
			if item.Source == "foundry" && item.Kind == "agent" {
				if settled, stop := s.settleWorkChild(ctx, item); stop {
					stops[index] = settled
				}
				continue
			}
			if _, err = s.settleScheduledWork(ctx, item, nil); err != nil {
				return err
			}
		}
		return nil
	}()
	if err == nil {
		s.stopWorkChildren(ctx, stops)
	}
	var list store.SessionWorkList
	cursor, scopesSent, _ := strings.Cut(cursor, deviceWorkScopesMark)
	if err == nil {
		list, err = s.store.DeviceSessionWorkChanges(ctx, deviceID, cursor, deviceWorkPageSize)
	}
	if err == nil {
		err = s.prepareDeviceWork(r, deviceID, &list)
	}
	if err == nil {
		// The device keeps the scopes it was told (the Worker's
		// supervisor adds each to its inventory and saves it with the
		// cursor), so they go only when they changed since the cursor
		// it sends: every scope each poll read every controlled thread
		// again.
		scopes := deviceWorkScopesDigest(list.Scopes)
		if scopes == scopesSent {
			list.Scopes = nil
		}
		list.Cursor += deviceWorkScopesMark + scopes
	}
	writeResult(w, list, err)
}

// deviceWorkScopesMark separates, in a device's work cursor, the store's
// change cursor from the digest of the scopes the device was last told.
// The Worker keeps the cursor as an opaque string.
const deviceWorkScopesMark = "~"

// deviceWorkScopesDigest names a device's scopes as listed.
func deviceWorkScopesDigest(scopes []store.SessionWorkScope) string {
	encoded, _ := json.Marshal(scopes)
	sum := sha256.Sum256(encoded)
	return hex.EncodeToString(sum[:8])
}

// prepareDeviceWork completes a device's work list for its reconciler: the
// scopes of controlled threads are named, and each item carries its folder.
func (s *Server) prepareDeviceWork(r *http.Request, deviceID string, list *store.SessionWorkList) error {
	ctx := r.Context()
	// Look each workspace up once: a device lists every item it ever
	// reported (thousands), and its scopes, in a few workspaces.
	type folder struct {
		path string
		read bool
	}
	folders := map[string]folder{}
	pathOf := func(workspaceID string) (string, bool) {
		found, known := folders[workspaceID]
		if !known {
			if workspace, readErr := s.store.GetWorkspace(ctx, workspaceID); readErr == nil {
				found = folder{path: workspace.LocalPath, read: true}
			}
			folders[workspaceID] = found
		}
		return found.path, found.read
	}
	roots := append(append([]string{}, list.StoppedThreads...), list.ScopeIDs...)
	// Every root's session in one read, rather than one read per thread the
	// device ever had a control for.
	sources, err := s.store.SessionWorkSourcesOf(ctx, roots)
	if err != nil {
		return err
	}
	byID := make(map[string]store.AgentSession, len(sources))
	for _, source := range sources {
		byID[source.ID] = source
	}
	seen := map[string]bool{}
	for _, root := range roots {
		scope, found := byID[root]
		if !found || seen[scope.ID] || scope.DeviceID != deviceID {
			continue
		}
		path, ok := pathOf(scope.WorkspaceID)
		if !ok {
			continue
		}
		seen[scope.ID] = true
		list.Scopes = append(list.Scopes, store.SessionWorkScope{ID: scope.ID, ThreadID: sessionwork.Thread(scope), WorkspaceID: scope.WorkspaceID, DeviceID: scope.DeviceID, WorkspacePath: path, NativeSessionID: scope.NativeSessionID})
	}
	for index, item := range list.Items {
		if item.Spec.Cwd != "" {
			continue
		}
		path, _ := pathOf(item.WorkspaceID)
		list.Items[index].Spec.Cwd = path
	}
	return nil
}

// handleWorkFire runs a schedule's due fire. The work lock covers the
// claim of the run and the write of its input or session, so that a stop,
// an archive or another fire is decided before or after it, never between;
// it is released before anyone hears of the input (CHAT-8), and taken again
// to record how the dispatch went.
func (s *Server) handleWorkFire(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	s.workMu.Lock()
	// What its sessions would tell under the lock is told once it is
	// released (CHAT-15).
	dispatch, unlock := sessions.WorkDispatch(ctx, s.workMu.Unlock)
	defer unlock()
	session, err := s.store.GetAgentSessionSummary(ctx, r.PathValue("id"))
	if err != nil || !actorFromContext(ctx).ActsAsDevice(session.DeviceID) {
		writeError(w, http.StatusNotFound, "not found")
		return
	}
	if session.ArchivedAt != "" {
		writeResult(w, nil, store.ErrSessionArchived)
		return
	}
	var body struct {
		ID          string `json:"id"`
		Generation  int64  `json:"generation"`
		ScheduledAt string `json:"scheduledAt"`
	}
	if !decodeJSONRequest(w, r, &body) {
		return
	}
	list, err := s.store.ListSessionWork(ctx, sessionwork.Thread(session), "")
	if err != nil {
		writeResult(w, nil, err)
		return
	}
	index := slices.IndexFunc(list.Items, func(item store.SessionWork) bool { return item.ID == body.ID && item.SessionID == session.ID })
	if index < 0 {
		writeError(w, http.StatusNotFound, "not found")
		return
	}
	item := list.Items[index]
	if item.Kind != "schedule" || body.ScheduledAt == "" {
		writeError(w, http.StatusBadRequest, "scheduled work and scheduledAt required")
		return
	}
	if _, err = time.Parse(time.RFC3339Nano, body.ScheduledAt); err != nil {
		writeError(w, http.StatusBadRequest, "invalid scheduledAt")
		return
	}
	if item.Spec.Target != "new_session" && store.IsActiveSessionStatus(session.Status) {
		writeError(w, http.StatusConflict, "session busy")
		return
	}
	run, claimed, err := s.store.ClaimWorkRun(ctx, item.ID, body.Generation, body.ScheduledAt)
	if err != nil {
		writeError(w, http.StatusConflict, err.Error())
		return
	}
	if !claimed {
		writeJSON(w, http.StatusOK, run)
		return
	}
	run.ExecutionSessionID = session.ID
	run.Status = "running"
	if item.Spec.Target == "new_session" {
		var execution store.AgentSession
		execution, err = s.sessionService.Start(dispatch, store.CreateAgentSessionInput{CreatedByUserID: session.CreatedByUserID, WorkspaceID: session.WorkspaceID, AgentID: session.AgentID, Provider: session.Provider, ProfileID: session.ProfileID, Model: session.Model, ParentSessionID: session.ID, Title: item.Title, Prompt: item.Spec.Prompt, Source: store.SessionSourceChat, InputID: scheduledWorkInputID(item, run), AntigravityEffort: session.AntigravityEffort, AntigravityPermissionMode: session.AntigravityPermissionMode, ClaudeEffort: session.ClaudeEffort, ClaudePermissionMode: session.ClaudePermissionMode, CodexReasoningEffort: session.CodexReasoningEffort, CodexSandboxMode: session.CodexSandboxMode, CodexApprovalPolicy: session.CodexApprovalPolicy, CodexSpeed: session.CodexSpeed})
		if err == nil {
			run.ExecutionSessionID = execution.ID
		}
	} else {
		_, err = s.sessionService.Send(dispatch, session.ID, store.SendAgentSessionInput{Prompt: item.Spec.Prompt, RequireIdle: true, InputID: scheduledWorkInputID(item, run), TimerFire: &store.AgentSessionTimerFire{ID: item.ID, Origin: "scheduled", Prompt: item.Spec.Prompt, StartedAt: run.StartedAt}}, nil)
	}
	// Settle under the lock again. The execution may already have ended and
	// been settled by its completion; that record stands.
	unlock()
	s.workMu.Lock()
	defer s.workMu.Unlock()
	if current, found, readErr := s.store.GetWorkRun(ctx, item.ID, run.ID); readErr == nil && found && current.EndedAt != "" {
		if err != nil {
			writeError(w, http.StatusConflict, err.Error())
			return
		}
		writeJSON(w, http.StatusAccepted, current)
		return
	}
	if err != nil {
		run.Status = "failed"
		run.Error = err.Error()
		run.EndedAt = time.Now().UTC().Format(time.RFC3339Nano)
		_ = s.store.FinishWorkRun(ctx, run)
		_ = s.store.ObserveSessionWork(ctx, item.ID, store.WorkObservation{Status: "failed", At: run.EndedAt, StartedAt: run.StartedAt, EndedAt: run.EndedAt, RunID: run.ID, ExecutionSessionID: run.ExecutionSessionID, ConfirmedRevision: item.Revision, Error: run.Error})
		writeError(w, http.StatusConflict, err.Error())
		return
	}
	if err = s.store.FinishWorkRun(ctx, run); err != nil {
		writeResult(w, nil, err)
		return
	}
	if err = s.store.ObserveSessionWork(ctx, item.ID, store.WorkObservation{Status: "running", At: time.Now().UTC().Format(time.RFC3339Nano), StartedAt: run.StartedAt, RunID: run.ID, ExecutionSessionID: run.ExecutionSessionID, ConfirmedRevision: item.Revision}); err != nil {
		writeResult(w, nil, err)
		return
	}
	writeJSON(w, http.StatusAccepted, run)
}

func mustWorkTime(raw string) time.Time { t, _ := time.Parse(time.RFC3339Nano, raw); return t }
