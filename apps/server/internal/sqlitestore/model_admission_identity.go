package sqlitestore

import (
	"context"
	"encoding/json"
	"strings"

	"github.com/foundry-dev/foundry/apps/server/internal/modeladmission"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

type admissionModelIdentity struct {
	canonical string
	names     []string
}

// Keep the requested and reported IDs in the ledger. Resolve their shared
// identity at admission so changes to aliases and older rows use one policy.
func (s *Store) modelAdmissionIdentity(ctx context.Context, q modeladmission.Query) (admissionModelIdentity, error) {
	key := q.Binding.Key
	links := map[string][]string{}
	connect := func(a, b string) {
		if a != "" && b != "" && a != b {
			links[a] = append(links[a], b)
			links[b] = append(links[b], a)
		}
	}
	observed := map[string]string{}
	// A moving native alias may point to a new model. Use its latest
	// report from this credential generation. Prefer the whole-turn model;
	// an active turn can establish identity with its first request.
	rows, err := s.reader().QueryContext(ctx, `SELECT requested, reported FROM (
		SELECT a.model AS requested, m.model AS reported,
			row_number() OVER (PARTITION BY a.model ORDER BY a.admitted_ms DESC, a.rowid DESC,
				(m.meter_id = '') DESC, m.at_ms, m.meter_id) AS rank
		FROM model_admission_attempts a JOIN model_admission_meters m USING (session_id, attempt_id)
		WHERE a.domain = ? AND m.at_ms <= ? AND a.model <> '' AND m.model <> ''
	) WHERE rank = 1`, q.Binding.Domain(), q.Now.UnixMilli())
	if err != nil {
		return admissionModelIdentity{}, err
	}
	for rows.Next() {
		var requested, reported string
		if err := rows.Scan(&requested, &reported); err != nil {
			rows.Close()
			return admissionModelIdentity{}, err
		}
		observed[requested] = reported
		connect(requested, reported)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return admissionModelIdentity{}, err
	}
	rows.Close()

	canonical := q.Binding.Model
	if q.Binding.Runtime == "claude" {
		// Claude's context-window selector is also accepted on concrete IDs.
		for _, name := range append(append([]string{q.Binding.Model}, q.CatalogModels...), "haiku", "sonnet", "opus", "default") {
			base := strings.TrimSuffix(name, "[1m]")
			if strings.HasPrefix(base, "claude-") || base == "haiku" || base == "sonnet" || base == "opus" || base == "default" {
				connect(base, base+"[1m]")
			}
		}
		canonical = strings.TrimSuffix(canonical, "[1m]")
		if observed["default"] == "" || observed["default"] == "default" {
			connect("default", q.CatalogDefault)
			if canonical == "default" && q.CatalogDefault != "" {
				canonical = q.CatalogDefault
			}
		}
		if reported := observed[q.Binding.Model]; reported != "" && reported != q.Binding.Model {
			canonical = reported
		}
		for _, alias := range []string{"haiku", "sonnet", "opus"} {
			if reported := observed[alias]; reported != "" && reported != alias {
				if canonical == alias {
					canonical = reported
				}
				continue
			}
			if model := unambiguousClaudeModel(q.CatalogModels, alias); model != "" {
				connect(alias, model)
				if canonical == alias {
					canonical = model
				}
			}
		}
	} else if reported := observed[canonical]; reported != "" {
		canonical = reported
	}
	// A guide may discuss several providers or runtimes. Only aliases
	// explicitly assigned to this provider and runtime establish identity.
	rows, err = s.reader().QueryContext(ctx, `SELECT guide_id, model FROM model_guide_aliases
		WHERE owner_user_id = ? AND provider_id = ? AND runtime = ?
			AND (provider_kind = '' OR provider_kind = ?)
		ORDER BY guide_id, model`, key.OwnerUserID, key.ProfileID, q.Binding.Runtime, q.ProviderKind)
	if err != nil {
		return admissionModelIdentity{}, err
	}
	defer rows.Close()
	firstByGuide := map[string]string{}
	for rows.Next() {
		var guideID, model string
		if err := rows.Scan(&guideID, &model); err != nil {
			return admissionModelIdentity{}, err
		}
		if first := firstByGuide[guideID]; first != "" {
			connect(first, model)
		} else {
			firstByGuide[guideID] = model
		}
	}
	if err := rows.Err(); err != nil {
		return admissionModelIdentity{}, err
	}

	names := []string{q.Binding.Model}
	seen := map[string]bool{q.Binding.Model: true}
	for i := 0; i < len(names); i++ {
		for _, alias := range links[names[i]] {
			if !seen[alias] {
				seen[alias] = true
				names = append(names, alias)
			}
		}
	}
	return admissionModelIdentity{canonical: canonical, names: names}, nil
}

func unambiguousClaudeModel(catalog []string, alias string) string {
	var model string
	for _, id := range catalog {
		if !strings.HasPrefix(id, "claude-"+alias+"-") {
			continue
		}
		if model != "" && model != id {
			return ""
		}
		model = id
	}
	return model
}

func (m admissionModelIdentity) filter() string {
	raw, _ := json.Marshal(m.names)
	return string(raw)
}

func (m admissionModelIdentity) limits(settings map[string]store.ModelProviderModelSettings) *store.ModelProviderLimits {
	var limits store.ModelProviderLimits
	for _, name := range m.names {
		if configured := settings[name].Limits; configured != nil {
			limits.MaxConcurrency = lowerLimit(limits.MaxConcurrency, configured.MaxConcurrency)
			limits.Qpm = lowerLimit(limits.Qpm, configured.Qpm)
			limits.Tpm = lowerLimit(limits.Tpm, configured.Tpm)
			limits.MonthlyBudgetUSDMicros = lowerLimit(limits.MonthlyBudgetUSDMicros, configured.MonthlyBudgetUSDMicros)
		}
	}
	return &limits
}

func lowerLimit[N ~int | ~int64](left, right N) N {
	if right > 0 && (left == 0 || right < left) {
		return right
	}
	return left
}
