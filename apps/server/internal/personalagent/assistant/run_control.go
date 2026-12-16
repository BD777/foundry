package assistant

import (
	"context"
	"errors"
	"sync"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/personalagent/flow"
	"github.com/foundry-dev/foundry/apps/server/internal/sessions"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

type runControlReactions struct{ s *Service }

func (r runControlReactions) SessionChanged(ctx context.Context, _ sessions.Change, session store.AgentSession) {
	if session.Input.ExecutionBudget == nil {
		return
	}
	_, _ = r.s.ensureRunControl(ctx, session)
}

// RunControlStore is what EnsureRunControl reads and keeps.
type RunControlStore interface {
	RunSnapshotForUser(ctx context.Context, userID, id string) (store.PersonalAgentRunSnapshot, error)
	AssistantForSession(ctx context.Context, sessionID string) (store.PersonalAgent, error)
	DefaultAssistant(ctx context.Context, ownerUserID string) (store.PersonalAgent, error)
	EnsurePersonalAgentRunControl(ctx context.Context, control store.PersonalAgentRunControl) (store.PersonalAgentRunControl, error)
}

// EnsureRunControl is the control of the session's current input, kept
// once, for stopping it: the run snapshot the input carries names its
// assistant and role.
func EnsureRunControl(ctx context.Context, backend RunControlStore, session store.AgentSession) (store.PersonalAgentRunControl, error) {
	c := store.PersonalAgentRunControl{ID: flow.Key("parctl", session.ID, session.Input.ID), UserID: session.CreatedByUserID, SessionID: session.ID, InputID: session.Input.ID, Role: "executor", DispatchAttempted: session.Input.ExecutionBudget == nil}
	if budget := session.Input.ExecutionBudget; budget != nil {
		snapshot, err := backend.RunSnapshotForUser(ctx, session.CreatedByUserID, budget.SnapshotID)
		if err != nil {
			return c, err
		}
		c.AssistantID = snapshot.AssistantID
		if snapshot.InputID != session.Input.ID || snapshot.WorkspaceID != session.WorkspaceID {
			return c, store.ErrIdempotencyConflict
		}
		c.SnapshotID, c.Role = snapshot.ID, snapshot.Role
	}
	if c.AssistantID == "" {
		// An input without a budget: the assistant the session works for,
		// else the person's default one.
		agent, err := backend.AssistantForSession(ctx, session.ID)
		if errors.Is(err, store.ErrNotFound) {
			agent, err = backend.DefaultAssistant(ctx, session.CreatedByUserID)
		}
		if err != nil {
			return c, err
		}
		c.AssistantID = agent.ID
	}
	return backend.EnsurePersonalAgentRunControl(ctx, c)
}

func (s *Service) ensureRunControl(ctx context.Context, session store.AgentSession) (store.PersonalAgentRunControl, error) {
	return EnsureRunControl(ctx, s.store, session)
}

// Pacing of the controls a reconcile leaves waiting (a device that does not
// answer, a stop whose native end has not come, a run still working): the
// next try comes after runControlRetryBase, doubling up to a cap. A control
// that changed since its last try is tried at once.
const (
	runControlRetryBase = 5 * time.Second
	// runControlStopRetryCap bounds the wait of a stop the person or a
	// caller asked of a session still running.
	runControlStopRetryCap = 30 * time.Second
	// runControlRetryCap bounds every other wait: a run being watched, or
	// an ended session's control waiting for its device's word.
	runControlRetryCap = 5 * time.Minute
	// runControlPage is how many controls one read lists.
	runControlPage = 100
	// runControlRecoveryEvery is how often the controls of accepted inputs
	// are recovered from the sessions themselves (drainRunControls).
	runControlRecoveryEvery = time.Minute
)

// runControlPacing is when each waiting control is next tried.
type runControlPacing struct {
	mu        sync.Mutex
	retries   map[string]runControlRetry
	recovered time.Time
}

type runControlRetry struct {
	revision int64
	tries    int
	at       time.Time
}

// due reports whether c is tried now: never tried, changed since, or its
// wait is over.
func (p *runControlPacing) due(c store.PersonalAgentRunControl, now time.Time) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	retry, known := p.retries[c.ID]
	return !known || retry.revision != c.Revision || !now.Before(retry.at)
}

// tried records a reconcile that left c (as it is now) waiting, at most
// limit until the next try; a settled c is forgotten.
func (p *runControlPacing) tried(c store.PersonalAgentRunControl, limit time.Duration, now time.Time) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.retries == nil {
		p.retries = map[string]runControlRetry{}
	}
	if limit <= 0 {
		delete(p.retries, c.ID)
		return
	}
	retry := p.retries[c.ID]
	if retry.revision != c.Revision {
		retry.tries = 0
	}
	wait := runControlRetryBase << min(retry.tries, 16)
	p.retries[c.ID] = runControlRetry{revision: c.Revision, tries: retry.tries + 1, at: now.Add(min(wait, limit))}
}

// keepOnly forgets the controls no longer listed as active.
func (p *runControlPacing) keepOnly(active map[string]bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	for id := range p.retries {
		if !active[id] {
			delete(p.retries, id)
		}
	}
}

// recoveryDue reports whether the controls are recovered from sessions now,
// and marks it done.
func (p *runControlPacing) recoveryDue(now time.Time) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	if !p.recovered.IsZero() && now.Sub(p.recovered) < runControlRecoveryEvery {
		return false
	}
	p.recovered = now
	return true
}

// drainRunControls recovers the controls of runs with a budget and
// reconciles every active one that is due (runControlPacing).
func (s *Service) drainRunControls(ctx context.Context) {
	// Recover a creation/receipt crash from authoritative accepted inputs:
	// at start, then now and then for an ensure that failed meanwhile.
	if s.runControls.recoveryDue(time.Now()) {
		if all, e := s.store.ListPersonalAgents(ctx); e == nil {
			for _, agent := range all {
				ids, e := s.store.PersonalAgentActiveSessions(ctx, agent)
				if e != nil {
					continue
				}
				for _, id := range ids {
					if session, e := s.store.GetAgentSessionSummary(ctx, id); e == nil && session.Input.ExecutionBudget != nil {
						_, _ = s.ensureRunControl(ctx, session)
					}
				}
			}
		}
	}
	active := map[string]bool{}
	after := ""
	for ctx.Err() == nil {
		controls, err := s.store.ActivePersonalAgentRunControls(ctx, after, runControlPage)
		if err != nil {
			return
		}
		for _, c := range controls {
			if ctx.Err() != nil {
				return
			}
			active[c.ID] = true
			now := time.Now()
			if !s.runControls.due(c, now) {
				continue
			}
			runCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
			left, wait := s.reconcileRunControl(runCtx, c)
			cancel()
			s.runControls.tried(left, wait, now)
		}
		if len(controls) < runControlPage {
			s.runControls.keepOnly(active)
			return
		}
		after = controls[len(controls)-1].ID
	}
}

// ReconcileRunControl enforces one run's time and token budget, and a
// requested stop, until its device confirms the run ended.
func (s *Service) ReconcileRunControl(ctx context.Context, c store.PersonalAgentRunControl) {
	s.reconcileRunControl(ctx, c)
}

// reconcileRunControl is ReconcileRunControl. It answers the control as it
// left it and, while it is still waiting, the longest wait before the next
// try (zero once settled, or when it could not be read). It writes the
// control only when the pass changed it.
func (s *Service) reconcileRunControl(ctx context.Context, c store.PersonalAgentRunControl) (store.PersonalAgentRunControl, time.Duration) {
	ctx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	if c.State != "monitoring" && c.State != "stop_requested" {
		return c, 0
	}
	session, err := s.store.GetAgentSessionSummary(ctx, c.SessionID)
	if err != nil || session.CreatedByUserID != c.UserID {
		return c, runControlRetryCap
	}
	now := time.Now().UTC()
	stored := c
	// save writes c when it differs from what is stored.
	save := func() bool {
		if c == stored {
			return true
		}
		updated, e := s.store.SavePersonalAgentRunControl(ctx, c)
		if e != nil {
			return false
		}
		c, stored = updated, updated
		return true
	}
	// settle ends the control: the state a run gets when it ended without
	// a stop, or stopped.
	settle := func() (store.PersonalAgentRunControl, time.Duration) {
		c.State = "settled"
		if c.StopReason != "" || session.Status == "canceled" {
			c.State = "stopped"
		}
		c.ConfirmedAt = now.Format(time.RFC3339Nano)
		c.WaitingReason = ""
		if !save() {
			return c, runControlRetryCap
		}
		return c, 0
	}
	if session.Input.ID != c.InputID {
		c.State = "input_moved"
		c.ConfirmedAt = now.Format(time.RFC3339Nano)
		if !save() {
			return c, runControlRetryCap
		}
		return c, 0
	}
	ended := !store.IsActiveSessionStatus(session.Status)
	if ended {
		if !c.DispatchAttempted || c.NativeEndedAt != "" {
			return settle()
		}
		// A server-side canceled/failed projection is not a native exit receipt.
		c.State = "stop_requested"
		if c.StopReason == "" {
			c.StopReason = "terminal_projection_needs_receipt"
		}
	}
	// Only a requested stop (the person, the stop switch, a caller) can end
	// a working turn here. Foundry has no token or time budget for it: a
	// native agent is left to run as its vendor intends (DEV-271).
	if !save() {
		return c, runControlRetryCap
	}
	if c.State != "stop_requested" {
		return c, runControlRetryCap
	}
	waiting := runControlRetryCap
	if !ended {
		waiting = runControlStopRetryCap
	}
	if c.DispatchAttempted {
		connection := s.devices.Connection(session.DeviceID)
		if connection == nil {
			c.WaitingReason = "device_offline"
			save()
			return c, waiting
		}
		inputID, stopped, e := s.devices.CancelExactInput(ctx, session)
		if e != nil {
			return c, waiting
		} // No native acknowledgement is never a success.
		if inputID != c.InputID || !stopped {
			// The server ended the session, so it never hands this input
			// to the device again, and the device answers the cancel of
			// it with no run of it, nor runs the session: nothing will
			// end it natively. Its old receipt was pruned on the device
			// or it never started there; waiting would ask forever.
			if ended && inputID == c.InputID && !connection.RunsSession(session.ID) {
				return settle()
			}
			c.WaitingReason = "native_end_pending"
			save()
			return c, waiting
		}
	}
	stoppedSession, changed, e := s.store.CancelPersonalAgentInput(ctx, session.ID, c.InputID, "Stopped: "+c.StopReason)
	if errors.Is(e, store.ErrPersonalAgentRevision) {
		c.State = "input_moved"
		c.ConfirmedAt = now.Format(time.RFC3339Nano)
		if !save() {
			return c, runControlRetryCap
		}
		return c, 0
	}
	if e != nil {
		return c, waiting
	}
	if changed {
		s.events.Changed(ctx, sessions.Completed, stoppedSession)
	}
	if c.DispatchAttempted {
		_ = s.store.NotePersonalAgentNativeEnd(ctx, c.SessionID, c.InputID, "stopped")
		return c, 0
	}
	c.State = "stopped"
	c.WaitingReason = ""
	c.ConfirmedAt = time.Now().UTC().Format(time.RFC3339Nano)
	if !save() {
		return c, runControlRetryCap
	}
	return c, 0
}
