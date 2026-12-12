package sqlitestore

import (
	"context"
	"path/filepath"
	"testing"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// A rollout stored with "devices": null reads back with an empty list, so a
// reader that counts its devices does not fail.
func TestStoredRolloutWithoutDevicesReadsAnEmptyList(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	db, err := OpenTestTemplate(filepath.Join(t.TempDir(), "rollout.db"), Options{})
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	repo, err := db.CreateSkillRepository(ctx, store.SkillRepository{URL: "https://example.com/skills.git", Label: "example/skills", Mode: "bundle"}, "user_a")
	if err != nil {
		t.Fatal(err)
	}
	if err := db.SetBundleRollout(ctx, repo.ID, &store.SkillBundleRollout{ID: "rol_1", State: store.RolloutDone}); err != nil {
		t.Fatal(err)
	}
	repos, err := db.ListSkillRepositories(ctx)
	if err != nil {
		t.Fatal(err)
	}
	for _, listed := range repos {
		if listed.ID != repo.ID {
			continue
		}
		if listed.Rollout == nil || listed.Rollout.Devices == nil {
			t.Fatalf("rollout devices = %#v, want an empty list", listed.Rollout)
		}
		return
	}
	t.Fatalf("repository %s not listed", repo.ID)
}
