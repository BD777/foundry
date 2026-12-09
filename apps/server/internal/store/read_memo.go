package store

import (
	"context"
	"errors"
	"sync"
)

// ReadMemo answers a read repeated within one read-only request from the
// first answer. Listing data for the Web asks the same facts once per row
// (a workspace, an assistant, a credential), and after a restart those
// repeats filled the read pool while devices reconnected (DEV-399,
// CHAT-9). The store keeps payloads here only for reads on its read pool,
// never inside a transaction or on the writer.
type ReadMemo struct {
	mu      sync.Mutex
	entries map[string]readMemoEntry
}

type readMemoEntry struct {
	value any
	err   error
}

// readMemoLimit bounds the entries one request keeps.
const readMemoLimit = 2000

type readMemoKey struct{}

// WithReadMemo gives ctx a memo for the reads of one read-only request.
func WithReadMemo(ctx context.Context) context.Context {
	return context.WithValue(ctx, readMemoKey{}, &ReadMemo{entries: map[string]readMemoEntry{}})
}

// ReadMemoFrom is ctx's memo, nil without one.
func ReadMemoFrom(ctx context.Context) *ReadMemo {
	memo, _ := ctx.Value(readMemoKey{}).(*ReadMemo)
	return memo
}

// Forget drops what the memo holds: the request is about to write.
func (m *ReadMemo) Forget() {
	if m == nil {
		return
	}
	m.mu.Lock()
	clear(m.entries)
	m.mu.Unlock()
}

// Remember answers key from the memo, or from load, kept for the next ask
// while the memo has room. An answer and ErrNotFound are kept; any other
// failure (a busy database, a canceled read) is not, so asking again
// reads again. A nil memo always loads.
func (m *ReadMemo) Remember(key string, load func() (any, error)) (any, error) {
	if m == nil {
		return load()
	}
	m.mu.Lock()
	entry, ok := m.entries[key]
	m.mu.Unlock()
	if ok {
		return entry.value, entry.err
	}
	value, err := load()
	if err != nil && !errors.Is(err, ErrNotFound) {
		return value, err
	}
	m.mu.Lock()
	if len(m.entries) < readMemoLimit {
		m.entries[key] = readMemoEntry{value, err}
	}
	m.mu.Unlock()
	return value, err
}
