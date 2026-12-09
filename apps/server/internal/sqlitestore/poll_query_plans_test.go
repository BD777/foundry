package sqlitestore

import (
	"context"
	"database/sql"
	"strings"
	"testing"
)

// The assistant's active sessions are read every 5 s for every assistant.
// The read starts from the few active sessions; starting from the
// workspace's top-level sessions read hundreds of payloads each time
// (27 ms per assistant on dev, 0.3 ms after; DEV-395).
func TestPersonalAgentActiveSessionsStartFromActiveSessions(t *testing.T) {
	t.Parallel()
	db := newTestStore(t)
	plan := []string{}
	if err := scanRows(context.Background(), db.reader(), `EXPLAIN QUERY PLAN `+personalAgentActiveSessionsSQL, func(rows *sql.Rows) error {
		var id, parent, unused int
		var detail string
		if err := rows.Scan(&id, &parent, &unused, &detail); err != nil {
			return err
		}
		plan = append(plan, detail)
		return nil
	}, "ws", "asst"); err != nil {
		t.Fatal(err)
	}
	joined := strings.Join(plan, "\n")
	if strings.Contains(joined, "idx_agent_sessions_parent") || strings.Contains(joined, "SCAN agent_sessions") ||
		!strings.Contains(joined, "idx_agent_sessions_active") || !strings.Contains(joined, "idx_agent_sessions_queued") {
		t.Fatalf("active assistant sessions are not read from the active-status indexes: %q", plan)
	}
}

// Every device work poll reads the device's session timers. Only the few
// sessions holding timers are read, not every Claude session the device
// ran (80–110 ms per poll on dev; DEV-395).
func TestDeviceSessionTimersReadOnlyScheduledSessions(t *testing.T) {
	t.Parallel()
	db := newTestStore(t)
	plan := []string{}
	if err := scanRows(context.Background(), db.reader(), `EXPLAIN QUERY PLAN `+deviceSessionTimersSQL, func(rows *sql.Rows) error {
		var id, parent, unused int
		var detail string
		if err := rows.Scan(&id, &parent, &unused, &detail); err != nil {
			return err
		}
		plan = append(plan, detail)
		return nil
	}, "dev"); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(strings.Join(plan, "\n"), "SEARCH agent_sessions USING INDEX idx_agent_sessions_scheduled") {
		t.Fatalf("device timers do not read through the scheduled-session index: %q", plan)
	}
}

// The hourly resource sweep finds the expired operation audit through its
// start time, not by reading every operation (235k rows, 9 s per sweep on
// dev; DEV-399).
func TestResourceOperationSweepUsesStartIndex(t *testing.T) {
	t.Parallel()
	db := newTestStore(t)
	plan := []string{}
	if err := scanRows(context.Background(), db.reader(), `EXPLAIN QUERY PLAN `+cleanupRowsSQL("resource_operations", resourceOperationsExpired), func(rows *sql.Rows) error {
		var id, parent, unused int
		var detail string
		if err := rows.Scan(&id, &parent, &unused, &detail); err != nil {
			return err
		}
		plan = append(plan, detail)
		return nil
	}, "2026-12-01T00:00:00Z"); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(strings.Join(plan, "\n"), "SEARCH resource_operations USING COVERING INDEX idx_resource_operations_started") {
		t.Fatalf("the resource sweep does not find expired operations through their start time: %q", plan)
	}
}
