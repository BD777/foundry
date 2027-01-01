package sqlitestore

import (
	"context"
	"fmt"
	"log"
	"time"
)

// deferredMigration is a schema step that may hold the writer for long on
// a large database: an index on a table that grows without bound, or a
// backfill. migrate leaves it out. During a restart handoff the server
// being replaced keeps writing while the new one migrates, and a step that
// holds the write lock past the busy timeout fails its writes with
// SQLITE_BUSY (CHAT-16: an index over 235k rows took 15 s). The server runs
// these steps once it is the only process using the database, when its
// writer is quiet (RunDeferredMigrationsWhenQuiet).
//
// A step still holds the writer for as long as it runs: the server's own
// writes queue behind it (they wait for the connection, they do not fail),
// and SQLite builds an index in one statement, so a big index freezes
// writes for its whole build. A deferred step never changes what a query
// returns (a non-unique index; a backfill queries do without until done),
// and a large backfill is a step that writes in short batches, never one
// statement.
type deferredMigration struct {
	name string
	run  func(ctx context.Context, s *Store) error
	// table and columns name a deferred index (deferredIndex); it is
	// pending while no index has its name.
	table, columns string
	// pending tells whether another step has work left (nil: always run).
	pending func(ctx context.Context, s *Store) (bool, error)
	// rows is the table's size when the step was found pending.
	rows int64
}

// deferredIndex is a deferred step that creates a non-unique index.
func deferredIndex(name, table, columns string) deferredMigration {
	statement := `CREATE INDEX IF NOT EXISTS ` + name + ` ON ` + table + ` (` + columns + `)`
	return deferredMigration{name: name, table: table, columns: columns, run: func(ctx context.Context, s *Store) error {
		_, err := s.conn().ExecContext(ctx, statement)
		return err
	}}
}

// deferredMigrations are run in this order; each is idempotent.
var deferredMigrations = []deferredMigration{
	// The hourly resource sweep finds expired operations by start time
	// (resourceOperationsExpired); without it the sweep read all 235k
	// rows on dev, 9 s each time (DEV-399).
	deferredIndex("idx_resource_operations_started", "resource_operations", "started_at"),
	// Purging a removed device or a deleted workspace finds its rows by
	// these keys (deviceRemovalPlan, workspaceOwnedRows); without them a
	// device with 4 sessions held the writer for 20 s on dev (CHAT-14).
	deferredIndex("idx_resource_operations_source", "resource_operations", "source_id"),
	deferredIndex("idx_resource_operations_session", "resource_operations", "session_id"),
	deferredIndex("idx_resource_leases_holder_device", "resource_leases", "holder_device_id"),
	deferredIndex("idx_resource_leases_source", "resource_leases", "source_id"),
	deferredIndex("idx_resource_waits_device", "resource_waits", "device_id"),
	deferredIndex("idx_resource_waits_session", "resource_waits", "session_id"),
	deferredIndex("idx_agent_session_native_ids_device", "agent_session_native_ids", "device_id"),
	deferredIndex("idx_native_account_dispatches_device", "native_account_dispatches", "device_id"),
	deferredIndex("idx_native_archive_targets_device", "native_archive_targets", "device_id"),
	deferredIndex("idx_native_archive_targets_session_id", "native_archive_targets", "session_id"),
	deferredIndex("idx_feishu_gateway_grants_device", "feishu_gateway_grants", "device_id"),
	deferredIndex("idx_feishu_gateway_grants_workspace", "feishu_gateway_grants", "workspace_id"),
	deferredIndex("idx_session_input_senders_sender", "session_input_senders", "sender_session_id"),
	deferredIndex("idx_session_alerts_child", "session_alerts", "child_session_id"),
	deferredIndex("idx_session_alerts_recipient", "session_alerts", "recipient_session_id"),
	deferredIndex("idx_chat_queue_items_workspace", "chat_queue_items", "workspace_id"),
	deferredIndex("idx_chat_queue_items_sent_session", "chat_queue_items", "sent_session_id"),
	deferredIndex("idx_chat_titles_generation_session", "chat_titles", "generation_session_id"),
	deferredIndex("idx_chat_archive_events_workspace", "chat_archive_events", "workspace_id"),
	deferredIndex("idx_pending_items_workspace", "pending_items", "workspace_id"),
	deferredIndex("idx_pa_items_source_session", "pa_items", "source_session_id"),
	deferredIndex("idx_pa_items_holder_session", "pa_items", "holder_session_id"),
	deferredIndex("idx_pa_tasks_conversation_session", "pa_tasks", "conversation_session_id"),
	deferredIndex("idx_pa_tasks_workspace", "pa_tasks", "workspace_id"),
	deferredIndex("idx_pa_item_signals_sender", "pa_item_signals", "sender_session_id"),
	deferredIndex("idx_account_unusable_observations_session", "account_unusable_observations", "session_id"),
	deferredIndex("idx_model_observations_author_session", "model_observations", "author_session_id"),
	deferredIndex("idx_pa_memory_source_session", "pa_memory", "source_session_id"),
	deferredIndex("idx_pa_proposals_session", "pa_proposals", "session_id"),
	deferredIndex("idx_pa_proposals_workspace", "pa_proposals", "workspace_id"),
	deferredIndex("idx_workspace_chat_reads_session", "workspace_chat_reads", "session_id"),
	deferredIndex("idx_workspace_chat_reads_workspace_id", "workspace_chat_reads", "workspace_id"),
	deferredIndex("idx_workspace_chat_reviewed_session", "workspace_chat_reviewed", "session_id"),
	deferredIndex("idx_evidence_records_workspace", "evidence_records", "workspace_id"),
	// SaveWorkCoverage finds the sessions showing a device's work while it
	// holds the writer (sessionsShowingDeviceWorkSQL). Without it the query
	// parsed every payload of the device, 23k processes and 29 MB on dev:
	// 2 s on average, 14 s at worst, every other write waiting (CHAT-35).
	deferredIndex("session_work_device_kind", "session_work", "device_id, "+sessionWorkKindSQL+", thread_id, session_id"),
	// Deleting a private chat finds what names it by these keys
	// (sessionPurgeReferences, sessionPurgeChatColumns) while it holds the
	// writer. Without them one small chat read 150 MB in full, most of it
	// 218k usage requests, and held dev's writer for 92 s (CHAT-44).
	deferredIndex("idx_usage_requests_session", "usage_requests", "session_id"),
	deferredIndex("idx_usage_requests_parent_session", "usage_requests", "parent_session_id"),
	deferredIndex("idx_usage_turns_parent_session", "usage_turns", "parent_session_id"),
	deferredIndex("idx_pa_inbox_session", "pa_inbox", "session_id"),
	deferredIndex("idx_pa_run_snapshots_session", "pa_run_snapshots", "session_id"),
	deferredIndex("idx_pa_run_controls_session", "pa_run_controls", "session_id"),
	deferredIndex("idx_pa_actions_session", "pa_actions", "session_id"),
	deferredIndex("idx_pa_routing_decisions_session", "pa_routing_decisions", "session_id"),
	deferredIndex("idx_pa_item_signals_sent_session", "pa_item_signals", "sent_session_id"),
	deferredIndex("idx_chat_archives_key", "chat_archives", "archive_key"),
	deferredIndex("idx_chat_archives_session", "chat_archives", "archived_by_session"),
	deferredIndex("idx_chat_archive_events_session", "chat_archive_events", "actor_session"),
	deferredIndex("idx_chat_titles_chat", "chat_titles", "chat_id"),
	deferredIndex("idx_chat_queue_revisions_chat", "chat_queue_revisions", "chat_id"),
	deferredIndex("idx_workspace_term_sources_source", "workspace_term_sources", "source_id"),
	// Chats stored whole move their transcripts to chat_transcripts, in
	// short writes (chat_transcripts.go): 132 MB on dev.
	{name: "chat_transcripts_split", run: func(ctx context.Context, s *Store) error {
		return s.splitChatTranscripts(ctx)
	}, pending: func(ctx context.Context, s *Store) (bool, error) {
		return s.hasWholeChats(ctx)
	}},
}

// deferredTiming is when the server runs the deferred steps
// (RunDeferredMigrationsWhenQuiet). A small step runs once the writer has
// been quiet for quietFor, looked at every sample, or after maxWait
// whatever the load. A large step, on a table of largeRows rows or more,
// holds the writer for as long as it reads that table (an index over
// dev's 237k resource operations: 46 s, cold): it waits for largeQuietFor
// of quiet writer, however long that takes, and is never forced.
type deferredTiming struct {
	quietFor, sample, maxWait time.Duration
	largeRows                 int64
	largeQuietFor             time.Duration
	// calmWindow, calmBusy and calmWait say when the writer is calm
	// (waitForQuietWriter); 0 for calmWindow is ten samples.
	calmWindow time.Duration
	calmBusy   float64
	calmWait   time.Duration
	// maintenance are the hours in which a large step needs only quietFor
	// of calm (Options.MaintenanceHours).
	maintenance MaintenanceHours
	// now is the clock, time.Now unless a test sets it.
	now func() time.Time
	// splitBudget bounds one write of a batched step
	// (splitChatTranscripts): it goes on while under the budget, and does
	// at least one item. The largest chat on dev (1 MB) took 135 ms to
	// split alone, so a write holds the writer for under 200 ms.
	splitBudget time.Duration
}

var defaultDeferredTiming = deferredTiming{
	quietFor:      30 * time.Second,
	sample:        200 * time.Millisecond,
	maxWait:       30 * time.Minute,
	largeRows:     50_000,
	largeQuietFor: 5 * time.Minute,
	splitBudget:   50 * time.Millisecond,
	// On dev a 10 s look with the pools under 1 s of waits in all is not
	// logged as contended; outside restart waves and bursts most are not
	// (pool-wait lines 2026-12-08/09: 30–150 contended looks an hour of 360).
	// A calm look is well under that: the writer in use in at most half of
	// its samples, its waiters waiting at most 100 ms.
	calmWindow:  10 * time.Second,
	calmBusy:    0.5,
	calmWait:    100 * time.Millisecond,
	maintenance: MaintenanceHours{From: 0, To: 6 * time.Hour},
}

// MaintenanceHours is the part of each day, in Location (the server's own
// when nil), in which large deferred steps need only the calm small ones
// need: From and To are times of day, To after From.
type MaintenanceHours struct {
	From, To time.Duration
	Location *time.Location
}

// String is the hours as "HH:MM–HH:MM Zone".
func (h MaintenanceHours) String() string {
	clock := func(d time.Duration) string { return fmt.Sprintf("%02d:%02d", int(d.Hours()), int(d.Minutes())%60) }
	location := h.Location
	if location == nil {
		location = time.Local
	}
	return clock(h.From) + "–" + clock(h.To) + " " + location.String()
}

// resolveMaintenanceHours gives the hours their zone: the one
// FOUNDRY_MAINTENANCE_HOURS named (Options), else the owner's own timezone
// as their assistant knows it, else the server's. The server's zone is not
// the person's: on dev (UTC-5) 00:00–06:00 there is 13:00–19:00 in Beijing,
// the person's working hours. Its answer says which it is, for the log.
func (s *Store) resolveMaintenanceHours(ctx context.Context, hours MaintenanceHours) (MaintenanceHours, string) {
	if s.maintenance != nil {
		return *s.maintenance, "FOUNDRY_MAINTENANCE_HOURS"
	}
	if hours.Location != nil {
		return hours, "set"
	}
	var zone string
	err := s.reader().QueryRowContext(ctx, `SELECT json_extract(a.settings_json, '$.timezone') FROM assistants a
		JOIN users u ON u.id = a.owner_user_id
		WHERE u.role = 'admin' AND u.disabled_at IS NULL AND COALESCE(json_extract(a.settings_json, '$.timezone'), '') <> ''
		ORDER BY u.created_at, u.id, a.is_default DESC LIMIT 1`).Scan(&zone)
	if err == nil {
		if location, loadErr := time.LoadLocation(zone); loadErr == nil {
			hours.Location = location
			return hours, "the owner's timezone"
		}
	}
	return hours, "the server's zone"
}

// contains reports whether at falls in the hours.
func (h MaintenanceHours) contains(at time.Time) bool {
	if h.To <= h.From {
		return false
	}
	location := h.Location
	if location == nil {
		location = time.Local
	}
	local := at.In(location)
	day := time.Date(local.Year(), local.Month(), local.Day(), 0, 0, 0, 0, location)
	since := local.Sub(day)
	return since >= h.From && since < h.To
}

func (s *Store) deferredSteps() []deferredMigration {
	return append(deferredMigrations[:len(deferredMigrations):len(deferredMigrations)], s.extraDeferred...)
}

// pendingDeferred are the deferred steps still to run: an index that does
// not exist yet, with the rows of its table, and every other step.
func (s *Store) pendingDeferred(ctx context.Context) ([]deferredMigration, error) {
	var pending []deferredMigration
	for _, step := range s.deferredSteps() {
		if step.pending != nil {
			left, err := step.pending(ctx, s)
			if err != nil {
				return nil, fmt.Errorf("deferred migration %s: %w", step.name, err)
			}
			if !left {
				continue
			}
		}
		if step.table != "" {
			var exists int
			if err := s.reader().QueryRowContext(ctx, `SELECT count(*) FROM sqlite_master WHERE type = 'index' AND name = ?`, step.name).Scan(&exists); err != nil {
				return nil, fmt.Errorf("deferred migration %s: %w", step.name, err)
			}
			if exists > 0 {
				continue
			}
			// The estimate: an index build reads the whole table.
			if err := s.reader().QueryRowContext(ctx, `SELECT count(*) FROM `+step.table).Scan(&step.rows); err != nil {
				return nil, fmt.Errorf("deferred migration %s: %w", step.name, err)
			}
		}
		pending = append(pending, step)
	}
	return pending, nil
}

// RunDeferredMigrations runs every deferred step now (tests, and the test
// template, which need the whole schema).
func (s *Store) RunDeferredMigrations(ctx context.Context) error {
	return s.runDeferred(ctx, s.deferredSteps())
}

// RunDeferredMigrationsWhenQuiet runs the deferred steps that are still
// pending, once the writer is quiet (waitForQuietWriter). The server calls
// it once the server it replaced has exited; until the steps ran, their
// queries run without them.
func (s *Store) RunDeferredMigrationsWhenQuiet(ctx context.Context) error {
	timing := s.timing()
	var source string
	timing.maintenance, source = s.resolveMaintenanceHours(ctx, timing.maintenance)
	log.Printf("deferred migrations: maintenance hours %s (%s)", timing.maintenance, source)
	pending, err := s.pendingDeferred(ctx)
	if err != nil || len(pending) == 0 {
		return err
	}
	var small, large []deferredMigration
	for _, step := range pending {
		if step.rows >= timing.largeRows {
			large = append(large, step)
			log.Printf("deferred migration %s reads %d rows of %s: it waits for %s of quiet writer, however long that takes", step.name, step.rows, step.table, timing.largeQuietFor)
			continue
		}
		small = append(small, step)
	}
	if len(small) > 0 {
		waited, quiet := s.waitForQuietWriter(ctx, timing.quietFor, timing.sample, timing.maxWait)
		if err := ctx.Err(); err != nil {
			return err
		}
		if quiet {
			log.Printf("deferred migrations: %d small to run, the writer was calm after %s", len(small), waited.Round(time.Second))
		} else {
			log.Printf("deferred migrations: %d small to run, the writer was not calm within %s; running them anyway", len(small), waited.Round(time.Second))
		}
		if err := s.runDeferred(ctx, small); err != nil {
			return err
		}
	}
	for _, step := range large {
		// Outside the maintenance hours a large step needs largeQuietFor of
		// calm writer; inside them, what a small one needs.
		waited, _ := s.waitForCalmWriter(ctx, timing.sample, func(now time.Time) time.Duration {
			if timing.maintenance.contains(now) {
				return timing.quietFor
			}
			return timing.largeQuietFor
		}, 0)
		if err := ctx.Err(); err != nil {
			return err
		}
		log.Printf("deferred migration %s: the writer was calm after %s", step.name, waited.Round(time.Second))
		if err := s.runDeferred(ctx, []deferredMigration{step}); err != nil {
			return err
		}
	}
	return nil
}

// timing is defaultDeferredTiming, or a test's (Options).
func (s *Store) timing() deferredTiming {
	timing := defaultDeferredTiming
	if s.deferredTiming != nil {
		timing = *s.deferredTiming
	}
	if s.maintenance != nil {
		timing.maintenance = *s.maintenance
	}
	return timing
}

func (s *Store) runDeferred(ctx context.Context, steps []deferredMigration) error {
	for _, step := range steps {
		if err := s.readTableAhead(ctx, step.table); err != nil {
			return fmt.Errorf("deferred migration %s: %w", step.name, err)
		}
		started := time.Now()
		if err := step.run(ctx, s); err != nil {
			return fmt.Errorf("deferred migration %s: %w", step.name, err)
		}
		// The step held the writer's one connection while it ran.
		log.Printf("deferred migration %s held the writer for %s", step.name, time.Since(started).Round(time.Millisecond))
	}
	return nil
}

// readTableAhead reads the table an index is about to be built over, on the
// read pool, so that its pages are in the system's cache when the build
// holds the writer: of two builds over the same 126 MB table on dev the
// first, cold, held it for 46 s and the second for 1 s (CHAT-14).
func (s *Store) readTableAhead(ctx context.Context, table string) error {
	if table == "" {
		return nil
	}
	var rows int64
	if err := s.reader().QueryRowContext(ctx, `SELECT count(*) FROM `+table+` NOT INDEXED`).Scan(&rows); err != nil {
		return fmt.Errorf("read %s ahead: %w", table, err)
	}
	return nil
}

// waitForQuietWriter returns once the writer has been quiet for quietFor:
// at every look, every sample, its connection was free and no caller had
// waited for it since the look before. It gives up after maxWait (quiet
// false; never when maxWait is 0), or when ctx ends.
// waitForQuietWriter waits until the writer has been calm for quietFor,
// looked at every sample, or until maxWait (0: no limit). Calm is a load,
// not silence: on a live server something writes every few seconds, and a
// writer that had to be idle for 30 s never was (DEV-399, CHAT-28: both
// deferred steps of 2026-12-09 ran only when forced). A window of
// calmWindow is calm when the writer was in use in at most calmBusy of the
// looks and its waiters waited at most calmWait in all.
func (s *Store) waitForQuietWriter(ctx context.Context, quietFor, sample, maxWait time.Duration) (waited time.Duration, quiet bool) {
	return s.waitForCalmWriter(ctx, sample, func(time.Time) time.Duration { return quietFor }, maxWait)
}

// waitForCalmWriter is waitForQuietWriter with the calm it needs asked at
// each look (a large step needs less in the maintenance hours).
func (s *Store) waitForCalmWriter(ctx context.Context, sample time.Duration, need func(time.Time) time.Duration, maxWait time.Duration) (waited time.Duration, quiet bool) {
	timing := s.timing()
	clock := timing.now
	if clock == nil {
		clock = time.Now
	}
	started := clock()
	// A look covers calmWindow, and at most a third of the calm needed, so
	// the calm is seen over several looks.
	window := timing.calmWindow
	if third := need(started) / 3; window <= 0 || third < window {
		window = third
	}
	window = max(window, sample)
	deadline := started.Add(maxWait)
	ticker := time.NewTicker(sample)
	defer ticker.Stop()
	var calmFor time.Duration
	windowStart, looks, busy := started, 0, 0
	stats := s.db.Stats()
	waitedBefore := stats.WaitDuration
	for {
		select {
		case <-ctx.Done():
			return clock().Sub(started), false
		case <-ticker.C:
		}
		now := clock()
		stats = s.db.Stats()
		looks++
		if stats.InUse > 0 {
			busy++
		}
		if now.Sub(windowStart) >= window {
			waitedIn := stats.WaitDuration - waitedBefore
			calm := float64(busy) <= timing.calmBusy*float64(looks) && waitedIn <= timing.calmWait
			if calm {
				calmFor += now.Sub(windowStart)
			} else {
				calmFor = 0
			}
			windowStart, looks, busy, waitedBefore = now, 0, 0, stats.WaitDuration
			if calm && calmFor >= need(now) {
				return now.Sub(started), true
			}
		}
		if maxWait > 0 && !now.Before(deadline) {
			return now.Sub(started), false
		}
	}
}
