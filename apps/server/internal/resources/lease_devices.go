package resources

import (
	"context"
	"log"
	"slices"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
	"github.com/foundry-dev/foundry/apps/server/internal/textcut"
)

// DeviceDisconnected: the device's instances are away (revoked after
// HostOfflineGrace) and the leases its sessions hold are unattended
// (parked after HolderDisconnectGrace). Its agents' own turns are forgotten:
// its worker tells those still running when it connects again.
func (l *Leases) DeviceDisconnected(ctx context.Context, deviceID string) error {
	l.mu.Lock()
	defer l.mu.Unlock()
	now := l.Now().UTC()
	l.hostOffline[deviceID] = now
	for sessionID, device := range l.agentTurns {
		if device == deviceID {
			delete(l.agentTurns, sessionID)
		}
	}
	state, err := l.load(ctx)
	if err != nil {
		return err
	}
	for _, lease := range sortedLive(state) {
		if lease.HolderDeviceID == deviceID && lease.State == store.LeaseActive && lease.HolderOfflineSince == "" {
			lease.HolderOfflineSince = formatTime(now)
			state.touch(lease)
		}
	}
	return l.save(ctx, state)
}

// DeviceConnected: the device is back. Its sessions' leases are attended
// again, and its worker is fenced at every generation the server handed out
// for its instances (a reset still unconfirmed is sent again).
func (l *Leases) DeviceConnected(ctx context.Context, deviceID string) error {
	l.mu.Lock()
	defer l.mu.Unlock()
	delete(l.hostOffline, deviceID)
	state, err := l.load(ctx)
	if err != nil {
		return err
	}
	now := l.Now().UTC()
	for _, lease := range sortedLive(state) {
		if lease.HolderDeviceID == deviceID && lease.HolderOfflineSince != "" {
			lease.HolderOfflineSince = ""
			state.touch(lease)
		}
	}
	for _, fence := range state.fences {
		if fence.SourceID != deviceID {
			continue
		}
		if fence.Resetting || fence.Unconfirmed {
			l.resendReset(state, fence, now)
			continue
		}
		// Fence below the oldest live lease, not past it: shared leases
		// on the instance keep running.
		instance := state.instances[fence.ResourceID]
		generation := fence.Generation
		for _, lease := range state.live[fence.ResourceID] {
			generation = min(generation, lease.Generation)
		}
		state.resets = append(state.resets, resetJob{sourceID: deviceID, request: store.ResourceResetRequest{
			ResourceID: fence.ResourceID, Key: instance.Key, Type: instance.Type, Generation: generation,
			Reason: "device reconnected",
		}})
	}
	for _, leases := range state.pending {
		for _, lease := range leases {
			if lease.SourceID == deviceID {
				l.resendLeaseReset(state, lease, now)
			}
		}
	}
	l.settle(ctx, state, now)
	return l.save(ctx, state)
}

// resendReset asks again for a reset of the whole instance. With live
// leases on it there is nothing to reset: fencing them would end them on
// the device while the server still holds them live.
func (l *Leases) resendReset(state *leaseState, fence *store.ResourceFence, now time.Time) {
	if len(state.live[fence.ResourceID]) > 0 {
		fence = state.fence(fence.ResourceID, fence.SourceID)
		fence.Resetting, fence.Unconfirmed, fence.ResetSince = false, false, ""
		state.sources[fence.SourceID] = true
		return
	}
	instance := state.instances[fence.ResourceID]
	fence = state.fence(fence.ResourceID, fence.SourceID)
	fence.Resetting, fence.Unconfirmed, fence.ResetSince = true, false, formatTime(now)
	state.resets = append(state.resets, resetJob{sourceID: fence.SourceID, request: store.ResourceResetRequest{
		ResourceID: fence.ResourceID, Key: instance.Key, Type: instance.Type, Generation: fence.Generation,
		Reason: nameOr(fence.ResetReason, "reset"),
	}})
	state.sources[fence.SourceID] = true
}

// resendLeaseReset asks again to stop an ended shared lease's commands.
func (l *Leases) resendLeaseReset(state *leaseState, lease *store.ResourceLease, now time.Time) {
	instance := state.instances[lease.ResourceID]
	lease.ResetSince = formatTime(now)
	state.touch(lease)
	state.resets = append(state.resets, resetJob{sourceID: lease.SourceID, request: store.ResourceResetRequest{
		ResourceID: lease.ResourceID, Key: instance.Key, Type: instance.Type, Generation: lease.Generation,
		LeaseOnly: true, Reason: nameOr(lease.EndReason, "reset"),
	}})
}

// ResetDone: the hosting device fenced and reset an instance at
// generation, or stopped the one ended shared lease at generation. An
// error leaves the instance unready until a reset succeeds.
func (l *Leases) ResetDone(ctx context.Context, resourceID string, generation int64, resetErr string) error {
	l.mu.Lock()
	defer l.mu.Unlock()
	state, err := l.load(ctx)
	if err != nil {
		return err
	}
	for _, lease := range state.pending[resourceID] {
		if lease.Generation != generation {
			continue
		}
		if resetErr != "" {
			// Kept pending: Sweep asks again after ResetAckTimeout.
			log.Printf("resource %s: stopping lease %s failed: %s", resourceID, lease.ID, textcut.Excerpt(resetErr, 200))
			return nil
		}
		lease.ResetSince = ""
		state.removePending(lease)
		state.touch(lease)
		now := l.Now().UTC()
		l.settle(ctx, state, now)
		return l.save(ctx, state)
	}
	fence := state.fences[resourceID]
	if fence == nil || fence.Generation != generation || !(fence.Resetting || fence.Unconfirmed) {
		return nil
	}
	fence = state.fence(resourceID, fence.SourceID)
	if resetErr != "" {
		fence.Resetting, fence.Unconfirmed = false, true
		fence.ResetReason = "reset failed: " + textcut.Excerpt(resetErr, 200)
	} else {
		fence.Resetting, fence.Unconfirmed, fence.ResetSince = false, false, ""
	}
	state.sources[fence.SourceID] = true
	now := l.Now().UTC()
	l.settle(ctx, state, now)
	return l.save(ctx, state)
}

// InventoryChanged: a source reported. Leases on instances now gone are
// revoked; instances that became usable go to their waits.
func (l *Leases) InventoryChanged(ctx context.Context, sourceID string) error {
	l.mu.Lock()
	defer l.mu.Unlock()
	state, err := l.load(ctx)
	if err != nil {
		return err
	}
	now := l.Now().UTC()
	for _, lease := range sortedLive(state) {
		if instance, ok := state.instances[lease.ResourceID]; lease.SourceID == sourceID && (!ok || instance.State == store.ResourceGone) {
			l.end(state, lease, store.LeaseRevoked, "the resource is gone from its device", "foundry", now)
		}
	}
	l.settle(ctx, state, now)
	return l.save(ctx, state)
}

// --- timers ------------------------------------------------------------

// Sweep applies what is due: parked leases expire, contended ones are
// preempted, unattended ones park, ones on a device away too long are
// revoked, unconfirmed resets leave their instance unready, waits past
// their retention expire. Run it every few seconds.
func (l *Leases) Sweep(ctx context.Context) error {
	l.mu.Lock()
	defer l.mu.Unlock()
	state, err := l.load(ctx)
	if err != nil {
		return err
	}
	now := l.Now().UTC()
	for _, lease := range sortedLive(state) {
		switch {
		case lease.State == store.LeaseParked && lease.ParkUntil != "" && !parseTime(lease.ParkUntil).After(now):
			l.end(state, lease, store.LeaseExpired, "its holder's turn ended and it was kept as long as allowed", "foundry", now)
		case lease.PreemptAt != "" && !parseTime(lease.PreemptAt).After(now) && l.inflight[lease.ID] == 0:
			l.end(state, lease, store.LeasePreempted, "another session waited for it as long as a holder may keep it", "foundry", now)
		case l.awayTooLong(lease.SourceID, now):
			l.end(state, lease, store.LeaseRevoked, "its device was offline longer than "+l.Config.HostOfflineGrace.String(), "foundry", now)
		case lease.State == store.LeaseActive && lease.HolderOfflineSince != "" &&
			!parseTime(lease.HolderOfflineSince).Add(l.Config.HolderDisconnectGrace).After(now):
			since := parseTime(lease.HolderOfflineSince)
			lease.State = store.LeaseParked
			lease.ParkUntil = l.parkUntil(state, lease, since)
			state.touch(lease)
		case lease.PreemptAt != "" && lease.WarnedAt == "":
			if spec := l.specIn(state, lease); !parseTime(lease.PreemptAt).Add(-spec.PreemptWarning).After(now) {
				lease.WarnedAt = formatTime(now)
				state.touch(lease)
			}
		}
	}
	for _, leases := range state.pending {
		for _, lease := range slices.Clone(leases) {
			// Unconfirmed in time: ask again. Only an exclusive request
			// waits for it; the instance's other leases keep running.
			if l.hostOnline(lease.SourceID) && !parseTime(lease.ResetSince).Add(l.Config.ResetAckTimeout).After(now) {
				l.resendLeaseReset(state, lease, now)
			}
		}
	}
	for _, fence := range state.fences {
		if fence.Resetting && l.hostOnline(fence.SourceID) && fence.ResetSince != "" &&
			!parseTime(fence.ResetSince).Add(l.Config.ResetAckTimeout).After(now) {
			fence = state.fence(fence.ResourceID, fence.SourceID)
			fence.Resetting, fence.Unconfirmed = false, true
			fence.ResetReason = "its device did not confirm the reset within " + l.Config.ResetAckTimeout.String()
			state.sources[fence.SourceID] = true
		}
	}
	for _, wait := range state.waits {
		if wait.State != store.WaitWaiting {
			continue
		}
		if _, calling := l.waiters[wait.ID]; !calling && !parseTime(wait.RetainUntil).After(now) {
			wait.State = store.WaitExpired
			state.touchWait(wait)
		}
	}
	l.settle(ctx, state, now)
	if err := l.save(ctx, state); err != nil {
		return err
	}
	return nil
}

// cleanupEvery is how often Run deletes what the retention lets go.
const cleanupEvery = time.Hour

// Cleanup deletes ended leases and waits, and the audit, past their
// retention. Run calls it on its own, beside the sweeps: a large cleanup
// waits for a quiet writer (sqlitestore), which must hold neither the
// leases' lock nor a request (DEV-399).
func (l *Leases) Cleanup(ctx context.Context) error {
	now := l.Now().UTC()
	if _, err := l.store.DeleteEndedResourceLeases(ctx, now.Add(-l.Config.EndedRetention)); err != nil {
		return err
	}
	if _, err := l.store.DeleteResourceOperations(ctx, now.Add(-l.Config.EndedRetention)); err != nil {
		return err
	}
	if l.Config.ComputeAuditRetention > 0 {
		if _, err := l.store.DeleteResourceOperations(ctx, now.Add(-l.Config.ComputeAuditRetention), computeOperationNames()...); err != nil {
			return err
		}
	}
	return nil
}

func (l *Leases) awayTooLong(sourceID string, now time.Time) bool {
	since, away := l.hostOffline[sourceID]
	return away && !since.Add(l.Config.HostOfflineGrace).After(now)
}

// Run sweeps every interval until ctx ends, and cleans up (Cleanup) once
// at the start and every cleanupEvery beside the sweeps.
func (l *Leases) Run(ctx context.Context, interval time.Duration) {
	cleaned := make(chan struct{})
	go func() {
		defer close(cleaned)
		for {
			if err := l.Cleanup(ctx); err != nil && ctx.Err() == nil {
				log.Printf("resource leases cleanup: %v", err)
			}
			select {
			case <-ctx.Done():
				return
			case <-time.After(cleanupEvery):
			}
		}
	}()
	defer func() { <-cleaned }()
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			if err := l.Sweep(ctx); err != nil && ctx.Err() == nil {
				log.Printf("resource leases sweep: %v", err)
			}
		}
	}
}

// Recover runs once at server start: every device counts as just gone
// (they reconnect within the grace), the holders' sessions are read again
// (a turn that ended while the server was down parks or releases), and
// timers due during the restart are pushed back by RestartGrace.
func (l *Leases) Recover(ctx context.Context) error {
	l.mu.Lock()
	defer l.mu.Unlock()
	state, err := l.load(ctx)
	if err != nil {
		return err
	}
	now := l.Now().UTC()
	grace := formatTime(now.Add(l.Config.RestartGrace))
	for _, fence := range state.fences {
		if l.HostOnline == nil || !l.HostOnline(fence.SourceID) {
			l.hostOffline[fence.SourceID] = now
		}
		if fence.Resetting {
			fence = state.fence(fence.ResourceID, fence.SourceID)
			fence.ResetSince = formatTime(now)
		}
	}
	for _, lease := range sortedLive(state) {
		if l.HostOnline == nil || !l.HostOnline(lease.SourceID) {
			l.hostOffline[lease.SourceID] = now
		}
		info, err := l.Session(ctx, lease.HolderSessionID)
		switch {
		case err != nil:
			l.end(state, lease, store.LeaseReleased, "its session no longer exists", "foundry", now)
			continue
		case info.Status == "failed" || info.Status == "canceled":
			l.end(state, lease, store.LeaseReleased, "its session's turn ended ("+info.Status+") while the server was down", "foundry", now)
			continue
		case !l.inTurn(lease.HolderSessionID, info.Status) && lease.State == store.LeaseActive:
			lease.State = store.LeaseParked
			lease.ParkUntil = l.parkUntil(state, lease, now)
		}
		if lease.ParkUntil != "" && lease.ParkUntil < grace {
			lease.ParkUntil = grace
		}
		if lease.PreemptAt != "" && lease.PreemptAt < grace {
			lease.PreemptAt = grace
		}
		if lease.HolderOfflineSince != "" {
			lease.HolderOfflineSince = formatTime(now)
		}
		state.touch(lease)
	}
	for _, leases := range state.pending {
		for _, lease := range leases {
			lease.ResetSince = formatTime(now)
			state.touch(lease)
		}
	}
	for _, wait := range state.waits {
		if wait.RetainUntil < grace {
			wait.RetainUntil = grace
			state.touchWait(wait)
		}
	}
	l.contention(state, now)
	return l.save(ctx, state)
}
