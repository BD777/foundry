package sqlitestore

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

func (s *Store) GetModelTaskVocabulary(ctx context.Context, owner string) (store.ModelTaskVocabulary, error) {
	var vocabulary store.ModelTaskVocabulary
	var encoded string
	err := s.reader().QueryRowContext(ctx, `SELECT revision, task_types_json FROM model_task_vocabulary WHERE owner_user_id = ?`, owner).Scan(&vocabulary.Revision, &encoded)
	if errors.Is(err, sql.ErrNoRows) {
		return vocabulary, nil
	}
	if err != nil {
		return vocabulary, err
	}
	return vocabulary, json.Unmarshal([]byte(encoded), &vocabulary.TaskTypes)
}

func (s *Store) requireModelTaskType(ctx context.Context, owner, id string) error {
	vocabulary, err := s.GetModelTaskVocabulary(ctx, owner)
	if err != nil {
		return err
	}
	for _, task := range vocabulary.TaskTypes {
		if task.ID == id && !task.Archived {
			return nil
		}
	}
	return fmt.Errorf("%w: task type %q is missing or archived", store.ErrModelGuideInvalid, id)
}

func (s *Store) EditModelTaskVocabulary(ctx context.Context, owner string, expectedRevision int, entries []store.ModelTaskType) (store.ModelTaskVocabulary, error) {
	var result store.ModelTaskVocabulary
	if len(entries) == 0 || len(entries) > store.MaxModelTaskTypes {
		return result, fmt.Errorf("%w: provide 1 to %d task types", store.ErrModelGuideInvalid, store.MaxModelTaskTypes)
	}
	err := s.withTx(ctx, func(tx *Store) error {
		current, err := tx.GetModelTaskVocabulary(ctx, owner)
		if err != nil {
			return err
		}
		result = current
		if current.Revision != expectedRevision {
			return store.ErrModelGuideConflict
		}
		next := slices.Clone(current.TaskTypes)
		seen := make(map[string]bool, len(entries))
		for _, entry := range entries {
			entry.Label = strings.TrimSpace(entry.Label)
			entry.Description = strings.TrimSpace(entry.Description)
			if err := store.ValidateModelTaskType(entry); err != nil {
				return err
			}
			if seen[entry.ID] {
				return fmt.Errorf("%w: duplicate task type %q", store.ErrModelGuideInvalid, entry.ID)
			}
			seen[entry.ID] = true
			index := slices.IndexFunc(next, func(task store.ModelTaskType) bool { return task.ID == entry.ID })
			if index < 0 {
				next = append(next, entry)
			} else {
				next[index] = entry
			}
		}
		if len(next) > store.MaxModelTaskTypes {
			return fmt.Errorf("%w: vocabulary holds at most %d stable task IDs, including archived IDs", store.ErrModelGuideInvalid, store.MaxModelTaskTypes)
		}
		if slices.Equal(current.TaskTypes, next) {
			return nil
		}
		encoded, err := json.Marshal(next)
		if err != nil {
			return err
		}
		revision := current.Revision + 1
		if _, err := tx.conn().ExecContext(ctx, `INSERT INTO model_task_vocabulary (owner_user_id, revision, task_types_json)
   VALUES (?, ?, ?) ON CONFLICT (owner_user_id) DO UPDATE SET revision = excluded.revision, task_types_json = excluded.task_types_json`,
			owner, revision, string(encoded)); err != nil {
			return err
		}
		result = store.ModelTaskVocabulary{Revision: revision, TaskTypes: next}
		return nil
	})
	return result, err
}
