package store

import (
	"context"
	"time"
)

const (
	DefaultSubscriptionThreshold = 95.0
	ModelQuotaFreshness          = 5 * time.Minute
)

// ModelProviderSettingsKey identifies an owned provider, or the device-local
// account/profile when DeviceID is set. Runtime generations identify telemetry.
type ModelProviderSettingsKey struct {
	OwnerUserID string
	DeviceID    string
	ProfileID   string
}

type ModelChoiceStore interface {
	GetModelPreference(context.Context, string) (string, error)
	PutModelPreference(context.Context, string, string) error
	GetModelProviderSettings(context.Context, ModelProviderSettingsKey) (ModelProviderSettings, error)
	PutModelProviderSettings(context.Context, ModelProviderSettingsKey, ModelProviderSettings) error
}

func SubscriptionThreshold(settings ModelProviderSettings) float64 {
	if settings.SubscriptionThresholdPercent != nil {
		return *settings.SubscriptionThresholdPercent
	}
	return DefaultSubscriptionThreshold
}

func ValidateModelProviderSettings(raw []byte) error {
	return validateEvidenceSchema("ModelProviderSettings", raw)
}

// CurrentNativeModelQuota returns the highest applicable used percentage.
// Session-only reports do not prove which account will serve a new session.
func CurrentNativeModelQuota(windows []ModelQuotaWindow, model string, now time.Time) (ModelQuotaWindow, bool) {
	var highest ModelQuotaWindow
	for _, window := range windows {
		if window.Source != "native_inspection" || window.UsedPercent == nil ||
			(window.Scope != "account" && (window.Scope != "model" || window.Model == "" || window.Model != model)) {
			continue
		}
		observed, err := time.Parse(time.RFC3339Nano, window.ObservedAt)
		if err != nil || now.Sub(observed) > ModelQuotaFreshness || observed.After(now) ||
			(window.ResetsAt != nil && *window.ResetsAt <= float64(now.Unix())) {
			continue
		}
		if highest.UsedPercent == nil || *window.UsedPercent > *highest.UsedPercent {
			highest = window
		}
	}
	return highest, highest.UsedPercent != nil
}
