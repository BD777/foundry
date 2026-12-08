package sqlitestore

import (
	"context"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

func (s *Store) setupSessionModelInputs(ctx context.Context) error {
	_, err := s.conn().ExecContext(ctx, `CREATE TABLE IF NOT EXISTS session_model_inputs (
		session_id TEXT NOT NULL, input_id TEXT NOT NULL, owner_user_id TEXT NOT NULL,
		runtime TEXT NOT NULL, profile_id TEXT NOT NULL, model TEXT NOT NULL, effort TEXT NOT NULL,
		task_type TEXT NOT NULL, reason TEXT NOT NULL, accepted_at TEXT NOT NULL,
		outcome TEXT NOT NULL DEFAULT '',
		PRIMARY KEY (session_id, input_id)
	);
	CREATE INDEX IF NOT EXISTS idx_session_model_inputs_owner_task
	ON session_model_inputs(owner_user_id, task_type, accepted_at) WHERE task_type <> ''`)
	if err != nil {
		return err
	}
	if _, err := s.addColumnIfMissing(ctx, "session_model_inputs", "outcome", "TEXT NOT NULL DEFAULT ''"); err != nil {
		return err
	}
	_, err = s.conn().ExecContext(ctx, `CREATE TRIGGER IF NOT EXISTS session_model_input_outcome
		AFTER UPDATE OF status, payload_json ON agent_sessions
		WHEN NEW.status IN ('completed','failed','canceled')
		BEGIN
			UPDATE session_model_inputs SET outcome = NEW.status
			WHERE session_id = NEW.id AND input_id = json_extract(NEW.payload_json, '$.input.id');
		END`)
	return err
}

// recordSessionModelInput pins the accepted input to the session record in
// the same write transaction. An eventual retry can have its own binding.
func (s *Store) recordSessionModelInput(ctx context.Context, sessionID string, input store.SessionInput) error {
	_, err := s.conn().ExecContext(ctx, `INSERT INTO session_model_inputs (
		session_id, input_id, owner_user_id, runtime, profile_id, model, effort, task_type, reason, accepted_at, outcome
	)
	SELECT id, ?, COALESCE(json_extract(payload_json, '$.createdByUserId'), ''), provider,
		COALESCE(json_extract(payload_json, '$.profileId'), ''), COALESCE(json_extract(payload_json, '$.model'), ''),
		COALESCE(CASE provider
			WHEN 'claude' THEN json_extract(payload_json, '$.claudeEffort')
			WHEN 'codex' THEN json_extract(payload_json, '$.codexReasoningEffort')
			WHEN 'antigravity' THEN json_extract(payload_json, '$.antigravityEffort')
		END, ''), ?, ?, ?, CASE WHEN status IN ('completed','failed','canceled') THEN status ELSE '' END
	FROM agent_sessions WHERE id = ?
	ON CONFLICT(session_id, input_id) DO NOTHING`,
		input.ID, input.TaskType, input.ModelChoiceReason, input.At, sessionID)
	return err
}

// SessionModelSwitches reads accepted changes in reverse order. Replays
// remain one input, and ordinary turns on the same model do not add rows.
func (s *Store) SessionModelSwitches(ctx context.Context, sessionID string, offset, limit int) ([]store.SessionModelSwitch, error) {
	rows, err := s.reader().QueryContext(ctx, `WITH history AS (
		SELECT rowid, input_id, accepted_at, reason, runtime, profile_id, model, effort,
			LAG(runtime) OVER turns AS old_runtime, LAG(profile_id) OVER turns AS old_profile,
			LAG(model) OVER turns AS old_model, LAG(effort) OVER turns AS old_effort
		FROM session_model_inputs WHERE session_id = ?
		WINDOW turns AS (ORDER BY accepted_at, rowid)
	)
	SELECT input_id, accepted_at, reason, old_runtime, old_profile, old_model, old_effort, runtime, profile_id, model, effort
	FROM history WHERE old_runtime IS NOT NULL AND
		(old_runtime != runtime OR old_profile != profile_id OR old_model != model OR old_effort != effort)
	ORDER BY accepted_at DESC, rowid DESC LIMIT ? OFFSET ?`, sessionID, limit, offset)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	changes := []store.SessionModelSwitch{}
	for rows.Next() {
		var change store.SessionModelSwitch
		if err := rows.Scan(&change.InputID, &change.At, &change.Reason,
			&change.From.Runtime, &change.From.ProfileID, &change.From.Model, &change.From.Effort,
			&change.To.Runtime, &change.To.ProfileID, &change.To.Model, &change.To.Effort); err != nil {
			return nil, err
		}
		changes = append(changes, change)
	}
	return changes, rows.Err()
}
