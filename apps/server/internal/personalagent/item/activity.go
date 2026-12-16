package item

import (
	"cmp"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// Activity is what is happening on an item now (PersonalAgentItem.activity).
type Activity = store.PersonalAgentItemActivity

// Tiers of an Activity, from the most to the least the person is asked.
const (
	TierYou       = "you"
	TierAttention = "attention"
	TierRunning   = "running"
	TierQuiet     = "quiet"
)

// Reasons of an Activity.
const (
	ReasonClosed             = "closed"
	ReasonRequest            = "request"
	ReasonUnreadAnswer       = "unread_answer"
	ReasonPersonOwned        = "person_owned"
	ReasonHelperStuck        = "helper_stuck"
	ReasonHolderRunning      = "holder_running"
	ReasonHelperRunning      = "helper_running"
	ReasonDispatching        = "dispatching"
	ReasonAssistantAnswering = "assistant_answering"
	ReasonHolderFailed       = "holder_failed"
	ReasonHelperFailed       = "helper_failed"
	ReasonDispatchFailed     = "dispatch_failed"
	ReasonDispatchCancelled  = "dispatch_cancelled"
	ReasonDeviceOffline      = "device_offline"
	ReasonClaimedWorkingIdle = "claimed_working_idle"
	ReasonWaitingExternal    = "waiting_external"
	ReasonNotStarted         = "not_started"
	ReasonInReview           = "in_review"
	ReasonPaused             = "paused"
)

// WorkingIdleAfter is how long an item may claim to be working with nothing
// running after its holder's last turn ended.
const WorkingIdleAfter = 2 * time.Minute

// Holder is the session that holds the item.
type Holder struct {
	SessionID string
	// Status is its session's: queued, running, blocked, completed, failed
	// or canceled.
	Status         string
	Archived       bool
	LastTurnFailed bool
	StartedAt      string
	EndedAt        string
	DeviceID       string
	DeviceOnline   bool
}

// Helper is one helper session of the item.
type Helper struct {
	SessionID string
	// Status is its session's (queued, running, blocked, completed, failed,
	// canceled), or asking when its turn ended on an open question.
	Status       string
	StartedAt    string
	EndedAt      string
	StuckSince   string
	DeviceID     string
	DeviceOnline bool
}

// Operation is the item's latest dispatched step.
type Operation struct {
	Status    string
	Reason    string
	UpdatedAt string
	SessionID string
}

// Facts are what DeriveActivity reads of one item, loaded together.
type Facts struct {
	Item      store.PersonalAgentListItem
	Holder    *Holder
	Helpers   []Helper
	Operation *Operation
	// PendingForPerson counts the open requests the person handles;
	// RequestSince is when the oldest of them was asked.
	PendingForPerson int
	RequestSince     string
	// PendingForAssistant counts the open requests the assistant answers.
	PendingForAssistant int
	AnswerUnread        bool
	AnswerAt            string
}

// DeriveActivity is what is happening on the item at now. The first rule that
// holds decides: a closed item is quiet; a request makes it the person's
// turn; a person's own item is quiet; an unread answer with nothing running
// is the person's turn; a stuck helper needs attention; anything running is
// running; then the failures nobody is on; else it is quiet for its progress.
func DeriveActivity(f Facts, now time.Time) Activity {
	it := f.Item
	if it.Status != store.PersonalAgentItemOpen || it.ArchivedAt != "" {
		return Activity{Tier: TierQuiet, Reason: ReasonClosed, Since: cmp.Or(it.ArchivedAt, it.ClosedAt, it.UpdatedAt)}
	}
	if f.PendingForPerson > 0 {
		return Activity{Tier: TierYou, Reason: ReasonRequest, Since: f.RequestSince}
	}
	if it.Owner == store.PersonalAgentItemOwnerPerson {
		return Activity{Tier: TierQuiet, Reason: ReasonPersonOwned, Since: it.UpdatedAt}
	}
	running, isRunning := f.running()
	if f.AnswerUnread && !isRunning {
		activity := Activity{Tier: TierYou, Reason: ReasonUnreadAnswer, Since: f.AnswerAt}
		if f.Holder != nil {
			activity.SessionID = f.Holder.SessionID
		}
		return activity
	}
	for _, helper := range f.Helpers {
		if helper.stuck() {
			return Activity{Tier: TierAttention, Reason: ReasonHelperStuck, Since: helper.StuckSince, SessionID: helper.SessionID, DeviceID: helper.DeviceID}
		}
	}
	if isRunning {
		return running
	}
	if attention, ok := f.attention(now); ok {
		return attention
	}
	return Activity{Tier: TierQuiet, Reason: quietReason(it.Plan), Since: it.UpdatedAt}
}

func active(status string) bool { return store.IsActiveSessionStatus(status) }

// waitsOffline: queued for a computer that is not connected.
func waitsOffline(status string, online bool) bool { return status == "queued" && !online }

func (h Holder) runs() bool {
	return !h.Archived && active(h.Status) && !waitsOffline(h.Status, h.DeviceOnline)
}

func (h Helper) runs() bool { return active(h.Status) && !waitsOffline(h.Status, h.DeviceOnline) }

// stuck: it runs past the person's limit in its current turn.
func (h Helper) stuck() bool {
	if h.StuckSince == "" || !active(h.Status) {
		return false
	}
	return !before(h.StuckSince, h.StartedAt)
}

func (op Operation) dispatching() bool {
	switch op.Status {
	case "pending", "dispatching":
		return true
	case "waiting":
		return op.Reason != "device_offline"
	}
	return false
}

func (f Facts) running() (Activity, bool) {
	if f.Holder != nil && f.Holder.runs() {
		return Activity{Tier: TierRunning, Reason: ReasonHolderRunning, Since: f.Holder.StartedAt, SessionID: f.Holder.SessionID, DeviceID: f.Holder.DeviceID}, true
	}
	for _, helper := range f.Helpers {
		if helper.runs() {
			return Activity{Tier: TierRunning, Reason: ReasonHelperRunning, Since: helper.StartedAt, SessionID: helper.SessionID, DeviceID: helper.DeviceID}, true
		}
	}
	if op := f.Operation; op != nil && op.dispatching() {
		return Activity{Tier: TierRunning, Reason: ReasonDispatching, Since: op.UpdatedAt, SessionID: op.SessionID}, true
	}
	if f.PendingForAssistant > 0 {
		return Activity{Tier: TierRunning, Reason: ReasonAssistantAnswering}, true
	}
	return Activity{}, false
}

// startedAfter reports whether the holder or a helper started a turn after at:
// someone took the item up since.
func (f Facts) startedAfter(at string) bool {
	if f.Holder != nil && before(at, f.Holder.StartedAt) {
		return true
	}
	for _, helper := range f.Helpers {
		if before(at, helper.StartedAt) {
			return true
		}
	}
	return false
}

func (f Facts) attention(now time.Time) (Activity, bool) {
	holder := f.Holder
	if holder != nil && !holder.Archived && holder.LastTurnFailed {
		return Activity{Tier: TierAttention, Reason: ReasonHolderFailed, Since: holder.EndedAt, SessionID: holder.SessionID, DeviceID: holder.DeviceID}, true
	}
	if helper, ok := f.latestEndedHelper(); ok && helper.Status == "failed" && !f.startedAfter(helper.EndedAt) {
		return Activity{Tier: TierAttention, Reason: ReasonHelperFailed, Since: helper.EndedAt, SessionID: helper.SessionID, DeviceID: helper.DeviceID}, true
	}
	if op := f.Operation; op != nil && !f.startedAfter(op.UpdatedAt) {
		switch {
		case op.Status == "failed" || op.Status == "unknown":
			return Activity{Tier: TierAttention, Reason: ReasonDispatchFailed, Since: op.UpdatedAt, SessionID: op.SessionID}, true
		case op.Status == "cancelled" && !deliberateCancel(op.Reason):
			return Activity{Tier: TierAttention, Reason: ReasonDispatchCancelled, Since: op.UpdatedAt, SessionID: op.SessionID}, true
		}
	}
	if offline, ok := f.offline(); ok {
		return offline, true
	}
	if plan := f.Item.Plan; plan != nil && plan.Progress == "working" {
		since := f.lastEnded()
		if at, ok := parse(since); ok && now.Sub(at) > WorkingIdleAfter {
			activity := Activity{Tier: TierAttention, Reason: ReasonClaimedWorkingIdle, Since: since}
			if holder != nil {
				activity.SessionID = holder.SessionID
			}
			return activity, true
		}
	}
	return Activity{}, false
}

// deliberateCancel: the assistant withdrew the step, or its session was
// canceled (which the helper's own status shows).
func deliberateCancel(reason string) bool {
	return reason == "cancelled_before_dispatch" || reason == "execution_cancelled"
}

// lastEnded is when the item's latest turn ended: its holder's or a
// helper's, whichever ended last; else when the item last changed.
func (f Facts) lastEnded() string {
	latest := ""
	if f.Holder != nil {
		latest = f.Holder.EndedAt
	}
	if helper, ok := f.latestEndedHelper(); ok && (latest == "" || before(latest, helper.EndedAt)) {
		latest = helper.EndedAt
	}
	return cmp.Or(latest, f.Item.UpdatedAt)
}

func (f Facts) latestEndedHelper() (Helper, bool) {
	var latest Helper
	found := false
	for _, helper := range f.Helpers {
		if active(helper.Status) || helper.EndedAt == "" {
			continue
		}
		if !found || before(latest.EndedAt, helper.EndedAt) {
			latest, found = helper, true
		}
	}
	return latest, found
}

func (f Facts) offline() (Activity, bool) {
	if holder := f.Holder; holder != nil && !holder.Archived && waitsOffline(holder.Status, holder.DeviceOnline) {
		return Activity{Tier: TierAttention, Reason: ReasonDeviceOffline, Since: holder.StartedAt, SessionID: holder.SessionID, DeviceID: holder.DeviceID}, true
	}
	for _, helper := range f.Helpers {
		if waitsOffline(helper.Status, helper.DeviceOnline) {
			return Activity{Tier: TierAttention, Reason: ReasonDeviceOffline, Since: helper.StartedAt, SessionID: helper.SessionID, DeviceID: helper.DeviceID}, true
		}
	}
	if op := f.Operation; op != nil && op.Status == "waiting" && op.Reason == "device_offline" {
		return Activity{Tier: TierAttention, Reason: ReasonDeviceOffline, Since: op.UpdatedAt}, true
	}
	return Activity{}, false
}

func quietReason(plan *store.PersonalAgentItemPlan) string {
	if plan == nil {
		return ReasonNotStarted
	}
	switch plan.Progress {
	case "waiting":
		return ReasonWaitingExternal
	case "inbox", "ready", "":
		return ReasonNotStarted
	case "review":
		return ReasonInReview
	}
	return ReasonPaused
}

func parse(value string) (time.Time, bool) {
	at, err := time.Parse(time.RFC3339Nano, value)
	return at, err == nil
}

// before reports whether a is earlier than b; false when either is unknown.
func before(a, b string) bool {
	at, okA := parse(a)
	bt, okB := parse(b)
	return okA && okB && at.Before(bt)
}
