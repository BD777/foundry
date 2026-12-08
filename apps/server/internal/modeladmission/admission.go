// Package modeladmission evaluates provider limits against observed usage.
package modeladmission

import (
	"context"
	"encoding/json"
	"fmt"
	"math"
	"net/http"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// Binding identifies the credential that will serve a turn. Device-local
// usage is attributed only to its observed account generation.
type Binding struct {
	ProfileID    string
	Key          store.ModelProviderSettingsKey
	Generation   string
	Runtime      string
	Model        string
	Subscription bool
}

func (b Binding) Domain() string {
	key, _ := json.Marshal([5]string{b.Key.OwnerUserID, b.Key.DeviceID, b.Key.ProfileID, b.Runtime, b.Generation})
	return string(key)
}

type Attempt struct {
	SessionID string
	InputID   string
	ID        string
}

func SessionAttempt(session store.AgentSession) Attempt {
	attempt := Attempt{session.ID, session.Input.ID, session.DispatchID}
	if attempt.ID == "" {
		attempt.ID = attempt.InputID
	}
	return attempt
}

type Tokens struct {
	Input, CacheRead, CacheWrite, Output int64
}

type Meter struct {
	Model          string
	Tokens         Tokens
	ReportedMicros *int64
	// Missing means the attempt ended without a whole-turn usage report.
	Missing bool
}

type Price func(model string, explicit *store.ProfileModelPrice, tokens Tokens) (int64, bool)

type Facts struct {
	Active           int
	Requests, Tokens int64
	RateReset        time.Time
	SpendUSDMicros   int64
	Unmeasurable     bool
}

type Refusal store.ModelAdmissionRefusal

func (r *Refusal) Error() string {
	message := fmt.Sprintf("Model admission refused (%s, %s)", r.Code, r.Scope)
	if r.ResetsAt != nil {
		message += "; resets at " + time.Unix(int64(*r.ResetsAt), 0).UTC().Format(time.RFC3339)
	}
	return message
}

func (r *Refusal) HTTPStatus() int {
	switch r.Code {
	case "monthly_budget", "budget_unmeasurable", "account_unusable":
		return http.StatusPaymentRequired
	case "binding_changed":
		return http.StatusConflict
	default:
		return http.StatusTooManyRequests
	}
}

type Query struct {
	TaskType, Effort string
	ProviderKind     string
	CatalogModels    []string
	CatalogDefault   string
	Binding          Binding
	Attempt          Attempt
	Now              time.Time
	Windows          []store.ModelQuotaWindow
	Price            Price
	Health           func(active int, ceiling int) Health
}

type Health struct {
	Limit                        int
	CooldownUntil                time.Time
	Unavailable, AccountUnusable bool
}

type Store interface {
	CheckModelAdmission(context.Context, Query) error
	ReserveModelAdmission(context.Context, Query, bool) (bool, error)
	ReleaseModelAdmission(context.Context, Attempt, bool) error
	ObserveModelAdmissionQuota(context.Context, Attempt, []store.ModelQuotaWindow, time.Time) error
}

// QuotaRefusal uses a fresh native observation or a bound session report.
// The latest eligible observation with a known reset also preserves an
// existing block when inspection goes stale before that reset.
func QuotaRefusal(settings store.ModelProviderSettings, windows []store.ModelQuotaWindow, model string, now time.Time) *Refusal {
	threshold := store.SubscriptionThreshold(settings)
	window, found := store.CurrentNativeModelQuota(windows, model, now)
	for _, known := range windows {
		if known.UsedPercent == nil ||
			known.Scope != "account" && (known.Scope != "model" || known.Model == "" || known.Model != model) ||
			known.ResetsAt == nil || *known.ResetsAt <= float64(now.Unix()) {
			continue
		}
		observed, err := time.Parse(time.RFC3339Nano, known.ObservedAt)
		if err != nil || observed.After(now) || known.Source != "native_inspection" && known.Source != "session_observation" {
			continue
		}
		if !found || *known.UsedPercent > *window.UsedPercent {
			window, found = known, true
		}
	}
	if found && *window.UsedPercent > threshold {
		return &Refusal{Code: "subscription_threshold", Scope: window.Scope, Model: window.Model,
			Limit: Number(threshold), Used: window.UsedPercent, ResetsAt: window.ResetsAt, Window: &window}
	}
	return nil
}

func CheckLimits(limits store.ModelProviderLimits, scope, model string, facts Facts, now time.Time) *Refusal {
	refusal := Refusal{Scope: scope, Model: model}
	switch {
	case limits.MaxConcurrency > 0 && facts.Active >= limits.MaxConcurrency:
		refusal.Code, refusal.Limit, refusal.Used = "concurrency", Number(float64(limits.MaxConcurrency)), Number(float64(facts.Active))
	case limits.MonthlyBudgetUSDMicros > 0 && facts.SpendUSDMicros >= limits.MonthlyBudgetUSDMicros:
		refusal.Code, refusal.Limit, refusal.Used = "monthly_budget", Number(float64(limits.MonthlyBudgetUSDMicros)), Number(float64(facts.SpendUSDMicros))
		refusal.ResetsAt = Reset(NextMonth(now))
	case limits.MonthlyBudgetUSDMicros > 0 && facts.Unmeasurable:
		refusal.Code, refusal.Limit = "budget_unmeasurable", Number(float64(limits.MonthlyBudgetUSDMicros))
		refusal.ResetsAt = Reset(NextMonth(now))
	case atRateLimit(facts.Requests, limits.Qpm):
		refusal.Code, refusal.Limit, refusal.Used = "qpm", Number(float64(limits.Qpm)), Number(float64(facts.Requests))
		refusal.ResetsAt = Reset(facts.RateReset)
	case atRateLimit(facts.Tokens, limits.Tpm):
		refusal.Code, refusal.Limit, refusal.Used = "tpm", Number(float64(limits.Tpm)), Number(float64(facts.Tokens))
		refusal.ResetsAt = Reset(facts.RateReset)
	default:
		return nil
	}
	return &refusal
}

func atRateLimit(observed, limit int64) bool {
	// ceil(limit * .95) without floating point or integer overflow.
	return limit > 0 && observed >= limit-limit/20
}

func Number(value float64) *float64 { return &value }

func Reset(at time.Time) *float64 {
	if at.IsZero() {
		return nil
	}
	value := float64(at.UnixMilli()) / 1000
	return &value
}

func Month(now time.Time) time.Time {
	now = now.UTC()
	return time.Date(now.Year(), now.Month(), 1, 0, 0, 0, 0, time.UTC)
}

func NextMonth(now time.Time) time.Time { return Month(now).AddDate(0, 1, 0) }

func USDMicros(usd float64) (int64, bool) {
	micros := math.Round(usd * 1e6)
	if math.IsNaN(micros) || micros < 0 || micros >= float64(math.MaxInt64) {
		return 0, false
	}
	return int64(micros), true
}

func (f *Facts) AddSpend(micros int64) {
	if micros > math.MaxInt64-f.SpendUSDMicros {
		f.SpendUSDMicros = math.MaxInt64
		return
	}
	f.SpendUSDMicros += micros
}

type Signal struct {
	Domain, SessionID, Reason string
	At                        time.Time
	Hint                      time.Duration
	Active                    int
	Success                   bool
}

type HealthStore interface {
	RecordModelAdmissionSignal(context.Context, Attempt, string, Signal) (Signal, bool, error)
	ModelAdmissionSignalsSince(context.Context, time.Time) ([]Signal, error)
}
