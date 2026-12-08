package httpapi

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

const modelQuotaKeep = 24 * time.Hour

type modelQuotaKey struct {
	device, profile, runtime, generation string
}

type modelQuotaEntry struct {
	readAt  time.Time
	reading bool
	result  store.NativeAccountInspection
}

type modelQuotaCache struct {
	mu      sync.Mutex
	entries map[modelQuotaKey]modelQuotaEntry
}

// nativeModelQuota returns last known facts immediately. An inspection is
// bound to the current login generation and shared across concurrent reads.
func (s *Server) nativeModelQuota(row store.AgentProfileProjection) store.NativeAccountInspection {
	if row.RuntimeGeneration == "" || row.Status == "missing_auth" || row.Status == "unavailable" {
		return store.NativeAccountInspection{QuotaStatus: "unavailable"}
	}
	key := modelQuotaKey{row.DeviceID, row.ID, row.Runtime, row.RuntimeGeneration}
	now := time.Now()
	cache := &s.modelQuotas
	cache.mu.Lock()
	defer cache.mu.Unlock()
	if cache.entries == nil {
		cache.entries = make(map[modelQuotaKey]modelQuotaEntry)
	}
	for key, entry := range cache.entries {
		if !entry.reading && now.Sub(entry.readAt) > modelQuotaKeep {
			delete(cache.entries, key)
		}
	}
	entry := cache.entries[key]
	if !entry.reading && now.Sub(entry.readAt) >= store.ModelQuotaFreshness && s.hub.HasConnection(row.DeviceID) {
		entry.reading = true
		cache.entries[key] = entry
		go func() {
			result, err := s.hub.InspectNativeAccount(context.Background(), key.device, key.runtime, "",
				nativeInspectionOptions{ProfileID: key.profile, RuntimeGeneration: key.generation})
			cache.mu.Lock()
			defer cache.mu.Unlock()
			entry := cache.entries[key]
			entry.readAt, entry.reading = time.Now(), false
			if err == nil && result.RuntimeGeneration == key.generation {
				entry.result = result
			} else if entry.result.QuotaStatus == "" {
				entry.result.QuotaStatus = "unknown"
			}
			cache.entries[key] = entry
		}()
	}
	result := entry.result
	result.QuotaStatus = cmp.Or(result.QuotaStatus, "unknown")
	return result
}

// canonicalModelQuota preserves missing percentages and clocks. Older hosts
// report known account bucket ids without a scope field.
func canonicalModelQuota(runtime, source, observedAt string, windows []store.NativeAccountUsage) []store.ModelQuotaWindow {
	result := make([]store.ModelQuotaWindow, 0, len(windows))
	if _, err := time.Parse(time.RFC3339Nano, observedAt); err != nil {
		observedAt = ""
	}
	for _, window := range windows {
		if window.ID == "" {
			continue
		}
		scope := window.Scope
		if scope == "" {
			scope = "unknown"
			switch {
			case runtime == "claude" && slices.Contains([]string{"five_hour", "seven_day"}, window.ID),
				runtime == "codex" && strings.HasPrefix(window.ID, "codex:"):
				scope = "account"
			case runtime == "claude" && (strings.HasPrefix(window.ID, "model:") ||
				window.ID == "seven_day_opus" || window.ID == "seven_day_sonnet"):
				scope = "model"
			}
		}
		result = append(result, store.ModelQuotaWindow{
			LimitID: window.ID, Scope: scope, Model: window.Model, Source: source, ObservedAt: observedAt,
			UsedPercent: window.UsedPercent, WindowMinutes: window.WindowMinutes, ResetsAt: window.ResetsAt,
		})
	}
	return result
}

func inspectedModelWindows(row store.AgentProfileProjection, result store.NativeAccountInspection) []store.ModelQuotaWindow {
	observedAt := result.CheckedAt
	if result.QuotaMayBeCached {
		observedAt = ""
	}
	return canonicalModelQuota(row.Runtime, "native_inspection", observedAt, result.Usage)
}

func (s *Server) observedModelWindows(ctx context.Context, actor Actor, sessionID string, key store.ModelProviderSettingsKey, workspace string) ([]store.ModelQuotaWindow, error) {
	session, err := s.store.GetAgentSessionSummary(ctx, sessionID)
	if err != nil || !s.canReadSession(ctx, actor, session) || session.CreatedByUserID != key.OwnerUserID ||
		session.ProfileID != key.ProfileID || (key.DeviceID != "" && session.DeviceID != key.DeviceID) ||
		(workspace != "" && session.WorkspaceID != workspace) {
		return nil, &statusError{http.StatusNotFound, errors.New("session not found for this account")}
	}
	scope, err := s.contextScope(ctx, actor)
	if err != nil || (scope.issueID != "" && scope.issueID != session.IssueID) {
		return nil, &statusError{http.StatusNotFound, errors.New("session not found for this account")}
	}
	events, err := s.store.AgentSessionStateEvents(ctx, session.ID, "")
	if err != nil {
		return nil, err
	}
	for _, event := range events {
		if store.SessionStateKey(event) != store.SessionStateAccountUsage || event.Metadata == nil || event.Metadata.AccountUsage == nil {
			continue
		}
		// Older events lack independent binding provenance. Never project
		// one from before this input onto the session's current binding.
		usage := event.Metadata.AccountUsage
		observed, observedErr := time.Parse(time.RFC3339Nano, usage.ObservedAt)
		started, startedErr := time.Parse(time.RFC3339Nano, session.Input.At)
		if observedErr == nil && startedErr == nil && !observed.Before(started) {
			return canonicalModelQuota(session.Provider, "session_observation", usage.ObservedAt, usage.Windows), nil
		}
	}
	return nil, nil
}

// providerSettingsTarget checks management ownership before reading or
// writing settings. API providers are shared across their assigned devices.
func (s *Server) providerSettingsTarget(ctx context.Context, manager providerManager, profileID, deviceID string) (store.ModelProviderSettingsKey, store.AgentProfileProjection, error) {
	key := store.ModelProviderSettingsKey{OwnerUserID: manager.userID, ProfileID: profileID, DeviceID: deviceID}
	if profileID == "" {
		return key, store.AgentProfileProjection{}, invalid("providerId is required")
	}
	if _, owns, err := s.ownedProfile(ctx, manager, profileID); err != nil || owns {
		key.DeviceID = ""
		return key, store.AgentProfileProjection{}, err
	}
	if err := manager.device(deviceID); err != nil {
		return key, store.AgentProfileProjection{}, err
	}
	row, err := s.deviceProfileProjection(ctx, deviceID, profileID)
	if row.Origin == "server" {
		return key, store.AgentProfileProjection{}, &statusError{http.StatusNotFound, errors.New("provider not found")}
	}
	return key, row, err
}

func (s *Server) saveProviderSettings(ctx context.Context, key store.ModelProviderSettingsKey, row store.AgentProfileProjection, raw json.RawMessage) error {
	var settings store.ModelProviderSettings
	if err := store.ValidateModelProviderSettings(raw); err != nil {
		return invalid("invalid provider settings: %v", err)
	}
	if err := json.Unmarshal(raw, &settings); err != nil {
		return invalid("invalid provider settings: %v", err)
	}
	subscription := key.DeviceID != "" && row.ConnectionType == "local_login" && row.BaseURL == ""
	if subscription && (settings.Price != nil || settings.Limits != nil || len(settings.Models) != 0) {
		return invalid("subscription settings accept only a usage threshold")
	}
	if !subscription && settings.SubscriptionThresholdPercent != nil {
		return invalid("a subscription threshold requires a native login")
	}
	return s.store.PutModelProviderSettings(ctx, key, settings)
}

func (s *Server) readProviderFacts(ctx context.Context, key store.ModelProviderSettingsKey, row store.AgentProfileProjection) (store.ModelProviderFacts, error) {
	settings, err := s.store.GetModelProviderSettings(ctx, key)
	facts := store.ModelProviderFacts{Settings: settings}
	if row.ConnectionType == "local_login" && row.BaseURL == "" {
		threshold := store.SubscriptionThreshold(settings)
		facts.Settings.SubscriptionThresholdPercent = &threshold
		inspection := s.nativeModelQuota(row)
		facts.QuotaStatus, facts.Windows = inspection.QuotaStatus, inspectedModelWindows(row, inspection)
	}
	return facts, err
}

func (s *Server) handleModelProviderFacts(w http.ResponseWriter, r *http.Request) {
	ctx, actor := r.Context(), actorFromContext(r.Context())
	manager, err := s.providerManagerFor(ctx, actor)
	if err != nil {
		writeResult(w, nil, err)
		return
	}
	key, row, err := s.providerSettingsTarget(ctx, manager, r.PathValue("id"), r.URL.Query().Get("deviceId"))
	if err != nil {
		writeResult(w, nil, err)
		return
	}
	if r.Method == http.MethodPut {
		var raw json.RawMessage
		if !decodeJSONRequest(w, r, &raw) {
			return
		}
		if err := s.saveProviderSettings(ctx, key, row, raw); err != nil {
			writeResult(w, nil, err)
			return
		}
	}
	facts, err := s.readProviderFacts(ctx, key, row)
	if err == nil && r.URL.Query().Get("sessionId") != "" {
		var observed []store.ModelQuotaWindow
		observed, err = s.observedModelWindows(ctx, actor, r.URL.Query().Get("sessionId"), key, "")
		facts.Windows = append(facts.Windows, observed...)
	}
	writeResult(w, facts, err)
}
