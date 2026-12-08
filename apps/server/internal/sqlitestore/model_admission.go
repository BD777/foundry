package sqlitestore

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"sort"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/modeladmission"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

var _ modeladmission.Store = (*Store)(nil)

func (s *Store) setupModelAdmission(ctx context.Context) error {
	for _, statement := range []string{
		`CREATE TABLE IF NOT EXISTS model_admission_attempts (
			session_id TEXT NOT NULL, attempt_id TEXT NOT NULL, input_id TEXT NOT NULL,
			domain TEXT NOT NULL, model TEXT NOT NULL, subscription INTEGER NOT NULL,
			admitted_ms INTEGER NOT NULL, released_ms INTEGER,
			PRIMARY KEY (session_id, attempt_id)
		)`,
		`CREATE INDEX IF NOT EXISTS idx_model_admission_active ON model_admission_attempts(domain, model)
			WHERE released_ms IS NULL`,
		`CREATE INDEX IF NOT EXISTS idx_model_admission_spend ON model_admission_attempts(domain, admitted_ms)`,
		`CREATE INDEX IF NOT EXISTS idx_model_admission_input ON model_admission_attempts(session_id, input_id)`,
		`CREATE TABLE IF NOT EXISTS model_admission_meters (
			session_id TEXT NOT NULL, attempt_id TEXT NOT NULL, meter_id TEXT NOT NULL, at_ms INTEGER NOT NULL,
			model TEXT NOT NULL, input_tokens INTEGER NOT NULL, cache_read_tokens INTEGER NOT NULL,
			cache_write_tokens INTEGER NOT NULL, output_tokens INTEGER NOT NULL, reported_micros INTEGER,
			PRIMARY KEY (session_id, attempt_id, meter_id),
			FOREIGN KEY (session_id, attempt_id) REFERENCES model_admission_attempts(session_id, attempt_id) ON DELETE CASCADE
		)`,
		`CREATE TABLE IF NOT EXISTS model_admission_signals (
			domain TEXT NOT NULL, session_id TEXT NOT NULL, event_id TEXT NOT NULL,
			at_ms INTEGER NOT NULL, reason TEXT NOT NULL, hint_ms INTEGER NOT NULL,
			active INTEGER NOT NULL, success INTEGER NOT NULL,
			PRIMARY KEY(session_id, event_id)
		)`,
		`CREATE INDEX IF NOT EXISTS idx_model_admission_signal_time ON model_admission_signals(at_ms)`,
		`CREATE INDEX IF NOT EXISTS idx_model_admission_signal_domain ON model_admission_signals(domain, success)`,
		`CREATE TABLE IF NOT EXISTS model_admission_quota (
			domain TEXT NOT NULL, window_id TEXT NOT NULL, scope TEXT NOT NULL, model TEXT NOT NULL,
			observed_ms INTEGER NOT NULL, payload_json TEXT NOT NULL,
			PRIMARY KEY (domain, window_id, scope, model)
		)`,
		`CREATE TRIGGER IF NOT EXISTS model_admission_release AFTER UPDATE OF status, payload_json ON agent_sessions
		BEGIN
			UPDATE model_admission_attempts SET released_ms = CAST(unixepoch(NEW.updated_at, 'subsec') * 1000 AS INTEGER)
			WHERE session_id = NEW.id AND released_ms IS NULL
				AND (NEW.status NOT IN ` + store.ActiveSessionStatusesSQL + ` OR
					attempt_id != coalesce(nullif(json_extract(NEW.payload_json, '$.dispatchId'), ''), json_extract(NEW.payload_json, '$.input.id')));
		END`,
		`CREATE TRIGGER IF NOT EXISTS model_admission_delete AFTER DELETE ON agent_sessions
		BEGIN
			UPDATE model_admission_attempts SET released_ms = CAST(unixepoch('subsec') * 1000 AS INTEGER)
			WHERE session_id = OLD.id AND released_ms IS NULL;
		END`,
	} {
		if _, err := s.conn().ExecContext(ctx, statement); err != nil {
			return err
		}
	}
	for _, column := range []string{"runtime", "profile_id", "task_type", "effort", "outcome"} {
		if _, err := s.addColumnIfMissing(ctx, "model_admission_attempts", column, "TEXT NOT NULL DEFAULT ''"); err != nil {
			return err
		}
	}
	// Outcome recording is independent of reservation release. The daemon can
	// release the slot before the session outcome is saved.
	_, err := s.conn().ExecContext(ctx, `CREATE TRIGGER IF NOT EXISTS model_attempt_outcome
		AFTER UPDATE OF status, payload_json ON agent_sessions
		BEGIN
			UPDATE model_admission_attempts SET outcome = CASE
				WHEN NEW.status IN ('completed','failed','canceled') THEN NEW.status
				ELSE 'failed'
			END
			WHERE session_id = NEW.id AND outcome = '' AND attempt_id =
				coalesce(nullif(json_extract(OLD.payload_json, '$.dispatchId'), ''), json_extract(OLD.payload_json, '$.input.id'))
			AND (NEW.status IN ('completed','failed','canceled') OR (
				json_extract(NEW.payload_json, '$.input.id') = json_extract(OLD.payload_json, '$.input.id') AND
				attempt_id != coalesce(nullif(json_extract(NEW.payload_json, '$.dispatchId'), ''), json_extract(NEW.payload_json, '$.input.id'))
			));
		END`)
	return err
}

func (s *Store) CheckModelAdmission(ctx context.Context, q modeladmission.Query) error {
	return s.checkModelAdmission(ctx, q)
}

// ReserveModelAdmission fences the persisted dispatch ID and takes the slot
// in the same writer transaction that reads settings, active work and usage.
func (s *Store) ReserveModelAdmission(ctx context.Context, q modeladmission.Query, restoring bool) (bool, error) {
	var reserved bool
	var refusal *modeladmission.Refusal
	err := s.withTx(ctx, func(tx *Store) error {
		a := q.Attempt
		var status, attemptID string
		err := tx.conn().QueryRowContext(ctx, `SELECT status,
			coalesce(nullif(json_extract(payload_json, '$.dispatchId'), ''), json_extract(payload_json, '$.input.id'), '')
			FROM agent_sessions WHERE id = ?`, a.SessionID).Scan(&status, &attemptID)
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		if attemptID != a.ID || a.ID == "" || (!restoring && status != "queued") ||
			(restoring && status != "running" && status != "blocked") {
			return nil
		}

		var existing string
		var released sql.NullInt64
		err = tx.conn().QueryRowContext(ctx, `SELECT domain, released_ms FROM model_admission_attempts
			WHERE session_id = ? AND attempt_id = ?`, a.SessionID, a.ID).Scan(&existing, &released)
		if err == nil {
			if released.Valid {
				// A settled attempt is neither restorable nor replayable.
				return nil
			}
			// An already handed-off attempt keeps its original attribution.
			if !restoring && existing != q.Binding.Domain() {
				refusal = &modeladmission.Refusal{Code: "binding_changed", Scope: "account"}
				return nil
			}
			reserved = true
			return nil
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		if !restoring {
			if err := tx.observeModelQuota(ctx, q.Binding.Domain(), q.Windows, q.Now); err != nil {
				return err
			}
			if err := tx.checkModelAdmission(ctx, q); err != nil {
				if errors.As(err, &refusal) {
					return nil // Keep newly learned quota facts even on refusal.
				}
				return err
			}
		}
		_, err = tx.conn().ExecContext(ctx, `INSERT INTO model_admission_attempts
			(session_id, attempt_id, input_id, domain, model, subscription, admitted_ms, runtime, profile_id, task_type, effort)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			a.SessionID, a.ID, a.InputID, q.Binding.Domain(), q.Binding.Model, q.Binding.Subscription, q.Now.UnixMilli(),
			q.Binding.Runtime, q.Binding.ProfileID, q.TaskType, q.Effort)
		reserved = err == nil
		return err
	})
	if err == nil && refusal != nil {
		err = refusal
	}
	return reserved && err == nil, err
}

func (s *Store) ReleaseModelAdmission(ctx context.Context, a modeladmission.Attempt, unsent bool) error {
	if unsent {
		_, err := s.conn().ExecContext(ctx, `DELETE FROM model_admission_attempts
			WHERE session_id = ? AND attempt_id = ? AND released_ms IS NULL`, a.SessionID, a.ID)
		return err
	}
	_, err := s.conn().ExecContext(ctx, `UPDATE model_admission_attempts
		SET released_ms = CAST(unixepoch('subsec') * 1000 AS INTEGER)
		WHERE session_id = ? AND attempt_id = ? AND released_ms IS NULL`, a.SessionID, a.ID)
	return err
}

func (s *Store) checkModelAdmission(ctx context.Context, q modeladmission.Query) error {
	settings, err := s.GetModelProviderSettings(ctx, q.Binding.Key)
	if err != nil {
		return err
	}
	if q.Binding.Subscription {
		windows, err := s.modelAdmissionWindows(ctx, q.Binding.Domain(), q.Windows, q.Now)
		if err != nil {
			return err
		}
		if refusal := modeladmission.QuotaRefusal(settings, windows, q.Binding.Model, q.Now); refusal != nil {
			return refusal
		}
	}
	var active int
	ceiling := 0
	if settings.Limits != nil && !q.Binding.Subscription {
		ceiling = settings.Limits.MaxConcurrency
	}
	if q.Health != nil {
		if err := s.modelActive(ctx, q, "").Scan(&active); err != nil {
			return err
		}
	}
	if !q.Binding.Subscription {
		if err := s.checkModelLimitScope(ctx, q, settings, settings.Limits, "account", "", ""); err != nil {
			return err
		}
		if len(settings.Models) > 0 && q.Binding.Model != "" {
			identity, err := s.modelAdmissionIdentity(ctx, q)
			if err != nil {
				return err
			}
			if err := s.checkModelLimitScope(ctx, q, settings, identity.limits(settings.Models), "model", identity.canonical, identity.filter()); err != nil {
				return err
			}
		}
	}
	if q.Health != nil {
		health := q.Health(active, ceiling)
		if health.Unavailable {
			code := "account_cooldown"
			if health.AccountUnusable {
				code = "account_unusable"
			}
			return &modeladmission.Refusal{Code: code, Scope: "account", ResetsAt: modeladmission.Reset(health.CooldownUntil)}
		}
		if health.Limit > 0 && active >= health.Limit {
			return &modeladmission.Refusal{Code: "concurrency", Scope: "account", Limit: modeladmission.Number(float64(health.Limit)), Used: modeladmission.Number(float64(active))}
		}
	}
	return nil
}

func (s *Store) modelActive(ctx context.Context, q modeladmission.Query, models string) *sql.Row {
	return s.reader().QueryRowContext(ctx, `SELECT count(*) FROM model_admission_attempts
		WHERE domain = ? AND released_ms IS NULL AND (? = '' OR model IN (SELECT value FROM json_each(NULLIF(?, ''))))`, q.Binding.Domain(), models, models)
}

func (s *Store) checkModelLimitScope(ctx context.Context, q modeladmission.Query, settings store.ModelProviderSettings, limits *store.ModelProviderLimits, scope, model, models string) error {
	if limits == nil {
		return nil
	}
	var facts modeladmission.Facts
	if limits.MaxConcurrency > 0 {
		if err := s.modelActive(ctx, q, models).Scan(&facts.Active); err != nil {
			return err
		}
	}
	if limits.Qpm > 0 || limits.Tpm > 0 {
		var first int64
		err := s.reader().QueryRowContext(ctx, `SELECT count(*), coalesce(sum(m.input_tokens + m.output_tokens), 0), coalesce(min(m.at_ms), 0)
			FROM model_admission_meters m JOIN model_admission_attempts a USING(session_id, attempt_id)
			WHERE a.domain = ? AND m.meter_id != '' AND m.at_ms > ? AND m.at_ms <= ?
				AND (? = '' OR m.model IN (SELECT value FROM json_each(NULLIF(?, ''))))`, q.Binding.Domain(), q.Now.Add(-time.Minute).UnixMilli(),
			q.Now.UnixMilli(), models, models).Scan(&facts.Requests, &facts.Tokens, &first)
		if err != nil {
			return err
		}
		if facts.Requests > 0 {
			facts.RateReset = time.UnixMilli(first).Add(time.Minute)
		}
	}
	if limits.MonthlyBudgetUSDMicros > 0 {
		if err := s.modelMonthlySpend(ctx, q, settings, models, &facts); err != nil {
			return err
		}
	}
	if refusal := modeladmission.CheckLimits(*limits, scope, model, facts, q.Now); refusal != nil {
		return refusal
	}
	return nil
}

func (s *Store) modelMonthlySpend(ctx context.Context, q modeladmission.Query, settings store.ModelProviderSettings, models string, facts *modeladmission.Facts) error {
	month := modeladmission.Month(q.Now)
	rows, err := s.reader().QueryContext(ctx, `SELECT m.model, m.input_tokens, m.cache_read_tokens, m.cache_write_tokens,
			m.output_tokens, m.reported_micros
		FROM model_admission_meters m JOIN model_admission_attempts a USING(session_id, attempt_id)
		WHERE a.domain = ? AND m.at_ms >= ? AND m.at_ms <= ? AND (? = '' OR m.model IN (SELECT value FROM json_each(NULLIF(?, '')))) AND
			(m.meter_id = '' OR NOT EXISTS (SELECT 1 FROM model_admission_meters total
				WHERE total.session_id = m.session_id AND total.attempt_id = m.attempt_id AND total.meter_id = ''))`,
		q.Binding.Domain(), month.UnixMilli(), q.Now.UnixMilli(), models, models)
	if err != nil {
		return err
	}
	for rows.Next() {
		var meter modeladmission.Meter
		if err := rows.Scan(&meter.Model, &meter.Tokens.Input, &meter.Tokens.CacheRead, &meter.Tokens.CacheWrite,
			&meter.Tokens.Output, &meter.ReportedMicros); err != nil {
			rows.Close()
			return err
		}
		addAdmissionSpend(facts, settings, q.Price, meter)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return err
	}
	rows.Close()

	var missing bool
	err = s.reader().QueryRowContext(ctx, `SELECT EXISTS (SELECT 1 FROM model_admission_attempts a
		WHERE a.domain = ? AND a.released_ms >= ? AND (? = '' OR a.model IN (SELECT value FROM json_each(NULLIF(?, '')))) AND
			NOT EXISTS (SELECT 1 FROM model_admission_meters m
				WHERE m.session_id = a.session_id AND m.attempt_id = a.attempt_id AND m.meter_id = ''))`,
		q.Binding.Domain(), month.UnixMilli(), models, models).Scan(&missing)
	if err != nil {
		return err
	}
	facts.Unmeasurable = facts.Unmeasurable || missing
	return s.legacyModelSpend(ctx, q, settings, models, month, facts)
}

func (s *Store) legacyModelSpend(ctx context.Context, q modeladmission.Query, settings store.ModelProviderSettings, models string, month time.Time, facts *modeladmission.Facts) error {
	key := q.Binding.Key
	rows, err := s.reader().QueryContext(ctx, `SELECT u.model, u.input_tokens, u.cache_read_tokens, u.cache_write_tokens,
			u.output_tokens, u.cost_usd, u.cost_source, u.model_requests
		FROM usage_turns u WHERE u.profile_id = ? AND u.runtime = ? AND u.ended_at >= ? AND u.ended_at <= ?
			AND (? = '' OR (u.device_id = ? AND u.user_id = ?)) AND (? = '' OR COALESCE(NULLIF(u.model, ''), u.requested_model) IN (SELECT value FROM json_each(NULLIF(?, '')))) AND
			NOT EXISTS (SELECT 1 FROM model_admission_attempts a WHERE a.session_id = u.session_id AND a.input_id = u.input_id)`,
		key.ProfileID, q.Binding.Runtime, formatTime(month), formatTime(q.Now),
		key.DeviceID, key.DeviceID, key.OwnerUserID, models, models)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var meter modeladmission.Meter
		var cost float64
		var source string
		var requests int64
		if err := rows.Scan(&meter.Model, &meter.Tokens.Input, &meter.Tokens.CacheRead, &meter.Tokens.CacheWrite,
			&meter.Tokens.Output, &cost, &source, &requests); err != nil {
			return err
		}
		if source == store.UsageCostReported {
			if micros, ok := modeladmission.USDMicros(cost); ok {
				meter.ReportedMicros = &micros
			}
		}
		// Older device-local telemetry lacks a credential generation, so its
		// amounts cannot establish spend for the current account.
		meter.Missing = key.DeviceID != "" || (meter.ReportedMicros == nil && meter.Tokens == (modeladmission.Tokens{}) && requests == 0)
		addAdmissionSpend(facts, settings, q.Price, meter)
	}
	return rows.Err()
}

func addAdmissionSpend(facts *modeladmission.Facts, settings store.ModelProviderSettings, price modeladmission.Price, meter modeladmission.Meter) {
	if meter.Missing {
		facts.Unmeasurable = true
		return
	}
	if meter.ReportedMicros != nil {
		facts.AddSpend(*meter.ReportedMicros)
		return
	}
	explicit := settings.Models[meter.Model].Price
	if explicit == nil {
		explicit = settings.Price
	}
	if price != nil {
		if micros, ok := price(meter.Model, explicit, meter.Tokens); ok {
			facts.AddSpend(micros)
			return
		}
	}
	facts.Unmeasurable = true
}

func (s *Store) ObserveModelAdmissionQuota(ctx context.Context, a modeladmission.Attempt, windows []store.ModelQuotaWindow, now time.Time) error {
	return s.withTx(ctx, func(tx *Store) error {
		var domain string
		var admitted int64
		err := tx.conn().QueryRowContext(ctx, `SELECT domain, admitted_ms FROM model_admission_attempts
			WHERE session_id = ? AND attempt_id = ? AND subscription = 1 AND json_extract(domain, '$[4]') != ''`,
			a.SessionID, a.ID).Scan(&domain, &admitted)
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		bound := make([]store.ModelQuotaWindow, 0, len(windows))
		for _, window := range windows {
			if at, valid := quotaObservation(window, now); valid && at.UnixMilli() >= admitted {
				bound = append(bound, window)
			}
		}
		return tx.observeModelQuota(ctx, domain, bound, now)
	})
}

func quotaObservation(window store.ModelQuotaWindow, now time.Time) (time.Time, bool) {
	at, err := time.Parse(time.RFC3339Nano, window.ObservedAt)
	valid := err == nil && !at.After(now) && window.UsedPercent != nil &&
		(window.Scope == "account" || window.Scope == "model" && window.Model != "") &&
		(window.Source == "native_inspection" && now.Sub(at) <= store.ModelQuotaFreshness ||
			window.Source == "session_observation" && window.ResetsAt != nil)
	return at, valid
}

func (s *Store) observeModelQuota(ctx context.Context, domain string, windows []store.ModelQuotaWindow, now time.Time) error {
	for _, window := range windows {
		at, valid := quotaObservation(window, now)
		if !valid {
			continue
		}
		raw, err := json.Marshal(window)
		if err != nil {
			return err
		}
		_, err = s.conn().ExecContext(ctx, `INSERT INTO model_admission_quota
			(domain, window_id, scope, model, observed_ms, payload_json) VALUES (?, ?, ?, ?, ?, ?)
			ON CONFLICT(domain, window_id, scope, model) DO UPDATE SET observed_ms = excluded.observed_ms,
			payload_json = excluded.payload_json WHERE excluded.observed_ms >= model_admission_quota.observed_ms`,
			domain, window.LimitID, window.Scope, window.Model, at.UnixMilli(), raw)
		if err != nil {
			return err
		}
	}
	return nil
}

func (s *Store) modelAdmissionWindows(ctx context.Context, domain string, fresh []store.ModelQuotaWindow, now time.Time) ([]store.ModelQuotaWindow, error) {
	rows, err := s.reader().QueryContext(ctx, `SELECT payload_json FROM model_admission_quota WHERE domain = ?`, domain)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	type key struct{ id, scope, model string }
	windows := make(map[key]store.ModelQuotaWindow)
	for rows.Next() {
		var raw []byte
		var window store.ModelQuotaWindow
		if err := rows.Scan(&raw); err != nil {
			return nil, err
		}
		if err := json.Unmarshal(raw, &window); err != nil {
			return nil, err
		}
		windows[key{window.LimitID, window.Scope, window.Model}] = window
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	for _, window := range fresh {
		identity := key{window.LimitID, window.Scope, window.Model}
		if at, valid := quotaObservation(window, now); valid {
			previous, _ := time.Parse(time.RFC3339Nano, windows[identity].ObservedAt)
			if !previous.After(at) {
				windows[identity] = window
			}
		}
	}
	result := make([]store.ModelQuotaWindow, 0, len(windows))
	for _, window := range windows {
		result = append(result, window)
	}
	sort.Slice(result, func(i, j int) bool {
		a, b := result[i], result[j]
		if a.LimitID != b.LimitID {
			return a.LimitID < b.LimitID
		}
		if a.Scope != b.Scope {
			return a.Scope < b.Scope
		}
		return a.Model < b.Model
	})
	return result, nil
}

func (s *Store) recordAdmissionMeters(ctx context.Context, a modeladmission.Attempt, record store.UsageRecord) error {
	for _, request := range record.Requests {
		if request.RequestID == "" {
			continue
		}
		tokens := modeladmission.Tokens{Input: request.InputTokens, CacheRead: request.CacheReadTokens,
			CacheWrite: request.CacheWriteTokens, Output: request.OutputTokens}
		if err := s.putAdmissionMeter(ctx, a, request.RequestID, request.At, request.Model, tokens, nil); err != nil {
			return err
		}
	}
	if turn := record.Turn; turn != nil && turn.UsageReported {
		var cost *int64
		if turn.CostSource == store.UsageCostReported {
			if micros, ok := modeladmission.USDMicros(turn.CostUSD); ok {
				cost = &micros
			}
		}
		tokens := modeladmission.Tokens{Input: turn.InputTokens, CacheRead: turn.CacheReadTokens,
			CacheWrite: turn.CacheWriteTokens, Output: turn.OutputTokens}
		return s.putAdmissionMeter(ctx, a, "", turn.EndedAt, turn.Model, tokens, cost)
	}
	return nil
}

func (s *Store) putAdmissionMeter(ctx context.Context, a modeladmission.Attempt, id, at, model string, tokens modeladmission.Tokens, cost *int64) error {
	observed, err := time.Parse(time.RFC3339Nano, at)
	if err != nil {
		return nil
	}
	_, err = s.conn().ExecContext(ctx, `INSERT INTO model_admission_meters (session_id, attempt_id, meter_id, at_ms, model,
		input_tokens, cache_read_tokens, cache_write_tokens, output_tokens, reported_micros)
		SELECT session_id, attempt_id, ?, ?, coalesce(nullif(?, ''), model), ?, ?, ?, ?, ?
		FROM model_admission_attempts WHERE session_id = ? AND attempt_id = ? AND subscription = 0
		ON CONFLICT(session_id, attempt_id, meter_id) DO UPDATE SET at_ms = min(model_admission_meters.at_ms, excluded.at_ms), model = excluded.model,
			input_tokens = excluded.input_tokens, cache_read_tokens = excluded.cache_read_tokens,
			cache_write_tokens = excluded.cache_write_tokens, output_tokens = excluded.output_tokens,
			reported_micros = coalesce(excluded.reported_micros, model_admission_meters.reported_micros)`,
		id, observed.UnixMilli(), model, tokens.Input, tokens.CacheRead, tokens.CacheWrite, tokens.Output, cost, a.SessionID, a.ID)
	return err
}

func (s *Store) RecordModelAdmissionSignal(ctx context.Context, a modeladmission.Attempt, eventID string, signal modeladmission.Signal) (modeladmission.Signal, bool, error) {
	ok := false
	err := s.withTx(ctx, func(tx *Store) error {
		err := tx.conn().QueryRowContext(ctx, `SELECT domain FROM model_admission_attempts
			WHERE session_id = ? AND attempt_id = ?`, a.SessionID, a.ID).Scan(&signal.Domain)
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		signal.SessionID = a.SessionID
		err = tx.conn().QueryRowContext(ctx, `SELECT count(*) FROM model_admission_attempts
			WHERE domain = ? AND released_ms IS NULL`, signal.Domain).Scan(&signal.Active)
		if err != nil {
			return err
		}
		result, err := tx.conn().ExecContext(ctx, `INSERT INTO model_admission_signals
			(domain, session_id, event_id, at_ms, reason, hint_ms, active, success) SELECT ?, ?, ?, ?, ?, ?, ?, ?
			WHERE ? = 0 OR EXISTS(SELECT 1 FROM model_admission_signals WHERE domain = ? AND success = 0)
			ON CONFLICT(session_id, event_id) DO NOTHING`, signal.Domain, signal.SessionID, eventID, signal.At.UnixMilli(),
			signal.Reason, signal.Hint.Milliseconds(), signal.Active, signal.Success, signal.Success, signal.Domain)
		if err != nil {
			return err
		}
		count, err := result.RowsAffected()
		ok = count != 0
		if err != nil {
			return err
		}
		_, err = tx.conn().ExecContext(ctx, `DELETE FROM model_admission_signals WHERE at_ms < ?`, signal.At.Add(-48*time.Hour).UnixMilli())
		return err
	})
	return signal, ok && err == nil, err
}

func (s *Store) ModelAdmissionSignalsSince(ctx context.Context, since time.Time) ([]modeladmission.Signal, error) {
	rows, err := s.reader().QueryContext(ctx, `SELECT domain, session_id, at_ms, reason, hint_ms, active, success
		FROM model_admission_signals WHERE at_ms >= ? ORDER BY at_ms, rowid`, since.UnixMilli())
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var signals []modeladmission.Signal
	for rows.Next() {
		var signal modeladmission.Signal
		var at, hint int64
		if err := rows.Scan(&signal.Domain, &signal.SessionID, &at, &signal.Reason, &hint, &signal.Active, &signal.Success); err != nil {
			return nil, err
		}
		signal.At, signal.Hint = time.UnixMilli(at), time.Duration(hint)*time.Millisecond
		signals = append(signals, signal)
	}
	return signals, rows.Err()
}
