package sqlitestore

import (
	"testing"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

func TestArchiveTargetIndexMatchesBySessionOrNativeThreadInReadOrder(t *testing.T) {
	t.Parallel()
	row := func(session, provider, native, device string) archiveTargetRow {
		return archiveTargetRow{sessionID: session, provider: provider, nativeID: native, target: store.NativeArchiveTarget{DeviceID: device}}
	}
	index := newArchiveTargetIndex([]archiveTargetRow{
		row("a", "claude", "n1", "d1"),
		row("b", "claude", "n2", "d2"),
		row("a", "claude", "n1", "d3"),
		row("c", "claude", "n1", "d4"),
		row("c", "codex", "n1", "d5"),
	})
	devices := func(id, provider, native string) []string {
		out := []string{}
		for _, target := range index.matching(id, provider, native) {
			out = append(out, target.DeviceID)
		}
		return out
	}
	for _, c := range []struct {
		id, provider, native string
		want                 []string
	}{
		{"a", "claude", "n1", []string{"d1", "d3", "d4"}}, // named by session a and by thread claude/n1, once each
		{"b", "claude", "n2", []string{"d2"}},
		{"c", "codex", "x", []string{"d4", "d5"}},
		{"z", "claude", "n9", []string{}},
	} {
		got := devices(c.id, c.provider, c.native)
		if len(got) != len(c.want) {
			t.Fatalf("%s: %v, want %v", c.id, got, c.want)
		}
		for i := range got {
			if got[i] != c.want[i] {
				t.Fatalf("%s: %v, want %v", c.id, got, c.want)
			}
		}
	}
}
