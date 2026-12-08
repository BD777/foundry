package httpapi

import (
	"context"
	"slices"
	"sync"
	"testing"
	"time"
)

// A burst of workspace changes (a device reconnecting reports each of its
// workspaces) rewrites the assistants' project files once, for all of them;
// a change during a rewrite gets one more pass, never none (DEV-395).
func TestProjectFileWritesCoalesceBursts(t *testing.T) {
	t.Parallel()
	var mu sync.Mutex
	var passes [][]string
	inPass := make(chan struct{})
	release := make(chan struct{})
	writes := &projectFileWrites{
		delay: 50 * time.Millisecond,
		write: func(_ context.Context, workspaces []string) {
			mu.Lock()
			passes = append(passes, workspaces)
			first := len(passes) == 1
			mu.Unlock()
			if first {
				close(inPass)
				<-release
			}
		},
		spawn: func(fn func()) bool { go fn(); return true },
	}
	ctx := context.Background()
	for range 10 {
		for _, ws := range []string{"ws_b", "ws_a", "ws_c"} {
			writes.mark(ctx, ws)
		}
	}
	select {
	case <-inPass:
	case <-time.After(5 * time.Second):
		t.Fatal("no rewrite after the burst")
	}
	// A change while the first pass runs.
	writes.mark(ctx, "ws_d")
	writes.mark(ctx, "ws_a")
	close(release)
	deadline := time.Now().Add(5 * time.Second)
	for {
		mu.Lock()
		got := slices.Clone(passes)
		mu.Unlock()
		if len(got) == 2 {
			if !slices.Equal(got[0], []string{"ws_a", "ws_b", "ws_c"}) || !slices.Equal(got[1], []string{"ws_a", "ws_d"}) {
				t.Fatalf("passes = %v, want one for the burst and one for the changes during it", got)
			}
			break
		}
		if len(got) > 2 || time.Now().After(deadline) {
			t.Fatalf("passes = %v, want 2", got)
		}
		time.Sleep(10 * time.Millisecond)
	}
	// Idle again: a later change starts a new pass.
	time.Sleep(200 * time.Millisecond)
	writes.mark(ctx, "ws_e")
	deadline = time.Now().Add(5 * time.Second)
	for {
		mu.Lock()
		n := len(passes)
		mu.Unlock()
		if n == 3 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("a change after the passes ended was never written (%d passes)", n)
		}
		time.Sleep(10 * time.Millisecond)
	}
}
