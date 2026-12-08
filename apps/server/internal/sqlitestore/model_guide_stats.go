package sqlitestore

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// The attempt sources shared by the stats and by the task labels the guide
// list offers: a label is offered exactly when it has an attempt here.
const modelGuideAttemptSources = `WITH canon AS (
   SELECT json_extract(value, '$.runtime') AS runtime, json_extract(value, '$.profileId') AS profile_id,
    json_extract(value, '$.name') AS name, json_extract(value, '$.guideModel') AS guide_model
   FROM json_each(?)
 ), history AS (
   SELECT session_id, input_id, runtime, task_type, profile_id, model, outcome,
    LEAD(runtime) OVER turns AS next_runtime, LEAD(profile_id) OVER turns AS next_profile,
    LEAD(model) OVER turns AS next_model
   FROM session_model_inputs WHERE owner_user_id = ?
   WINDOW turns AS (PARTITION BY session_id ORDER BY accepted_at, rowid)
 ), tagged AS (
   SELECT r.session_id AS id, r.runtime AS provider, a.payload_json, r.input_id, r.task_type, r.profile_id, r.model,
    COALESCE(NULLIF(r.outcome, ''),
        CASE WHEN r.input_id = json_extract(a.payload_json, '$.input.id') THEN a.status ELSE '' END) AS status,
    COALESCE(r.next_runtime <> r.runtime OR r.next_profile <> r.profile_id OR r.next_model <> r.model, 0) AS switched
   FROM history r JOIN agent_sessions a ON a.id = r.session_id WHERE r.task_type <> ''
   UNION ALL
   SELECT a.id, a.provider, a.payload_json,
    json_extract(a.payload_json, '$.input.id'), json_extract(a.payload_json, '$.input.taskType'),
    json_extract(a.payload_json, '$.profileId'), json_extract(a.payload_json, '$.model'), a.status, 0
   FROM agent_sessions a
   WHERE json_extract(a.payload_json, '$.createdByUserId') = ?
    AND json_extract(a.payload_json, '$.input.taskType') <> ''
    AND NOT EXISTS (SELECT 1 FROM session_model_inputs r WHERE r.session_id = a.id
     AND r.input_id = json_extract(a.payload_json, '$.input.id'))
 ), attempt_bindings AS (
   SELECT b.*, ROW_NUMBER() OVER (PARTITION BY b.session_id, b.input_id ORDER BY b.admitted_ms DESC, b.rowid DESC) AS latest
   FROM tagged t JOIN model_admission_attempts b ON b.session_id = t.id AND b.input_id = t.input_id
   WHERE b.runtime <> '' AND b.task_type = t.task_type
 ), meters AS (
   SELECT b.session_id, b.attempt_id, COUNT(*) AS count,
    COALESCE(MAX(CASE WHEN m.meter_id = '' THEN m.input_tokens + m.cache_read_tokens + m.cache_write_tokens + m.output_tokens END),
     SUM(m.input_tokens + m.cache_read_tokens + m.cache_write_tokens + m.output_tokens)) AS tokens
   FROM attempt_bindings b JOIN model_admission_meters m USING(session_id, attempt_id)
   GROUP BY b.session_id, b.attempt_id`

const modelGuideAttemptIdentity = `
    COALESCE(NULLIF(u.runtime, ''), b.runtime, t.provider) AS runtime,
    COALESCE(NULLIF(u.profile_id, ''), b.profile_id, t.profile_id, '') AS profile_id,
    COALESCE(c.guide_model, NULLIF(u.model, ''), NULLIF(u.requested_model, ''), NULLIF(b.model, ''), t.model, '') AS model`

const modelGuideAttemptFrom = `
   FROM tagged t LEFT JOIN attempt_bindings b ON b.session_id = t.id AND b.input_id = t.input_id
   LEFT JOIN meters m ON m.session_id = b.session_id AND m.attempt_id = b.attempt_id
   LEFT JOIN usage_turns u ON u.session_id = t.id AND u.input_id = t.input_id AND u.user_id = ?
    AND COALESCE(b.latest, 1) = 1
   LEFT JOIN canon c ON c.runtime = u.runtime AND c.profile_id = u.profile_id
    AND c.name = lower(COALESCE(NULLIF(u.requested_model, ''), u.model))
   WHERE u.input_id IS NOT NULL OR t.switched OR b.released_ms IS NOT NULL
    OR (t.status IN ('completed','failed','canceled') AND json_extract(t.payload_json,'$.startedAt') <> '')`

// modelGuideOfAttempt names the guide whose most specific alias matches the
// attempt's runtime, provider and model.
const modelGuideOfAttempt = `(SELECT guide_id FROM model_guide_aliases m
   WHERE m.owner_user_id = ? AND lower(m.model) = lower(a.model)
     AND (m.provider_id = '' OR m.provider_id = a.profile_id)
     AND (m.runtime = '' OR m.runtime = a.runtime)
   ORDER BY (m.provider_kind <> '') + (m.provider_id <> '') + (m.runtime <> '') DESC, m.guide_id
   LIMIT 1)`

const modelGuideAttemptMetrics = `
    COALESCE(NULLIF(b.outcome, ''), u.outcome, CASE WHEN COALESCE(b.latest, 1) = 1 THEN t.status ELSE '' END) AS outcome,
    COALESCE(u.duration_ms, MAX(b.released_ms - b.admitted_ms, 0), 0) AS duration_ms,
    COALESCE(m.tokens, u.input_tokens + u.cache_read_tokens + u.cache_write_tokens + u.output_tokens, 0) AS tokens,
    COALESCE(m.count > 0 OR u.cost_source <> 'unknown' OR u.model_requests > 0, 0) AS metered,
    t.switched AND COALESCE(b.latest, 1) = 1 AS switched,
    EXISTS(SELECT 1 FROM agent_session_events e WHERE e.session_id = t.id
     AND json_extract(e.payload_json, '$.metadata.workerFailure.inputId') =
       COALESCE(b.attempt_id, CASE WHEN t.input_id = json_extract(t.payload_json, '$.input.id')
       THEN COALESCE(NULLIF(json_extract(t.payload_json, '$.dispatchId'), ''), t.input_id)
       ELSE t.input_id END)
     AND json_extract(e.payload_json, '$.metadata.workerFailure.code') IN ('model_rate_limit','model_quota_exhausted')
     AND (' ' || json_extract(e.payload_json, '$.detail') || ' ') GLOB '*[^0-9]429[^0-9]*') AS observed_429
`

// ModelGuideTaskStats joins usage to the binding and task recorded with each
// accepted input and attempt. Older turns fall back to metered input facts.
func (s *Store) ModelGuideTaskStats(ctx context.Context, owner, guideID string) ([]store.ModelGuideTaskStats, error) {
	canonical, err := s.modelGuideCanonicalNames(ctx, owner)
	if err != nil {
		return nil, err
	}
	rows, err := s.reader().QueryContext(ctx, modelGuideAttemptSources+` ), attempts AS (
   SELECT t.id, t.task_type,`+modelGuideAttemptIdentity+","+modelGuideAttemptMetrics+modelGuideAttemptFrom+` )
 SELECT runtime, task_type, COUNT(DISTINCT id), COUNT(*),
  SUM(outcome = 'completed'), SUM(outcome = 'failed'), SUM(switched),
  SUM(duration_ms > 0), SUM(metered OR tokens > 0), SUM(duration_ms), SUM(tokens), SUM(observed_429)
 FROM (SELECT a.*, `+modelGuideOfAttempt+` AS guide_id FROM attempts a WHERE runtime <> '' AND model <> '')
 WHERE guide_id = ?
 GROUP BY runtime, task_type ORDER BY runtime, task_type`, canonical, owner, owner, owner, owner, guideID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var stats []store.ModelGuideTaskStats
	for rows.Next() {
		var group store.ModelGuideTaskStats
		if err := rows.Scan(&group.Runtime, &group.TaskType, &group.Sessions, &group.Attempts,
			&group.Completed, &group.Failed, &group.SwitchedAway, &group.TimedAttempts, &group.MeteredAttempts,
			&group.DurationMs, &group.Tokens, &group.Observed429S); err != nil {
			return nil, err
		}
		stats = append(stats, group)
	}
	return stats, rows.Err()
}

// ModelGuideStatTaskTypes returns, for each guide, the task labels that have
// an attempt in ModelGuideTaskStats. It skips the per-attempt metrics, so the
// guide list can call it for every guide at once.
func (s *Store) ModelGuideStatTaskTypes(ctx context.Context, owner string) (map[string][]string, error) {
	canonical, err := s.modelGuideCanonicalNames(ctx, owner)
	if err != nil {
		return nil, err
	}
	rows, err := s.reader().QueryContext(ctx, modelGuideAttemptSources+` ), attempts AS (
   SELECT t.id, t.task_type,`+modelGuideAttemptIdentity+`
   `+modelGuideAttemptFrom+` )
 SELECT DISTINCT guide_id, task_type
 FROM (SELECT a.*, `+modelGuideOfAttempt+` AS guide_id FROM attempts a WHERE runtime <> '' AND model <> '')
 WHERE guide_id IS NOT NULL`, canonical, owner, owner, owner, owner)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	labels := make(map[string][]string)
	for rows.Next() {
		var guideID, label string
		if err := rows.Scan(&guideID, &label); err != nil {
			return nil, err
		}
		labels[guideID] = append(labels[guideID], label)
	}
	return labels, rows.Err()
}

// ModelGuideUsageBinding finds the binding metered for an exact input.
func (s *Store) ModelGuideUsageBinding(ctx context.Context, owner, sessionID, inputID string) (store.ModelGuideAlias, error) {
	var target store.ModelGuideAlias
	err := s.reader().QueryRowContext(ctx, `SELECT runtime, profile_id, COALESCE(NULLIF(model, ''), requested_model)
   FROM usage_turns WHERE session_id = ? AND input_id = ? AND user_id = ?
   UNION ALL SELECT runtime, profile_id, model FROM session_model_inputs
   WHERE session_id = ? AND input_id = ? AND owner_user_id = ?
   LIMIT 1`, sessionID, inputID, owner, sessionID, inputID, owner).
		Scan(&target.Runtime, &target.ProviderID, &target.Model)
	if errors.Is(err, sql.ErrNoRows) {
		return target, store.ErrNotFound
	}
	return target, err
}

// ModelGuideFollowedEvidence uses item assignments and the existing inbox
// relation. A workspace's ordinary visibility never establishes follow-up.
func (s *Store) ModelGuideFollowedEvidence(ctx context.Context, owner, writer, sessionID string) (bool, error) {
	var assistantID, itemID string
	err := s.reader().QueryRowContext(ctx, `SELECT assistant_id, item_id FROM (
   SELECT assistant_id, item_id, 0 AS priority, created_at FROM pa_item_helpers WHERE session_id = ?
   UNION ALL SELECT assistant_id, item_id, 1 AS priority, created_at FROM pa_tasks WHERE session_id = ?
 ) WHERE item_id <> '' ORDER BY priority, created_at DESC LIMIT 1`, sessionID, sessionID).Scan(&assistantID, &itemID)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	item, err := s.GetPersonalAgentItem(ctx, assistantID, itemID)
	if errors.Is(err, store.ErrNotFound) {
		return false, nil
	}
	if err != nil || item.UserID != owner {
		return false, err
	}
	if item.HolderSessionID == writer {
		return true, nil
	}
	conversations, err := s.PersonalAgentItemConversationSessions(ctx, assistantID, owner, itemID)
	return conversations[writer], err
}

// modelGuideCanonicalNames maps each model id that this owner's usage links
// (requested alias ↔ id the provider reported) to the id a guide alias names,
// as JSON rows for the stats query. A linked pair with no alias on either side
// maps nothing, and neither does an id that links to more than one guide (a
// plan-mode turn dispatched as haiku is served by sonnet, which another
// request also names): the stats then keep the turn's own id.
func (s *Store) modelGuideCanonicalNames(ctx context.Context, owner string) (string, error) {
	type canonicalName struct {
		Runtime    string `json:"runtime"`
		ProfileID  string `json:"profileId"`
		Name       string `json:"name"`
		GuideModel string `json:"guideModel"`
	}
	aliasRows, err := s.reader().QueryContext(ctx, `SELECT DISTINCT lower(model) FROM model_guide_aliases WHERE owner_user_id = ?`, owner)
	if err != nil {
		return "", err
	}
	defer aliasRows.Close()
	aliased := map[string]bool{}
	for aliasRows.Next() {
		var model string
		if err := aliasRows.Scan(&model); err != nil {
			return "", err
		}
		aliased[model] = true
	}
	if err := aliasRows.Err(); err != nil {
		return "", err
	}
	pairRows, err := s.reader().QueryContext(ctx, `SELECT DISTINCT runtime, profile_id, lower(requested_model), lower(model) FROM usage_turns
		WHERE user_id = ? AND requested_model <> '' AND model <> '' AND requested_model <> model`, owner)
	if err != nil {
		return "", err
	}
	defer pairRows.Close()
	seen := map[canonicalName]bool{}
	canonical := []canonicalName{}
	for pairRows.Next() {
		var runtime, profileID, requested, reported string
		if err := pairRows.Scan(&runtime, &profileID, &requested, &reported); err != nil {
			return "", err
		}
		guide := requested
		if !aliased[requested] {
			if !aliased[reported] {
				continue
			}
			guide = reported
		}
		for _, name := range []string{requested, reported} {
			row := canonicalName{Runtime: runtime, ProfileID: profileID, Name: name, GuideModel: guide}
			if !seen[row] {
				seen[row] = true
				canonical = append(canonical, row)
			}
		}
	}
	if err := pairRows.Err(); err != nil {
		return "", err
	}
	type nameKey struct{ runtime, profileID, name string }
	guides := map[nameKey]map[string]bool{}
	for _, row := range canonical {
		key := nameKey{row.Runtime, row.ProfileID, row.Name}
		if guides[key] == nil {
			guides[key] = map[string]bool{}
		}
		guides[key][row.GuideModel] = true
	}
	unambiguous := canonical[:0]
	for _, row := range canonical {
		if len(guides[nameKey{row.Runtime, row.ProfileID, row.Name}]) == 1 {
			unambiguous = append(unambiguous, row)
		}
	}
	raw, err := json.Marshal(unambiguous)
	if err != nil {
		return "", err
	}
	return string(raw), nil
}
