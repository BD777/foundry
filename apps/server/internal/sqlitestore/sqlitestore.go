package sqlitestore

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/secretstore"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
	_ "modernc.org/sqlite"
)

type Store struct {
	// db is the writer: one connection, so every write and every
	// transaction is serialized, and per-connection state (PRAGMA
	// foreign_keys toggles) stays on that connection.
	db *sql.DB
	// read is a bounded pool of query_only connections for reads that need
	// no write lock (see reader). Nil for an in-memory database, whose
	// contents a second connection could not see.
	read *sql.DB
	exec dbExecutor
	kek  secretstore.KEK
	// itemChanges is told of every item change (ObservePersonalAgentItemChanges).
	itemChanges func(store.PersonalAgentItemChange)
	// live is told of committed writes browsers keep current
	// (ObserveLiveChanges); committed holds a transaction's until it
	// commits (live_changes.go).
	live      store.LiveChangeObserver
	committed *liveChanges
	// extraDeferred are deferred migrations a test adds (Options).
	extraDeferred []deferredMigration
	// poolUses names who takes the pools' connections while they are
	// contended (LogPoolWaits); nil in a transaction's Store, which holds
	// its connection.
	poolUses *poolUses
	// deferredTiming replaces defaultDeferredTiming, for tests (Options).
	deferredTiming *deferredTiming
	// maintenance replaces the default maintenance hours (Options).
	maintenance *MaintenanceHours
}

// readerConnections bounds the read pool. The server runs on small
// machines (2 vCPUs); a few readers keep a long projection read from
// stalling a short one without competing with the writer for CPU.
const readerConnections = 4

// issueSequenceStart keeps generated issue numbers in the same range the
// demo seed and earlier count-based sequencing produced.
const issueSequenceStart = 106

type Options struct {
	SeedDemo bool
	// SecretKeyPath enables the envelope-encrypted secret store: the KEK
	// file is loaded (or created), paired with the database via a sealed
	// canary, and kept in memory for request-time sealing. Empty disables
	// the feature entirely.
	SecretKeyPath string
	// extraDeferred adds deferred migrations, for tests.
	extraDeferred []deferredMigration
	// deferredTiming replaces defaultDeferredTiming, for tests.
	deferredTiming *deferredTiming
	// MaintenanceHours, when set, replaces the default maintenance hours
	// (00:00–06:00 server time) in which large deferred steps run on the
	// calm small ones need.
	MaintenanceHours *MaintenanceHours
}

func Open(path string) (*Store, error) {
	return OpenWithOptions(path, Options{})
}

func OpenWithOptions(path string, options Options) (*Store, error) {
	if path != ":memory:" {
		// The database holds credential hashes; keep its directory private.
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			return nil, fmt.Errorf("create sqlite directory: %w", err)
		}
	}
	db, err := sql.Open("sqlite", writerDSN(path))
	if err != nil {
		return nil, fmt.Errorf("open sqlite: %w", err)
	}
	db.SetMaxOpenConns(1)

	s := &Store{db: db, extraDeferred: options.extraDeferred, deferredTiming: options.deferredTiming, poolUses: newPoolUses(), maintenance: options.MaintenanceHours}
	if err := s.configure(); err != nil {
		_ = db.Close()
		return nil, err
	}
	if err := s.migrate(context.Background()); err != nil {
		_ = db.Close()
		return nil, err
	}
	if options.SecretKeyPath != "" {
		if err := s.setupSecretStore(context.Background(), options.SecretKeyPath); err != nil {
			_ = db.Close()
			return nil, err
		}
	}
	if options.SeedDemo {
		if err := s.seedDemo(context.Background()); err != nil {
			_ = db.Close()
			return nil, err
		}
	}
	if path != ":memory:" {
		read, err := openReader(path)
		if err != nil {
			_ = db.Close()
			return nil, err
		}
		s.read = read
	}

	return s, nil
}

// OpenAdmin opens the database for an operator command (`foundry-server
// users`, `devices`) that may run beside a live server. It runs no
// migrations or maintenance: those rewrite whole tables and would hold the
// write lock for seconds, failing or stalling the server's requests. Its
// own statements are short transactions that wait for the server's lock.
// A database with no schema yet (bootstrap, before the first server start)
// is set up as Open would, since no server can be serving it.
func OpenAdmin(path string) (*Store, error) {
	if path == ":memory:" {
		return Open(path)
	}
	if _, err := os.Stat(path); err != nil {
		return Open(path)
	}
	db, err := sql.Open("sqlite", writerDSN(path))
	if err != nil {
		return nil, fmt.Errorf("open sqlite: %w", err)
	}
	db.SetMaxOpenConns(1)
	var tables int
	if err := db.QueryRow(`SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name IN ('users', 'device_pairing_tokens')`).Scan(&tables); err != nil {
		_ = db.Close()
		return nil, fmt.Errorf("open sqlite: %w", err)
	}
	if tables < 2 {
		_ = db.Close()
		return Open(path)
	}
	return &Store{db: db}, nil
}

// durabilityPragmas apply to every connection, writer and readers alike
// (CHAT-13, DEV-399). synchronous=NORMAL is SQLite's recommended setting
// in WAL mode: commits no longer wait for an fsync of the log, only
// checkpoints sync; the database cannot be corrupted, and an OS crash or
// power loss can lose at most the last commits. journal_size_limit
// truncates the log back to 64 MiB whenever a checkpoint resets it: the
// log only ever grows otherwise, and dev's had stayed at its 267 MB high
// mark while holding a few MB of frames.
const durabilityPragmas = "_pragma=synchronous(1)&_pragma=journal_size_limit(67108864)"

// busyTimeoutMillis is how long a statement waits for a lock another
// connection or process holds before it fails with SQLITE_BUSY.
const busyTimeoutMillis = 5000

// withQuery appends DSN query parameters to path.
func withQuery(path, query string) string {
	if strings.Contains(path, "?") {
		return path + "&" + query
	}
	return path + "?" + query
}

// writerSecureDelete is the writer's PRAGMA secure_delete: FAST zeroes the
// content a delete or an update frees inside a b-tree page whenever that
// costs no extra I/O (SQLite overwrites only pages it writes anyway), so a
// purged private chat (DEV-423) leaves no old copies in pages still in use.
// A purge runs with ON (withSecureDeleteTx), which also clears freed pages.
const writerSecureDelete = "FAST"

// writerDSN configures the writer on every connection database/sql opens,
// not once after Open: a reopened connection would otherwise run without a
// busy timeout or foreign keys. _txlock=immediate begins each transaction
// with the write lock (BEGIN IMMEDIATE), which waits out the busy timeout
// when another process holds it. A deferred transaction that read first
// and then wrote would instead fail at once: SQLite does not run the busy
// handler for a read-to-write upgrade (DEV-059).
func writerDSN(path string) string {
	return withQuery(path, fmt.Sprintf("_pragma=busy_timeout(%d)&_pragma=foreign_keys(1)&_pragma=secure_delete(%s)&%s&_txlock=immediate", busyTimeoutMillis, strings.ToLower(writerSecureDelete), durabilityPragmas))
}

// openReader opens the read pool. Its connections are query_only, so a
// write sent to one fails instead of bypassing the writer; WAL lets them
// read while the writer holds a transaction.
func openReader(path string) (*sql.DB, error) {
	read, err := sql.Open("sqlite", withQuery(path, fmt.Sprintf(
		"_pragma=busy_timeout(%d)&_pragma=foreign_keys(1)&%s&_pragma=query_only(1)", busyTimeoutMillis, durabilityPragmas)))
	if err != nil {
		return nil, fmt.Errorf("open sqlite reader: %w", err)
	}
	read.SetMaxOpenConns(readerConnections)
	read.SetMaxIdleConns(readerConnections)
	if err := read.Ping(); err != nil {
		_ = read.Close()
		return nil, fmt.Errorf("open sqlite reader: %w", err)
	}
	return read, nil
}

func OpenDemo(path string) (*Store, error) {
	return OpenWithOptions(path, Options{SeedDemo: true})
}

func (s *Store) Close() error {
	if s.read != nil {
		if err := s.read.Close(); err != nil {
			_ = s.db.Close()
			return err
		}
	}
	return s.db.Close()
}

func (s *Store) configure() error {
	statements := []string{
		"PRAGMA journal_mode = WAL",
	}
	for _, statement := range statements {
		if _, err := s.db.Exec(statement); err != nil {
			return fmt.Errorf("configure sqlite %q: %w", statement, err)
		}
	}
	return nil
}

func (s *Store) defaultWorkspaceID(ctx context.Context) string {
	var id string
	if err := s.conn().QueryRowContext(ctx, `SELECT id FROM workspaces ORDER BY updated_at DESC, name LIMIT 1`).Scan(&id); err != nil {
		return ""
	}
	return id
}

func (s *Store) workspaceIDForDevice(ctx context.Context, deviceID string) string {
	deviceID = strings.TrimSpace(deviceID)
	if deviceID == "" {
		return s.defaultWorkspaceID(ctx)
	}
	var id string
	if err := s.conn().QueryRowContext(ctx, `SELECT id FROM workspaces
		WHERE json_extract(payload_json, '$.deviceId') = ?
		ORDER BY updated_at DESC, name LIMIT 1`, deviceID).Scan(&id); err != nil {
		return ""
	}
	return id
}

func (s *Store) ListWorkspaces(ctx context.Context) ([]store.WorkspaceProjection, error) {
	return listJSON[store.WorkspaceProjection](ctx, s.reader(), `SELECT `+workspaceProjectionSQL+`
		FROM workspaces w LEFT JOIN workspace_display_names d ON d.workspace_id = w.id
		ORDER BY w.updated_at DESC, w.name`)
}

func (s *Store) GetWorkspace(ctx context.Context, id string) (store.WorkspaceProjection, error) {
	return getJSON[store.WorkspaceProjection](ctx, s.reader(), `SELECT `+workspaceProjectionSQL+`
		FROM workspaces w LEFT JOIN workspace_display_names d ON d.workspace_id = w.id WHERE w.id = ?`, id)
}

// Display names belong to the server, independently of daemon folder snapshots.
// Renaming never moves a folder or changes the workspace identity.
func (s *Store) RenameWorkspace(ctx context.Context, id string, name string) (store.WorkspaceProjection, error) {
	if _, err := s.GetWorkspace(ctx, id); err != nil {
		return store.WorkspaceProjection{}, err
	}
	_, err := s.conn().ExecContext(ctx, `INSERT INTO workspace_display_names (workspace_id, name)
		SELECT id, ? FROM workspaces WHERE id = ?
		ON CONFLICT(workspace_id) DO UPDATE SET name = excluded.name`, name, id)
	if err != nil {
		return store.WorkspaceProjection{}, err
	}
	return s.GetWorkspace(ctx, id)
}

func (s *Store) DeleteWorkspace(ctx context.Context, id string) (store.WorkspaceProjection, error) {
	id = strings.TrimSpace(id)
	if id == "" {
		return store.WorkspaceProjection{}, store.ErrNotFound
	}
	workspace, err := s.GetWorkspace(ctx, id)
	if err != nil {
		return store.WorkspaceProjection{}, err
	}
	err = s.withTx(ctx, func(tx *Store) error {
		var active int
		if err := tx.conn().QueryRowContext(ctx, `SELECT
		(SELECT count(*) FROM agent_sessions WHERE workspace_id = ? AND status NOT IN ('completed','failed','canceled','cancelled')) +
        (SELECT count(*) FROM pa_context_patches WHERE workspace_id=? AND status='applying') +
        (SELECT count(*) FROM pa_run_controls c JOIN agent_sessions a ON a.id=c.session_id WHERE a.workspace_id=? AND c.state IN ('monitoring','stop_requested') AND json_extract(c.payload_json,'$.dispatchAttempted')=1)`,
			id, id, id).Scan(&active); err != nil {
			return err
		}
		if active > 0 {
			return store.ErrWorkspaceBusy
		}

		var authority bool
		if err := tx.conn().QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM knowledge_vaults WHERE workspace_id=?)`, id).Scan(&authority); err != nil {
			return err
		}
		if authority {
			return fmt.Errorf("%w: move the selected knowledge authority before removing its workspace", store.ErrWorkspaceBusy)
		}
		if _, err := tx.detachItemsFromDeleted(ctx, id, `SELECT ?1`, `SELECT id FROM agent_sessions WHERE workspace_id = ?1`); err != nil {
			return err
		}
		if err := deleteWorkspaceRows(ctx, tx.conn(), id); err != nil {
			return err
		}
		if _, err := tx.conn().ExecContext(ctx, `DELETE FROM workspaces WHERE id = ?`, id); err != nil {
			return fmt.Errorf("delete workspace row: %w", err)
		}
		return recordWorkspaceDeletion(ctx, tx.conn(), workspace, time.Now().UTC())
	})
	if err != nil {
		return store.WorkspaceProjection{}, err
	}
	return workspace, nil
}

// RenameDevice gives a device a server-owned display name. The worker keeps
// reporting its hostname (in system), and later registrations keep this name.
func (s *Store) RenameDevice(ctx context.Context, id string, name string) (store.DeviceProjection, error) {
	err := s.withTx(ctx, func(tx *Store) error {
		if err := tx.assertDeviceNotRemoved(ctx, id); err != nil {
			return err
		}
		result, err := tx.conn().ExecContext(ctx, `UPDATE devices SET label = ?,
			payload_json = json_set(payload_json, '$.label', ?) WHERE id = ?`, name, name, id)
		if err != nil {
			return err
		}
		if changed, _ := result.RowsAffected(); changed == 0 {
			return store.ErrNotFound
		}
		if _, err := tx.conn().ExecContext(ctx, `INSERT INTO device_display_names (device_id, name)
			VALUES (?, ?) ON CONFLICT(device_id) DO UPDATE SET name = excluded.name`, id, name); err != nil {
			return err
		}
		_, err = tx.conn().ExecContext(ctx, `UPDATE workspaces
			SET payload_json = json_set(payload_json, '$.deviceLabel', ?)
			WHERE json_extract(payload_json, '$.deviceId') = ?`, name, id)
		return err
	})
	if err != nil {
		return store.DeviceProjection{}, err
	}
	return getJSON[store.DeviceProjection](ctx, s.conn(), `SELECT payload_json FROM devices WHERE id = ?`, id)
}

// MarkAllDevicesOffline records every device as offline. A server starting up
// holds no connections, so "connected" rows left by a crash or restart are
// stale; each worker marks itself online again when it reconnects.
func (s *Store) MarkAllDevicesOffline(ctx context.Context) error {
	_, err := s.conn().ExecContext(ctx, `UPDATE devices SET status = 'disconnected',
		last_seen_label = 'offline',
		payload_json = json_set(json_set(payload_json, '$.status', 'disconnected'), '$.lastSeenLabel', 'offline')
		WHERE status = 'connected'`)
	return err
}

// SetDeviceStatus updates a device's presence without replacing the rest of
// its last report.
func (s *Store) SetDeviceStatus(ctx context.Context, id string, status string, lastSeenLabel string) error {
	result, err := s.conn().ExecContext(ctx, `UPDATE devices SET
		status = ?, last_seen_label = ?, updated_at = ?,
		payload_json = json_set(json_set(payload_json, '$.status', ?), '$.lastSeenLabel', ?)
		WHERE id = ? AND id NOT IN (SELECT device_id FROM removed_devices)`,
		status, lastSeenLabel, formatTime(time.Now()),
		status, lastSeenLabel, id)
	if err != nil {
		return fmt.Errorf("set device status: %w", err)
	}
	if changed, _ := result.RowsAffected(); changed == 0 {
		return store.ErrNotFound
	}
	return nil
}

// deviceDisplayName is the name a person gave the device, if any.
func (s *Store) deviceDisplayName(ctx context.Context, id string) (string, error) {
	var name string
	err := s.reader().QueryRowContext(ctx, `SELECT name FROM device_display_names WHERE device_id = ?`, id).Scan(&name)
	if errors.Is(err, sql.ErrNoRows) {
		return "", nil
	}
	return name, err
}

func (s *Store) ListDevices(ctx context.Context) ([]store.DeviceProjection, error) {
	// A device removed a moment ago keeps its row until its data is purged
	// (PurgeRemovedDevices); it is no longer listed.
	//
	// skillsVersion moves when a scan of the device changes its rows (an
	// unchanged scan writes none; see ReplaceDeviceSkills) and with every
	// catalog change, which can change how its skills compare with the
	// server.
	//
	// lastSeenAt is the row's last write: a registration, or the offline mark
	// when the connection ended (a restart's bulk mark leaves it alone).
	return listJSON[store.DeviceProjection](ctx, s.reader(), `SELECT
		json_set(d.payload_json,
			'$.lastSeenAt', d.updated_at,
			'$.skillsVersion',
			(SELECT count(*) || '@' || ifnull(max(updated_at), '') FROM device_skills WHERE device_id = d.id)
				|| '/' || catalog.version)
		FROM devices d
		CROSS JOIN (SELECT count(*) || '@' || ifnull(sum(latest_revision), 0) || '@' || ifnull(max(updated_at), '') AS version FROM promoted_skills) catalog
		WHERE d.id NOT IN (SELECT device_id FROM removed_devices)
		ORDER BY d.label`)
}

func (s *Store) ListProviderHealth(ctx context.Context, deviceID string) ([]store.ProviderHealth, error) {
	if deviceID = strings.TrimSpace(deviceID); deviceID != "" {
		return listJSON[store.ProviderHealth](ctx, s.reader(),
			`SELECT payload_json FROM provider_health WHERE json_extract(payload_json, '$.deviceId') = ? ORDER BY provider`, deviceID)
	}
	return listJSON[store.ProviderHealth](ctx, s.reader(), `SELECT payload_json FROM provider_health ORDER BY provider`)
}

func (s *Store) ListAgentProfiles(ctx context.Context, deviceID string) ([]store.AgentProfileProjection, error) {
	if deviceID != "" {
		rows, err := listJSON[store.AgentProfileProjection](ctx, s.reader(), `SELECT payload_json FROM agent_profiles WHERE device_id = ? ORDER BY runtime, id`, deviceID)
		return s.overlayNativeAccountProfiles(ctx, rows, err)
	}
	rows, err := listJSON[store.AgentProfileProjection](ctx, s.reader(), `SELECT payload_json FROM agent_profiles ORDER BY device_id, runtime, id`)
	return s.overlayNativeAccountProfiles(ctx, rows, err)
}

func (s *Store) ListAgents(ctx context.Context, workspaceID string, deviceID string) ([]store.AgentProjection, error) {
	workspaceID = strings.TrimSpace(workspaceID)
	deviceID = strings.TrimSpace(deviceID)
	if workspaceID != "" && deviceID != "" {
		rows, err := listJSON[store.AgentProjection](ctx, s.reader(), `SELECT payload_json FROM agents WHERE workspace_id = ? AND device_id = ? ORDER BY updated_at DESC, provider`, workspaceID, deviceID)
		return s.overlayNativeAccountAgents(ctx, rows, err)
	}
	if workspaceID != "" {
		rows, err := listJSON[store.AgentProjection](ctx, s.reader(), `SELECT payload_json FROM agents WHERE workspace_id = ? ORDER BY updated_at DESC, provider`, workspaceID)
		return s.overlayNativeAccountAgents(ctx, rows, err)
	}
	if deviceID != "" {
		rows, err := listJSON[store.AgentProjection](ctx, s.reader(), `SELECT payload_json FROM agents WHERE device_id = ? ORDER BY updated_at DESC, provider`, deviceID)
		return s.overlayNativeAccountAgents(ctx, rows, err)
	}
	rows, err := listJSON[store.AgentProjection](ctx, s.reader(), `SELECT payload_json FROM agents ORDER BY updated_at DESC, provider`)
	return s.overlayNativeAccountAgents(ctx, rows, err)
}

func (s *Store) ListWorkspaceFiles(ctx context.Context, workspaceID string) ([]store.WorkspaceFileEntry, error) {
	if workspaceID == "" {
		return listJSON[store.WorkspaceFileEntry](ctx, s.reader(), `SELECT payload_json FROM workspace_files ORDER BY path`)
	}
	return listJSON[store.WorkspaceFileEntry](ctx, s.reader(), `SELECT payload_json FROM workspace_files WHERE workspace_id = ? ORDER BY path`, workspaceID)
}

func (s *Store) ListAssets(ctx context.Context, workspaceID string) ([]store.AssetProjection, error) {
	if workspaceID != "" {
		return listJSON[store.AssetProjection](ctx, s.reader(), `SELECT payload_json FROM assets WHERE workspace_id = ? ORDER BY name`, workspaceID)
	}
	return listJSON[store.AssetProjection](ctx, s.reader(), `SELECT payload_json FROM assets ORDER BY name`)
}

// ListChats lists the device-native chats no Foundry session owns, most
// recent conversation activity first. A workspace's list reads only its
// rows (and unassigned ones) through idx_chats_workspace_activity.
func (s *Store) ListChats(ctx context.Context, workspaceID string) ([]store.ChatThread, error) {
	return s.ListArchivedChats(ctx, workspaceID, "exclude")
}

// ListChatsByID is ListChats narrowed to the given chats: those of them the
// workspace's chat list shows, as it shows them. A chat it leaves out (an
// archived one) reads as removed from the list.
func (s *Store) ListChatsByID(ctx context.Context, workspaceID string, ids []string) ([]store.ChatThread, error) {
	if len(ids) == 0 {
		return []store.ChatThread{}, nil
	}
	where, args := archivedChatWhere(strings.TrimSpace(workspaceID), "exclude")
	for _, id := range ids {
		args = append(args, id)
	}
	placeholders := strings.TrimSuffix(strings.Repeat("?, ", len(ids)), ", ")
	return listJSON[store.ChatThread](ctx, s.reader(), `SELECT json_remove(payload_json, '$.handoffContext', '$.recentMessages', '$.transcript') FROM chats
		WHERE `+where+` AND id IN (`+placeholders+`)
		ORDER BY activity_at DESC, id ASC`, args...)
}

func (s *Store) GetChat(ctx context.Context, id string) (store.ChatThread, error) {
	value, err := getChatThread(ctx, s.reader(), `id = ? AND `+visibleChatSQL+` AND NOT `+nativeClaimedSQL, id)
	if err == nil {
		err = s.attachArchiveChat(ctx, &value)
	}
	return value, err
}

// nextIssueSequence hands out the next issue number: one past the highest
// ever handed out or still in use, so a deleted issue's number never comes
// back. Callers must hold the surrounding transaction.
func (s *Store) nextIssueSequence(ctx context.Context) (int, error) {
	var highest sql.NullInt64
	if err := s.conn().QueryRowContext(ctx, `SELECT MAX(number) FROM (
			SELECT last_number AS number FROM issue_sequence
			UNION ALL `+issueNumbersSQL(`SELECT id AS ref FROM issues UNION ALL SELECT short_id FROM issues`)+`
		)`).Scan(&highest); err != nil {
		return 0, fmt.Errorf("next issue sequence: %w", err)
	}
	next := issueSequenceStart
	if highest.Valid && int(highest.Int64) >= next {
		next = int(highest.Int64) + 1
	}
	if _, err := s.conn().ExecContext(ctx, `INSERT INTO issue_sequence (id, last_number) VALUES (1, ?)
		ON CONFLICT(id) DO UPDATE SET last_number = excluded.last_number`, next); err != nil {
		return 0, fmt.Errorf("record issue sequence: %w", err)
	}
	return next, nil
}

// raiseIssueSequence moves the issue counter past every issue number the
// database mentions, in issues or in rows an issue owns, so numbers handed
// out before the counter existed, or that only orphaned rows still name,
// are not handed out again.
func (s *Store) raiseIssueSequence(ctx context.Context) error {
	references := []string{`SELECT id AS ref FROM issues`, `SELECT short_id FROM issues`}
	for _, rows := range workspaceOwnedRows {
		if rows.owner == ownerIssue {
			references = append(references, `SELECT `+rows.key+` FROM `+rows.table)
		}
	}
	if _, err := s.conn().ExecContext(ctx, `INSERT INTO issue_sequence (id, last_number)
		SELECT 1, COALESCE(MAX(number), 0) FROM (`+issueNumbersSQL(strings.Join(references, " UNION ALL "))+`) WHERE true
		ON CONFLICT(id) DO UPDATE SET last_number = max(last_number, excluded.last_number)`); err != nil {
		return fmt.Errorf("raise issue sequence: %w", err)
	}
	return nil
}

// issueNumbersSQL selects, as column number, the issue numbers of the issue
// ids and short ids that refs (a query with column ref) lists.
func issueNumbersSQL(refs string) string {
	return `SELECT CAST(substr(ref, 5) AS INTEGER) AS number FROM (` + refs + `)
		WHERE substr(ref, 1, 4) IN ('iss_', 'ISS-') AND substr(ref, 5) GLOB '[0-9]*'`
}

func (s *Store) saveIssue(ctx context.Context, issue store.Issue, createdAt time.Time, updatedAt time.Time) error {
	payload, err := encode(issue)
	if err != nil {
		return err
	}
	if createdAt.IsZero() {
		createdAt = updatedAt
	}
	_, err = s.conn().ExecContext(ctx, `INSERT INTO issues
		(id, workspace_id, short_id, title, status, priority, runtime, payload_json, created_at, updated_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(id) DO UPDATE SET
			workspace_id = excluded.workspace_id,
			title = excluded.title,
			status = excluded.status,
			priority = excluded.priority,
			runtime = excluded.runtime,
			payload_json = excluded.payload_json,
			updated_at = excluded.updated_at`,
		issue.ID,
		issue.WorkspaceID,
		issue.ShortID,
		issue.Title,
		issue.Status,
		issue.Priority,
		issue.Runtime,
		payload,
		formatTime(createdAt),
		formatTime(updatedAt),
	)
	if err != nil {
		return fmt.Errorf("save issue: %w", err)
	}
	return nil
}

func (s *Store) saveWorkspace(ctx context.Context, value store.WorkspaceProjection, updatedAt time.Time) error {
	payload, err := encode(value)
	if err != nil {
		return err
	}
	_, err = s.conn().ExecContext(ctx, `INSERT INTO workspaces
		(id, name, local_path, baseline, context_summary, accepted_count, resolved_count, payload_json, updated_at, device_id)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(id) DO UPDATE SET
			device_id = excluded.device_id,
			name = excluded.name,
			local_path = excluded.local_path,
			baseline = excluded.baseline,
			context_summary = excluded.context_summary,
			accepted_count = excluded.accepted_count,
			resolved_count = excluded.resolved_count,
			payload_json = excluded.payload_json,
			updated_at = excluded.updated_at`,
		value.ID,
		value.Name,
		value.LocalPath,
		value.Baseline,
		value.ContextSummary,
		value.AcceptedCount,
		value.ResolvedCount,
		payload,
		formatTime(updatedAt),
		value.DeviceID,
	)
	if err != nil {
		return fmt.Errorf("save workspace: %w", err)
	}
	return nil
}

func (s *Store) saveDevice(ctx context.Context, value store.DeviceProjection, updatedAt time.Time) error {
	payload, err := encode(value)
	if err != nil {
		return err
	}
	// A registration carries no runtime state: the heartbeat's sample
	// (SaveDeviceRuntimeState) stays. Dropping it made every registration
	// a device change announced to every browser, and the next heartbeat
	// write it again (CHAT-38).
	_, err = s.conn().ExecContext(ctx, `INSERT INTO devices
		(id, label, status, last_seen_label, payload_json, updated_at)
		VALUES (?, ?, ?, ?, ?, ?)
		ON CONFLICT(id) DO UPDATE SET
			label = excluded.label,
			status = excluded.status,
			last_seen_label = excluded.last_seen_label,
			payload_json = CASE
				WHEN json_type(excluded.payload_json, '$.runtimeState') IS NULL
					AND json_type(devices.payload_json, '$.runtimeState') = 'object'
				THEN json_set(excluded.payload_json, '$.runtimeState', json(json_extract(devices.payload_json, '$.runtimeState')))
				ELSE excluded.payload_json END,
			updated_at = excluded.updated_at`,
		value.ID,
		value.Label,
		value.Status,
		value.LastSeenLabel,
		payload,
		formatTime(updatedAt),
	)
	if err != nil {
		return fmt.Errorf("save device: %w", err)
	}
	return nil
}

func (s *Store) saveChat(ctx context.Context, value store.ChatThread, updatedAt time.Time) error {
	w, err := splitChat(value)
	if err != nil {
		return err
	}
	return s.withTx(ctx, func(tx *Store) error {
		return tx.writeChat(ctx, w, updatedAt, false)
	})
}

// writeChat stores a chat split (chat_transcripts.go), with the columns its
// list filters and orders by, in the caller's transaction. checked marks it
// as one the startup repairs need not read (see uncheckedChatSQL).
func (s *Store) writeChat(ctx context.Context, w chatWrite, updatedAt time.Time, checked bool) error {
	value := w.value
	stamp := formatTime(updatedAt)
	checkedAt := ""
	if checked {
		checkedAt = stamp
	}
	_, err := s.conn().ExecContext(ctx, `INSERT INTO chats
		(id, title, payload_json, updated_at, workspace_id, provider, native_session_id, activity_at, checked_at, status, transcript_messages, split_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(id) DO UPDATE SET
			title = excluded.title,
			payload_json = excluded.payload_json,
			updated_at = excluded.updated_at,
			workspace_id = excluded.workspace_id,
			provider = excluded.provider,
			native_session_id = excluded.native_session_id,
			activity_at = excluded.activity_at,
			checked_at = excluded.checked_at,
			status = excluded.status,
			transcript_messages = excluded.transcript_messages,
			split_at = excluded.split_at`,
		value.ID,
		value.Title,
		w.payload,
		stamp,
		value.WorkspaceID,
		value.Provider,
		value.NativeSessionID,
		chatActivity(value),
		checkedAt,
		string(value.Status),
		w.messages,
		stamp,
	)
	if err != nil {
		return fmt.Errorf("save chat: %w", err)
	}
	return s.writeTranscript(ctx, value.ID, w)
}

// chatComparison is compareChat's answer for one chat: whether the stored
// row held what a sync would write, and the row's updated_at then.
type chatComparison struct {
	unchanged bool
	updatedAt string
}

// compareChat does saveComparedChat's content comparison on the reader,
// before the write transaction: a device reports every chat on each
// (re)connect, and encoding and comparing multi-megabyte transcripts inside
// the transaction held the writer for seconds. A summary of a split chat
// whose history is unchanged reads no transcript at all. Reading the row
// fails only the shortcut; the write path compares again.
func (s *Store) compareChat(ctx context.Context, value store.ChatThread) chatComparison {
	stored, found, err := readStoredChat(ctx, s.reader(), value.ID)
	if err != nil || !found {
		return chatComparison{}
	}
	_, unchanged, err := nextChatWrite(ctx, s.reader(), value, stored, true)
	if err != nil {
		return chatComparison{}
	}
	return chatComparison{unchanged: unchanged, updatedAt: stored.updatedAt}
}

// saveComparedChat stores a device's native chat unless a Foundry session
// owns it, writing nothing when its content is unchanged. Labels are
// computed where a chat is shown, so a label never rewrites the row. It
// reports whether the chat list changed: the chat was written or removed.
//
// known is compareChat's answer (zero: not compared). A chat compared
// unchanged is not compared again while its row's updated_at shows nothing
// wrote it since (every write stamps the writer's own time); the deletion,
// ownership and empty-chat checks still run here, in order.
//
// refused reports a chat this server never keeps: it was deleted, or a
// Foundry session owns it. Neither is undone while the workspace exists.
//
// archives are the workspaces whose archive the chat's native archive state
// changed (archived or restored in its app).
func (s *Store) saveComparedChat(ctx context.Context, value store.ChatThread, updatedAt time.Time, known chatComparison) (changed bool, refused bool, archives []string, err error) {
	deleted, err := s.chatDeleted(ctx, value.WorkspaceID, value.ID, value.Provider, value.NativeSessionID)
	if err != nil {
		return false, false, archives, err
	}
	if deleted {
		// A deleted, previously unloaded projection may reveal its native ID on
		// the next sync. Retain that identity too so later aliases stay deleted.
		if value.Provider != "" && value.NativeSessionID != "" {
			_, err = s.conn().ExecContext(ctx, `INSERT OR IGNORE INTO chat_deletions(workspace_id, deletion_key) VALUES (?, ?)`, value.WorkspaceID, "native:"+value.Provider+":"+value.NativeSessionID)
		}
		return false, true, archives, err
	}
	if value.NativeSessionID != "" {
		archives = archiveChanged(archives, s.observeOwnedNativeArchive(ctx, value))
		claimed, err := s.claimNativeChat(ctx, value)
		if err != nil {
			return false, false, archives, err
		}
		if claimed {
			removed, err := s.deleteNativeChat(ctx, value.Provider, value.NativeSessionID)
			return removed, true, archives, err
		}
	}
	archives = archiveChanged(archives, s.observeNativeChatArchive(ctx, value))
	if nativeChatWithoutTurns(value) {
		removed, err := s.deleteNativeChat(ctx, value.Provider, value.NativeSessionID)
		return removed, false, archives, err
	}

	if known.unchanged {
		var stamp string
		err := s.conn().QueryRowContext(ctx, `SELECT updated_at FROM chats WHERE id = ?`, value.ID).Scan(&stamp)
		if err == nil && stamp == known.updatedAt {
			return false, false, archives, nil
		}
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return false, false, archives, fmt.Errorf("read chat: %w", err)
		}
	}
	stored, found, err := readStoredChat(ctx, s.conn(), value.ID)
	if err != nil {
		return false, false, archives, fmt.Errorf("read chat: %w", err)
	}
	w, unchanged, err := nextChatWrite(ctx, s.conn(), value, stored, found)
	if err != nil {
		return false, false, archives, err
	}
	if unchanged {
		return false, false, archives, nil
	}
	// A kept transcript is not read: whether it has turns is left to the
	// startup check (chatCheckedOnWrite sees only the recap then).
	return true, false, archives, s.writeChat(ctx, w, updatedAt, chatCheckedOnWrite(w.value))
}

// deleteNativeChat removes a native session's chat and reports whether
// there was one.
func (s *Store) deleteNativeChat(ctx context.Context, provider string, nativeSessionID string) (bool, error) {
	result, err := s.conn().ExecContext(ctx, `DELETE FROM chats WHERE provider = ? AND native_session_id = ?`,
		strings.TrimSpace(provider), strings.TrimSpace(nativeSessionID))
	if err != nil {
		return false, fmt.Errorf("delete native chat: %w", err)
	}
	removed, err := result.RowsAffected()
	return removed > 0, err
}

func (s *Store) saveProviderHealth(ctx context.Context, value store.ProviderHealth, updatedAt time.Time) error {
	payload, err := encode(value)
	if err != nil {
		return err
	}
	dbID := value.Provider
	if value.DeviceID != "" {
		dbID = value.DeviceID + ":" + value.Provider
	}
	_, err = s.conn().ExecContext(ctx, `INSERT INTO provider_health
		(provider, status, auth_mode, secret_stored, payload_json, updated_at)
		VALUES (?, ?, ?, ?, ?, ?)
		ON CONFLICT(provider) DO UPDATE SET
			status = excluded.status,
			auth_mode = excluded.auth_mode,
			secret_stored = excluded.secret_stored,
			payload_json = excluded.payload_json,
			updated_at = excluded.updated_at`,
		dbID,
		value.Status,
		value.AuthMode,
		value.SecretStored,
		payload,
		formatTime(updatedAt),
	)
	if err != nil {
		return fmt.Errorf("save provider health: %w", err)
	}
	return nil
}

// replaceDeviceProviderHealth makes a daemon report authoritative for its
// device's providers. Rows are keyed `<deviceId>:<provider>`, so a provider the
// machine no longer has is deleted by prefix rather than left to age.
func (s *Store) replaceDeviceProviderHealth(ctx context.Context, deviceID string, health []store.ProviderHealth, updatedAt time.Time) error {
	keep := []any{deviceID + ":%"}
	placeholders := make([]string, 0, len(health))
	for _, provider := range health {
		if provider.DeviceID == "" {
			provider.DeviceID = deviceID
		}
		if err := s.saveProviderHealth(ctx, provider, updatedAt); err != nil {
			return err
		}
		keep = append(keep, provider.DeviceID+":"+provider.Provider)
		placeholders = append(placeholders, "?")
	}
	query := `DELETE FROM provider_health WHERE provider LIKE ?`
	if len(placeholders) > 0 {
		query += ` AND provider NOT IN (` + strings.Join(placeholders, ",") + `)`
	}
	if _, err := s.conn().ExecContext(ctx, query, keep...); err != nil {
		return fmt.Errorf("replace device provider health: %w", err)
	}
	return nil
}

func (s *Store) saveAgentProfile(ctx context.Context, value store.AgentProfileProjection, updatedAt time.Time) error {
	payload, err := encode(value)
	if err != nil {
		return err
	}
	_, err = s.conn().ExecContext(ctx, `INSERT INTO agent_profiles
		(id, device_id, runtime, status, payload_json, updated_at)
		VALUES (?, ?, ?, ?, ?, ?)
		ON CONFLICT(device_id, id) DO UPDATE SET
			runtime = excluded.runtime,
			status = excluded.status,
			payload_json = excluded.payload_json,
			updated_at = excluded.updated_at`,
		value.ID,
		value.DeviceID,
		value.Runtime,
		value.Status,
		payload,
		formatTime(updatedAt),
	)
	if err != nil {
		return fmt.Errorf("save agent profile: %w", err)
	}
	return nil
}

// replaceDeviceAgentProfiles makes a daemon report authoritative for its
// device. A registration carries the machine's complete profile set, so a
// profile the user removed from local configuration — or an endpoint variable
// they unset — has to disappear here too instead of lingering as a phantom row
// nobody can delete.
func (s *Store) replaceDeviceAgentProfiles(ctx context.Context, deviceID string, profiles []store.AgentProfileProjection, updatedAt time.Time) error {
	keep := make([]any, 0, len(profiles)+1)
	keep = append(keep, deviceID)
	placeholders := make([]string, 0, len(profiles))
	for _, profile := range profiles {
		if profile.DeviceID == "" {
			profile.DeviceID = deviceID
		}
		if err := s.saveAgentProfile(ctx, profile, updatedAt); err != nil {
			return err
		}
		keep = append(keep, profile.ID)
		placeholders = append(placeholders, "?")
	}
	query := `DELETE FROM agent_profiles WHERE device_id = ?`
	if len(placeholders) > 0 {
		query += ` AND id NOT IN (` + strings.Join(placeholders, ",") + `)`
	}
	if _, err := s.conn().ExecContext(ctx, query, keep...); err != nil {
		return fmt.Errorf("replace device agent profiles: %w", err)
	}
	return nil
}

// getAgent finds an agent by id, or the newest of a runtime in a workspace.
// An id is looked up within the named workspace: a request authorized for
// one workspace never reaches another's agent, and so its device.
func (s *Store) getAgent(ctx context.Context, id string, workspaceID string, provider string) (store.AgentProjection, error) {
	if id != "" && workspaceID != "" {
		return getJSON[store.AgentProjection](ctx, s.conn(), `SELECT payload_json FROM agents WHERE id = ? AND workspace_id = ?`, id, workspaceID)
	}
	if id != "" {
		return getJSON[store.AgentProjection](ctx, s.conn(), `SELECT payload_json FROM agents WHERE id = ?`, id)
	}
	if workspaceID != "" && provider != "" {
		rowID, found, err := timeEdgeRowID(ctx, s.conn(), "agents", "updated_at", "workspace_id = ? AND provider = ?", []any{workspaceID, provider}, true)
		if err != nil {
			return store.AgentProjection{}, err
		}
		if !found {
			return store.AgentProjection{}, store.ErrNotFound
		}
		return getJSON[store.AgentProjection](ctx, s.conn(), `SELECT payload_json FROM agents WHERE rowid = ?`, rowID)
	}
	return store.AgentProjection{}, store.ErrNotFound
}

func (s *Store) saveAgent(ctx context.Context, value store.AgentProjection, updatedAt time.Time) error {
	payload, err := encode(value)
	if err != nil {
		return err
	}
	_, err = s.conn().ExecContext(ctx, `INSERT INTO agents
		(id, workspace_id, device_id, provider, status, payload_json, updated_at)
		VALUES (?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(id) DO UPDATE SET
			workspace_id = excluded.workspace_id,
			device_id = excluded.device_id,
			provider = excluded.provider,
			status = excluded.status,
			payload_json = excluded.payload_json,
			updated_at = excluded.updated_at`,
		value.ID,
		value.WorkspaceID,
		value.DeviceID,
		value.Provider,
		value.Status,
		payload,
		formatTime(updatedAt),
	)
	if err != nil {
		return fmt.Errorf("save agent: %w", err)
	}
	return nil
}

func (s *Store) replaceWorkspaceAgents(ctx context.Context, workspaceID string, deviceID string, agents []store.AgentProjection, updatedAt time.Time) error {
	if workspaceID == "" || deviceID == "" {
		return nil
	}
	if _, err := s.conn().ExecContext(ctx, `DELETE FROM agents WHERE workspace_id = ? AND device_id = ?`, workspaceID, deviceID); err != nil {
		return fmt.Errorf("clear workspace agents: %w", err)
	}
	for _, agent := range agents {
		if agent.WorkspaceID == "" {
			agent.WorkspaceID = workspaceID
		}
		if agent.DeviceID == "" {
			agent.DeviceID = deviceID
		}
		if err := s.saveAgent(ctx, agent, updatedAt); err != nil {
			return err
		}
	}
	return nil
}

func (s *Store) replaceWorkspaceFiles(ctx context.Context, workspaceID string, files []store.WorkspaceFileEntry, updatedAt time.Time) error {
	if workspaceID == "" {
		return nil
	}
	if _, err := s.conn().ExecContext(ctx, `DELETE FROM workspace_files WHERE workspace_id = ?`, workspaceID); err != nil {
		return fmt.Errorf("clear workspace files: %w", err)
	}
	for _, file := range files {
		if file.WorkspaceID == "" {
			file.WorkspaceID = workspaceID
		}
		if err := s.saveWorkspaceFile(ctx, file, updatedAt); err != nil {
			return err
		}
	}
	return nil
}

func (s *Store) replaceWorkspaceAssets(ctx context.Context, workspaceID string, assets []store.AssetProjection, updatedAt time.Time) error {
	if workspaceID == "" {
		return nil
	}
	if _, err := s.conn().ExecContext(ctx, `DELETE FROM assets WHERE workspace_id = ?`, workspaceID); err != nil {
		return fmt.Errorf("clear workspace assets: %w", err)
	}
	for _, asset := range assets {
		if asset.WorkspaceID == "" {
			asset.WorkspaceID = workspaceID
		}
		if err := s.saveAsset(ctx, asset, updatedAt); err != nil {
			return err
		}
	}
	return nil
}

func (s *Store) saveWorkspaceFile(ctx context.Context, value store.WorkspaceFileEntry, updatedAt time.Time) error {
	payload, err := encode(value)
	if err != nil {
		return err
	}
	_, err = s.conn().ExecContext(ctx, `INSERT INTO workspace_files
		(id, workspace_id, path, kind, payload_json, updated_at)
		VALUES (?, ?, ?, ?, ?, ?)
		ON CONFLICT(id) DO UPDATE SET
			workspace_id = excluded.workspace_id,
			path = excluded.path,
			kind = excluded.kind,
			payload_json = excluded.payload_json,
			updated_at = excluded.updated_at`,
		value.ID,
		value.WorkspaceID,
		value.Path,
		value.Kind,
		payload,
		formatTime(updatedAt),
	)
	if err != nil {
		return fmt.Errorf("save workspace file: %w", err)
	}
	return nil
}

func (s *Store) saveAsset(ctx context.Context, value store.AssetProjection, updatedAt time.Time) error {
	payload, err := encode(value)
	if err != nil {
		return err
	}
	dbID := value.ID
	if value.WorkspaceID != "" {
		dbID = value.WorkspaceID + ":" + value.ID
	}
	_, err = s.conn().ExecContext(ctx, `INSERT INTO assets
		(id, workspace_id, name, kind, status, payload_json, updated_at)
		VALUES (?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(id) DO UPDATE SET
			workspace_id = excluded.workspace_id,
			name = excluded.name,
			kind = excluded.kind,
			status = excluded.status,
			payload_json = excluded.payload_json,
			updated_at = excluded.updated_at`,
		dbID,
		value.WorkspaceID,
		value.Name,
		value.Kind,
		value.Status,
		payload,
		formatTime(updatedAt),
	)
	if err != nil {
		return fmt.Errorf("save asset: %w", err)
	}
	return nil
}

func (s *Store) attachAgentSessionEvents(ctx context.Context, session *store.AgentSession) error {
	events, err := listSessionEventsChronologically(ctx, s.reader(), `SELECT `+sessionEventColumns+` FROM agent_session_events WHERE session_id = ?`, session.ID)
	if err != nil {
		return err
	}
	session.Events = events
	return nil
}

func (s *Store) saveAgentSession(ctx context.Context, value store.AgentSession, createdAt time.Time, updatedAt time.Time) error {
	value.Events = nil
	if value.Status != "running" {
		value.BackgroundWaitSince = ""
	}
	if createdAt.IsZero() {
		createdAt = updatedAt
	}
	value.ActivityAt = sessionActivity(value, createdAt)
	payload, err := encode(value)
	if err != nil {
		return err
	}
	_, err = s.conn().ExecContext(ctx, `INSERT INTO agent_sessions
		(id, workspace_id, agent_id, device_id, provider, status, parent_session_id, payload_json, created_at, updated_at, activity_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(id) DO UPDATE SET
			workspace_id = excluded.workspace_id,
			agent_id = excluded.agent_id,
			device_id = excluded.device_id,
			provider = excluded.provider,
			status = excluded.status,
			parent_session_id = excluded.parent_session_id,
			payload_json = excluded.payload_json,
			updated_at = excluded.updated_at,
			activity_at = excluded.activity_at`,
		value.ID,
		value.WorkspaceID,
		value.AgentID,
		value.DeviceID,
		value.Provider,
		value.Status,
		strings.TrimSpace(value.ParentSessionID),
		payload,
		formatTime(createdAt),
		formatTime(updatedAt),
		value.ActivityAt,
	)
	if err != nil {
		return fmt.Errorf("save agent session: %w", err)
	}
	return nil
}

func (s *Store) saveAgentSessionEvent(ctx context.Context, value store.AgentSessionEvent, createdAt time.Time) error {
	payload, err := encodeSessionEvent(value, formatTime(createdAt))
	if err != nil {
		return err
	}
	_, err = s.conn().ExecContext(ctx, `INSERT INTO agent_session_events
		(id, session_id, level, payload_json, created_at, state_key)
		VALUES (?, ?, ?, ?, ?, ?)
		ON CONFLICT(id) DO UPDATE SET
			level = excluded.level,
			payload_json = excluded.payload_json,
			created_at = excluded.created_at,
			state_key = excluded.state_key`,
		value.ID,
		value.SessionID,
		value.Level,
		payload,
		formatTime(createdAt),
		store.SessionStateKey(value),
	)
	if err != nil {
		return fmt.Errorf("save agent session event: %w", err)
	}
	return nil
}

// listJSON reads every row's payload first and decodes once the rows are
// closed: a long transcript has thousands of events, and decoding them
// while the statement is open would hold its connection that much longer.
func listJSON[T any](ctx context.Context, db dbExecutor, query string, args ...any) ([]T, error) {
	payloads, err := listPayloads(ctx, db, query, args...)
	if err != nil {
		return nil, err
	}
	items := make([]T, len(payloads))
	for index, payload := range payloads {
		if err := json.Unmarshal(payload, &items[index]); err != nil {
			return nil, err
		}
		payloads[index] = nil
	}
	return items, nil
}

// pooledReads is the read pool as reader returns it: its reads may be
// answered from the request's memo (store.ReadMemo).
type pooledReads struct{ *sql.DB }

// memoKey names a read for the request's memo.
func memoKey(kind, query string, args []any) string {
	return kind + "\x00" + query + "\x00" + fmt.Sprintf("%#v", args)
}

// memoFor is the memo a read on db may use: the request's, for the read
// pool only.
func memoFor(ctx context.Context, db dbExecutor) *store.ReadMemo {
	if _, pooled := db.(pooledReads); !pooled {
		return nil
	}
	return store.ReadMemoFrom(ctx)
}

func listPayloads(ctx context.Context, db dbExecutor, query string, args ...any) ([][]byte, error) {
	memo := memoFor(ctx, db)
	if memo == nil {
		return readPayloads(ctx, db, query, args...)
	}
	value, err := memo.Remember(memoKey("rows", query, args), func() (any, error) {
		return readPayloads(ctx, db, query, args...)
	})
	payloads, _ := value.([][]byte)
	return slices.Clone(payloads), err
}

func readPayloads(ctx context.Context, db dbExecutor, query string, args ...any) ([][]byte, error) {
	rows, err := db.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	payloads := make([][]byte, 0)
	for rows.Next() {
		var payload []byte
		if err := rows.Scan(&payload); err != nil {
			return nil, err
		}
		payloads = append(payloads, payload)
	}
	return payloads, rows.Err()
}

func getJSON[T any](ctx context.Context, db dbExecutor, query string, args ...any) (T, error) {
	var payload string
	read := func() (any, error) {
		var payload string
		err := db.QueryRowContext(ctx, query, args...).Scan(&payload)
		if errors.Is(err, sql.ErrNoRows) {
			err = store.ErrNotFound
		}
		return payload, err
	}
	value, err := memoFor(ctx, db).Remember(memoKey("row", query, args), read)
	payload, _ = value.(string)
	if err != nil {
		var zero T
		return zero, err
	}
	var item T
	if err := json.Unmarshal([]byte(payload), &item); err != nil {
		var zero T
		return zero, err
	}
	return item, nil
}

func encode(value any) (string, error) {
	payload, err := json.Marshal(value)
	if err != nil {
		return "", err
	}
	return string(payload), nil
}

// timeLayout is the stored form of every time: RFC3339 in UTC with all nine
// fraction digits. RFC3339Nano trims trailing zeros, and stored times are
// compared as text, so ".59147Z" would sort after ".591471Z" though it is
// earlier. Fixed width makes text order time order.
const timeLayout = store.EventTimeLayout

func formatTime(value time.Time) string {
	return value.UTC().Format(timeLayout)
}

func titleFromInput(input string) string {
	input = strings.Join(strings.Fields(input), " ")
	runes := []rune(input)
	if len(runes) <= 72 {
		return input
	}
	return string(runes[:69]) + "..."
}

func appendUnique(values []string, value string) []string {
	for _, existing := range values {
		if existing == value {
			return values
		}
	}
	return append(values, value)
}
