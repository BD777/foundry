package item

import "time"

// Escalation (DEV-422): what Foundry does when an item needs attention and
// nobody is on it. The item's live follower is told first, as a fact; if the
// item is still in attention for the same reason after the follower had its
// turn (or after NeedsYouAfter without one), the person gets a Needs you
// entry for it. Leaving attention for a settled tier (quiet, the person's
// turn, closed) resolves that entry. An episode is one stretch of attention
// for one reason, keyed (item, reason, since) by when it began, so the same
// episode never escalates twice.

// NeedsYouAfter bounds how long a told follower has before the person is
// asked, when no turn of the follower ended meanwhile.
const NeedsYouAfter = 10 * time.Minute

// RepeatWindow is how long a told reason stays told: an item that comes back
// to attention for the same reason within it, after it settled or its
// follower had a turn, goes to the person instead of the follower again.
const RepeatWindow = time.Hour

// SignalBudget caps the followers told for one item within RepeatWindow,
// whatever the reasons: past it, the person is asked instead.
const SignalBudget = 3

// Escalation is what was done about an item's attention so far (stored per
// item). A zero Escalation is an item never escalated.
type Escalation struct {
	// Reason and Since key the current episode; Reason is "" with none.
	Reason string
	Since  string
	// SignaledAt is when the follower was told of the episode; zero when it
	// went to the person without one.
	SignaledAt time.Time
	// FollowerTurnEndedAt is when a turn of the told follower that started
	// after SignaledAt ended.
	FollowerTurnEndedAt time.Time
	// SettledAt is when the item left attention for a settled tier after the
	// episode began; zero while it has not.
	SettledAt time.Time
	// NeedsYouOpen says the episode's Needs you entry is open.
	NeedsYouOpen bool
	// Signals counts the followers told since SignalWindowStart.
	Signals           int
	SignalWindowStart time.Time
}

// ActionKind is what Escalate decides.
type ActionKind string

const (
	// ActNone: nothing to do.
	ActNone ActionKind = ""
	// ActSignal: tell the item's live follower (or start a new item
	// conversation when the holder failed or is gone) and begin the episode.
	ActSignal ActionKind = "signal"
	// ActNeedsYou: open the episode's Needs you entry for the person.
	ActNeedsYou ActionKind = "needs_you"
	// ActSettle: the item left attention; resolve the episode's entry if it
	// is open and remember when it settled.
	ActSettle ActionKind = "settle"
)

// Action is Escalate's decision. Reason and Since key the episode it acts on
// (the Needs you entry's key); NewEpisode says they start a new one, and
// ResolvePrevious that the previous episode's open entry is resolved first.
type Action struct {
	Kind            ActionKind
	Reason          string
	Since           string
	NewEpisode      bool
	ResolvePrevious bool
}

// Escalate decides what to do about an item whose activity was previous at
// the last look and is current now, given what was done so far.
//
//   - running: someone works on it; the episode waits (the told follower's
//     turn shows as running).
//   - quiet, you or closed: it settled; an open entry is resolved.
//   - attention, a reason not told within RepeatWindow (or a reason whose
//     since moved after the told one aged out): a new episode; the follower is
//     told, or the person asked when SignalBudget is spent.
//   - attention, the told reason back after it settled or after the
//     follower's turn: the person is asked (a new episode when it had
//     settled, keyed by its new since).
//   - attention, the told episode, its follower's turn ended (or previous
//     was running), or NeedsYouAfter passed: the person is asked once.
func Escalate(previous, current Activity, history Escalation, now time.Time) Action {
	switch current.Tier {
	case TierRunning:
		return Action{}
	case TierAttention:
	default:
		if history.Reason != "" && (history.NeedsYouOpen || history.SettledAt.IsZero()) {
			return Action{Kind: ActSettle, Reason: history.Reason, Since: history.Since}
		}
		return Action{}
	}
	told := history.Reason == current.Reason && !history.SignaledAt.IsZero() && now.Sub(history.SignaledAt) < RepeatWindow
	same := history.Reason == current.Reason && history.Since == current.Since
	if !told && !same {
		action := Action{Kind: ActSignal, Reason: current.Reason, Since: current.Since, NewEpisode: true, ResolvePrevious: history.NeedsYouOpen}
		if history.signalsWithin(now) >= SignalBudget {
			action.Kind = ActNeedsYou
		}
		return action
	}
	if !history.SettledAt.IsZero() && !same {
		// It settled and came back for the reason its follower was told of.
		return Action{Kind: ActNeedsYou, Reason: current.Reason, Since: current.Since, NewEpisode: true, ResolvePrevious: history.NeedsYouOpen}
	}
	if history.NeedsYouOpen {
		return Action{}
	}
	if history.SignaledAt.IsZero() {
		// The person was asked without telling anyone, and that entry was
		// resolved while the episode went on.
		return Action{}
	}
	followerHadTurn := history.FollowerTurnEndedAt.After(history.SignaledAt) || previous.Tier == TierRunning || !history.SettledAt.IsZero()
	if followerHadTurn || now.Sub(history.SignaledAt) >= NeedsYouAfter {
		return Action{Kind: ActNeedsYou, Reason: history.Reason, Since: history.Since}
	}
	return Action{}
}

// FoundrySpeaks says whether Foundry tells the person of an episode itself
// (PA-37): its conversation cannot speak (its turn failed, its computer is
// offline) or none was told of it. Otherwise the item's conversation, told
// of it, reports to the person itself; the episode still counts as escalated.
func FoundrySpeaks(reason string, followerTold bool) bool {
	return !followerTold || reason == ReasonHolderFailed || reason == ReasonDeviceOffline
}

// signalsWithin counts the followers told within RepeatWindow of now.
func (e Escalation) signalsWithin(now time.Time) int {
	if e.SignalWindowStart.IsZero() || now.Sub(e.SignalWindowStart) >= RepeatWindow {
		return 0
	}
	return e.Signals
}

// Apply is the escalation after action was carried out at now.
func (e Escalation) Apply(action Action, now time.Time) Escalation {
	switch action.Kind {
	case ActNone:
		return e
	case ActSettle:
		e.NeedsYouOpen = false
		if e.SettledAt.IsZero() {
			e.SettledAt = now
		}
		return e
	}
	if action.NewEpisode {
		signaledAt := e.SignaledAt
		if action.Kind == ActNeedsYou && e.Reason != action.Reason {
			signaledAt = time.Time{}
		}
		e = Escalation{Reason: action.Reason, Since: action.Since, SignaledAt: signaledAt,
			Signals: e.Signals, SignalWindowStart: e.SignalWindowStart}
	}
	switch action.Kind {
	case ActSignal:
		if e.signalsWithin(now) == 0 {
			e.Signals, e.SignalWindowStart = 0, now
		}
		e.Signals++
		e.SignaledAt, e.FollowerTurnEndedAt = now, time.Time{}
	case ActNeedsYou:
		e.NeedsYouOpen = true
	}
	return e
}

// RecheckAt is when the item's activity may change, or its escalation fall
// due, with no new event: an item claiming work with nothing running turns to
// attention WorkingIdleAfter after the last turn ended; a told follower's
// NeedsYouAfter runs out. Zero for neither.
func RecheckAt(f Facts, current Activity, history Escalation, now time.Time) time.Time {
	var at time.Time
	if current.Tier == TierAttention && history.Reason == current.Reason && !history.NeedsYouOpen && !history.SignaledAt.IsZero() {
		at = history.SignaledAt.Add(NeedsYouAfter)
	}
	if current.Tier == TierQuiet && current.Reason == ReasonPaused && f.Item.Plan != nil && f.Item.Plan.Progress == "working" {
		if since, ok := parse(f.lastEnded()); ok {
			if due := since.Add(WorkingIdleAfter); due.After(now) && (at.IsZero() || due.Before(at)) {
				at = due
			}
		}
	}
	return at
}
