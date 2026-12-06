// Package dispatchtiming records best-effort, content-free Assistant diagnostics.
package dispatchtiming

import (
	"slices"
	"sync"
	"time"
)

const retention = 30 * time.Minute

type Link struct {
	InputID       string `json:"inputId"`
	SourceInputID string `json:"sourceInputId,omitempty"`
	InboxID       string `json:"inboxId,omitempty"`
	ItemID        string `json:"itemId,omitempty"`
	SignalID      string `json:"signalId,omitempty"`
	OperationID   string `json:"operationId,omitempty"`
	SessionID     string `json:"sessionId,omitempty"`
	DispatchID    string `json:"dispatchId,omitempty"`
}

type Counts struct {
	InputTokens      *int64 `json:"inputTokens,omitempty"`
	OutputTokens     *int64 `json:"outputTokens,omitempty"`
	CacheReadTokens  *int64 `json:"cacheReadTokens,omitempty"`
	CacheWriteTokens *int64 `json:"cacheWriteTokens,omitempty"`
	FirstDeltaMs     *int64 `json:"firstDeltaMs,omitempty"`
	Estimated        bool   `json:"estimated,omitempty"`
}

type Point struct {
	Phase      string    `json:"phase"`
	At         time.Time `json:"at"`
	DurationMs *int64    `json:"durationMs,omitempty"`
	Bytes      *int      `json:"bytes,omitempty"`
	Reason     string    `json:"reason,omitempty"`
	RequestID  string    `json:"requestId,omitempty"`
	Usage      *Counts   `json:"usage,omitempty"`
}

type Span struct {
	Link
	Point
	Clock         string  `json:"clock"`
	ClockOffset   *Offset `json:"clockOffset,omitempty"`
	WorkerVersion string  `json:"workerVersion,omitempty"`
	NativeVersion string  `json:"nativeVersion,omitempty"`
}

// Offset bounds the Worker's wall clock minus the Server's wall clock.
type Offset struct {
	MinMs int64 `json:"minMs"`
	MaxMs int64 `json:"maxMs"`
}

type source struct {
	owner    string
	span     Span
	bound    bool
	device   string
	recorded time.Time
}

// Recorder keeps a fixed number of observations across the server. Recording
// skips contention, including during reads. Nothing here can delay a receipt
// or make a session fail, and nothing survives a Server restart.
type Recorder struct {
	mu       sync.Mutex
	ring     []source
	next     int
	inputs   map[key]source
	sessions map[string]source
	devices  map[deviceKey]source
}

type key struct{ owner, input string }
type deviceKey struct{ device, session, input, dispatch string }

func (e source) deviceKey() deviceKey {
	return deviceKey{e.device, e.span.SessionID, e.span.InputID, e.span.DispatchID}
}

func New(capacity int) *Recorder {
	return &Recorder{ring: make([]source, capacity), inputs: make(map[key]source), sessions: make(map[string]source), devices: make(map[deviceKey]source)}
}

func (r *Recorder) append(e source) {
	old := r.ring[r.next]
	oldKey := key{old.owner, old.span.InputID}
	if old.bound && r.inputs[oldKey].recorded == old.recorded {
		delete(r.inputs, oldKey)
	}
	if old.bound && old.span.SessionID != "" && r.sessions[old.span.SessionID].recorded == old.recorded {
		delete(r.sessions, old.span.SessionID)
	}
	if old.device != "" && r.devices[old.deviceKey()].recorded == old.recorded {
		delete(r.devices, old.deviceKey())
	}
	r.ring[r.next] = e
	r.next = (r.next + 1) % len(r.ring)
	if e.bound {
		r.inputs[key{e.owner, e.span.InputID}] = e
		if e.device != "" {
			r.devices[e.deviceKey()] = e
		}
		if e.span.SessionID != "" {
			r.sessions[e.span.SessionID] = e
		}
	}
}

func Mark(phase string) Point { return Point{Phase: phase, At: time.Now()} }

func Elapsed(phase string, start time.Time) Point {
	ms := time.Since(start).Milliseconds()
	return Point{Phase: phase, At: start, DurationMs: &ms}
}

// Record writes a Server observation. Bind registers the input so later
// layers can recognize it without a database read.
func (r *Recorder) Record(owner string, link Link, point Point, bind bool) {
	if r == nil || owner == "" || link.InputID == "" || !r.mu.TryLock() {
		return
	}
	defer r.mu.Unlock()
	// A repeated receipt or reconciliation must not overwrite the active device.
	bind = bind && r.inputs[key{owner, link.InputID}].device == ""
	r.append(source{owner: owner, span: Span{Link: link, Point: point, Clock: "server"}, bound: bind, recorded: time.Now()})
}

func (r *Recorder) BindDevice(owner, input, session, dispatch, device string, point Point) bool {
	if r == nil || !r.mu.TryLock() {
		return false
	}
	defer r.mu.Unlock()
	e, ok := r.inputs[key{owner, input}]
	if !ok || time.Since(e.recorded) > retention {
		return false
	}
	e.span.SessionID, e.span.DispatchID = session, dispatch
	e.device, e.span.Point, e.recorded = device, point, time.Now()
	r.append(e)
	return true
}

func (r *Recorder) Active(session string) (string, Link) {
	if r == nil || !r.mu.TryLock() {
		return "", Link{}
	}
	defer r.mu.Unlock()
	e := r.sessions[session]
	if time.Since(e.recorded) > retention {
		return "", Link{}
	}
	return e.owner, e.span.Link
}

func (r *Recorder) End(session, input, dispatch string) {
	if r == nil || !r.mu.TryLock() {
		return
	}
	defer r.mu.Unlock()
	active := r.sessions[session].span
	if dispatch == "" {
		dispatch = input
	}
	if active.InputID == input && active.DispatchID == dispatch {
		delete(r.sessions, session)
	}
}

func (r *Recorder) Worker(device, session, input, dispatch, workerVersion, nativeVersion string, sentAt, receivedAt time.Time, points []Point) {
	if r == nil || !r.mu.TryLock() {
		return
	}
	defer r.mu.Unlock()
	k := deviceKey{device, session, input, dispatch}
	e, ok := r.devices[k]
	if !ok || time.Since(e.recorded) > retention {
		return
	}
	// Causality gives clock-offset bounds without trusting network symmetry:
	// the device accepts after Server preparation, and sends before receipt.
	for _, point := range points {
		if point.Phase == "worker.accepted" && !sentAt.IsZero() && !sentAt.Before(point.At) {
			lower := sentAt.Sub(receivedAt).Milliseconds() - 1
			upper := point.At.Sub(e.recorded).Milliseconds() + 1
			if lower <= upper {
				e.span.ClockOffset = &Offset{MinMs: lower, MaxMs: upper}
				r.devices[k] = e
			}
			break
		}
	}
	for _, point := range points {
		span := Span{Link: e.span.Link, Point: point, Clock: device, ClockOffset: e.span.ClockOffset,
			WorkerVersion: workerVersion, NativeVersion: nativeVersion}
		r.append(source{owner: e.owner, span: span, recorded: receivedAt})
	}
}

func (r *Recorder) Timeline(owner, inbox, session, input string) []Span {
	r.mu.Lock()
	cutoff := time.Now().Add(-retention)
	var spans []Span
	for _, e := range r.ring {
		if e.owner == owner && e.recorded.After(cutoff) {
			spans = append(spans, e.span)
		}
	}
	r.mu.Unlock()
	// An input can occur in a historical receipt and in a later signal
	// or operation. Follow explicit input edges only, never item or session
	// membership, which would pull in unrelated turns.
	seed := make(map[string]bool)
	edges := make(map[string][]string)
	for _, span := range spans {
		if (inbox != "" && span.InboxID == inbox) ||
			(session != "" && span.SessionID == session && (input == "" || span.InputID == input)) {
			seed[span.InputID] = true
		}
		if src := span.SourceInputID; src != "" && src != span.InputID {
			edges[src] = append(edges[src], span.InputID)
			edges[span.InputID] = append(edges[span.InputID], src)
		}
	}
	var pending []string
	for id := range seed {
		pending = append(pending, id)
	}
	for len(pending) > 0 {
		id := pending[len(pending)-1]
		pending = pending[:len(pending)-1]
		for _, next := range edges[id] {
			if !seed[next] {
				seed[next] = true
				pending = append(pending, next)
			}
		}
	}
	result := make([]Span, 0)
	for _, span := range spans {
		if seed[span.InputID] {
			result = append(result, span)
		}
	}
	slices.SortStableFunc(result, func(a, b Span) int { return orderedAt(a).Compare(orderedAt(b)) })
	return result
}

// orderedAt uses the center of the bounds for display order only. The
// original timestamps and bounds stay available on the response.
func orderedAt(span Span) time.Time {
	if offset := span.ClockOffset; offset != nil {
		return span.At.Add(-time.Duration((offset.MinMs+offset.MaxMs)/2) * time.Millisecond)
	}
	return span.At
}

// RecordInput attaches an observation to an already tracked dispatch input.
func (r *Recorder) RecordInput(owner, input, session string, point Point) {
	if r == nil || !r.mu.TryLock() {
		return
	}
	defer r.mu.Unlock()
	e, ok := r.inputs[key{owner, input}]
	if !ok || time.Since(e.recorded) > retention {
		return
	}
	link := e.span.Link
	link.SessionID = session
	r.append(source{owner: owner, span: Span{Link: link, Point: point, Clock: "server"}, recorded: time.Now()})
}
