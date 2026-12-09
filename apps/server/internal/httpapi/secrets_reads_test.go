package httpapi

import (
	"context"
	"fmt"
	"sync/atomic"
	"testing"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// secretLookups counts single credential lookups.
type secretLookups struct {
	Backend
	lookups atomic.Int32
}

func (s *secretLookups) HasSecret(ctx context.Context, id string) (bool, error) {
	s.lookups.Add(1)
	return s.Backend.HasSecret(ctx, id)
}

// Marking which device profiles hold a server credential reads the stored
// credentials once, not once per profile (DEV-399: every Web data read
// marked all 49 of dev's profiles, one read each).
func TestServerCredentialOverlayReadsOnce(t *testing.T) {
	t.Parallel()
	backing := newSecretTestStore(t)
	counter := &secretLookups{Backend: backing}
	server := NewServer(counter)
	ctx := context.Background()
	if err := server.sealProfileCredential(ctx, "dev_1", "prof_3", "relay-key"); err != nil {
		t.Fatal(err)
	}
	profiles := []store.AgentProfileProjection{}
	for index := range 10 {
		profiles = append(profiles, store.AgentProfileProjection{ID: fmt.Sprintf("prof_%d", index), DeviceID: "dev_1"})
	}
	counter.lookups.Store(0)
	profiles = server.overlayServerCredential(ctx, profiles)
	if got := counter.lookups.Load(); got != 0 {
		t.Fatalf("looked up %d credentials one by one for %d profiles; want one read of them all", got, len(profiles))
	}
	for index, profile := range profiles {
		if profile.ServerCredential != (index == 3) {
			t.Fatalf("profile %s marked %v", profile.ID, profile.ServerCredential)
		}
	}
}

// Marking which server profiles hold a credential reads the stored
// credentials once for the whole list, not once per profile (DEV-399:
// per profile and device, it was the read pool's busiest caller after a
// restart once the device-profile overlay read once).
func TestServerProfileCredentialsReadOnce(t *testing.T) {
	t.Parallel()
	backing := newSecretTestStore(t)
	counter := &secretLookups{Backend: backing}
	server := NewServer(counter)
	ctx := context.Background()
	if err := server.sealServerProfileCredential(ctx, "prof_2", "relay-key"); err != nil {
		t.Fatal(err)
	}
	profiles := []store.ProfileDefinition{}
	for index := range 8 {
		profiles = append(profiles, store.ProfileDefinition{ID: fmt.Sprintf("prof_%d", index)})
	}
	counter.lookups.Store(0)
	profiles = server.overlayProfileCredentials(ctx, profiles)
	if got := counter.lookups.Load(); got != 0 {
		t.Fatalf("looked up %d credentials one by one for %d profiles; want one read of them all", got, len(profiles))
	}
	for index, profile := range profiles {
		if profile.HasCredential != (index == 2) {
			t.Fatalf("profile %s HasCredential %v", profile.ID, profile.HasCredential)
		}
	}
}
