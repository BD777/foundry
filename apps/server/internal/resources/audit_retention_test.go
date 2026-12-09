package resources_test

import (
	"slices"
	"testing"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// The audit of compute operations (agents' bulk runs and transfers on build
// machines) is kept 7 days; the rest, such as computer-use actions on a
// person's screen, 30 days (DEV-399: 234k of dev's 237k audit rows in 30
// days were compute operations).
func TestComputeAuditIsKeptAWeekAndTheRestAMonth(t *testing.T) {
	t.Parallel()
	f := newLeaseFixture(t)
	record := func(id, resource, op string, age time.Duration) {
		t.Helper()
		if err := f.db.RecordResourceOperation(f.ctx, store.ResourceOperationRecord{
			ID: id, LeaseID: "lease_audit", ResourceID: resource, SourceID: "dev_mac", SessionID: "sess_a",
			Op: op, Status: "ok", StartedAt: f.now.Add(-age).Format(time.RFC3339Nano),
		}); err != nil {
			t.Fatal(err)
		}
	}
	const day = 24 * time.Hour
	record("op_run_recent", "res_compute", "run", 3*day)
	record("op_get_file_recent", "res_compute", "get_file", 6*day)
	record("op_run_old", "res_compute", "run", 8*day)
	record("op_put_files_old", "res_compute", "put_files", 10*day)
	record("op_click_old", f.screen, "click", 10*day)
	record("op_click_expired", f.screen, "click", 31*day)
	if err := f.leases.Cleanup(f.ctx); err != nil {
		t.Fatal(err)
	}
	kept := func(resource string) []string {
		t.Helper()
		records, err := f.db.ListResourceOperations(f.ctx, resource, 100)
		if err != nil {
			t.Fatal(err)
		}
		ids := []string{}
		for _, record := range records {
			ids = append(ids, record.ID)
		}
		slices.Sort(ids)
		return ids
	}
	if got := kept("res_compute"); !slices.Equal(got, []string{"op_get_file_recent", "op_run_recent"}) {
		t.Fatalf("compute audit kept %v; want only the last week's", got)
	}
	if got := kept(f.screen); !slices.Equal(got, []string{"op_click_old"}) {
		t.Fatalf("computer-use audit kept %v; want the last month's", got)
	}
}
