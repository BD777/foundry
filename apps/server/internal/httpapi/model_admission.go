package httpapi

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"log"
	"slices"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/modeladmission"
	"github.com/foundry-dev/foundry/apps/server/internal/modelpool"
	"github.com/foundry-dev/foundry/apps/server/internal/sessions"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
	"github.com/foundry-dev/foundry/apps/server/internal/usagestats"
)

func (s *Server) modelAdmissionQuery(ctx context.Context, session store.AgentSession, profile *store.ProfileDefinition) (modeladmission.Query, error) {
	q := modeladmission.Query{Now: time.Now().UTC(), Attempt: modeladmission.SessionAttempt(session)}
	q.Binding.Runtime, q.Binding.Model, q.Binding.ProfileID = session.Provider, session.Model, session.ProfileID
	q.TaskType, q.Effort = session.Input.TaskType, session.Effort()
	if profile != nil {
		q.Binding.Key = store.ModelProviderSettingsKey{OwnerUserID: profile.OwnerUserID, ProfileID: profile.ID}
		q.Binding.Model = cmp.Or(session.Model, profile.Model)
		q.ProviderKind = providerKindAPI
		q.CatalogModels = append(slices.Clone(profile.Models), profile.Model)
		q.CatalogDefault = profile.Model
	} else {
		owner, err := s.store.DeviceOwner(ctx, session.DeviceID)
		if err != nil {
			return q, err
		}
		q.Binding.Key = store.ModelProviderSettingsKey{OwnerUserID: cmp.Or(owner, session.CreatedByUserID),
			DeviceID: session.DeviceID, ProfileID: session.ProfileID}
		row, err := s.deviceProfileProjection(ctx, session.DeviceID, session.ProfileID)
		if err != nil && !errors.Is(err, store.ErrNotFound) && !errors.Is(err, store.ErrProfileNotFound) {
			return q, err
		}
		if row.ID != "" {
			q.Binding.Generation = row.RuntimeGeneration
			q.Binding.Model = cmp.Or(session.Model, row.Model)
			q.ProviderKind = rowKind(row)
			q.CatalogModels = append(slices.Clone(row.Models), row.Model)
			q.CatalogDefault = row.Model
			q.Binding.Subscription = q.ProviderKind == providerKindSubscription
			if q.Binding.Subscription && row.RuntimeGeneration != "" {
				q.Windows = inspectedModelWindows(row, s.nativeModelQuota(row))
			}
		}
	}
	if recorder, ok := s.hub.usageStats.(*usagestats.Recorder); ok {
		q.Price = recorder.AdmissionPrice(profile)
	}
	q.Health = func(active, ceiling int) modeladmission.Health {
		return s.hub.health.admissionSnapshot(q.Binding.Domain(), q.Now, ceiling, active)
	}
	return q, nil
}

// checkModelOptionAdmission is discovery's read-only view of the same policy
// used at worker handoff. Callers gate it on the viewer's access to facts.
func (s *Server) checkModelOptionAdmission(ctx context.Context, deviceID, userID string, row store.AgentProfileProjection, model string) error {
	ledger, ok := s.store.(modeladmission.Store)
	if !ok {
		return nil
	}
	session := store.AgentSession{DeviceID: deviceID, CreatedByUserID: userID, Provider: row.Runtime, ProfileID: row.ID, Model: model}
	profile, err := s.hub.serverProfileForSession(ctx, session)
	if err != nil {
		return err
	}
	if profile != nil && profile.OwnerUserID != userID {
		return nil
	}
	if profile == nil {
		owner, err := s.store.DeviceOwner(ctx, deviceID)
		if err != nil || owner != userID {
			return err
		}
	}
	q, err := s.modelAdmissionQuery(ctx, session, profile)
	if err != nil {
		return err
	}
	return ledger.CheckModelAdmission(ctx, q)
}

func (s *Server) restoreModelAdmission(ctx context.Context) error {
	ledger, ok := s.store.(modeladmission.Store)
	if !ok {
		return nil
	}
	active, err := s.store.ActiveAgentSessions(ctx)
	if err != nil {
		return err
	}
	for _, session := range active {
		if session.Status == "blocked" {
			retry, found, err := s.store.GetSessionRetry(ctx, session.ID, session.Input.ID)
			if err != nil {
				return err
			}
			if found && retry.Status == store.SessionRetryPending {
				continue
			}
		}
		profile, err := s.hub.serverProfileForSession(ctx, session)
		if err != nil {
			return err
		}
		q, err := s.modelAdmissionQuery(ctx, session, profile)
		if err != nil {
			return err
		}
		// Pre-upgrade local turns have no pinned credential generation.
		// Capacity can still count them, but their reports cannot prove an
		// account-wide quota for this login.
		q.Binding.Subscription = false
		if _, err := ledger.ReserveModelAdmission(ctx, q, true); err != nil {
			return err
		}
	}
	return nil
}

func (c *daemonConnection) reserveModelAdmission(ctx context.Context, session store.AgentSession, profile *store.ProfileDefinition) (bool, error) {
	ledger, ok := c.hub.store.(modeladmission.Store)
	if !ok || c.hub.modelAdmissionQuery == nil {
		return true, nil
	}
	q, err := c.hub.modelAdmissionQuery(ctx, session, profile)
	if err != nil {
		return false, err
	}
	if q.Binding.Key.ProfileID == "" {
		return true, nil
	}
	return ledger.ReserveModelAdmission(ctx, q, false)
}

func (h *DaemonHub) releaseModelAdmission(ctx context.Context, session store.AgentSession, unsent bool) {
	if ledger, ok := h.store.(modeladmission.Store); ok {
		if err := ledger.ReleaseModelAdmission(ctx, modeladmission.SessionAttempt(session), unsent); err != nil {
			log.Printf("model admission release %s: %v", session.ID, err)
		}
	}
}

// A claim is already durable when admission refuses it. Settle the same
// Issue and session so the device can claim other work.
// settleAdmissionRefusal fails the refused input in the store. tell, run
// once the caller released the session's dispatch lock, tells the session's
// observers and its Issue: their reactions may dispatch it again (CHAT-8).
func (h *DaemonHub) settleAdmissionRefusal(ctx context.Context, session store.AgentSession, refusal *modeladmission.Refusal) (tell func() error, err error) {
	ctx = context.WithoutCancel(ctx)
	failed, applied, err := h.store.SettleAgentSessionInput(ctx, session.ID, session.Input.ID, "", "", refusal.Error())
	if err != nil || !applied {
		return func() error { return nil }, err
	}
	return func() error {
		h.sessions.Changed(ctx, sessions.Completed, failed)
		if h.settleIssueSession != nil && failed.IssueID != "" {
			if failed.Role == store.AgentSessionRoleIssueExecution {
				if _, err := h.store.StartIssueRun(ctx, failed.IssueID, store.Run{ID: failed.ID, Runtime: failed.Provider}); err != nil {
					return err
				}
			}
			h.work.Go(func() { h.settleIssueSession(ctx, failed, nil, nil) })
		}
		return nil
	}, nil
}

func (h *DaemonHub) observeModelQuota(ctx context.Context, event store.AgentSessionEvent) {
	ledger, ok := h.store.(modeladmission.Store)
	if !ok || event.Metadata == nil || event.Metadata.AccountUsage == nil {
		return
	}
	session, err := h.store.GetAgentSessionSummary(ctx, event.SessionID)
	if err != nil {
		return
	}
	usage := event.Metadata.AccountUsage
	observed, observedErr := time.Parse(time.RFC3339Nano, usage.ObservedAt)
	started, startedErr := time.Parse(time.RFC3339Nano, session.Input.At)
	if observedErr != nil || startedErr != nil || observed.Before(started) {
		return
	}
	windows := canonicalModelQuota(session.Provider, "session_observation", usage.ObservedAt, usage.Windows)
	if err := ledger.ObserveModelAdmissionQuota(ctx, modeladmission.SessionAttempt(session), windows, time.Now().UTC()); err != nil {
		log.Printf("model admission quota %s: %v", session.ID, err)
	}
}

func (h *memberHealth) admissionSnapshot(domain string, now time.Time, ceiling, active int) modeladmission.Health {
	h.mu.Lock()
	defer h.mu.Unlock()
	status := h.tracker.Snapshot(domain, now, ceiling, active)
	limit := status.Limit
	if !h.tracker.HasAdmissionEvidence(domain) {
		limit = 0
	}
	if status.State == modelpool.Probing {
		// The first reservation is the half-open probe. The transactional
		// active count excludes a second dispatch until that probe settles.
		limit = 1
	}
	return modeladmission.Health{Limit: limit, CooldownUntil: status.CooldownUntil,
		Unavailable: status.State == modelpool.Limited, AccountUnusable: status.Reason != ""}
}

func modelAdmissionErrorText(refusal *modeladmission.Refusal) string {
	raw, err := json.Marshal(refusal)
	if err != nil {
		return refusal.Error()
	}
	return refusal.Error() + "\n" + string(raw)
}

func (h *DaemonHub) observeAdmissionHealth(ctx context.Context, session store.AgentSession, eventID, reason, text string, success bool, at time.Time) time.Time {
	ledger, ok := h.store.(modeladmission.HealthStore)
	if !ok {
		return time.Time{}
	}
	signal, added, err := ledger.RecordModelAdmissionSignal(ctx, modeladmission.SessionAttempt(session), eventID,
		modeladmission.Signal{At: at, Hint: retryAfterHint(text, at), Reason: reason, Success: success})
	if err != nil {
		log.Printf("model admission health %s: %v", session.ID, err)
	}
	if added {
		h.health.applyAdmissionSignal(signal)
	}
	if signal.Domain != "" {
		return h.health.admissionSnapshot(signal.Domain, at, 0, signal.Active).CooldownUntil
	}
	return time.Time{}
}

func (h *memberHealth) applyAdmissionSignal(signal modeladmission.Signal) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.admissionSignals = true
	switch {
	case signal.Success:
		h.tracker.Succeeded(signal.Domain, signal.At)
	case signal.Reason != "":
		h.tracker.ObserveUnusable(signal.Domain, signal.At, modelpool.UnusableCooldownFor(signal.Hint), signal.Reason)
	default:
		h.tracker.ObserveAdmissionThrottle(signal.Domain, signal.SessionID, signal.At, signal.Active, signal.Hint)
	}
}

func (s *Server) restoreAdmissionHealth(ctx context.Context) error {
	ledger, ok := s.store.(modeladmission.HealthStore)
	if !ok {
		return nil
	}
	signals, err := ledger.ModelAdmissionSignalsSince(ctx, time.Now().Add(-2*modelpool.MaxUnusableCooldown))
	if err != nil {
		return err
	}
	for _, signal := range signals {
		s.hub.health.applyAdmissionSignal(signal)
	}
	return nil
}
