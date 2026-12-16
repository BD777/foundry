package sqlitestore

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// SaveDeviceRuntimeState replaces the latest admission sample without
// recalculating it. Heartbeats call this independently of registrations.
func (s *Store) SaveDeviceRuntimeState(ctx context.Context, deviceID string, state store.DeviceRuntimeState) error {
	payload, err := encode(state)
	if err != nil {
		return err
	}
	result, err := s.conn().ExecContext(ctx, `UPDATE devices
		SET payload_json = json_set(payload_json, '$.runtimeState', json(?)),
			updated_at = ?
		WHERE id = ?`,
		payload, formatTime(time.Now().UTC()), deviceID)
	if err != nil {
		return fmt.Errorf("save device runtime state: %w", err)
	}
	if changed, _ := result.RowsAffected(); changed == 0 {
		return store.ErrNotFound
	}
	return nil
}

// DeviceRuntimeState reads the sample last saved for the device on the
// read pool.
func (s *Store) DeviceRuntimeState(ctx context.Context, deviceID string) (store.DeviceRuntimeState, bool, error) {
	var raw sql.NullString
	err := s.reader().QueryRowContext(ctx, `SELECT json_extract(payload_json, '$.runtimeState') FROM devices WHERE id = ?`, deviceID).Scan(&raw)
	if errors.Is(err, sql.ErrNoRows) || (err == nil && (!raw.Valid || raw.String == "")) {
		return store.DeviceRuntimeState{}, false, nil
	}
	if err != nil {
		return store.DeviceRuntimeState{}, false, fmt.Errorf("read device runtime state: %w", err)
	}
	var state store.DeviceRuntimeState
	if err := json.Unmarshal([]byte(raw.String), &state); err != nil {
		return store.DeviceRuntimeState{}, false, nil
	}
	return state, true, nil
}
