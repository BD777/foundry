package sqlitestore

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// A device asks to claim an Issue on every registration, for each of its
// workspaces, and almost always nothing is claimable. That answer comes
// from the read pool, without waiting for the writer (DEV-399: these empty
// claims were the writer's second busiest caller while devices
// reconnected).
func TestEmptyIssueClaimDoesNotWaitForTheWriter(t *testing.T) {
	t.Parallel()
	db := newTestStore(t)
	held := holdWriter(t, db)
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	started := time.Now()
	_, _, err := db.ClaimIssueExecution(ctx, "dev_idle", "ws_idle")
	_ = held.Rollback()
	if !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("claim with nothing claimable = %v after %s; want ErrNotFound without waiting for the writer", err, time.Since(started).Round(time.Millisecond))
	}
}
