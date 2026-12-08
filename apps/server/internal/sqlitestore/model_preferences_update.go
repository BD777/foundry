package sqlitestore

import "context"

// UpdateModelPreferenceIfCurrent compares and saves in one SQLite statement.
func (s *Store) UpdateModelPreferenceIfCurrent(ctx context.Context, owner, current, next string) (bool, error) {
	result, err := s.conn().ExecContext(ctx, `INSERT INTO model_preferences (owner_user_id, preference)
		SELECT ?, ? WHERE COALESCE((SELECT preference FROM model_preferences WHERE owner_user_id = ?), '') = ?
		ON CONFLICT (owner_user_id) DO UPDATE SET preference = excluded.preference`, owner, next, owner, current)
	if err != nil {
		return false, err
	}
	count, err := result.RowsAffected()
	return count == 1, err
}
