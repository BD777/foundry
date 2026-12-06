package dispatchtiming

import "time"

type Hop struct {
	InputID    string `json:"inputId"`
	DispatchID string `json:"dispatchId,omitempty"`
	Clock      string `json:"clock"`
	From       string `json:"from"`
	To         string `json:"to"`
	DurationMs *int64 `json:"durationMs"`
	MinMs      *int64 `json:"minMs,omitempty"`
	MaxMs      *int64 `json:"maxMs,omitempty"`
}

var milestones = map[string]bool{
	"inbox.receipt": true, "inbox.dequeue": true, "inbox.claimed": true, "inbox.input_committed": true,
	"signal.steer": true, "operation.receipt": true, "operation.drain": true, "operation.target_start": true,
	"operation.target_created": true, "device.payload": true, "device.queue": true, "device.started": true,
	"worker.accepted": true, "worker.scheduled": true, "native.prompt_submit": true, "native.first_output": true,
}

// Hops measures consecutive milestones within an input and clock. The
// cross-clock queue-to-accept interval is explicitly unknown.
func Hops(spans []Span) []Hop {
	type hopKey struct{ input, dispatch, clock string }
	last := make(map[hopKey]Span)
	var out []Hop
	queued := make(map[hopKey]time.Time)
	for _, span := range spans {
		if span.Phase == "device.queue" {
			queued[hopKey{span.InputID, span.DispatchID, "server"}] = span.At
		}
	}
	for _, span := range spans {
		if !milestones[span.Phase] {
			continue
		}
		key := hopKey{span.InputID, span.DispatchID, span.Clock}
		// Server admission points precede an assigned dispatch identity.
		if key.clock == "server" {
			key.dispatch = ""
		}
		if prior, ok := last[key]; ok {
			elapsed := span.At.Sub(prior.At).Milliseconds()
			out = append(out, Hop{InputID: span.InputID, DispatchID: span.DispatchID, Clock: span.Clock, From: prior.Phase, To: span.Phase, DurationMs: &elapsed})
		}
		last[key] = span
		if span.Phase == "worker.accepted" {
			hop := Hop{InputID: span.InputID, DispatchID: span.DispatchID, Clock: "cross-host", From: "device.queue", To: span.Phase}
			at := queued[hopKey{span.InputID, span.DispatchID, "server"}]
			if offset := span.ClockOffset; offset != nil && !at.IsZero() {
				raw := span.At.Sub(at).Milliseconds()
				minimum := max(0, raw-offset.MaxMs)
				maximum := max(minimum, raw-offset.MinMs)
				hop.MinMs, hop.MaxMs = &minimum, &maximum
			}
			out = append(out, hop)
		}
	}
	return out
}
