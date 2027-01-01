package sqlitestore

import (
	"context"
	"database/sql"
	"errors"
	"regexp"
	"slices"
	"strings"
	"testing"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// sessionIDColumn is a column that may hold a session's id: one that names
// a session, a chat-list id (a session's or a native chat's), a thread or a
// term source.
var sessionIDColumn = regexp.MustCompile(`session|(^|_)chat_id$|^thread_id$|^source_id$`)

// unpurgedSessionColumns look like they hold a session's id but do not, or
// keep it on purpose; everything else PurgeAgentSession handles
// (SessionPurgeHandledColumns).
var unpurgedSessionColumns = map[string]string{
	"session_purges.session_id":              "the device's removal the purge queues; content-free, deleted once the device answers",
	"feishu_bot_routes.chat_id":              "a Feishu chat, not a Foundry chat",
	"feishu_chat_threads.chat_id":            "a Feishu chat, not a Foundry chat",
	"resource_fences.source_id":              "a resource source (a device)",
	"resource_instances.source_id":           "a resource source (a device)",
	"resource_leases.source_id":              "a resource source (a device)",
	"resource_operations.source_id":          "a resource source (a device)",
	"resource_source_settings.source_id":     "a resource source (a device)",
	"message_channel_deliveries.session_key": "a channel conversation's key, not a session id",
	"message_channel_keys.session_key":       "a channel conversation's key, not a session id",
	"message_channel_sessions.session_key":   "a channel conversation's key, not a session id",
	"message_channel_deliveries.session_new": "a flag",
	"device_connector_states.session_check":  "a connector's sign-in check, not a session id",
}

// A new column that may hold a session's id is either handled by
// PurgeAgentSession or allowed here with a reason.
func TestSessionPurgeSchemaGuard(t *testing.T) {
	t.Parallel()
	db := newTestStore(t)
	handled := SessionPurgeHandledColumns()
	existing := map[string]bool{}
	for table, columns := range tableColumns(t, db) {
		for _, column := range columns {
			key := table + "." + column
			existing[key] = true
			if !sessionIDColumn.MatchString(column) {
				continue
			}
			if handled[key] == "" && unpurgedSessionColumns[key] == "" {
				t.Errorf("%s may hold a session id: handle it in PurgeAgentSession (session_purge.go) or allow it in unpurgedSessionColumns with a reason", key)
			}
			if handled[key] != "" && unpurgedSessionColumns[key] != "" {
				t.Errorf("%s is both handled and allowed", key)
			}
		}
	}
	for key := range handled {
		if !existing[key] {
			t.Errorf("PurgeAgentSession handles %s, which does not exist", key)
		}
	}
	for key := range unpurgedSessionColumns {
		if !existing[key] {
			t.Errorf("unpurgedSessionColumns allows %s, which does not exist", key)
		}
	}
}

// Every column PurgeAgentSession handles, in every table, lets go of the
// purged session: seeded with its id, none keeps it.
func TestPurgeAgentSessionLetsGoOfEverySessionColumn(t *testing.T) {
	t.Parallel()
	db := newTestStore(t)
	ctx := context.Background()
	registerDeviceWithAgent(t, db, "dev_purge", "ws_purge", "agent_purge")
	session, err := db.CreateAgentSession(ctx, store.CreateAgentSessionInput{WorkspaceID: "ws_purge", AgentID: "agent_purge", Provider: "claude", Prompt: "private words"})
	if err != nil {
		t.Fatal(err)
	}
	execAll(t, db, `INSERT INTO agent_session_native_ids (provider, native_id, session_id, device_id, attached_at)
		VALUES ('claude', 'native_purged', '`+session.ID+`', 'dev_purge', '')`)
	handled := SessionPurgeHandledColumns()
	seeded := seedSessionColumns(t, db, session.ID, handled)
	if len(seeded) < 40 {
		t.Fatalf("seeded only %d tables: %v", len(seeded), seeded)
	}
	if _, err := db.PurgeAgentSession(ctx, session.ID, store.PurgeAgentSessionOptions{QueueDevicePurge: true}); err != nil {
		t.Fatal(err)
	}
	for key := range handled {
		table, column, _ := strings.Cut(key, ".")
		if strings.HasSuffix(column, "_json") {
			if left := countRows(t, db, `SELECT count(*) FROM `+table+` WHERE instr(`+column+`, ?) > 0`, session.ID); left > 0 {
				t.Errorf("%s still names the purged session in %d rows", key, left)
			}
			continue
		}
		if left := countRows(t, db, `SELECT count(*) FROM `+table+` WHERE `+column+` = ?`, session.ID); left > 0 {
			t.Errorf("%s still holds the purged session in %d rows", key, left)
		}
	}
	if left := countRows(t, db, `SELECT count(*) FROM chats WHERE native_session_id = 'native_purged'`); left > 0 {
		t.Errorf("the native chat it ran is left")
	}
	for _, marker := range []string{"id:" + session.ID, "native:claude:native_purged"} {
		if countRows(t, db, `SELECT count(*) FROM chat_deletions WHERE workspace_id = 'ws_purge' AND deletion_key = ?`, marker) != 1 {
			t.Errorf("no deletion marker %s", marker)
		}
	}
}

// statementRecorder runs statements and keeps each with its arguments.
type statementRecorder struct {
	dbExecutor
	statements *[]recordedStatement
}

type recordedStatement struct {
	query string
	args  []any
}

func (r statementRecorder) ExecContext(ctx context.Context, query string, args ...any) (sql.Result, error) {
	*r.statements = append(*r.statements, recordedStatement{query, args})
	return r.dbExecutor.ExecContext(ctx, query, args...)
}

func (r statementRecorder) QueryContext(ctx context.Context, query string, args ...any) (*sql.Rows, error) {
	*r.statements = append(*r.statements, recordedStatement{query, args})
	return r.dbExecutor.QueryContext(ctx, query, args...)
}

func (r statementRecorder) QueryRowContext(ctx context.Context, query string, args ...any) *sql.Row {
	*r.statements = append(*r.statements, recordedStatement{query, args})
	return r.dbExecutor.QueryRowContext(ctx, query, args...)
}

// CHAT-44: deleting a private chat holds the writer, so no statement of it
// reads a table that grows with use in full: one small chat read 150 MB and
// held dev's writer for 92 s. The tables listed here are the exceptions.
func TestSessionPurgeReadsThroughIndexes(t *testing.T) {
	t.Parallel()
	allowed := map[string]string{
		"json_each": "the purged ids",
		"tree":      "the session and its children",
		// Their size follows configuration, not use.
		"workspace_digests": "one row per person and workspace",
		"model_guides":      "one row per model guide",
		// The ids are inside a JSON list or payload no index serves.
		"model_observations":  "session_ids_json, a few hundred notes",
		"chat_archive_events": "payload_json, one short row per archive action",
		"issues":              "payload_json",
	}
	db := newTestStore(t)
	ctx := context.Background()
	registerDeviceWithAgent(t, db, "dev_purge", "ws_purge", "agent_purge")
	session, err := db.CreateAgentSession(ctx, store.CreateAgentSessionInput{WorkspaceID: "ws_purge", AgentID: "agent_purge", Provider: "claude", Prompt: "private words"})
	if err != nil {
		t.Fatal(err)
	}
	seedSessionColumns(t, db, session.ID, SessionPurgeHandledColumns())
	var statements []recordedStatement
	if err := db.withTx(ctx, func(tx *Store) error {
		tx.exec = statementRecorder{tx.exec, &statements}
		_, err := tx.purgeAgentSessions(ctx, session.ID, store.PurgeAgentSessionOptions{QueueDevicePurge: true})
		return err
	}); err != nil {
		t.Fatal(err)
	}
	if len(statements) < 80 {
		t.Fatalf("recorded only %d statements of the purge", len(statements))
	}
	scan := regexp.MustCompile(`^SCAN (\w+)`)
	for _, statement := range statements {
		if err := scanRows(ctx, db.conn(), `EXPLAIN QUERY PLAN `+statement.query, func(rows *sql.Rows) error {
			var id, parent, unused int
			var detail string
			if err := rows.Scan(&id, &parent, &unused, &detail); err != nil {
				return err
			}
			if match := scan.FindStringSubmatch(detail); match != nil && allowed[match[1]] == "" {
				t.Errorf("%s:\n\t%s", detail, strings.Join(strings.Fields(statement.query), " "))
			}
			return nil
		}, statement.args...); err != nil {
			t.Fatalf("explain %s: %v", statement.query, err)
		}
	}
}

// seedSessionColumns inserts into every table with a handled column one
// row holding sessionID in each of them, the rest seeded as the device
// removal test seeds them; it returns the tables it seeded.
func seedSessionColumns(t *testing.T, db *Store, sessionID string, handled map[string]string) []string {
	t.Helper()
	ctx := context.Background()
	execAll(t, db, `PRAGMA foreign_keys = OFF`)
	defer execAll(t, db, `PRAGMA foreign_keys = ON`)
	owners := map[string]string{"device": "dev_purge", "workspace": "ws_purge", "session": sessionID, "issue": "iss_kept"}
	var seeded []string
	for table := range tableColumns(t, db) {
		var columns []seedColumn
		if err := scanRows(ctx, db.conn(), `SELECT name, type, "notnull", dflt_value IS NOT NULL, pk FROM pragma_table_info(?)`, func(rows *sql.Rows) error {
			var column seedColumn
			var pk int
			if err := rows.Scan(&column.name, &column.kind, &column.notNull, &column.hasDefault, &pk); err != nil {
				return err
			}
			column.primaryKey = pk > 0
			columns = append(columns, column)
			return nil
		}, table); err != nil {
			t.Fatal(err)
		}
		if !slices.ContainsFunc(columns, func(column seedColumn) bool { return handled[table+"."+column.name] != "" }) {
			continue
		}
		var names []string
		var values []any
		for _, column := range columns {
			key := table + "." + column.name
			var value any
			switch {
			case key == "model_observations.session_ids_json":
				value = `["` + sessionID + `","sess_kept"]`
			case key == "chats.native_session_id":
				value = "native_purged"
			case table == "chats" && column.name == "provider":
				value = "claude"
			case handled[key] != "":
				value = sessionID
			case table == "agent_sessions" && column.name == "id":
				value = "sess_seeded_child"
			default:
				v, ok := seedValue(table, column, owners)
				if !ok {
					continue
				}
				if referenceColumn.MatchString(column.name) && v == sessionID {
					v = "sess_kept"
				}
				value = v
			}
			names = append(names, column.name)
			values = append(values, value)
		}
		statement := `INSERT OR IGNORE INTO ` + table + ` (` + strings.Join(names, ", ") + `) VALUES (?` + strings.Repeat(`, ?`, len(values)-1) + `)`
		if _, err := db.conn().ExecContext(ctx, statement, values...); err != nil {
			t.Fatalf("seed %s: %v", table, err)
		}
		seeded = append(seeded, table)
	}
	return seeded
}

// Purging a session deletes it, its child and what they own, lets go of
// what other records kept of them, and leaves an unrelated session alone.
func TestPurgeAgentSessionCascade(t *testing.T) {
	t.Parallel()
	db := newTestStore(t)
	ctx := context.Background()
	registerDeviceWithAgent(t, db, "dev_purge", "ws_purge", "agent_purge")
	create := func(prompt, parent string) store.AgentSession {
		t.Helper()
		session, err := db.CreateAgentSession(ctx, store.CreateAgentSessionInput{WorkspaceID: "ws_purge", AgentID: "agent_purge", Provider: "claude", Prompt: prompt, ParentSessionID: parent})
		if err != nil {
			t.Fatal(err)
		}
		return session
	}
	gone := create("private words", "")
	child := create("child words", gone.ID)
	kept := create("kept words", "")
	if _, err := db.MintAgentSessionToken(ctx, gone.ID); err != nil {
		t.Fatal(err)
	}
	execAll(t, db, `PRAGMA foreign_keys = OFF`)
	for _, session := range []store.AgentSession{gone, kept} {
		id := session.ID
		execAll(t, db,
			`INSERT INTO agent_session_native_ids (provider, native_id, session_id, device_id, attached_at) VALUES ('claude', 'native_`+id+`', '`+id+`', 'dev_purge', '')`,
			`INSERT INTO chats (id, title, payload_json, updated_at, workspace_id, provider, native_session_id) VALUES ('chat_`+id+`', 'title', '{}', '', 'ws_purge', 'claude', 'native_`+id+`')`,
			`INSERT INTO chat_transcripts (chat_id, transcript_json) VALUES ('chat_`+id+`', '[]'), ('`+id+`', '[]')`,
			`INSERT INTO chat_titles (workspace_id, chat_id, title, version) VALUES ('ws_purge', '`+id+`', 'secret title', 'v1')`,
			`INSERT INTO chat_queue_items (id, workspace_id, chat_id, position, text, created_at, updated_at, state) VALUES ('q_`+id+`', 'ws_purge', '`+id+`', 1, 'queued words', '', '', 'sent')`,
			`INSERT INTO chat_queue_revisions (workspace_id, chat_id, revision) VALUES ('ws_purge', '`+id+`', 3)`,
			`INSERT INTO workspace_term_sources (workspace_id, source_id, kind, rev) VALUES ('ws_purge', '`+id+`', 'session', 'r')`,
			`INSERT INTO workspace_terms (workspace_id, source_id, term, count) VALUES ('ws_purge', '`+id+`', 'secret', 1)`,
			`INSERT INTO chat_archives (workspace_id, archive_key, archived_at, batch_id) VALUES ('ws_purge', 'id:`+id+`', '', 'b'), ('ws_purge', 'native:claude:native_`+id+`', '', 'b')`,
			`INSERT INTO usage_turns (session_id, input_id, parent_session_id, entry, started_at, ended_at, cost_usd, cost_source, outcome) VALUES ('`+id+`', 'in_`+id+`', '', 'chat', '', '', 1.5, 'reported', 'completed')`,
			`INSERT INTO model_admission_attempts (session_id, attempt_id, input_id, domain, model, subscription, admitted_ms) VALUES ('`+id+`', 'a', 'i', 'd', 'm', 0, 1)`,
			`INSERT INTO pa_memory (id, user_id, content, origin, status, source_session_id, created_at, updated_at) VALUES ('mem_`+id+`', 'u', 'c', 'o', 'active', '`+id+`', '', '')`,
			`INSERT INTO workspace_digests (user_id, workspace_id, digest_json, source_rev, content_rev, compiled_at, summary_session_id) VALUES ('u_`+id+`', 'ws_purge', '{}', '', '', '', '`+id+`')`,
			`INSERT INTO model_observations (id, owner_user_id, guide_id, body, session_ids_json, author_session_id, created_at) VALUES ('obs_by_`+id+`', 'u', 'g', 'b', '[]', '`+id+`', '')`,
			`INSERT INTO resource_leases (id, resource_id, source_id, generation, holder_session_id, state, acquired_at) VALUES ('lease_`+id+`', 'res', 'dev_purge', 1, '`+id+`', 'active', '')`,
			`INSERT INTO feishu_chat_threads (root_message_id, workspace_id, chat_id, latest_session_id, created_at, updated_at) VALUES ('root_`+id+`', 'ws_purge', 'oc', '`+id+`', '', '')`,
			`INSERT INTO chat_archive_events (id, workspace_id, at, actor_user, actor_session, restored, payload_json) VALUES ('evt_`+id+`', 'ws_purge', '', 'u', '`+id+`', 0, '{"archived":["`+id+`","other"],"archivedTitles":{"`+id+`":"secret title","other":"Other"}}')`,
			// Recorded idempotent answers repeat the prompt (httpapi/idempotent_requests.go).
			`INSERT INTO evidence_requests (scope, request_id, request_digest, response_json) VALUES
				('agent-sessions/create', 'key_create_`+id+`', 'd', '{"id":"`+id+`","prompt":"private words"}'),
				('chat-queue/enqueue:`+id+`', 'key_queue_`+id+`', 'd', '{"items":[{"text":"queued words"}]}'),
				('track-chat:u:`+id+`', 'key_track_`+id+`', 'd', '{}'),
				('agent-sessions/messages:`+id+`', 'key_message_`+id+`', 'd', '{}')`,
		)
	}
	execAll(t, db,
		`INSERT INTO model_observations (id, owner_user_id, guide_id, body, session_ids_json, created_at) VALUES ('obs_shared', 'u', 'g', 'b', '["`+gone.ID+`","`+kept.ID+`"]', '')`,
		`INSERT INTO agent_session_events (id, session_id, level, payload_json, created_at) VALUES ('ev_child', '`+child.ID+`', 'info', '{}', '')`,
	)
	execAll(t, db, `PRAGMA foreign_keys = ON`)
	before, err := db.GetChatLayout(ctx, "ws_purge")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.SaveChatLayout(ctx, store.SaveChatLayoutInput{WorkspaceID: "ws_purge", ExpectedRevision: &before.Revision, Layout: store.ChatLayout{
		Groups:    []store.ChatLayoutGroup{{ID: "g", Name: "Group"}},
		Positions: []store.ChatPlacement{{ChatID: gone.ID, GroupID: "g"}, {ChatID: kept.ID, GroupID: "g"}},
	}}); err != nil {
		t.Fatal(err)
	}

	purged, err := db.PurgeAgentSession(ctx, gone.ID, store.PurgeAgentSessionOptions{QueueDevicePurge: true})
	if err != nil {
		t.Fatal(err)
	}
	if len(purged) != 2 || purged[0].SessionID != gone.ID || purged[1].SessionID != child.ID ||
		purged[0].DeviceID != "dev_purge" || !slices.Contains(purged[0].NativeSessionIDs, "native_"+gone.ID) {
		t.Fatalf("purged = %+v", purged)
	}
	for _, id := range []string{gone.ID, kept.ID} {
		want := 0
		if id == kept.ID {
			want = 1
		}
		for _, query := range []string{
			`SELECT count(*) FROM agent_sessions WHERE id = ?1`,
			`SELECT count(*) FROM agent_session_native_ids WHERE session_id = ?1`,
			`SELECT count(*) FROM chats WHERE id = 'chat_' || ?1`,
			`SELECT count(*) FROM chat_transcripts WHERE chat_id = 'chat_' || ?1`,
			`SELECT count(*) FROM chat_transcripts WHERE chat_id = ?1`,
			`SELECT count(*) FROM chat_titles WHERE chat_id = ?1`,
			`SELECT count(*) FROM chat_queue_items WHERE chat_id = ?1`,
			`SELECT count(*) FROM chat_queue_revisions WHERE chat_id = ?1`,
			`SELECT count(*) FROM workspace_term_sources WHERE source_id = ?1`,
			`SELECT count(*) FROM workspace_terms WHERE source_id = ?1`,
			`SELECT count(*) FROM chat_archives WHERE archive_key = 'id:' || ?1`,
			`SELECT count(*) FROM chat_archives WHERE archive_key = 'native:claude:native_' || ?1`,
			`SELECT count(*) FROM usage_turns WHERE session_id = ?1`,
			`SELECT count(*) FROM model_admission_attempts WHERE session_id = ?1`,
			`SELECT count(*) FROM pa_memory WHERE source_session_id = ?1`,
			`SELECT count(*) FROM workspace_digests WHERE summary_session_id = ?1`,
			`SELECT count(*) FROM model_observations WHERE id = 'obs_by_' || ?1`,
			`SELECT count(*) FROM resource_leases WHERE holder_session_id = ?1`,
			`SELECT count(*) FROM feishu_chat_threads WHERE latest_session_id = ?1`,
			`SELECT count(*) FROM chat_archive_events WHERE actor_session = ?1`,
			`SELECT count(*) FROM agent_session_events WHERE session_id = ?1`,
			`SELECT count(*) FROM evidence_requests WHERE request_id = 'key_create_' || ?1`,
			`SELECT count(*) FROM evidence_requests WHERE request_id = 'key_queue_' || ?1`,
			`SELECT count(*) FROM evidence_requests WHERE request_id = 'key_track_' || ?1`,
			`SELECT count(*) FROM evidence_requests WHERE request_id = 'key_message_' || ?1`,
		} {
			if id == kept.ID && strings.Contains(query, "agent_session_events") {
				continue
			}
			if got := countRows(t, db, query, id); got != want {
				t.Errorf("%s [%s] = %d, want %d", query, id, got, want)
			}
		}
	}
	for query, want := range map[string]int{
		`SELECT count(*) FROM agent_sessions WHERE id = '` + child.ID + `'`:                                                        0,
		`SELECT count(*) FROM agent_session_events WHERE session_id = '` + child.ID + `'`:                                          0,
		`SELECT count(*) FROM session_tokens WHERE session_id = '` + gone.ID + `'`:                                                 0,
		`SELECT count(*) FROM usage_turns WHERE session_id = '' AND input_id = 'in_` + gone.ID + `' AND cost_usd = 1.5`:            1,
		`SELECT count(*) FROM pa_memory WHERE id = 'mem_` + gone.ID + `' AND source_session_id = ''`:                               1,
		`SELECT count(*) FROM model_observations WHERE id = 'obs_shared' AND session_ids_json = '["` + kept.ID + `"]'`:             1,
		`SELECT count(*) FROM chat_archive_events WHERE instr(payload_json, '` + gone.ID + `') > 0`:                                0,
		`SELECT count(*) FROM chat_archive_events WHERE instr(payload_json, 'secret title') > 0`:                                   1,
		`SELECT count(*) FROM chat_deletions WHERE deletion_key = 'id:` + gone.ID + `'`:                                            1,
		`SELECT count(*) FROM chat_deletions WHERE deletion_key = 'id:` + child.ID + `'`:                                           1,
		`SELECT count(*) FROM chat_deletions WHERE deletion_key = 'native:claude:native_` + gone.ID + `'`:                          1,
		`SELECT count(*) FROM chat_deletions WHERE deletion_key IN ('id:` + kept.ID + `', 'native:claude:native_` + kept.ID + `')`: 0,
		`SELECT count(*) FROM session_purges WHERE device_id = 'dev_purge'`:                                                        2,
	} {
		if got := countRows(t, db, query); got != want {
			t.Errorf("%s = %d, want %d", query, got, want)
		}
	}
	layout, err := db.GetChatLayout(ctx, "ws_purge")
	if err != nil {
		t.Fatal(err)
	}
	if layout.Revision != before.Revision+2 || len(layout.Positions) != 1 || layout.Positions[0].ChatID != kept.ID {
		t.Fatalf("layout = %+v", layout)
	}
	if _, err := db.PurgeAgentSession(ctx, gone.ID, store.PurgeAgentSessionOptions{}); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("purging again: %v, want ErrNotFound", err)
	}
	if deleted, err := db.chatDeleted(ctx, "ws_purge", gone.ID, "claude", "native_"+gone.ID); err != nil || !deleted {
		t.Fatalf("device sync would bring it back: %v %v", deleted, err)
	}
}

func TestSessionPurgeQueue(t *testing.T) {
	t.Parallel()
	db := newTestStore(t)
	ctx := context.Background()
	registerDeviceWithAgent(t, db, "dev_purge", "ws_purge", "agent_purge")
	var ids []string
	for _, prompt := range []string{"one", "two"} {
		session, err := db.CreateAgentSession(ctx, store.CreateAgentSessionInput{CreatedByUserID: "person", WorkspaceID: "ws_purge", AgentID: "agent_purge", Provider: "claude", Prompt: prompt})
		if err != nil {
			t.Fatal(err)
		}
		ids = append(ids, session.ID)
	}
	execAll(t, db, `UPDATE agent_sessions SET payload_json = json_set(payload_json, '$.private', json('true')) WHERE id = '`+ids[0]+`'`)
	owners, err := db.PrivateSessionOwners(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if len(owners) != 1 {
		t.Fatalf("private owners = %v", owners)
	}
	if _, ok := owners[ids[0]]; !ok {
		t.Fatalf("private owners = %v", owners)
	}
	if _, err := db.PurgeAgentSession(ctx, ids[0], store.PurgeAgentSessionOptions{QueueDevicePurge: true}); err != nil {
		t.Fatal(err)
	}
	if _, err := db.PurgeAgentSession(ctx, ids[1], store.PurgeAgentSessionOptions{}); err != nil {
		t.Fatal(err)
	}
	if owners, err := db.PrivateSessionOwners(ctx); err != nil || len(owners) != 0 {
		t.Fatalf("private owners after purge = %v %v", owners, err)
	}
	purges, err := db.ListSessionPurges(ctx, "dev_purge")
	if err != nil {
		t.Fatal(err)
	}
	if len(purges) != 1 || purges[0].SessionID != ids[0] || purges[0].WorkspaceID != "ws_purge" || purges[0].RequestedAt == "" {
		t.Fatalf("purges = %+v", purges)
	}
	if pending, err := db.SessionPurgePending(ctx, ids[0]); err != nil || !pending {
		t.Fatalf("pending = %v %v", pending, err)
	}
	if pending, err := db.SessionPurgePending(ctx, ids[1]); err != nil || pending {
		t.Fatalf("an unqueued purge is pending: %v %v", pending, err)
	}
	if count, err := db.CountSessionPurges(ctx, "ws_purge", "person"); err != nil || count != 1 {
		t.Fatalf("count = %d %v", count, err)
	}
	// Only the person who started a session learns its removal is owed.
	for _, other := range []string{"someone_else", ""} {
		if count, err := db.CountSessionPurges(ctx, "ws_purge", other); err != nil || count != 0 {
			t.Fatalf("count for %q = %d %v", other, count, err)
		}
	}
	if purges[0].CreatedByUserID != "person" || purges[0].Attachments == nil || len(purges[0].Attachments) != 0 {
		t.Fatalf("a purge without files = %+v", purges[0])
	}
	if err := db.RecordSessionPurgeAttempt(ctx, ids[0], "device busy"); err != nil {
		t.Fatal(err)
	}
	purges, _ = db.ListSessionPurges(ctx, "dev_purge")
	if purges[0].Attempts != 1 || purges[0].LastError != "device busy" {
		t.Fatalf("after an attempt = %+v", purges[0])
	}
	if err := db.CompleteSessionPurge(ctx, ids[0]); err != nil {
		t.Fatal(err)
	}
	if count, err := db.CountSessionPurges(ctx, "ws_purge", "person"); err != nil || count != 0 {
		t.Fatalf("count after completing = %d %v", count, err)
	}
	if purges, err := db.ListSessionPurges(ctx, "dev_other"); err != nil || len(purges) != 0 {
		t.Fatalf("another device's purges = %+v %v", purges, err)
	}
}

// A purge names the files the session was handed that may still sit in its
// workspace's shared attachments folder (its input, its transcript, its
// queued messages), relative to it, and nothing outside it.
func TestSessionPurgeNamesTheSharedAttachments(t *testing.T) {
	t.Parallel()
	db := newTestStore(t)
	ctx := context.Background()
	registerDeviceWithAgent(t, db, "dev_files", "ws_files", "agent_files")
	workspace, err := db.GetWorkspace(ctx, "ws_files")
	if err != nil {
		t.Fatal(err)
	}
	root := workspace.LocalPath + "/.foundry/attachments"
	session, err := db.CreateAgentSession(ctx, store.CreateAgentSessionInput{
		CreatedByUserID: "person", WorkspaceID: "ws_files", AgentID: "agent_files", Provider: "claude", Prompt: "look", Private: true,
		Attachments: []store.ChatAttachment{
			{ID: "a1", Name: "input.png", Path: root + "/input.png"},
			{ID: "a2", Name: "secret.txt", Path: "/elsewhere/secret.txt"},
			{ID: "a3", Name: "escape.txt", Path: root + "/../escape.txt"},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	execAll(t, db, `INSERT INTO agent_session_events (id, session_id, level, payload_json, created_at)
		VALUES ('ev_files', '`+session.ID+`', 'info', '{"message":{"id":"m1","kind":"user","text":"again","attachments":[{"id":"a4","name":"turn.txt","path":"`+root+`/turn.txt"},{"id":"a5","name":"input.png","path":"`+root+`/input.png"}]}}', '2026-12-19T00:00:00Z')`)
	if _, err := db.EnqueueChatMessage(ctx, "ws_files", session.ID, "person", store.EnqueueChatMessageInput{
		Text: "later", Attachments: []store.ChatAttachment{{ID: "a6", Name: "later.pdf", Path: root + "/queued/later.pdf"}},
	}); err != nil {
		t.Fatal(err)
	}
	purged, err := db.PurgeAgentSession(ctx, session.ID, store.PurgeAgentSessionOptions{QueueDevicePurge: true})
	if err != nil {
		t.Fatal(err)
	}
	want := []string{"input.png", "queued/later.pdf", "turn.txt"}
	if len(purged) != 1 || !slices.Equal(purged[0].Attachments, want) || purged[0].CreatedByUserID != "person" {
		t.Fatalf("purged = %+v", purged)
	}
	purges, err := db.ListSessionPurges(ctx, "dev_files")
	if err != nil {
		t.Fatal(err)
	}
	if len(purges) != 1 || !slices.Equal(purges[0].Attachments, want) || purges[0].CreatedByUserID != "person" {
		t.Fatalf("purges = %+v", purges)
	}
	if err := db.CompleteSessionPurge(ctx, session.ID); err != nil {
		t.Fatal(err)
	}
	if purges, err := db.ListSessionPurges(ctx, "dev_files"); err != nil || len(purges) != 0 {
		t.Fatalf("the purge outlived the device's answer: %+v %v", purges, err)
	}
}
