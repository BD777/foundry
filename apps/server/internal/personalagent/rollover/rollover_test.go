package rollover_test

import (
	"testing"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/personalagent/rollover"
)

func TestDecide(t *testing.T) {
	at := time.Date(2026, 11, 29, 12, 0, 0, 0, time.UTC)
	quiet := at.Add(-5 * time.Hour)
	recent := at.Add(-time.Hour)
	cases := []struct {
		name    string
		session rollover.Session
		reason  string
	}{
		{"recent", rollover.Session{LastActive: recent}, ""},
		{"quiet", rollover.Session{LastActive: quiet}, rollover.Idle},
		{"quiet with open work", rollover.Session{LastActive: quiet, OpenWork: true}, ""},
		{"running", rollover.Session{LastActive: quiet, Running: true, Handoff: rollover.Assistant}, ""},
		{"full context", rollover.Session{LastActive: recent, ContextTokens: rollover.MaxContextTokens}, rollover.ContextFull},
		{"full context with open work", rollover.Session{LastActive: recent, OpenWork: true, ContextTokens: rollover.MaxContextTokens + 1}, rollover.ContextFull},
		{"under the limit", rollover.Session{LastActive: recent, ContextTokens: rollover.MaxContextTokens - 1}, ""},
		{"asked for", rollover.Session{LastActive: recent, OpenWork: true, Handoff: rollover.Assistant}, rollover.Assistant},
		{"the person asked", rollover.Session{LastActive: recent, Handoff: rollover.Person}, rollover.Person},
	}
	for _, c := range cases {
		got := rollover.Decide(rollover.DefaultIdleMinutes, c.session, at)
		if got.Reason != c.reason || got.New != (c.reason != "") {
			t.Errorf("%s: %+v", c.name, got)
		}
		if c.reason == rollover.Idle && got.Idle != 5*time.Hour {
			t.Errorf("%s: idle %s", c.name, got.Idle)
		}
	}
	if got := rollover.Decide(0, rollover.Session{LastActive: quiet}, at); got.New {
		t.Errorf("idle 0 split: %+v", got)
	}
}
