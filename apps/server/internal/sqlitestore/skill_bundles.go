package sqlitestore

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// bundleVersionsShown bounds the versions listed with a bundle.
const bundleVersionsShown = 10

func (s *Store) loadBundleVersions(ctx context.Context, repos []store.SkillRepository, index map[string]int, id string) error {
	query, args := `
		SELECT repository_id, seq, tag, commit_sha, applied_at, payload_json FROM skill_bundle_versions
		ORDER BY repository_id, seq DESC`, []any{}
	if id != "" {
		query, args = `
		SELECT repository_id, seq, tag, commit_sha, applied_at, payload_json FROM skill_bundle_versions
		WHERE repository_id = ? ORDER BY seq DESC`, []any{id}
	}
	rows, err := s.reader().QueryContext(ctx, query, args...)
	if err != nil {
		return fmt.Errorf("list bundle versions: %w", err)
	}
	defer rows.Close()
	for rows.Next() {
		var repoID, payload string
		var version store.SkillBundleVersion
		if err := rows.Scan(&repoID, &version.Seq, &version.Tag, &version.Commit, &version.AppliedAt, &payload); err != nil {
			return err
		}
		if i, ok := index[repoID]; ok && len(repos[i].Versions) < bundleVersionsShown {
			_ = json.Unmarshal([]byte(payload), &version)
			repos[i].Versions = append(repos[i].Versions, version)
		}
	}
	return rows.Err()
}

// GetBundleVersion loads one recorded version of a bundle.
func (s *Store) GetBundleVersion(ctx context.Context, repositoryID string, seq int) (store.SkillBundleVersion, error) {
	var version store.SkillBundleVersion
	var payload string
	err := s.conn().QueryRowContext(ctx, `
		SELECT seq, tag, commit_sha, applied_at, payload_json FROM skill_bundle_versions WHERE repository_id = ? AND seq = ?`,
		repositoryID, seq).Scan(&version.Seq, &version.Tag, &version.Commit, &version.AppliedAt, &payload)
	if err != nil {
		return version, store.ErrNotFound
	}
	_ = json.Unmarshal([]byte(payload), &version)
	return version, nil
}

// RecordBundleVersion appends an applied version and makes it the bundle's
// current one.
func (s *Store) RecordBundleVersion(ctx context.Context, repositoryID string, version store.SkillBundleVersion, paused bool) (store.SkillBundleVersion, error) {
	err := s.withTx(ctx, func(tx *Store) error {
		if err := tx.conn().QueryRowContext(ctx, `SELECT COALESCE(MAX(seq), 0) + 1 FROM skill_bundle_versions WHERE repository_id = ?`, repositoryID).Scan(&version.Seq); err != nil {
			return err
		}
		version.AppliedAt = formatTime(time.Now())
		payload, err := json.Marshal(version)
		if err != nil {
			return err
		}
		if _, err := tx.conn().ExecContext(ctx, `
			INSERT INTO skill_bundle_versions (repository_id, seq, tag, commit_sha, applied_at, payload_json) VALUES (?, ?, ?, ?, ?, ?)`,
			repositoryID, version.Seq, version.Tag, version.Commit, version.AppliedAt, string(payload)); err != nil {
			return err
		}
		_, err = tx.conn().ExecContext(ctx, `
			UPDATE skill_repositories SET version = ?, commit_sha = ?, paused = ?, checked_at = ?, error = '', check_waiting = 0 WHERE id = ?`,
			version.Tag, version.Commit, paused, version.AppliedAt, repositoryID)
		return err
	})
	return version, err
}

// ListBundleVersions lists every recorded version of a repository, newest
// first.
func (s *Store) ListBundleVersions(ctx context.Context, repositoryID string) ([]store.SkillBundleVersion, error) {
	rows, err := s.reader().QueryContext(ctx, `
		SELECT seq, tag, commit_sha, applied_at, payload_json FROM skill_bundle_versions WHERE repository_id = ? ORDER BY seq DESC`, repositoryID)
	if err != nil {
		return nil, fmt.Errorf("list bundle versions: %w", err)
	}
	defer rows.Close()
	versions := []store.SkillBundleVersion{}
	for rows.Next() {
		var version store.SkillBundleVersion
		var payload string
		if err := rows.Scan(&version.Seq, &version.Tag, &version.Commit, &version.AppliedAt, &payload); err != nil {
			return nil, err
		}
		_ = json.Unmarshal([]byte(payload), &version)
		versions = append(versions, version)
	}
	return versions, rows.Err()
}

// SetBundleVersionCheck records a version's check on a rollout's canary.
func (s *Store) SetBundleVersionCheck(ctx context.Context, repositoryID string, seq int, check store.SkillBundleCheck) error {
	return s.withTx(ctx, func(tx *Store) error {
		var payload string
		if err := tx.conn().QueryRowContext(ctx, `SELECT payload_json FROM skill_bundle_versions WHERE repository_id = ? AND seq = ?`, repositoryID, seq).Scan(&payload); err != nil {
			return store.ErrNotFound
		}
		var fields map[string]json.RawMessage
		if err := json.Unmarshal([]byte(payload), &fields); err != nil {
			return err
		}
		encoded, err := json.Marshal(check)
		if err != nil {
			return err
		}
		fields["check"] = encoded
		updated, err := json.Marshal(fields)
		if err != nil {
			return err
		}
		_, err = tx.conn().ExecContext(ctx, `UPDATE skill_bundle_versions SET payload_json = ? WHERE repository_id = ? AND seq = ?`, string(updated), repositoryID, seq)
		return err
	})
}

// SetBundleUpdatePolicy records how a bundle follows new versions.
func (s *Store) SetBundleUpdatePolicy(ctx context.Context, repositoryID, policy string) error {
	if policy == store.BundleUpdateAuto {
		policy = ""
	}
	result, err := s.conn().ExecContext(ctx, `UPDATE skill_repositories SET update_policy = ? WHERE id = ?`, policy, repositoryID)
	if err != nil {
		return err
	}
	if changed, _ := result.RowsAffected(); changed == 0 {
		return store.ErrNotFound
	}
	return nil
}

// SetBundleRollout records a bundle's latest rollout; nil clears it.
func (s *Store) SetBundleRollout(ctx context.Context, repositoryID string, rollout *store.SkillBundleRollout) error {
	encoded := ""
	if rollout != nil {
		data, err := json.Marshal(rollout)
		if err != nil {
			return err
		}
		encoded = string(data)
	}
	_, err := s.conn().ExecContext(ctx, `UPDATE skill_repositories SET rollout_json = ? WHERE id = ?`, encoded, repositoryID)
	return err
}

// SkillRevisionRefs are session references to given revisions of library
// skills, in the order asked; a revision that is gone is left out.
func (s *Store) SkillRevisionRefs(ctx context.Context, members []store.SkillBundleMember) ([]store.SessionSkillRef, error) {
	refs := []store.SessionSkillRef{}
	if len(members) == 0 {
		return refs, nil
	}
	scope, err := json.Marshal(members)
	if err != nil {
		return nil, err
	}
	rows, err := s.reader().QueryContext(ctx, `
		SELECT ps.id, r.revision, ps.name, r.checksum, r.byte_size, COALESCE(i.source_digest, '')
		FROM json_each(?) m
		JOIN promoted_skills ps ON ps.id = json_extract(m.value, '$.skillId')
		JOIN promoted_skill_revisions r ON r.skill_id = ps.id AND r.revision = json_extract(m.value, '$.revision')
		LEFT JOIN skill_revision_index i ON i.skill_id = r.skill_id AND i.revision = r.revision AND i.error = ''
		ORDER BY m.key`, string(scope))
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var ref store.SessionSkillRef
		if err := rows.Scan(&ref.SkillID, &ref.Revision, &ref.Name, &ref.Checksum, &ref.ByteSize, &ref.SourceDigest); err != nil {
			return nil, err
		}
		refs = append(refs, ref)
	}
	return refs, rows.Err()
}

// SetSkillRepositoryMode switches how a repository is followed ("pick" or
// "bundle") and names it.
func (s *Store) SetSkillRepositoryMode(ctx context.Context, repositoryID, mode, name string) error {
	result, err := s.conn().ExecContext(ctx, `UPDATE skill_repositories SET mode = ?, name = ? WHERE id = ?`, mode, name, repositoryID)
	if err != nil {
		return err
	}
	if changed, _ := result.RowsAffected(); changed == 0 {
		return store.ErrNotFound
	}
	return nil
}

// SetBundlePaused pauses or resumes a bundle's automatic updates.
func (s *Store) SetBundlePaused(ctx context.Context, repositoryID string, paused bool) error {
	_, err := s.conn().ExecContext(ctx, `UPDATE skill_repositories SET paused = ? WHERE id = ?`, paused, repositoryID)
	return err
}

// SetBundleTools records the programs a bundle needs.
func (s *Store) SetBundleTools(ctx context.Context, repositoryID string, tools []store.SkillBundleTool) error {
	if tools == nil {
		tools = []store.SkillBundleTool{}
	}
	encoded, err := json.Marshal(tools)
	if err != nil {
		return err
	}
	_, err = s.conn().ExecContext(ctx, `UPDATE skill_repositories SET tools_json = ? WHERE id = ?`, string(encoded), repositoryID)
	return err
}

// RetireRepositorySkill takes a skill out of its bundle: sessions stop
// getting it; the library keeps it and its revisions.
func (s *Store) RetireRepositorySkill(ctx context.Context, skillID string) error {
	_, err := s.conn().ExecContext(ctx, `UPDATE skill_repository_skills SET retired = 1 WHERE skill_id = ?`, skillID)
	return err
}

// Bundle selections: "workspace" selections by workspace id, "user"
// defaults by user id, and "workspace-off": default bundles a workspace
// turned off.
const (
	BundleScopeWorkspace    = "workspace"
	BundleScopeUser         = "user"
	BundleScopeWorkspaceOff = "workspace-off"
)

// ListBundleSelection lists the bundles a workspace or person selected.
func (s *Store) ListBundleSelection(ctx context.Context, scope, ownerID string) ([]string, error) {
	rows, err := s.reader().QueryContext(ctx, `
		SELECT b.repository_id FROM skill_bundle_selections b JOIN skill_repositories r ON r.id = b.repository_id
		WHERE b.scope = ? AND b.owner_id = ? AND r.mode = 'bundle' ORDER BY r.name, r.label`, scope, ownerID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	ids := []string{}
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		ids = append(ids, id)
	}
	return ids, rows.Err()
}

// SetBundleSelection replaces a workspace's or person's selected bundles;
// ids that are not bundles are skipped.
func (s *Store) SetBundleSelection(ctx context.Context, scope, ownerID string, repositoryIDs []string) error {
	ids := dedupeTrimmed(repositoryIDs)
	return s.withTx(ctx, func(tx *Store) error {
		if _, err := tx.conn().ExecContext(ctx, `DELETE FROM skill_bundle_selections WHERE scope = ? AND owner_id = ?`, scope, ownerID); err != nil {
			return err
		}
		for _, id := range ids {
			if _, err := tx.conn().ExecContext(ctx, `
				INSERT INTO skill_bundle_selections (scope, owner_id, repository_id)
				SELECT ?, ?, id FROM skill_repositories WHERE id = ? AND mode = 'bundle'`, scope, ownerID, id); err != nil {
				return err
			}
		}
		return nil
	})
}

// ResolveBundleSkills expands bundles into their current skills at their
// latest revisions; retired skills are left out.
func (s *Store) ResolveBundleSkills(ctx context.Context, repositoryIDs []string) ([]store.SessionSkillRef, error) {
	if len(repositoryIDs) == 0 {
		return []store.SessionSkillRef{}, nil
	}
	placeholders := strings.TrimSuffix(strings.Repeat("?,", len(repositoryIDs)), ",")
	args := make([]any, 0, len(repositoryIDs))
	for _, id := range repositoryIDs {
		args = append(args, id)
	}
	rows, err := s.reader().QueryContext(ctx, `
		SELECT ps.id, ps.latest_revision, ps.name, r.checksum, r.byte_size, COALESCE(i.source_digest, ''),
			repo.id, CASE WHEN repo.name <> '' THEN repo.name ELSE repo.label END, repo.description, repo.version
		FROM skill_repository_skills k
		JOIN skill_repositories repo ON repo.id = k.repository_id AND repo.mode = 'bundle'
		JOIN promoted_skills ps ON ps.id = k.skill_id
		JOIN promoted_skill_revisions r ON r.skill_id = ps.id AND r.revision = ps.latest_revision
		LEFT JOIN skill_revision_index i ON i.skill_id = r.skill_id AND i.revision = r.revision AND i.error = ''
		WHERE k.retired = 0 AND k.repository_id IN (`+placeholders+`)
		ORDER BY ps.name`, args...)
	if err != nil {
		return nil, fmt.Errorf("resolve bundle skills: %w", err)
	}
	defer rows.Close()
	refs := []store.SessionSkillRef{}
	for rows.Next() {
		var ref store.SessionSkillRef
		var bundle store.SessionSkillBundle
		if err := rows.Scan(&ref.SkillID, &ref.Revision, &ref.Name, &ref.Checksum, &ref.ByteSize, &ref.SourceDigest,
			&bundle.ID, &bundle.Name, &bundle.Description, &bundle.Version); err != nil {
			return nil, err
		}
		ref.Bundle = &bundle
		refs = append(refs, ref)
	}
	return refs, rows.Err()
}

// WorkspaceOwner is the person who owns a workspace's device.
func (s *Store) WorkspaceOwner(ctx context.Context, workspaceID string) (string, error) {
	var owner string
	err := s.reader().QueryRowContext(ctx, `
		SELECT di.owner_user_id FROM workspaces w
		JOIN device_identities di ON di.device_id = json_extract(w.payload_json, '$.deviceId') AND di.revoked_at IS NULL
		WHERE w.id = ?`, workspaceID).Scan(&owner)
	if err != nil {
		return "", nil
	}
	return owner, nil
}
