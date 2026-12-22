// Package itemwatch is the one item escalator (DEV-422): it hears what can
// change an item's activity (its holder's and helpers' sessions, its
// dispatched steps, Needs you entries, the item itself, computers coming and
// going), derives the activity of only the items concerned, gathered over a
// short burst, and carries out what personalagent/item.Escalate decides: tell
// the item's follower, ask the person, or resolve that request. A slow sweep
// catches what no event announced. Its state per item is
// store.PersonalAgentItemEscalation; the activity and the actions are the
// assistant's (Items, Actions), so the package knows no session, notice or
// Needs you wording.
//
// Dependencies: store and personalagent/item only.
package itemwatch

import (
	"context"
	"log"
	"sync"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/personalagent/item"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// Look is one item as the escalator sees it now.
type Look struct {
	store.PersonalAgentItemRef
	UserID string
	// Gone: the item was deleted.
	Gone     bool
	Facts    item.Facts
	Activity item.Activity
	// IdleKey, when set, says the item is quiet with its work not moving for
	// a long while; it names that stretch (the time its work last moved), so
	// its idle fact goes once.
	IdleKey string
}

// Items derives the activity of items: the assistant's batched loader.
type Items interface {
	Look(ctx context.Context, refs []store.PersonalAgentItemRef, now time.Time) (map[store.PersonalAgentItemRef]Look, error)
}

// Actions carry out the escalator's decisions.
type Actions interface {
	// Signal tells the item's follower of its attention (or starts a new
	// item conversation for it) and names the session told, "" while the
	// fact waits on the item.
	Signal(ctx context.Context, look Look, action item.Action) (string, error)
	// TellPerson tells the person of the episode action keys, as Foundry.
	TellPerson(ctx context.Context, look Look, action item.Action) error
	// ResolveNeedsYou resolves the episode's Needs you entry (reason,
	// since), one recorded before PA-37.
	ResolveNeedsYou(ctx context.Context, ref store.PersonalAgentItemRef, reason, since, detail string) error
	// IdleFact tells the item's follower that its work has not moved.
	IdleFact(ctx context.Context, look Look) error
}

// Store keeps the escalator's state.
type Store interface {
	store.PersonalAgentItemEscalationStore
}

// Defaults of a Watcher's timing.
const (
	DefaultCoalesce   = 3 * time.Second
	DefaultSweepEvery = 5 * time.Minute
)

// Watcher gathers changes and escalates the items they concern. A nil
// Watcher hears nothing (a service built without one).
type Watcher struct {
	store   Store
	items   Items
	actions Actions
	// Coalesce is how long changes gather before the items are looked at;
	// SweepEvery how often every watched item is.
	Coalesce   time.Duration
	SweepEvery time.Duration
	// Now is the escalator's clock (tests move it).
	Now func() time.Time

	mu       sync.Mutex
	refs     map[store.PersonalAgentItemRef]bool
	sessions map[string]bool
	users    map[string]bool
	due      map[store.PersonalAgentItemRef]time.Time
	kick     chan struct{}
	// run serializes looks: a sweep and a flush never act on one item at once.
	run sync.Mutex
}

// New is a Watcher over st, deriving with items and acting through actions.
func New(st Store, items Items, actions Actions) *Watcher {
	return &Watcher{store: st, items: items, actions: actions, Coalesce: DefaultCoalesce, SweepEvery: DefaultSweepEvery,
		Now: time.Now, refs: map[store.PersonalAgentItemRef]bool{}, sessions: map[string]bool{}, users: map[string]bool{},
		due: map[store.PersonalAgentItemRef]time.Time{}, kick: make(chan struct{}, 1)}
}

func (w *Watcher) wake() {
	select {
	case w.kick <- struct{}{}:
	default:
	}
}

// ItemsChanged: the items changed (an edit, a claim, a step's status).
func (w *Watcher) ItemsChanged(refs ...store.PersonalAgentItemRef) {
	if w == nil {
		return
	}
	w.mu.Lock()
	for _, ref := range refs {
		if ref.ItemID != "" {
			w.refs[ref] = true
		}
	}
	w.mu.Unlock()
	w.wake()
}

// SessionsChanged: the sessions started, ended, were blocked or moved; the
// items they hold or help with are looked at.
func (w *Watcher) SessionsChanged(sessionIDs ...string) {
	if w == nil {
		return
	}
	w.mu.Lock()
	for _, id := range sessionIDs {
		if id != "" {
			w.sessions[id] = true
		}
	}
	w.mu.Unlock()
	w.wake()
}

// FollowerTurnEnded: a turn of sessionID that started at startedAt ended at
// endedAt; an item whose follower it told counts that turn.
func (w *Watcher) FollowerTurnEnded(ctx context.Context, sessionID, startedAt, endedAt string) {
	if w == nil {
		return
	}
	refs, err := w.store.NotePersonalAgentFollowerTurn(ctx, sessionID, startedAt, endedAt)
	if err != nil {
		log.Printf("item watch: note turn of %s: %v", sessionID, err)
	}
	w.ItemsChanged(refs...)
	w.SessionsChanged(sessionID)
}

// UserChanged: the person's Needs you entries changed; their escalated items
// are looked at (an entry of theirs settles an item's attention).
func (w *Watcher) UserChanged(userID string) {
	if w == nil || userID == "" {
		return
	}
	w.mu.Lock()
	w.users[userID] = true
	w.mu.Unlock()
	w.wake()
}

// Run gathers changes and looks at what they concern every Coalesce, at the
// due rechecks, and at every watched item every SweepEvery, until ctx ends.
func (w *Watcher) Run(ctx context.Context) {
	if w == nil {
		return
	}
	ticker := time.NewTicker(w.Coalesce)
	defer ticker.Stop()
	sweep := time.NewTicker(w.SweepEvery)
	defer sweep.Stop()
	w.Sweep(ctx)
	for {
		select {
		case <-ctx.Done():
			return
		case <-sweep.C:
			w.Sweep(ctx)
		case <-w.kick:
			// Gather the burst: wait the rest of the interval.
			select {
			case <-ctx.Done():
				return
			case <-time.After(w.Coalesce):
			}
			w.Flush(ctx)
		case <-ticker.C:
			w.Flush(ctx)
		}
	}
}

// Flush looks at the items the gathered changes concern and the rechecks
// that fell due, now.
func (w *Watcher) Flush(ctx context.Context) {
	if w == nil {
		return
	}
	now := w.Now()
	w.mu.Lock()
	refs, sessions, users := w.refs, w.sessions, w.users
	w.refs, w.sessions, w.users = map[store.PersonalAgentItemRef]bool{}, map[string]bool{}, map[string]bool{}
	for ref, at := range w.due {
		if !at.After(now) {
			refs[ref] = true
			delete(w.due, ref)
		}
	}
	w.mu.Unlock()
	if len(sessions) > 0 {
		ids := make([]string, 0, len(sessions))
		for id := range sessions {
			ids = append(ids, id)
		}
		watched, err := w.store.PersonalAgentItemsOfSessions(ctx, ids)
		if err != nil {
			log.Printf("item watch: items of %d sessions: %v", len(ids), err)
		}
		for _, watch := range watched {
			refs[watch.PersonalAgentItemRef] = true
		}
	}
	for userID := range users {
		watched, err := w.store.EscalatedPersonalAgentItems(ctx, userID)
		if err != nil {
			log.Printf("item watch: escalated items of %s: %v", userID, err)
		}
		for _, watch := range watched {
			refs[watch.PersonalAgentItemRef] = true
		}
	}
	if len(refs) == 0 {
		return
	}
	list := make([]store.PersonalAgentItemRef, 0, len(refs))
	for ref := range refs {
		list = append(list, ref)
	}
	w.Look(ctx, list)
}

// Sweep looks at every watched item: open assistant-owned ones and those in
// an open episode. It catches what no change announced (a lost event, a
// restart) and runs the idle backstop.
func (w *Watcher) Sweep(ctx context.Context) {
	if w == nil {
		return
	}
	watched, err := w.store.WatchedPersonalAgentItems(ctx)
	if err != nil {
		if ctx.Err() == nil {
			log.Printf("item watch: sweep: %v", err)
		}
		return
	}
	refs := make([]store.PersonalAgentItemRef, 0, len(watched))
	for _, watch := range watched {
		refs = append(refs, watch.PersonalAgentItemRef)
	}
	for start := 0; start < len(refs) && ctx.Err() == nil; start += 200 {
		w.Look(ctx, refs[start:min(start+200, len(refs))])
	}
}

// Look derives the items' activity now and escalates each as Escalate says.
func (w *Watcher) Look(ctx context.Context, refs []store.PersonalAgentItemRef) {
	if len(refs) == 0 {
		return
	}
	w.run.Lock()
	defer w.run.Unlock()
	now := w.Now()
	looks, err := w.items.Look(ctx, refs, now)
	if err != nil {
		log.Printf("item watch: look at %d items: %v", len(refs), err)
		return
	}
	states, err := w.store.PersonalAgentItemEscalations(ctx, refs)
	if err != nil {
		log.Printf("item watch: read escalations: %v", err)
		return
	}
	for _, ref := range refs {
		look, found := looks[ref]
		if !found {
			continue
		}
		state, stored := states[ref]
		w.escalate(ctx, look, state, stored, now)
	}
}

func (w *Watcher) escalate(ctx context.Context, look Look, state store.PersonalAgentItemEscalation, stored bool, now time.Time) {
	ref := look.PersonalAgentItemRef
	if look.Gone {
		look.Activity = item.Activity{Tier: item.TierQuiet, Reason: item.ReasonClosed}
	}
	history := historyOf(state)
	previous := item.Activity{Tier: state.PreviousTier, Reason: state.PreviousReason}
	action := item.Escalate(previous, look.Activity, history, now)
	if action.ResolvePrevious || (action.Kind == item.ActSettle && history.NeedsYouOpen) {
		detail := "item_left_attention"
		if action.ResolvePrevious {
			detail = "item_attention_changed"
		}
		if err := w.actions.ResolveNeedsYou(ctx, ref, history.Reason, history.Since, detail); err != nil {
			log.Printf("item watch %s: resolve %s: %v", ref.ItemID, history.Reason, err)
			return
		}
	}
	follower := state.FollowerSessionID
	switch action.Kind {
	case item.ActSignal:
		told, err := w.actions.Signal(ctx, look, action)
		if err != nil {
			log.Printf("item watch %s: tell its follower of %s: %v", ref.ItemID, action.Reason, err)
			return
		}
		follower = told
		log.Printf("item watch %s: %s since %s: told %q", ref.ItemID, action.Reason, action.Since, told)
	case item.ActNeedsYou:
		told := follower != "" && !history.SignaledAt.IsZero() && history.Reason == action.Reason
		if !item.FoundrySpeaks(action.Reason, told) {
			log.Printf("item watch %s: %s since %s: left to %s, which was told", ref.ItemID, action.Reason, action.Since, follower)
			break
		}
		if err := w.actions.TellPerson(ctx, look, action); err != nil {
			log.Printf("item watch %s: tell the person of %s: %v", ref.ItemID, action.Reason, err)
			return
		}
		log.Printf("item watch %s: %s since %s: told the person", ref.ItemID, action.Reason, action.Since)
	}
	next := history.Apply(action, now)
	changed := action.Kind != item.ActNone
	if look.IdleKey != "" && look.IdleKey != state.IdleFactFor && action.Kind == item.ActNone && !look.Gone {
		if err := w.actions.IdleFact(ctx, look); err != nil {
			log.Printf("item watch %s: idle fact: %v", ref.ItemID, err)
		} else {
			state.IdleFactFor, changed = look.IdleKey, true
		}
	}
	if stored && (previous.Tier != look.Activity.Tier || previous.Reason != look.Activity.Reason) {
		changed = true
	}
	if changed {
		saved := stateOf(next, state)
		saved.PersonalAgentItemRef, saved.UserID = ref, look.UserID
		saved.PreviousTier, saved.PreviousReason = look.Activity.Tier, look.Activity.Reason
		if action.Kind == item.ActSignal {
			saved.FollowerSessionID = follower
		}
		if err := w.store.SavePersonalAgentItemEscalation(ctx, saved); err != nil {
			log.Printf("item watch %s: save: %v", ref.ItemID, err)
		}
	}
	if !look.Gone {
		w.recheck(ref, item.RecheckAt(look.Facts, look.Activity, next, now))
	}
}

func (w *Watcher) recheck(ref store.PersonalAgentItemRef, at time.Time) {
	if at.IsZero() {
		return
	}
	w.mu.Lock()
	if current, found := w.due[ref]; !found || at.Before(current) {
		w.due[ref] = at
	}
	w.mu.Unlock()
}

func parseTime(value string) time.Time {
	at, _ := time.Parse(time.RFC3339Nano, value)
	return at
}

func formatTime(at time.Time) string {
	if at.IsZero() {
		return ""
	}
	return at.UTC().Format(time.RFC3339Nano)
}

func historyOf(state store.PersonalAgentItemEscalation) item.Escalation {
	return item.Escalation{Reason: state.Reason, Since: state.Since, SignaledAt: parseTime(state.SignaledAt),
		FollowerTurnEndedAt: parseTime(state.FollowerTurnEndedAt), SettledAt: parseTime(state.SettledAt),
		NeedsYouOpen: state.NeedsYouOpen, Signals: state.Signals, SignalWindowStart: parseTime(state.SignalWindowStart)}
}

// stateOf is history as stored, over the fields history does not keep.
func stateOf(history item.Escalation, state store.PersonalAgentItemEscalation) store.PersonalAgentItemEscalation {
	state.Reason, state.Since = history.Reason, history.Since
	state.SignaledAt, state.FollowerTurnEndedAt = formatTime(history.SignaledAt), formatTime(history.FollowerTurnEndedAt)
	state.SettledAt, state.NeedsYouOpen = formatTime(history.SettledAt), history.NeedsYouOpen
	state.Signals, state.SignalWindowStart = history.Signals, formatTime(history.SignalWindowStart)
	return state
}
