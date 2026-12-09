package httpapi

import (
	"context"
	"testing"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// A device's reconnect takes up the rollouts that wait for it; a pass that
// finds every device as it was stores and announces nothing, and one that
// moves a device announces it (DEV-399: rollout saves made 24 of 89
// snapshot revisions in the first 11 s after a restart).
func TestARolloutPassThatChangesNothingIsNotAnnounced(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	db := newTestStore(t)
	server := NewServer(db)
	repo, err := db.CreateSkillRepository(ctx, store.SkillRepository{URL: "https://github.com/acme/tools", Label: "github.com/acme/tools", Mode: "bundle"}, "")
	if err != nil {
		t.Fatal(err)
	}
	version, err := db.RecordBundleVersion(ctx, repo.ID, store.SkillBundleVersion{Tag: "1.0.0", Commit: "abc"}, false)
	if err != nil {
		t.Fatal(err)
	}
	rollout := func(offline string) *store.SkillBundleRollout {
		return &store.SkillBundleRollout{
			ID: "rollout_1", Seq: version.Seq, Tag: version.Tag, Trigger: store.BundleUpdateManual,
			State: store.RolloutRolling, CanaryDeviceID: "dev_canary", StartedAt: "2026-12-09T00:00:00Z",
			Devices: []store.SkillBundleRolloutDevice{
				{DeviceID: "dev_canary", State: store.RolloutDeviceUpdated},
				{DeviceID: "dev_away", State: offline},
			},
		}
	}
	if err := db.SetBundleRollout(ctx, repo.ID, rollout(store.RolloutDeviceOffline)); err != nil {
		t.Fatal(err)
	}

	const saved = "invalidate (*rolloutRun).save"
	server.stream.TakeRevisionCauses()
	before := server.stream.Revision()
	server.runBundleRollout(ctx, repo.ID)
	if got := server.stream.Revision() - before; got != 0 {
		t.Fatalf("a pass that changed nothing made %d snapshot revisions (%v), want none", got, server.stream.TakeRevisionCauses())
	}

	if err := db.SetBundleRollout(ctx, repo.ID, rollout(store.RolloutDevicePending)); err != nil {
		t.Fatal(err)
	}
	server.stream.TakeRevisionCauses()
	server.runBundleRollout(ctx, repo.ID)
	if causes := server.stream.TakeRevisionCauses(); causes[saved] != 1 {
		t.Fatalf("a pass that found a device offline: revisions by cause %v, want one invalidation by its save", causes)
	}
	stored, err := db.GetSkillRepository(ctx, repo.ID)
	if err != nil || stored.Rollout == nil || stored.Rollout.Devices[1].State != store.RolloutDeviceOffline || stored.Rollout.State != store.RolloutRolling {
		t.Fatalf("stored rollout = %+v (%v), want the device offline and the rollout rolling", stored.Rollout, err)
	}
}
