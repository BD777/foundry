package sqlitestore

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

func (s *Store) setupModelProviderSettings(ctx context.Context) error {
	_, err := s.conn().ExecContext(ctx, `CREATE TABLE IF NOT EXISTS model_provider_settings (
		owner_user_id TEXT NOT NULL, device_id TEXT NOT NULL, profile_id TEXT NOT NULL, payload_json TEXT NOT NULL,
		PRIMARY KEY (owner_user_id, device_id, profile_id)
	)`)
	return err
}

func (s *Store) GetModelProviderSettings(ctx context.Context, key store.ModelProviderSettingsKey) (store.ModelProviderSettings, error) {
	var settings store.ModelProviderSettings
	var raw []byte
	err := s.reader().QueryRowContext(ctx, `SELECT payload_json FROM model_provider_settings
		WHERE owner_user_id = ? AND device_id = ? AND profile_id = ?`, key.OwnerUserID, key.DeviceID, key.ProfileID).Scan(&raw)
	if errors.Is(err, sql.ErrNoRows) {
		return settings, nil
	}
	if err != nil {
		return settings, err
	}
	return settings, json.Unmarshal(raw, &settings)
}

func (s *Store) PutModelProviderSettings(ctx context.Context, key store.ModelProviderSettingsKey, settings store.ModelProviderSettings) error {
	raw, err := json.Marshal(settings)
	if err != nil {
		return err
	}
	_, err = s.conn().ExecContext(ctx, `INSERT INTO model_provider_settings (owner_user_id, device_id, profile_id, payload_json)
		VALUES (?, ?, ?, ?) ON CONFLICT (owner_user_id, device_id, profile_id)
		DO UPDATE SET payload_json = excluded.payload_json`, key.OwnerUserID, key.DeviceID, key.ProfileID, raw)
	return err
}

func (s *Store) setupModelPreferences(ctx context.Context) error {
	_, err := s.conn().ExecContext(ctx, `CREATE TABLE IF NOT EXISTS model_preferences (
		owner_user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
		preference TEXT NOT NULL
	)`)
	return err
}

func (s *Store) GetModelPreference(ctx context.Context, owner string) (string, error) {
	var preference string
	err := s.reader().QueryRowContext(ctx, `SELECT preference FROM model_preferences WHERE owner_user_id = ?`, owner).Scan(&preference)
	if errors.Is(err, sql.ErrNoRows) {
		return "", nil
	}
	return preference, err
}

func (s *Store) PutModelPreference(ctx context.Context, owner, preference string) error {
	_, err := s.conn().ExecContext(ctx, `INSERT INTO model_preferences (owner_user_id, preference) VALUES (?, ?)
	ON CONFLICT (owner_user_id) DO UPDATE SET preference = excluded.preference`, owner, preference)
	return err
}
