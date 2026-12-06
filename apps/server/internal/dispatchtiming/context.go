package dispatchtiming

import (
	"context"
	"time"
)

type observerKey struct{}

func Observe(ctx context.Context, record func(Point)) context.Context {
	return context.WithValue(ctx, observerKey{}, record)
}

func Start(ctx context.Context, phase string) func() {
	record, ok := ctx.Value(observerKey{}).(func(Point))
	if !ok {
		return func() {}
	}
	started := time.Now()
	return func() { record(Elapsed(phase, started)) }
}
