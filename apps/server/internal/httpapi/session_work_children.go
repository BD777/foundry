package httpapi

import (
	"context"
	"sync"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/sessionwork"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

func (s *Server) importWorkChildren(ctx context.Context, parent store.AgentSession) error {
	children, err := s.store.ListAgentSessionChildren(ctx, parent.WorkspaceID, parent.ID)
	if err != nil {
		return err
	}
	// A schedule execution is already controlled by its schedule item. Do not
	// import it a second time as an automatic agent and accidentally apply the
	// conversation barrier to an explicitly resumed schedule's current run.
	scheduledInputs := map[string]bool{}
	list, err := s.store.ListSessionWork(ctx, sessionwork.Thread(parent), "")
	if err != nil {
		return err
	}
	for _, work := range list.Items {
		if work.SessionID != parent.ID || work.Kind != "schedule" || work.Spec.Target != "new_session" {
			continue
		}
		runs, readErr := s.store.ListWorkRuns(ctx, work.ID)
		if readErr != nil {
			return readErr
		}
		for _, run := range runs {
			scheduledInputs[scheduledWorkInputID(work, run)] = true
		}
	}
	for _, child := range children {
		if scheduledInputs[child.Input.ID] {
			continue
		}
		if !s.canReadSession(ctx, actorFromContext(ctx), child) {
			continue
		}
		item := sessionwork.Base(parent, "agent", "foundry", child.ID, child.Title)
		item.Observation.Status = "running"
		if !store.IsActiveSessionStatus(child.Status) {
			item.Observation.Status = "completed"
			if child.Status == "failed" {
				item.Observation.Status = "failed"
			}
			if child.Status == "canceled" {
				item.Observation.Status = "stopped"
			}
			item.Observation.EndedAt = child.CompletedAt
		}
		saved, err := s.store.SaveSessionWork(ctx, item)
		if err != nil {
			return err
		}
		item.Observation.ConfirmedRevision = saved.Revision
		if saved.DesiredState == "stopped" && store.IsActiveSessionStatus(child.Status) {
			item.Observation.ConfirmedRevision = saved.Observation.ConfirmedRevision
		}
		if err = s.store.ObserveSessionWork(ctx, item.ID, item.Observation); err != nil {
			return err
		}
	}
	return nil
}

// settleWorkChild records a child agent's state in its work item, under
// the work lock. stop: the work was stopped while the child still runs, and
// the caller stops it once the lock is released (stopWorkChildren).
func (s *Server) settleWorkChild(ctx context.Context, item store.SessionWork) (settled store.SessionWork, stop bool) {
	child, err := s.store.GetAgentSessionSummary(ctx, item.SourceID)
	if err != nil {
		return item, false
	}
	stop = (item.DesiredState == "stopped" || item.DesiredState == "removed") && store.IsActiveSessionStatus(child.Status) && s.canControlSession(ctx, actorFromContext(ctx), child)
	return s.observeWorkChild(ctx, item, child), stop
}

// stopWorkChildren stops the children settleWorkChild named, outside the
// work lock: a stop waits for the child's device, up to ControlTimeout each
// (CHAT-8). They stop side by side; a child another poll is already
// stopping is left to it. Each is settled under the lock again once
// stopped. It returns the settled items by the caller's keys.
func (s *Server) stopWorkChildren(ctx context.Context, stops map[int]store.SessionWork) map[int]store.SessionWork {
	var mu sync.Mutex
	var wait sync.WaitGroup
	settled := map[int]store.SessionWork{}
	for key, item := range stops {
		if _, busy := s.workChildStops.LoadOrStore(item.SourceID, struct{}{}); busy {
			continue
		}
		wait.Add(1)
		go func() {
			defer wait.Done()
			defer s.workChildStops.Delete(item.SourceID)
			if _, err := s.sessionService.Cancel(ctx, item.SourceID, messageSender(actorFromContext(ctx))); err != nil {
				return
			}
			s.workMu.Lock()
			defer s.workMu.Unlock()
			child, err := s.store.GetAgentSessionSummary(ctx, item.SourceID)
			if err != nil {
				return
			}
			observed := s.observeWorkChild(ctx, item, child)
			mu.Lock()
			settled[key] = observed
			mu.Unlock()
		}()
	}
	wait.Wait()
	return settled
}

// observeWorkChild records child's state as item's observation when it
// changed.
func (s *Server) observeWorkChild(ctx context.Context, item store.SessionWork, child store.AgentSession) store.SessionWork {
	settled := item.Observation
	item.Observation.At = time.Now().UTC().Format(time.RFC3339Nano)
	if !store.IsActiveSessionStatus(child.Status) {
		item.Observation.Status = "completed"
		if child.Status == "failed" {
			item.Observation.Status = "failed"
		}
		if child.Status == "canceled" {
			item.Observation.Status = "stopped"
		}
		item.Observation.EndedAt = child.CompletedAt
		item.Observation.ConfirmedRevision = item.Revision
	}
	// A child's state was recorded on an earlier poll; observing it again
	// would only rewrite the timestamp, once per poll per child.
	recorded := item.Observation
	recorded.At = settled.At
	if recorded == settled {
		item.Observation = settled
		return item
	}
	_ = s.store.ObserveSessionWork(ctx, item.ID, item.Observation)
	return item
}
