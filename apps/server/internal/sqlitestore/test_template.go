package sqlitestore

import (
	"context"
	"database/sql"
	"fmt"
	"os"
	"path/filepath"
	"sync"
)

var (
	testTemplateMu    sync.Mutex
	testTemplateBytes = map[bool][]byte{}
)

// OpenTestTemplate clones a once-per-process pre-migrated SQLite database to
// path and opens it without re-running schema migrations or demo seeding. It
// disables fsync (PRAGMA synchronous = OFF) because test databases are
// disposable and live in per-test temp directories.
//
// Production code must use Open or OpenWithOptions; migration tests that verify
// schema creation or upgrades should also continue calling Open directly.
func OpenTestTemplate(path string, options Options) (*Store, error) {
	if path == ":memory:" {
		return OpenWithOptions(path, options)
	}
	template, err := loadTestTemplateBytes(options.SeedDemo)
	if err != nil {
		return nil, err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return nil, fmt.Errorf("create sqlite directory: %w", err)
	}
	if err := os.WriteFile(path, template, 0o600); err != nil {
		return nil, fmt.Errorf("write sqlite test template: %w", err)
	}
	db, err := sql.Open("sqlite", writerDSN(path))
	if err != nil {
		return nil, fmt.Errorf("open sqlite: %w", err)
	}
	db.SetMaxOpenConns(1)

	s := &Store{db: db, poolUses: newPoolUses()}
	for _, stmt := range []string{
		"PRAGMA journal_mode = WAL",
		"PRAGMA synchronous = OFF",
	} {
		if _, err := s.db.Exec(stmt); err != nil {
			_ = db.Close()
			return nil, fmt.Errorf("configure sqlite %q: %w", stmt, err)
		}
	}
	if options.SecretKeyPath != "" {
		if err := s.setupSecretStore(context.Background(), options.SecretKeyPath); err != nil {
			_ = db.Close()
			return nil, err
		}
	}
	read, err := openReader(path)
	if err != nil {
		_ = db.Close()
		return nil, err
	}
	s.read = read
	return s, nil
}

func loadTestTemplateBytes(seedDemo bool) ([]byte, error) {
	testTemplateMu.Lock()
	defer testTemplateMu.Unlock()

	if cached, ok := testTemplateBytes[seedDemo]; ok {
		return cached, nil
	}
	dir, err := os.MkdirTemp("", "foundry-sqlitestore-template-*")
	if err != nil {
		return nil, fmt.Errorf("create sqlite template dir: %w", err)
	}
	defer func() { _ = os.RemoveAll(dir) }()

	templatePath := filepath.Join(dir, "template.db")
	store, err := OpenWithOptions(templatePath, Options{SeedDemo: seedDemo})
	if err != nil {
		return nil, fmt.Errorf("build sqlite test template: %w", err)
	}
	// Tests run on the schema a server has once it took over.
	if err := store.RunDeferredMigrations(context.Background()); err != nil {
		_ = store.Close()
		return nil, fmt.Errorf("build sqlite test template: %w", err)
	}
	// Checkpoint and switch back to rollback journal so the entire initialized
	// database lives in one self-contained file with no -wal/-shm sidecars.
	if store.read != nil {
		if err := store.read.Close(); err != nil {
			_ = store.db.Close()
			return nil, fmt.Errorf("close template reader: %w", err)
		}
		store.read = nil
	}
	for _, stmt := range []string{
		"PRAGMA wal_checkpoint(TRUNCATE)",
		"PRAGMA journal_mode = DELETE",
	} {
		if _, err := store.db.Exec(stmt); err != nil {
			_ = store.db.Close()
			return nil, fmt.Errorf("finalize sqlite template %q: %w", stmt, err)
		}
	}
	if err := store.db.Close(); err != nil {
		return nil, fmt.Errorf("close sqlite template: %w", err)
	}
	data, err := os.ReadFile(templatePath)
	if err != nil {
		return nil, fmt.Errorf("read sqlite template: %w", err)
	}
	testTemplateBytes[seedDemo] = data
	return data, nil
}
