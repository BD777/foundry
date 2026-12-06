package sqlitestore

import (
	"context"
	"encoding/json"
	"fmt"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// ComposerSkillInputs reads the skill names and draft projections needed for
// the picker. The caller supplies only the authorized workspaces. Invocation
// still resolves full revision and package information at dispatch time.
func (s *Store) ComposerSkillInputs(ctx context.Context, ids []string) (map[string]store.ComposerSkillInputs, error) {
	result := make(map[string]store.ComposerSkillInputs, len(ids))
	if len(ids) == 0 {
		return result, nil
	}
	scope, err := json.Marshal(ids)
	if err != nil {
		return nil, err
	}
	rows, err := s.reader().QueryContext(ctx, `
		WITH scope AS (
			SELECT w.id, COALESCE(di.owner_user_id, '') AS owner
			FROM json_each(?) j JOIN workspaces w ON w.id = j.value
			LEFT JOIN device_identities di ON di.device_id = json_extract(w.payload_json, '$.deviceId')
				AND di.revoked_at IS NULL
		), bundles AS (
			SELECT w.id AS workspace_id, b.repository_id, 1 AS source
			FROM scope w JOIN skill_bundle_selections b ON b.scope = 'workspace' AND b.owner_id = w.id
			UNION ALL
			SELECT w.id, b.repository_id, 3
			FROM scope w JOIN skill_bundle_selections b ON b.scope = 'user' AND b.owner_id = w.owner
			WHERE NOT EXISTS (
				SELECT 1 FROM skill_bundle_selections off
				WHERE off.repository_id = b.repository_id AND off.owner_id = w.id
					AND off.scope IN ('workspace', 'workspace-off')
			)
		)
		SELECT w.id, 0 AS source, p.id, p.name
		FROM scope w JOIN workspace_skill_bindings b ON b.workspace_id = w.id
		JOIN promoted_skills p ON p.id = b.skill_id
		JOIN promoted_skill_revisions r ON r.skill_id = p.id
			AND r.revision = CASE WHEN b.pinned_revision > 0 THEN b.pinned_revision ELSE p.latest_revision END
		UNION ALL
		SELECT b.workspace_id, b.source, p.id, p.name
		FROM bundles b
		JOIN skill_repositories repo ON repo.id = b.repository_id AND repo.mode = 'bundle'
		JOIN skill_repository_skills k ON k.repository_id = repo.id AND k.retired = 0
		JOIN promoted_skills p ON p.id = k.skill_id
		JOIN promoted_skill_revisions r ON r.skill_id = p.id AND r.revision = p.latest_revision
		UNION ALL
		SELECT w.id, 2, p.id, p.name
		FROM scope w JOIN user_default_skills d ON d.user_id = w.owner
		JOIN promoted_skills p ON p.id = d.skill_id
		JOIN promoted_skill_revisions r ON r.skill_id = p.id AND r.revision = p.latest_revision
		UNION ALL
		SELECT w.id, 4, e.skill_id, ''
		FROM scope w JOIN workspace_skill_exclusions e ON e.workspace_id = w.id
		ORDER BY 1, 2, 4, 3`, string(scope))
	if err != nil {
		return nil, fmt.Errorf("read composer skill bindings: %w", err)
	}
	defer rows.Close()
	for rows.Next() {
		var id string
		var source int
		var ref store.SessionSkillRef
		if err := rows.Scan(&id, &source, &ref.SkillID, &ref.Name); err != nil {
			return nil, err
		}
		input := result[id]
		switch source {
		case 0:
			input.Selected = append(input.Selected, ref)
		case 1:
			input.Bundled = append(input.Bundled, ref)
		case 2:
			input.Default = append(input.Default, ref)
		case 3:
			input.DefaultBundled = append(input.DefaultBundled, ref)
		case 4:
			input.Excluded = append(input.Excluded, ref.SkillID)
		}
		result[id] = input
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	drafts, err := s.reader().QueryContext(ctx, `
		SELECT d.workspace_id, d.payload_json
		FROM json_each(?) j JOIN workspace_draft_skills d ON d.workspace_id = j.value
		LEFT JOIN workspace_draft_settings s ON s.workspace_id = d.workspace_id
		WHERE d.execution_root_id = d.workspace_id AND COALESCE(s.enabled, 1) = 1`, string(scope))
	if err != nil {
		return nil, fmt.Errorf("read composer draft skills: %w", err)
	}
	defer drafts.Close()
	for drafts.Next() {
		var id string
		var payload []byte
		if err := drafts.Scan(&id, &payload); err != nil {
			return nil, err
		}
		input := result[id]
		if err := json.Unmarshal(payload, &input.Drafts); err != nil {
			return nil, err
		}
		result[id] = input
	}
	return result, drafts.Err()
}
