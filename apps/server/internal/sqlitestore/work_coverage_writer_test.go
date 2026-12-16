package sqlitestore

import (
	"context"
	"database/sql"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// SaveWorkCoverage finds the sessions showing a device's work while it
// holds the writer. Parsing every payload of a device (23k processes on dev)
// held it for 2 s on average and 14 s at worst (CHAT-35): both branches
// must read session_work_device_kind alone, never a payload.
func TestSessionsShowingDeviceWorkReadsTheIndexAlone(t *testing.T) {
	t.Parallel()
	db := newTestStore(t)
	plan := []string{}
	if err := scanRows(context.Background(), db.conn(), `EXPLAIN QUERY PLAN `+sessionsShowingDeviceWorkSQL, func(rows *sql.Rows) error {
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
	lookups := 0
	for _, step := range plan {
		if !strings.Contains(step, " session_work ") {
			continue
		}
		if !strings.HasPrefix(step, "SEARCH session_work USING COVERING INDEX session_work_device_kind (device_id=? AND <expr>=?)") {
			t.Fatalf("the sessions showing a device's work read session_work by %q in %q", step, plan)
		}
		lookups++
	}
	if lookups != 2 {
		t.Fatalf("want both branches in session_work_device_kind, got %q", plan)
	}
}

// The index changes how the sessions showing a device's work are found,
// not which: those listing a schedule or an agent of the device as their
// thread or their session, following a kind that changes, and no other
// device's.
func TestSessionsShowingDeviceWorkAreTheSameWithTheIndex(t *testing.T) {
	t.Parallel()
	db := newTestStore(t)
	ctx := context.Background()
	registerAgentSessionTestDaemon(t, db, "ws_kind", "agent_ws_kind")
	registerAgentSessionTestDaemon(t, db, "ws_kind_other", "agent_ws_kind_other")
	session := func(workspaceID string) store.AgentSession {
		t.Helper()
		created, err := db.CreateAgentSession(ctx, store.CreateAgentSessionInput{WorkspaceID: workspaceID, AgentID: "agent_" + workspaceID, Provider: "codex", Prompt: "kind fixture"})
		if err != nil {
			t.Fatal(err)
		}
		return created
	}
	schedule, agent, process, childOfSchedule, kindChanged, other := session("ws_kind"), session("ws_kind"), session("ws_kind"), session("ws_kind"), session("ws_kind"), session("ws_kind_other")
	device := schedule.DeviceID
	save := func(owner store.AgentSession, threadID, kind, sourceID string) {
		t.Helper()
		if _, err := db.SaveSessionWork(ctx, store.SessionWork{ID: "work_" + sourceID, SessionID: owner.ID, ThreadID: threadID, WorkspaceID: owner.WorkspaceID, DeviceID: owner.DeviceID,
			Kind: kind, Source: "foundry", SourceID: sourceID, Management: "observed", DesiredState: "enabled", AllowedActions: []string{},
			Observation: store.WorkObservation{Status: "running", At: time.Now().UTC().Format(time.RFC3339Nano)}}); err != nil {
			t.Fatal(err)
		}
	}
	save(schedule, schedule.ID, "schedule", "schedule")
	save(agent, agent.ID, "agent", "agent")
	save(process, process.ID, "process", "process")
	// Listed by its session, under another session's thread.
	save(childOfSchedule, schedule.ID, "schedule", "child")
	save(kindChanged, kindChanged.ID, "agent", "changed")
	// The index follows a payload whose kind changes.
	if _, err := db.conn().ExecContext(ctx, `UPDATE session_work SET payload_json = json_set(payload_json, '$.kind', 'process') WHERE id = 'work_changed'`); err != nil {
		t.Fatal(err)
	}
	save(process, process.ID, "process", "process_2")
	save(other, other.ID, "schedule", "other")

	listed := func() []string {
		t.Helper()
		sessions, err := db.SessionsShowingDeviceWork(ctx, device)
		if err != nil {
			t.Fatal(err)
		}
		ids := []string{}
		for _, session := range sessions {
			if session.WorkspaceID != "ws_kind" {
				t.Fatalf("session %s listed in workspace %q", session.ID, session.WorkspaceID)
			}
			ids = append(ids, session.ID)
		}
		return ids
	}
	want := []string{schedule.ID, agent.ID, childOfSchedule.ID}
	slices.Sort(want)
	indexed := listed()
	if !slices.Equal(indexed, want) {
		t.Fatalf("with the index: %q, want %q", indexed, want)
	}
	if _, err := db.conn().ExecContext(ctx, `DROP INDEX session_work_device_kind`); err != nil {
		t.Fatal(err)
	}
	if scanned := listed(); !slices.Equal(scanned, indexed) {
		t.Fatalf("without the index: %q, with it: %q", scanned, indexed)
	}
}

// A coverage report writes its own row and nothing else, however much work
// the device has; it reads the sessions to tell only when what they show
// changed.
func TestWorkCoverageWritesOnlyItsRow(t *testing.T) {
	t.Parallel()
	db, observer := observeLiveForTest(t)
	ctx := context.Background()
	registerAgentSessionTestDaemon(t, db, "ws_cov_rows", "agent_ws_cov_rows")
	owner, err := db.CreateAgentSession(ctx, store.CreateAgentSessionInput{WorkspaceID: "ws_cov_rows", AgentID: "agent_ws_cov_rows", Provider: "codex", Prompt: "coverage rows"})
	if err != nil {
		t.Fatal(err)
	}
	for _, kind := range []string{"schedule", "process", "process", "agent"} {
		sourceID := kind + "_" + time.Now().Format("150405.000000000")
		if _, err = db.SaveSessionWork(ctx, store.SessionWork{ID: "work_" + sourceID, SessionID: owner.ID, ThreadID: owner.ID, WorkspaceID: owner.WorkspaceID, DeviceID: owner.DeviceID,
			Kind: kind, Source: "foundry", SourceID: sourceID, Management: "observed", DesiredState: "enabled", AllowedActions: []string{},
			Observation: store.WorkObservation{Status: "running", At: time.Now().UTC().Format(time.RFC3339Nano)}}); err != nil {
			t.Fatal(err)
		}
	}
	observer.take()
	readClock := func() int64 {
		t.Helper()
		var seq int64
		if err := db.conn().QueryRowContext(ctx, `SELECT seq FROM session_work_clock WHERE id = 1`).Scan(&seq); err != nil {
			t.Fatal(err)
		}
		return seq
	}
	clock := readClock()
	for i, hostSchedules := range []string{"observed", "partial", "partial"} {
		var before, after int64
		if err = db.conn().QueryRowContext(ctx, `SELECT total_changes()`).Scan(&before); err != nil {
			t.Fatal(err)
		}
		if err = db.SaveWorkCoverage(ctx, owner.DeviceID, map[string]string{"observedAt": time.Now().UTC().Format(time.RFC3339Nano), "hostSchedules": hostSchedules, "processes": "managed_native_and_attributed"}); err != nil {
			t.Fatal(err)
		}
		if err = db.conn().QueryRowContext(ctx, `SELECT total_changes()`).Scan(&after); err != nil {
			t.Fatal(err)
		}
		if after-before != 1 {
			t.Fatalf("report %d changed %d rows, want its coverage row alone", i, after-before)
		}
		if i == 2 {
			expectToldForTest(t, observer, "a heartbeat")
		} else {
			expectToldForTest(t, observer, "a changed report", "work ws_cov_rows/"+owner.ID)
		}
	}
	if readClock() != clock {
		t.Fatal("a coverage report wrote session work")
	}
}
