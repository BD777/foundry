package httpapi

import "sync"

// coalesced runs a job at most once at a time: triggers that arrive while
// it waits or runs make it run once more after, so a burst of triggers
// runs it twice at most. A device sends one registration per workspace it
// serves, and each asked for a claim pass over all its workspaces.
type coalesced struct {
	mu      sync.Mutex
	running bool
	again   bool
}

// idle reports whether no run is pending or under way.
func (c *coalesced) idle() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return !c.running
}

// trigger runs job on hub's work group unless a run is already pending,
// which then runs once more. Coalesced jobs of different devices, and of
// one device's claims and queued sends, never wait for each other: none
// shares a slot with work that waits on a device (DEV-399 review).
func (c *coalesced) trigger(hub *DaemonHub, job func()) {
	c.mu.Lock()
	if c.running {
		c.again = true
		c.mu.Unlock()
		return
	}
	c.running = true
	c.mu.Unlock()
	started := hub.work.Go(func() {
		for {
			job()
			c.mu.Lock()
			if !c.again || hub.work.ctx.Err() != nil {
				c.running, c.again = false, false
				c.mu.Unlock()
				return
			}
			c.again = false
			c.mu.Unlock()
		}
	})
	if !started {
		c.mu.Lock()
		c.running, c.again = false, false
		c.mu.Unlock()
	}
}

// queuedDispatch gathers the workspaces whose queued sessions a device's
// registrations ask to send, for one coalesced pass; "" is every workspace
// of the device.
type queuedDispatch struct {
	coalesced
	pendingMu sync.Mutex
	pending   map[string]bool
}

// dispatchQueued sends the device's queued sessions of workspaceID ("" for
// all of its workspaces), coalesced with the other registrations' asks.
func (c *daemonConnection) dispatchQueued(workspaceID string) {
	c.queued.pendingMu.Lock()
	if c.queued.pending == nil {
		c.queued.pending = map[string]bool{}
	}
	c.queued.pending[workspaceID] = true
	c.queued.pendingMu.Unlock()
	c.queued.trigger(c.hub, func() {
		c.queued.pendingMu.Lock()
		pending := c.queued.pending
		c.queued.pending = nil
		c.queued.pendingMu.Unlock()
		if pending[""] {
			c.dispatchQueuedAgentSessions("")
			return
		}
		for workspaceID := range pending {
			c.dispatchQueuedAgentSessions(workspaceID)
		}
	})
}

// askForClaims runs a claim pass (claimAndSend), coalesced with the other
// asks of this device.
func (c *daemonConnection) askForClaims() {
	c.claims.trigger(c.hub, c.claimAndSend)
}
