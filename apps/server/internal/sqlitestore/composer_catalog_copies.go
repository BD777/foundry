package sqlitestore

import (
	"context"
	"database/sql"
	"errors"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// composer_catalog_copies holds one built composer catalog per view, so a
// restarted Server answers from it while it builds a new one. The Server
// deletes every copy when any catalog input changes.
func (s *Store) setupComposerCatalogCopies(ctx context.Context) error {
	_, err := s.conn().ExecContext(ctx, `CREATE TABLE IF NOT EXISTS composer_catalog_copies (
		user_id TEXT NOT NULL,
		assistant_id TEXT NOT NULL,
		item INTEGER NOT NULL,
		item_home TEXT NOT NULL,
		scope TEXT NOT NULL,
		etag TEXT NOT NULL,
		body BLOB NOT NULL,
		PRIMARY KEY (user_id, assistant_id, item, item_home)
	)`)
	return err
}

func (s *Store) ComposerCatalogCopy(ctx context.Context, key store.ComposerCatalogKey) (store.ComposerCatalogCopy, error) {
	stored := store.ComposerCatalogCopy{Key: key}
	err := s.reader().QueryRowContext(ctx, `SELECT scope, etag, body FROM composer_catalog_copies
		WHERE user_id = ? AND assistant_id = ? AND item = ? AND item_home = ?`,
		key.UserID, key.AssistantID, key.Item, key.ItemHome).Scan(&stored.Scope, &stored.ETag, &stored.Body)
	if errors.Is(err, sql.ErrNoRows) {
		return stored, store.ErrNotFound
	}
	return stored, err
}

func (s *Store) PutComposerCatalogCopy(ctx context.Context, stored store.ComposerCatalogCopy) error {
	_, err := s.conn().ExecContext(ctx, `INSERT INTO composer_catalog_copies (user_id, assistant_id, item, item_home, scope, etag, body)
		VALUES (?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT (user_id, assistant_id, item, item_home) DO UPDATE SET scope = excluded.scope, etag = excluded.etag, body = excluded.body`,
		stored.Key.UserID, stored.Key.AssistantID, stored.Key.Item, stored.Key.ItemHome, stored.Scope, stored.ETag, stored.Body)
	return err
}

func (s *Store) DeleteComposerCatalogCopies(ctx context.Context) error {
	_, err := s.conn().ExecContext(ctx, `DELETE FROM composer_catalog_copies`)
	return err
}
