package sqlitestore

import (
	"context"
	"database/sql"
	"regexp"
	"sort"
	"strings"
	"testing"
)

// devicePurgeScan is a full read of a table by the purge of a removed
// device.
var devicePurgeScan = regexp.MustCompile(`^SCAN (\w+)`)

// devicePurgeScans are the tables the statements of a removed device's
// purge read in full, by table, with the statements that do.
func devicePurgeScans(t *testing.T, db *Store) map[string][]string {
	t.Helper()
	scans := map[string][]string{}
	for _, step := range deviceRemovalPlan {
		statement := step.statement()
		if step.batch > 0 {
			statement = `DELETE FROM ` + step.table + ` WHERE rowid IN (SELECT rowid FROM ` + step.table + ` WHERE ` + step.where + ` LIMIT ?2)`
		}
		if err := scanRows(context.Background(), db.reader(), `EXPLAIN QUERY PLAN `+statement, func(rows *sql.Rows) error {
			var id, parent, unused int
			var detail string
			if err := rows.Scan(&id, &parent, &unused, &detail); err != nil {
				return err
			}
			if match := devicePurgeScan.FindStringSubmatch(detail); match != nil {
				scans[match[1]] = append(scans[match[1]], step.table+" WHERE "+strings.Join(strings.Fields(step.where), " ")+": "+detail)
			}
			return nil
		}, "dev", 100); err != nil {
			t.Fatalf("explain %s: %v", statement, err)
		}
	}
	return scans
}

// CHAT-14: purging a removed device deletes a few rows of each table it
// owned, but its statements read whole tables (a device with 4 sessions
// held the writer for 20 s on dev, mostly two reads of 235k resource
// operations). Every statement finds its rows through an index, except on
// the tables listed here: their size follows configuration (devices,
// profiles, routes, repositories, the person's workspaces), not use, or
// their key is an expression no plain index serves.
func TestDevicePurgeReadsThroughIndexes(t *testing.T) {
	t.Parallel()
	db := newTestStore(t)
	small := map[string]bool{
		"deleted_workspaces": true, "device_account_shares": true, "device_connector_bindings": true,
		"device_pairing_tokens": true, "execution_defaults": true, "feishu_bot_routes": true,
		"feishu_chat_threads": true, "model_guides": true, "model_provider_settings": true,
		"profile_checks": true, "resource_fences": true, "skill_repositories": true,
		"workspace_digests": true,
		// Keys that are expressions over a JSON payload or an id.
		"provider_health": true, "secret_records": true, "service_tunnels": true,
		"skill_bundle_selections": true, "evidence_requests": true,
		// NULLIF(sender_session_id, 'foundry'); idx_pa_item_signals_sender
		// serves the device's own reference step.
		"pa_item_signals": true,
	}
	scans := devicePurgeScans(t, db)
	var found []string
	for table, statements := range scans {
		if small[table] {
			continue
		}
		found = append(found, strings.Join(statements, "\n"))
	}
	sort.Strings(found)
	if len(found) > 0 {
		t.Fatalf("the device purge reads %d tables in full:\n%s", len(found), strings.Join(found, "\n"))
	}
}

// A deferred index is created as declared: a name another migration
// already uses for other columns would leave it out silently.
func TestDeferredIndexesAreBuiltAsDeclared(t *testing.T) {
	t.Parallel()
	db := newTestStore(t)
	for _, step := range deferredMigrations {
		if step.table == "" {
			continue
		}
		var table, statement string
		if err := db.db.QueryRow(`SELECT tbl_name, sql FROM sqlite_master WHERE type = 'index' AND name = ?`, step.name).Scan(&table, &statement); err != nil {
			t.Fatalf("%s: %v", step.name, err)
		}
		var columns []string
		expression := false
		if err := scanRows(context.Background(), db.db, `SELECT name FROM pragma_index_info(?) ORDER BY seqno`, func(rows *sql.Rows) error {
			var column sql.NullString
			if err := rows.Scan(&column); err != nil {
				return err
			}
			expression = expression || !column.Valid
			columns = append(columns, column.String)
			return nil
		}, step.name); err != nil {
			t.Fatal(err)
		}
		// An expression column has no name: compare the stored statement.
		compact := func(text string) string { return strings.Join(strings.Fields(text), "") }
		if expression && compact(statement) != compact("CREATE INDEX "+step.name+" ON "+step.table+" ("+step.columns+")") {
			t.Fatalf("%s is %q, declared on %s (%s)", step.name, statement, step.table, step.columns)
		}
		if !expression && (table != step.table || strings.Join(columns, ", ") != step.columns) {
			t.Fatalf("%s is on %s (%s), declared on %s (%s)", step.name, table, strings.Join(columns, ", "), step.table, step.columns)
		}
	}
}
