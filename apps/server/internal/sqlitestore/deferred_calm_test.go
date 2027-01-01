package sqlitestore

import (
	"context"
	"path/filepath"
	"testing"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// writeEvery runs a short write every interval until stop closes, as a live
// server's steady trickle of writes.
func writeEvery(db *Store, interval, hold time.Duration, stop chan struct{}) chan struct{} {
	done := make(chan struct{})
	go func() {
		defer close(done)
		ticker := time.NewTicker(interval)
		defer ticker.Stop()
		for {
			select {
			case <-stop:
				return
			case <-ticker.C:
				_ = db.withTx(context.Background(), func(*Store) error { time.Sleep(hold); return nil })
			}
		}
	}()
	return done
}

// A writer that is never idle for long but rarely busy and never waited on
// is calm: the deferred steps go (DEV-399, CHAT-28: on dev the writer was
// never idle for 30 s, so they only ran when forced after 30 min).
func TestDeferredStepsGoUnderALightSteadyLoad(t *testing.T) {
	t.Parallel()
	db := newTestStore(t)
	db.deferredTiming = &deferredTiming{quietFor: 300 * time.Millisecond, sample: 5 * time.Millisecond, maxWait: time.Minute,
		calmWindow: 100 * time.Millisecond, calmBusy: 0.5, calmWait: 20 * time.Millisecond}
	stop := make(chan struct{})
	done := writeEvery(db, 40*time.Millisecond, 4*time.Millisecond, stop)
	defer func() { close(stop); <-done }()
	waited, quiet := db.waitForQuietWriter(context.Background(), 300*time.Millisecond, 5*time.Millisecond, 3*time.Second)
	if !quiet || waited > 2*time.Second {
		t.Fatalf("under a light steady load: waited %s, calm %v; want calm within about 300 ms", waited, quiet)
	}
}

// Writers that keep waiting on each other are not calm, however short each
// write: the steps wait for the longest wait.
func TestDeferredStepsWaitWhileWritersWait(t *testing.T) {
	t.Parallel()
	db := newTestStore(t)
	db.deferredTiming = &deferredTiming{quietFor: 300 * time.Millisecond, sample: 5 * time.Millisecond, maxWait: time.Minute,
		calmWindow: 100 * time.Millisecond, calmBusy: 0.9, calmWait: 20 * time.Millisecond}
	stop := make(chan struct{})
	first := writeEvery(db, time.Millisecond, 15*time.Millisecond, stop)
	second := writeEvery(db, time.Millisecond, 15*time.Millisecond, stop)
	defer func() { close(stop); <-first; <-second }()
	waited, quiet := db.waitForQuietWriter(context.Background(), 300*time.Millisecond, 5*time.Millisecond, time.Second)
	if quiet || waited < time.Second {
		t.Fatalf("with writers waiting on each other: waited %s, calm %v; want the longest wait", waited, quiet)
	}
}

// In the maintenance hours a large step needs only the calm a small one
// needs; outside them it waits for the long calm.
func TestLargeDeferredStepsGoInTheMaintenanceHours(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	inHours := MaintenanceHours{From: 0, To: 24*time.Hour - time.Nanosecond}
	timing := &deferredTiming{quietFor: 100 * time.Millisecond, sample: 5 * time.Millisecond, maxWait: time.Minute,
		largeRows: 100, largeQuietFor: time.Hour, calmWindow: 50 * time.Millisecond, calmBusy: 0.5, calmWait: 20 * time.Millisecond,
		maintenance: inHours}
	db, err := OpenWithOptions(filepath.Join(t.TempDir(), "foundry.db"), Options{deferredTiming: timing, extraDeferred: []deferredMigration{
		deferredIndex("idx_maintained_rows_n", "maintained_rows", "n"),
	}})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	if _, err := db.db.Exec(`CREATE TABLE maintained_rows (n INTEGER)`); err != nil {
		t.Fatal(err)
	}
	if _, err := db.db.Exec(`WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c WHERE n < 200) INSERT INTO maintained_rows SELECT n FROM c`); err != nil {
		t.Fatal(err)
	}
	buildServerDeferred(t, db)
	finished := make(chan error, 1)
	go func() { finished <- db.RunDeferredMigrationsWhenQuiet(ctx) }()
	select {
	case err := <-finished:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("a large step did not run in the maintenance hours on a calm writer")
	}
	var built int
	if err := db.db.QueryRow(`SELECT count(*) FROM sqlite_master WHERE name = 'idx_maintained_rows_n'`).Scan(&built); err != nil || built != 1 {
		t.Fatalf("index built = %d, %v", built, err)
	}
}

func TestMaintenanceHoursAreAPartOfTheDay(t *testing.T) {
	t.Parallel()
	shanghai, err := time.LoadLocation("Asia/Shanghai")
	if err != nil {
		t.Skip("no time zone data")
	}
	hours := MaintenanceHours{From: 0, To: 6 * time.Hour, Location: shanghai}
	for at, want := range map[string]bool{
		"2026-12-09T16:30:00Z": true,  // 00:30 in Shanghai
		"2026-12-09T21:59:00Z": true,  // 05:59
		"2026-12-09T22:00:00Z": false, // 06:00
		"2026-12-09T08:00:00Z": false, // 16:00
	} {
		moment, _ := time.Parse(time.RFC3339, at)
		if got := hours.contains(moment); got != want {
			t.Fatalf("%s in 00:00–06:00 Asia/Shanghai = %v, want %v", at, got, want)
		}
	}
	if (MaintenanceHours{}).contains(time.Now()) {
		t.Fatal("empty hours contain a time")
	}
}

// Without FOUNDRY_MAINTENANCE_HOURS the hours are in the owner's own
// timezone, as their assistant knows it, else in the server's.
func TestMaintenanceHoursFollowTheOwnersTimezone(t *testing.T) {
	t.Parallel()
	db, ctx := newTestStore(t), context.Background()
	defaults := MaintenanceHours{From: 0, To: 6 * time.Hour}
	if hours, source := db.resolveMaintenanceHours(ctx, defaults); hours.Location != nil || source != "the server's zone" {
		t.Fatalf("without an owner = %s (%s); want the server's zone", hours, source)
	}
	owner, err := db.CreateUser(ctx, store.NewUser{Username: "owner", DisplayName: "Owner", Role: store.RoleAdmin, PasswordHash: "x"})
	if err != nil {
		t.Fatal(err)
	}
	agent, err := db.CreatePersonalAgent(ctx, store.PersonalAgent{UserID: owner.ID, Name: "Home", WorkspaceID: "ws_home", HomeDeviceID: "dev_a"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.FillPersonalAgentTimezone(ctx, agent.ID, "Asia/Shanghai"); err != nil {
		t.Fatal(err)
	}
	hours, source := db.resolveMaintenanceHours(ctx, defaults)
	if hours.Location == nil || hours.Location.String() != "Asia/Shanghai" || source != "the owner's timezone" {
		t.Fatalf("with the owner in Shanghai = %s (%s)", hours, source)
	}
	if got := hours.String(); got != "00:00–06:00 Asia/Shanghai" {
		t.Fatalf("logged as %q", got)
	}
	configured := MaintenanceHours{From: time.Hour, To: 6 * time.Hour, Location: time.UTC}
	db.maintenance = &configured
	if hours, source := db.resolveMaintenanceHours(ctx, defaults); hours != configured || source != "FOUNDRY_MAINTENANCE_HOURS" {
		t.Fatalf("with FOUNDRY_MAINTENANCE_HOURS = %s (%s)", hours, source)
	}
}
