package httpapi

import (
	"bytes"
	"context"
	"encoding/json"
	"log"
	"sync"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// What a device's reconnect costs the store (CHAT-38). After a restart
// every device connects again within seconds; each hello, workspace
// registration and first heartbeat used to write what the store already
// held and start its follow-up work at the same moment as every other
// device's, which queued the writer and the read pool for ~40 s.

// runtimeStateRefresh: a worker sample that differs from the saved one
// only in when it was taken and in its resource readings is saved at most
// this often. A change of mode, limit, turns or hold is saved at once.
const runtimeStateRefresh = 2 * time.Minute

// runtimeStates remembers, per device, the sample last saved.
type runtimeStates struct {
	mu    sync.Mutex
	saved map[string]store.DeviceRuntimeState
}

// sameAdmission reports whether two samples say the same about admission:
// all but the time taken and the resource readings.
func sameAdmission(a, b store.DeviceRuntimeState) bool {
	a.CapturedAt, b.CapturedAt = "", ""
	a.Signals, b.Signals = store.DeviceResourceSignals{}, store.DeviceResourceSignals{}
	// As JSON: a stored sample read back has empty lists where a new one
	// may have none.
	left, errLeft := json.Marshal(a)
	right, errRight := json.Marshal(b)
	return errLeft == nil && errRight == nil && bytes.Equal(left, right)
}

// runtimeStateCurrent reports whether saved still stands for next: the same
// admission, taken less than runtimeStateRefresh before.
func runtimeStateCurrent(saved, next store.DeviceRuntimeState) bool {
	savedAt, err := time.Parse(time.RFC3339Nano, saved.CapturedAt)
	if err != nil {
		return false
	}
	nextAt, err := time.Parse(time.RFC3339Nano, next.CapturedAt)
	if err != nil {
		return false
	}
	age := nextAt.Sub(savedAt)
	return age >= 0 && age < runtimeStateRefresh && sameAdmission(saved, next)
}

// keepRuntimeState saves the sample a heartbeat carried unless the saved
// one still stands for it. A device this server has not saved for yet
// (the first heartbeat after a restart) is compared with the stored one on
// the read pool.
func (h *DaemonHub) keepRuntimeState(ctx context.Context, deviceID string, state store.DeviceRuntimeState) {
	recorder, ok := h.store.(store.DeviceRuntimeStateStore)
	if !ok {
		return
	}
	h.runtimeStates.mu.Lock()
	saved, known := h.runtimeStates.saved[deviceID]
	h.runtimeStates.mu.Unlock()
	if !known {
		if stored, found, err := recorder.DeviceRuntimeState(ctx, deviceID); err == nil && found {
			saved, known = stored, true
		}
	}
	if known && runtimeStateCurrent(saved, state) {
		h.rememberRuntimeState(deviceID, saved)
		return
	}
	if err := recorder.SaveDeviceRuntimeState(ctx, deviceID, state); err != nil {
		log.Printf("daemon %s runtime state not kept: %v", deviceID, err)
		return
	}
	h.rememberRuntimeState(deviceID, state)
}

func (h *DaemonHub) rememberRuntimeState(deviceID string, state store.DeviceRuntimeState) {
	h.runtimeStates.mu.Lock()
	defer h.runtimeStates.mu.Unlock()
	if h.runtimeStates.saved == nil {
		h.runtimeStates.saved = map[string]store.DeviceRuntimeState{}
	}
	h.runtimeStates.saved[deviceID] = state
}

// connectSpreadStep is how far apart the follow-up work of devices that
// connect together starts: the k-th device of a burst starts it k steps
// after the first. A device that connects alone starts at once. Package
// tests, whose devices connect within moments, set it to zero unless they
// test it (testing_server_test.go).
var connectSpreadStep = 2 * time.Second

// connectSpread hands out, to devices connecting in a burst, the moments
// their non-urgent follow-up work (skill scans and checks, connector and
// extension reads, digests, item files) starts. Session delivery, claims
// and recovery never wait for it.
type connectSpread struct {
	mu   sync.Mutex
	step time.Duration
	next time.Time
	// turns is when each device's follow-up work of its latest hello starts.
	turns map[string]time.Time
}

// begin gives the device that said hello at now its turn: now, or one step
// after the turn handed out last, whichever is later.
func (s *connectSpread) begin(deviceID string, now time.Time) time.Time {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.next.Before(now) {
		s.next = now
	}
	turn := s.next
	s.next = s.next.Add(s.step)
	if s.turns == nil {
		s.turns = map[string]time.Time{}
	}
	for id, at := range s.turns {
		if at.Before(now) {
			delete(s.turns, id)
		}
	}
	s.turns[deviceID] = turn
	return turn
}

// turn is when the device's follow-up work starts; zero for at once.
func (s *connectSpread) turn(deviceID string) time.Time {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.turns[deviceID]
}

// afterConnectSpread runs work once the device's turn in a connect burst
// comes (connectSpread.begin, on its hello), unless ctx (the connection)
// ends first. When the turn has come, work runs at once in the caller, as
// it did before there were turns; work that lasts starts its own goroutine.
func (h *DaemonHub) afterConnectSpread(ctx context.Context, deviceID string, work func()) {
	wait := time.Until(h.connectSpread.turn(deviceID))
	if wait <= 0 {
		work()
		return
	}
	if ctx == nil {
		ctx = context.Background()
	}
	h.work.Go(func() {
		timer := time.NewTimer(wait)
		defer timer.Stop()
		select {
		case <-timer.C:
		case <-ctx.Done():
			return
		case <-h.work.ctx.Done():
			return
		}
		work()
	})
}

// devicePresencePruneEvery is how often connecting devices prune presence
// older than the window; every hello used to.
const devicePresencePruneEvery = time.Hour

type presencePrune struct {
	mu   sync.Mutex
	last time.Time
}

// due reports whether a prune should run now, and if so records it.
func (p *presencePrune) due(now time.Time) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	if !p.last.IsZero() && now.Sub(p.last) < devicePresencePruneEvery {
		return false
	}
	p.last = now
	return true
}
