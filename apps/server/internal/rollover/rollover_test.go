package rollover_test

import (
	"testing"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/rollover"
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
		{"full context, unknown window", rollover.Session{LastActive: recent, ContextTokens: 150_000}, rollover.ContextFull},
		{"full context with open work", rollover.Session{LastActive: recent, OpenWork: true, ContextTokens: 150_001}, rollover.ContextFull},
		{"under the limit, unknown window", rollover.Session{LastActive: recent, ContextTokens: 149_999}, ""},
		{"1M window at 173K goes on", rollover.Session{LastActive: recent, ContextTokens: 173_397, ContextWindow: 1_000_000}, ""},
		{"1M window under half", rollover.Session{LastActive: recent, ContextTokens: 499_999, ContextWindow: 1_000_000}, ""},
		{"1M window at half", rollover.Session{LastActive: recent, ContextTokens: 500_000, ContextWindow: 1_000_000}, rollover.ContextFull},
		{"200K window under three quarters", rollover.Session{LastActive: recent, ContextTokens: 149_999, ContextWindow: 200_000}, ""},
		{"200K window at three quarters", rollover.Session{LastActive: recent, ContextTokens: 150_000, ContextWindow: 200_000}, rollover.ContextFull},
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

func TestContextLimitFollowsTheWindow(t *testing.T) {
	for window, want := range map[int64]int64{
		0:         150_000, // unknown: as before DEV-428
		200_000:   150_000,
		400_000:   300_000,
		511_999:   383_999,
		512_000:   256_000,
		1_000_000: 500_000,
		1_048_576: 524_288, // Gemini
	} {
		if got := rollover.ContextLimit(window); got != want {
			t.Errorf("ContextLimit(%d) = %d, want %d", window, got, want)
		}
	}
}

// An item's conversation is one matter: five quiet hours do not end it; the
// home's do (DEV-428).
func TestAnItemConversationNeverBreaksOnQuiet(t *testing.T) {
	at := time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC)
	quiet := rollover.Session{LastActive: at.Add(-5 * time.Hour), ContextTokens: 60_000, ContextWindow: 1_000_000}
	if got := rollover.Decide(rollover.IdleMinutes(true), quiet, at); got.New {
		t.Fatalf("item idle 5h: %+v", got)
	}
	if got := rollover.Decide(rollover.IdleMinutes(false), quiet, at); !got.New || got.Reason != rollover.Idle {
		t.Fatalf("home idle 5h: %+v", got)
	}
	full := quiet
	full.ContextTokens = 500_000
	if got := rollover.Decide(rollover.IdleMinutes(true), full, at); got.Reason != rollover.ContextFull {
		t.Fatalf("item at its size limit: %+v", got)
	}
}
