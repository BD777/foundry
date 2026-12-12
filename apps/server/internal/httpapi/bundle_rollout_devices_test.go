package httpapi

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// A rollout with no devices is answered with an empty list, not null: the
// Skill library counts them.
func TestRolloutWithoutDevicesIsAnsweredAsAnEmptyList(t *testing.T) {
	t.Parallel()
	server := NewServer(newTestStore(t))
	repos := []store.SkillRepository{{ID: "repo_a", Rollout: &store.SkillBundleRollout{ID: "rol_a", State: store.RolloutDone, Devices: []store.SkillBundleRolloutDevice{}}}}
	named := server.withBundleDeviceNames(context.Background(), repos, accessScope{all: true, admin: true})
	encoded, err := json.Marshal(named[0].Rollout)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(encoded), `"devices":[]`) {
		t.Fatalf("rollout = %s, want devices []", encoded)
	}
}
