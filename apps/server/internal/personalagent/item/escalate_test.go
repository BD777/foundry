package item

import (
	"testing"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

func TestEscalate(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC)
	ago := func(d time.Duration) time.Time { return now.Add(-d) }
	attention := func(reason, since string) Activity {
		return Activity{Tier: TierAttention, Reason: reason, Since: since}
	}
	failed := attention(ReasonHolderFailed, "t1")
	running := Activity{Tier: TierRunning, Reason: ReasonHolderRunning}
	quiet := Activity{Tier: TierQuiet, Reason: ReasonWaitingExternal}
	told := Escalation{Reason: ReasonHolderFailed, Since: "t1", SignaledAt: ago(time.Minute), Signals: 1, SignalWindowStart: ago(time.Minute)}
	cases := []struct {
		name     string
		previous Activity
		current  Activity
		history  Escalation
		want     Action
	}{
		{"quiet never escalates", quiet, quiet, Escalation{}, Action{}},
		{"the person's turn never escalates", Activity{}, Activity{Tier: TierYou, Reason: ReasonRequest}, Escalation{}, Action{}},
		{"running never escalates", Activity{}, running, Escalation{}, Action{}},
		{"entering attention tells the follower", quiet, failed, Escalation{},
			Action{Kind: ActSignal, Reason: ReasonHolderFailed, Since: "t1", NewEpisode: true}},
		{"the same episode is told once", failed, failed, told, Action{}},
		{"the follower's turn keeps the episode", failed, running, told, Action{}},
		{"still in attention after the follower's turn asks the person", running, attention(ReasonHolderFailed, "t2"), told,
			Action{Kind: ActNeedsYou, Reason: ReasonHolderFailed, Since: "t1"}},
		{"a recorded follower turn asks the person", failed, failed, Escalation{Reason: ReasonHolderFailed, Since: "t1", SignaledAt: ago(5 * time.Minute), FollowerTurnEndedAt: ago(time.Minute)},
			Action{Kind: ActNeedsYou, Reason: ReasonHolderFailed, Since: "t1"}},
		{"a follower turn before the signal does not count", failed, failed, Escalation{Reason: ReasonHolderFailed, Since: "t1", SignaledAt: ago(time.Minute), FollowerTurnEndedAt: ago(5 * time.Minute)}, Action{}},
		{"no follower turn within the bound asks the person", failed, failed, Escalation{Reason: ReasonHolderFailed, Since: "t1", SignaledAt: ago(NeedsYouAfter)},
			Action{Kind: ActNeedsYou, Reason: ReasonHolderFailed, Since: "t1"}},
		{"an open entry is not opened again", failed, failed, Escalation{Reason: ReasonHolderFailed, Since: "t1", SignaledAt: ago(2 * time.Hour), NeedsYouOpen: true}, Action{}},
		{"an open entry stays while the since moves", running, attention(ReasonHolderFailed, "t3"), Escalation{Reason: ReasonHolderFailed, Since: "t1", SignaledAt: ago(time.Minute), NeedsYouOpen: true}, Action{}},
		{"settling resolves the open entry", failed, quiet, Escalation{Reason: ReasonHolderFailed, Since: "t1", SignaledAt: ago(time.Minute), NeedsYouOpen: true},
			Action{Kind: ActSettle, Reason: ReasonHolderFailed, Since: "t1"}},
		{"settling is remembered once", failed, quiet, told, Action{Kind: ActSettle, Reason: ReasonHolderFailed, Since: "t1"}},
		{"a settled episode stays settled", quiet, quiet, Escalation{Reason: ReasonHolderFailed, Since: "t1", SignaledAt: ago(time.Minute), SettledAt: ago(time.Second)}, Action{}},
		{"back for the told reason asks the person", quiet, attention(ReasonClaimedWorkingIdle, "t2"),
			Escalation{Reason: ReasonClaimedWorkingIdle, Since: "t1", SignaledAt: ago(5 * time.Minute), SettledAt: ago(3 * time.Minute)},
			Action{Kind: ActNeedsYou, Reason: ReasonClaimedWorkingIdle, Since: "t2", NewEpisode: true}},
		{"back for the told reason an hour later tells the follower again", quiet, attention(ReasonClaimedWorkingIdle, "t2"),
			Escalation{Reason: ReasonClaimedWorkingIdle, Since: "t1", SignaledAt: ago(2 * time.Hour), SettledAt: ago(time.Hour)},
			Action{Kind: ActSignal, Reason: ReasonClaimedWorkingIdle, Since: "t2", NewEpisode: true}},
		{"a new reason tells the follower and resolves the old entry", failed, attention(ReasonDispatchCancelled, "t5"),
			Escalation{Reason: ReasonHolderFailed, Since: "t1", SignaledAt: ago(time.Minute), NeedsYouOpen: true, Signals: 1, SignalWindowStart: ago(time.Minute)},
			Action{Kind: ActSignal, Reason: ReasonDispatchCancelled, Since: "t5", NewEpisode: true, ResolvePrevious: true}},
		{"a spent budget asks the person instead", failed, attention(ReasonDispatchCancelled, "t5"),
			Escalation{Reason: ReasonHolderFailed, Since: "t1", SignaledAt: ago(time.Minute), Signals: SignalBudget, SignalWindowStart: ago(30 * time.Minute)},
			Action{Kind: ActNeedsYou, Reason: ReasonDispatchCancelled, Since: "t5", NewEpisode: true}},
		{"an aged budget is spent no more", failed, attention(ReasonDispatchCancelled, "t5"),
			Escalation{Reason: ReasonHolderFailed, Since: "t1", SignaledAt: ago(time.Minute), Signals: SignalBudget, SignalWindowStart: ago(RepeatWindow)},
			Action{Kind: ActSignal, Reason: ReasonDispatchCancelled, Since: "t5", NewEpisode: true}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := Escalate(tc.previous, tc.current, tc.history, now); got != tc.want {
				t.Fatalf("Escalate = %+v, want %+v", got, tc.want)
			}
		})
	}
}

// Following the decisions through Apply never tells a follower twice nor
// asks the person twice for one stretch of attention, however often the item
// is looked at.
func TestEscalateLoopTellsOnceThenAsksOnce(t *testing.T) {
	t.Parallel()
	start := time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC)
	var history Escalation
	previous := Activity{Tier: TierQuiet}
	signals, asks := 0, 0
	look := func(current Activity, at time.Time) {
		action := Escalate(previous, current, history, at)
		switch action.Kind {
		case ActSignal:
			signals++
		case ActNeedsYou:
			asks++
		}
		history = history.Apply(action, at)
		previous = current
	}
	idle := func(since string) Activity {
		return Activity{Tier: TierAttention, Reason: ReasonClaimedWorkingIdle, Since: since}
	}
	for minute := range 30 {
		at := start.Add(time.Duration(minute) * time.Minute)
		switch {
		case minute < 3:
			look(idle("t0"), at)
		case minute < 5:
			look(Activity{Tier: TierRunning, Reason: ReasonHolderRunning}, at)
		case minute < 7:
			look(Activity{Tier: TierQuiet, Reason: ReasonPaused}, at)
		default:
			look(idle("t1"), at)
		}
	}
	if signals != 1 || asks != 1 || !history.NeedsYouOpen {
		t.Fatalf("signals=%d asks=%d history=%+v, want one each and an open entry", signals, asks, history)
	}
	look(Activity{Tier: TierQuiet, Reason: ReasonWaitingExternal}, start.Add(31*time.Minute))
	if history.NeedsYouOpen || history.SettledAt.IsZero() {
		t.Fatalf("settled history = %+v", history)
	}
}

func TestRecheckAt(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC)
	ended := now.Add(-30 * time.Second).Format(time.RFC3339Nano)
	working := Facts{Item: store.PersonalAgentListItem{Status: store.PersonalAgentItemOpen, Owner: store.PersonalAgentItemOwnerAssistant,
		Plan: &store.PersonalAgentItemPlan{Progress: "working"}}, Holder: &Holder{SessionID: "s", Status: "completed", EndedAt: ended}}
	current := DeriveActivity(working, now)
	if current.Tier != TierQuiet {
		t.Fatalf("activity within the grace = %+v", current)
	}
	if at := RecheckAt(working, current, Escalation{}, now); !at.Equal(now.Add(WorkingIdleAfter - 30*time.Second)) {
		t.Fatalf("recheck = %s", at)
	}
	signaled := Escalation{Reason: ReasonHolderFailed, Since: "t", SignaledAt: now.Add(-time.Minute)}
	if at := RecheckAt(Facts{}, Activity{Tier: TierAttention, Reason: ReasonHolderFailed, Since: "t"}, signaled, now); !at.Equal(signaled.SignaledAt.Add(NeedsYouAfter)) {
		t.Fatalf("recheck of a told follower = %s", at)
	}
	if at := RecheckAt(Facts{}, Activity{Tier: TierQuiet, Reason: ReasonWaitingExternal}, Escalation{}, now); !at.IsZero() {
		t.Fatalf("a quiet item rechecks at %s", at)
	}
}

// A helper that ended just now keeps a working item quiet: the claim counts
// from the latest turn that ended, the holder's or a helper's.
func TestClaimedWorkingIdleCountsFromTheLatestEndedTurn(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC)
	f := Facts{Item: store.PersonalAgentListItem{Status: store.PersonalAgentItemOpen, Owner: store.PersonalAgentItemOwnerAssistant,
		Plan: &store.PersonalAgentItemPlan{Progress: "working"}},
		Holder:  &Holder{SessionID: "h", Status: "completed", EndedAt: now.Add(-time.Hour).Format(time.RFC3339Nano)},
		Helpers: []Helper{{SessionID: "x", Status: "completed", EndedAt: now.Add(-10 * time.Second).Format(time.RFC3339Nano)}}}
	if activity := DeriveActivity(f, now); activity.Tier != TierQuiet {
		t.Fatalf("activity right after a helper ended = %+v", activity)
	}
	if activity := DeriveActivity(f, now.Add(3*time.Minute)); activity.Reason != ReasonClaimedWorkingIdle {
		t.Fatalf("activity after the grace = %+v", activity)
	}
}

// PA-37: Foundry speaks for an item only where its conversation cannot.
func TestFoundrySpeaksOnlyWhereTheConversationCannot(t *testing.T) {
	for _, c := range []struct {
		reason string
		told   bool
		want   bool
	}{
		{ReasonHolderFailed, true, true},
		{ReasonDeviceOffline, true, true},
		{ReasonClaimedWorkingIdle, false, true},
		{ReasonClaimedWorkingIdle, true, false},
		{ReasonHelperStuck, true, false},
		{ReasonHelperFailed, true, false},
		{ReasonDispatchFailed, true, false},
		{ReasonDispatchCancelled, true, false},
	} {
		if got := FoundrySpeaks(c.reason, c.told); got != c.want {
			t.Errorf("FoundrySpeaks(%s, told %v) = %v, want %v", c.reason, c.told, got, c.want)
		}
	}
}
