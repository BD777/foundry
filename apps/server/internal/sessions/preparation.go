package sessions

import (
	"context"
	"time"
)

type preparationObserverKey struct{}

// ObservePreparation places a per-input timing observer on the start/send
// path. The caller decides whether and how to publish the observations.
func ObservePreparation(ctx context.Context, record func(string, time.Time)) context.Context {
	return context.WithValue(ctx, preparationObserverKey{}, record)
}

func StartPreparation(ctx context.Context, phase string) func() {
	record, ok := ctx.Value(preparationObserverKey{}).(func(string, time.Time))
	if !ok {
		return func() {}
	}
	started := time.Now()
	return func() {
		if record != nil {
			record(phase, started)
			record = nil
		}
	}
}
