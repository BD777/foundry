package sqlitestore

import (
	"context"
	"errors"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/modeladmission"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

func admissionFixture(t *testing.T, db *Store) func(string) modeladmission.Query {
	t.Helper()
	ctx := context.Background()
	registerAgentSessionTestDaemon(t, db, "ws_admission", "agent_admission")
	return func(model string) modeladmission.Query {
		t.Helper()
		session, err := db.CreateAgentSession(ctx, store.CreateAgentSessionInput{
			WorkspaceID: "ws_admission", AgentID: "agent_admission", Provider: "codex", Prompt: "admission fixture",
		})
		if err != nil {
			t.Fatal(err)
		}
		return modeladmission.Query{Attempt: modeladmission.SessionAttempt(session), Now: time.Now().UTC(),
			Binding: modeladmission.Binding{Key: store.ModelProviderSettingsKey{OwnerUserID: "owner", ProfileID: "acct"},
				Model: model, Runtime: "codex"}}
	}
}

func requireAdmissionCode(t *testing.T, err error, code, scope string) *modeladmission.Refusal {
	t.Helper()
	var refusal *modeladmission.Refusal
	if !errors.As(err, &refusal) || refusal.Code != code || refusal.Scope != scope {
		t.Fatalf("refusal = %v, want %s at %s scope", err, code, scope)
	}
	return refusal
}

func TestModelAdmissionSQLiteRaceDuplicateRestartAndRelease(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "admission.db")
	left, err := OpenTestTemplate(path, Options{})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = left.Close() })
	makeQuery := admissionFixture(t, left)
	first, second := makeQuery("alpha"), makeQuery("alpha")
	settings := store.ModelProviderSettings{Limits: &store.ModelProviderLimits{MaxConcurrency: 1}}
	if err := left.PutModelProviderSettings(ctx, first.Binding.Key, settings); err != nil {
		t.Fatal(err)
	}
	right, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	start := make(chan struct{})
	var wg sync.WaitGroup
	results := make(chan error, 2)
	for index, q := range []modeladmission.Query{first, second} {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			db := []*Store{left, right}[index]
			reserved, err := db.ReserveModelAdmission(ctx, q, false)
			if reserved != (err == nil) {
				t.Errorf("reserved %v, error %v", reserved, err)
			}
			if reserved {
				// A duplicate at the cap reuses its own slot.
				again, err := db.ReserveModelAdmission(ctx, q, false)
				if err != nil || !again {
					t.Errorf("duplicate reservation = %v, %v", again, err)
				}
			}
			results <- err
		}()
	}
	close(start)
	wg.Wait()
	close(results)
	count := 0
	for err := range results {
		if err == nil {
			count++
		} else {
			requireAdmissionCode(t, err, "concurrency", "account")
		}
	}
	if count != 1 {
		t.Fatalf("reserved %d attempts", count)
	}
	var id string
	if err := left.conn().QueryRowContext(ctx, `SELECT session_id FROM model_admission_attempts WHERE released_ms IS NULL`).Scan(&id); err != nil {
		t.Fatal(err)
	}
	if _, err := left.StartAgentSession(ctx, id); err != nil {
		t.Fatal(err)
	}
	if err := right.Close(); err != nil {
		t.Fatal(err)
	}
	restarted := newTestStoreAtPath(t, path)
	requireAdmissionCode(t, restarted.CheckModelAdmission(ctx, first), "concurrency", "account")
	if _, err := restarted.CancelAgentSession(ctx, id, "test cancellation"); err != nil {
		t.Fatal(err)
	}
	other := first
	if other.Attempt.SessionID == id {
		other = second
	}
	if ok, err := restarted.ReserveModelAdmission(ctx, other, false); err != nil || !ok {
		t.Fatalf("reservation following cancel = %v, %v", ok, err)
	}
	if err := restarted.ReleaseModelAdmission(ctx, other.Attempt, true); err != nil {
		t.Fatal(err)
	}
	if err := restarted.CheckModelAdmission(ctx, other); err != nil {
		t.Fatalf("failed dispatch leaked its slot: %v", err)
	}
}

func TestModelAdmissionRollingRequestAndTokenBoundaries(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	db := newTestStore(t)
	q := admissionFixture(t, db)("alpha")
	if ok, err := db.ReserveModelAdmission(ctx, q, false); err != nil || !ok {
		t.Fatalf("reserve = %v, %v", ok, err)
	}
	now := q.Now.Add(time.Second)
	record := store.UsageRecord{}
	for index := range 19 {
		offset := time.Duration(index) * time.Millisecond
		at := now.Add(-time.Minute + time.Millisecond + offset)
		record.Requests = append(record.Requests, store.UsageRequest{
			RequestID: at.Format(time.RFC3339Nano), SessionID: q.Attempt.SessionID, InputID: q.Attempt.InputID,
			Entry: "chat", At: at.Format(time.RFC3339Nano), Model: "alpha",
			InputTokens: 4, CacheReadTokens: 3, OutputTokens: 1,
		})
	}
	if err := db.RecordAttemptUsage(ctx, q.Attempt, record); err != nil {
		t.Fatal(err)
	}
	if err := db.RecordAttemptUsage(ctx, q.Attempt, record); err != nil {
		t.Fatal(err)
	}
	q.Now = now
	limits := &store.ModelProviderLimits{Qpm: 20, Tpm: 100}
	if err := db.PutModelProviderSettings(ctx, q.Binding.Key, store.ModelProviderSettings{Limits: limits}); err != nil {
		t.Fatal(err)
	}
	refusal := requireAdmissionCode(t, db.CheckModelAdmission(ctx, q), "qpm", "account")
	if refusal.Used == nil || *refusal.Used != 19 || refusal.ResetsAt == nil {
		t.Fatalf("missing rolling-window facts: %+v", refusal)
	}
	limits.Qpm = 0
	if err := db.PutModelProviderSettings(ctx, q.Binding.Key, store.ModelProviderSettings{Limits: limits}); err != nil {
		t.Fatal(err)
	}
	refusal = requireAdmissionCode(t, db.CheckModelAdmission(ctx, q), "tpm", "account")
	if refusal.Used == nil || *refusal.Used != 95 {
		t.Fatalf("cache was double counted: %+v", refusal)
	}
	q.Now = now.Add(time.Millisecond)
	if err := db.CheckModelAdmission(ctx, q); err != nil {
		t.Fatalf("request exactly 60 seconds old is excluded: %v", err)
	}
}

func TestModelAdmissionBudgetAndScopePrecedence(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	db := newTestStore(t)
	makeQuery := admissionFixture(t, db)
	q, other := makeQuery("unlisted"), makeQuery("other")
	if ok, err := db.ReserveModelAdmission(ctx, q, false); err != nil || !ok {
		t.Fatalf("reserve = %v, %v", ok, err)
	}
	turn := &store.UsageTurn{SessionID: q.Attempt.SessionID, InputID: q.Attempt.InputID, Entry: "chat",
		StartedAt: formatTime(q.Now), EndedAt: formatTime(q.Now), Model: q.Binding.Model, UsageReported: true,
		InputTokens: 10, CostSource: store.UsageCostUnknown, Outcome: store.UsageOutcomeCompleted}
	if err := db.RecordAttemptUsage(ctx, q.Attempt, store.UsageRecord{Turn: turn}); err != nil {
		t.Fatal(err)
	}
	q.Now = q.Now.Add(time.Second)
	settings := store.ModelProviderSettings{Limits: &store.ModelProviderLimits{MaxConcurrency: 2, MonthlyBudgetUSDMicros: 100},
		Models: map[string]store.ModelProviderModelSettings{"unlisted": {Limits: &store.ModelProviderLimits{MaxConcurrency: 1}}}}
	if err := db.PutModelProviderSettings(ctx, q.Binding.Key, settings); err != nil {
		t.Fatal(err)
	}
	requireAdmissionCode(t, db.CheckModelAdmission(ctx, q), "budget_unmeasurable", "account")

	q.Price = func(model string, explicit *store.ProfileModelPrice, tokens modeladmission.Tokens) (int64, bool) {
		return 30, explicit != nil && model == "unlisted" && tokens.Input == 10
	}
	settings.Price = &store.ProfileModelPrice{}
	if err := db.PutModelProviderSettings(ctx, q.Binding.Key, settings); err != nil {
		t.Fatal(err)
	}
	requireAdmissionCode(t, db.CheckModelAdmission(ctx, q), "concurrency", "model")

	turn.CostSource, turn.CostUSD = store.UsageCostReported, 0.0001
	if err := db.RecordAttemptUsage(ctx, q.Attempt, store.UsageRecord{Turn: turn}); err != nil {
		t.Fatal(err)
	}
	other.Now = q.Now
	refusal := requireAdmissionCode(t, db.CheckModelAdmission(ctx, other), "monthly_budget", "account")
	if refusal.ResetsAt == nil || *refusal.ResetsAt != float64(modeladmission.NextMonth(other.Now).Unix()) {
		t.Fatalf("monthly reset = %+v", refusal)
	}
	other.Now = modeladmission.NextMonth(other.Now)
	if err := db.CheckModelAdmission(ctx, other); err != nil {
		t.Fatalf("new UTC month = %v", err)
	}
}

func TestModelAdmissionSubscriptionObservationGenerationAndReset(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	db := newTestStore(t)
	q := admissionFixture(t, db)("alpha")
	q.Binding.Subscription = true
	q.Binding.Generation = "first-login"
	if ok, err := db.ReserveModelAdmission(ctx, q, false); err != nil || !ok {
		t.Fatalf("reserve = %v, %v", ok, err)
	}
	reset := modeladmission.Reset(q.Now.Add(time.Hour))
	window := store.ModelQuotaWindow{LimitID: "7d", Scope: "model", Model: "alpha", Source: "session_observation",
		ObservedAt: q.Now.Format(time.RFC3339Nano), UsedPercent: modeladmission.Number(96), ResetsAt: reset}
	if err := db.ObserveModelAdmissionQuota(ctx, q.Attempt, []store.ModelQuotaWindow{window}, q.Now); err != nil {
		t.Fatal(err)
	}
	q.Now = q.Now.Add(10 * time.Minute)
	refusal := requireAdmissionCode(t, db.CheckModelAdmission(ctx, q), "subscription_threshold", "model")
	if refusal.Window == nil || refusal.Window.LimitID != "7d" || refusal.ResetsAt == nil || *refusal.ResetsAt != *reset {
		t.Fatalf("quota refusal facts = %+v", refusal)
	}
	newLogin := q
	newLogin.Binding.Generation = "second-login"
	if err := db.CheckModelAdmission(ctx, newLogin); err != nil {
		t.Fatalf("another login inherited quota: %v", err)
	}
	q.Now = q.Now.Add(time.Hour)
	if err := db.CheckModelAdmission(ctx, q); err != nil {
		t.Fatalf("expired quota blocks: %v", err)
	}
}

func TestModelAdmissionModelAliases(t *testing.T) {
	t.Parallel()
	for _, source := range []string{"catalog", "usage", "guide"} {
		t.Run(source, func(t *testing.T) {
			t.Parallel()
			ctx := context.Background()
			db := newTestStore(t)
			makeQuery := admissionFixture(t, db)
			const short, full = "haiku", "claude-haiku-5-5"
			q := makeQuery(short)
			q.Binding.Runtime = "claude"
			q.ProviderKind = "api"
			switch source {
			case "catalog":
				q.CatalogModels = []string{short, full, "claude-opus-5-5"}
			case "guide":
				_, _, err := db.EditModelGuide(ctx, q.Binding.Key.OwnerUserID, "haiku", guideEdit(0, "same provider model", func(g *store.ModelGuide) error {
					g.DisplayName = "Haiku"
					g.Aliases = []store.ModelGuideAlias{
						{ProviderKind: "api", Runtime: "claude", ProviderID: "acct", Model: short},
						{ProviderKind: "api", Runtime: "claude", ProviderID: "acct", Model: full},
						{ProviderKind: "api", Runtime: "claude", ProviderID: "other", Model: "other-model"},
					}
					return nil
				}))
				if err != nil {
					t.Fatal(err)
				}
			}
			if ok, err := db.ReserveModelAdmission(ctx, q, false); err != nil || !ok {
				t.Fatalf("reserve = %v, %v", ok, err)
			}
			reported := full
			if source != "usage" {
				reported = short // No learned mapping. The catalog or guide must supply it.
			}
			turn := store.UsageTurn{
				SessionID: q.Attempt.SessionID, InputID: q.Attempt.InputID, Entry: "chat",
				StartedAt: formatTime(q.Now), EndedAt: formatTime(q.Now), Model: reported,
				UsageReported: true, InputTokens: 30, Outcome: store.UsageOutcomeCompleted,
				CostSource: store.UsageCostReported, CostUSD: 0.000010,
			}
			if err := db.RecordAttemptUsage(ctx, q.Attempt, store.UsageRecord{
				Turn: &turn,
				Requests: []store.UsageRequest{{
					RequestID: "alias-request", SessionID: q.Attempt.SessionID, InputID: q.Attempt.InputID,
					Entry: "chat", At: formatTime(q.Now), Model: reported, InputTokens: 30,
				}},
			}); err != nil {
				t.Fatal(err)
			}
			q.Now = q.Now.Add(time.Second)
			for _, pair := range [][2]string{{short, full}, {full, short}} {
				for _, check := range []struct {
					code   string
					limits store.ModelProviderLimits
				}{
					{"concurrency", store.ModelProviderLimits{MaxConcurrency: 1}},
					{"qpm", store.ModelProviderLimits{Qpm: 1}},
					{"tpm", store.ModelProviderLimits{Tpm: 30}},
					{"monthly_budget", store.ModelProviderLimits{MonthlyBudgetUSDMicros: 10}},
				} {
					settings := store.ModelProviderSettings{Models: map[string]store.ModelProviderModelSettings{
						pair[0]: {Limits: &check.limits},
					}}
					if err := db.PutModelProviderSettings(ctx, q.Binding.Key, settings); err != nil {
						t.Fatal(err)
					}
					q.Binding.Model = pair[1]
					requireAdmissionCode(t, db.CheckModelAdmission(ctx, q), check.code, "model")
					q.Binding.Model = "other-model"
					if err := db.CheckModelAdmission(ctx, q); err != nil {
						t.Fatalf("unrelated model refused for %s: %v", check.code, err)
					}
				}
			}
		})
	}
}
