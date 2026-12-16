package sqlitestore

import (
	"context"
	"encoding/json"
	"fmt"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// SetDeviceServedWorkspaces marks each of the device's workspaces available
// when served lists it, WorkspaceFolderMissing when missing does (the worker
// still has it, its folder is gone) and WorkspaceNotServed otherwise.
// Nothing is deleted: sessions and history stay with the workspace.
func (s *Store) SetDeviceServedWorkspaces(ctx context.Context, deviceID string, served, missing []string) (bool, error) {
	reasons := make(map[string]string, len(served)+len(missing))
	for _, id := range missing {
		reasons[id] = store.WorkspaceFolderMissing
	}
	for _, id := range served {
		reasons[id] = ""
	}
	wanted := func(id string) string {
		if reason, listed := reasons[id]; listed {
			return reason
		}
		return store.WorkspaceNotServed
	}
	// Every hello reports the same: compare on the read pool first, so an
	// unchanged report never waits for the writer (CHAT-38).
	current, err := s.deviceWorkspaceReasons(ctx, s.reader(), deviceID)
	if err != nil {
		return false, err
	}
	unchanged := true
	for _, workspace := range current {
		unchanged = unchanged && wanted(workspace.id) == workspace.reason
	}
	if unchanged {
		return false, nil
	}
	since := formatTime(time.Now().UTC())
	changed := false
	err = s.withTx(ctx, func(tx *Store) error {
		workspaces, err := tx.deviceWorkspaceReasons(ctx, tx.conn(), deviceID)
		if err != nil {
			return err
		}
		for _, workspace := range workspaces {
			reason := wanted(workspace.id)
			if reason == workspace.reason {
				continue
			}
			query := `UPDATE workspaces SET payload_json = json_remove(payload_json, '$.unavailableOnDevice') WHERE id = ?`
			args := []any{workspace.id}
			if reason != "" {
				unavailable, err := json.Marshal(store.WorkspaceUnavailability{Reason: reason, Since: since})
				if err != nil {
					return err
				}
				query = `UPDATE workspaces SET payload_json = json_set(payload_json, '$.unavailableOnDevice', json(?)) WHERE id = ?`
				args = []any{string(unavailable), workspace.id}
			}
			if _, err := tx.conn().ExecContext(ctx, query, args...); err != nil {
				return fmt.Errorf("mark workspace availability: %w", err)
			}
			changed = true
		}
		return nil
	})
	return changed, err
}

type workspaceReason struct {
	id     string
	reason string
}

// deviceWorkspaceReasons lists the device's workspaces with why each is
// unavailable there ("" when it is available).
func (s *Store) deviceWorkspaceReasons(ctx context.Context, db dbExecutor, deviceID string) ([]workspaceReason, error) {
	rows, err := db.QueryContext(ctx, `SELECT id, COALESCE(json_extract(payload_json, '$.unavailableOnDevice.reason'), '')
		FROM workspaces WHERE json_extract(payload_json, '$.deviceId') = ?`, deviceID)
	if err != nil {
		return nil, fmt.Errorf("list device workspaces: %w", err)
	}
	defer rows.Close()
	var workspaces []workspaceReason
	for rows.Next() {
		var item workspaceReason
		if err := rows.Scan(&item.id, &item.reason); err != nil {
			return nil, err
		}
		workspaces = append(workspaces, item)
	}
	return workspaces, rows.Err()
}
