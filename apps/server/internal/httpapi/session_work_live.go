package httpapi

import (
	"context"
	"log"
	"sync"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/sessions"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// A session's work list (GET /api/agent-sessions/{id}/work) changes
// without a write of its work too: it imports what the session's
// transcript, timers and child sessions say when it is read
// (sessionWorkList), and it shows whether its device's scheduler is still
// confirmed (projectWorkSchedulerReadiness). The store tells of what is
// written (sessionWorkChanges); what changes those sources or that
// confirmation is told here, so browsers read the list again when, and only
// when, it may have changed.

// workSourceReactions follow what a session's work list imports.
type workSourceReactions struct{ s *Server }

// SessionEventRecorded: a task's end is recorded on its work at once, as
// the device reports it: the inventory keeps only the most recent finished
// tasks and the device stops seeing a task that ended, so a later read
// could no longer learn how it ended (the import writes, which tells). A
// timer or task inventory, or a subagent's start, is imported by the next
// read, which the session's viewers are told to make.
func (r workSourceReactions) SessionEventRecorded(ctx context.Context, event store.AgentSessionEvent) {
	metadata := event.Metadata
	if metadata == nil {
		return
	}
	phase := store.SubtaskEventPhase(event)
	ended := phase == store.SubtaskCompleted || phase == store.SubtaskFailed
	if !ended && metadata.TimerSnapshot == nil && metadata.BackgroundTaskSnapshot == nil &&
		(metadata.TaskType != store.SubagentTaskType || phase != store.SubtaskStarted) {
		return
	}
	session, err := r.s.store.GetAgentSessionSummary(ctx, event.SessionID)
	if err != nil {
		log.Printf("session work: %s left to the next read: %v", event.SessionID, err)
		return
	}
	if !ended {
		r.s.sessionWorkChanges.changed(session.WorkspaceID, session.ID)
		return
	}
	session.Events, err = r.s.store.AgentSessionStateEvents(ctx, session.ID, "")
	if err == nil {
		err = r.s.importSessionWork(ctx, session)
	}
	if err != nil {
		log.Printf("session work: end of task %s in %s left to the next read: %v", metadata.TaskID, event.SessionID, err)
	}
}

// SessionChanged: a session's list shows its child sessions as agents,
// running or ended (importWorkChildren), so a child's start, new input or
// end changes it; and a new native session ends the tasks of the one
// before that its device no longer sees (read repairs, sqlitestore).
func (r workSourceReactions) SessionChanged(_ context.Context, change sessions.Change, session store.AgentSession) {
	switch {
	case change == sessions.NativeSessionID:
		r.s.sessionWorkChanges.changed(session.WorkspaceID, session.ID)
	case session.ParentSessionID != "" && (change == sessions.Created || change == sessions.Queued || change == sessions.Completed):
		// Children are listed in their parent's workspace.
		r.s.sessionWorkChanges.changed(session.WorkspaceID, session.ParentSessionID)
	}
}

// workSchedulers tells the sessions showing a device's work once its
// scheduler's last heartbeat ages past store.WorkSchedulerHeartbeat with no
// newer one: their lists show it stale from then on, and nothing is written.
type workSchedulers struct {
	mu      sync.Mutex
	expiry  map[string]*time.Timer
	expired func(deviceID string)
}

func newWorkSchedulers(expired func(deviceID string)) *workSchedulers {
	return &workSchedulers{expiry: map[string]*time.Timer{}, expired: expired}
}

// observed: the device reported its coverage, observed at observedAt.
func (w *workSchedulers) observed(deviceID, observedAt string) {
	at, err := time.Parse(time.RFC3339Nano, observedAt)
	if err != nil {
		return
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	if timer := w.expiry[deviceID]; timer != nil {
		timer.Stop()
		delete(w.expiry, deviceID)
	}
	wait := time.Until(at.Add(store.WorkSchedulerHeartbeat))
	if wait <= 0 {
		// Stale already as it was saved: the store told of it.
		return
	}
	var timer *time.Timer
	timer = time.AfterFunc(wait, func() {
		w.mu.Lock()
		current := w.expiry[deviceID] == timer
		if current {
			delete(w.expiry, deviceID)
		}
		w.mu.Unlock()
		if current {
			w.expired(deviceID)
		}
	})
	w.expiry[deviceID] = timer
}

// workSchedulerExpired tells the sessions showing the device's work that
// its scheduler turned stale.
func (s *Server) workSchedulerExpired(deviceID string) {
	shown, err := s.store.SessionsShowingDeviceWork(context.Background(), deviceID)
	if err != nil {
		log.Printf("session work: stale scheduler of %s left to the next read: %v", deviceID, err)
		return
	}
	for _, session := range shown {
		s.sessionWorkChanges.changed(session.WorkspaceID, session.ID)
	}
}
