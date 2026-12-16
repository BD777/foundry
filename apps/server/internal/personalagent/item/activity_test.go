package item

import (
	"testing"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

func TestDeriveActivity(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC)
	at := func(ago time.Duration) string { return now.Add(-ago).Format(time.RFC3339Nano) }
	open := func(progress string) store.PersonalAgentListItem {
		return store.PersonalAgentListItem{ID: "pai_1", Text: "Load the tables", Owner: store.PersonalAgentItemOwnerAssistant,
			Status: store.PersonalAgentItemOpen, UpdatedAt: at(4 * time.Hour), Plan: &store.PersonalAgentItemPlan{Mode: "execute", Progress: progress}}
	}
	ended := func(status string, ago time.Duration) *Holder {
		return &Holder{SessionID: "sess_holder", Status: status, StartedAt: at(ago + time.Minute), EndedAt: at(ago), DeviceID: "dev_a", DeviceOnline: true,
			LastTurnFailed: status == "failed"}
	}
	runningHolder := &Holder{SessionID: "sess_holder", Status: "running", StartedAt: at(time.Minute), DeviceID: "dev_a", DeviceOnline: true}
	closed := open("working")
	closed.Status, closed.ClosedAt = store.PersonalAgentItemDone, at(time.Hour)
	archived := open("working")
	archived.ArchivedAt = at(time.Hour)
	personOwned := open("ready")
	personOwned.Owner = store.PersonalAgentItemOwnerPerson

	cases := []struct {
		name    string
		facts   Facts
		tier    string
		reason  string
		session string
	}{
		{"closed", Facts{Item: closed, Holder: runningHolder}, TierQuiet, ReasonClosed, ""},
		{"archived", Facts{Item: archived}, TierQuiet, ReasonClosed, ""},
		{"a request waits on the person", Facts{Item: open("waiting"), Holder: runningHolder, PendingForPerson: 1, RequestSince: at(time.Hour)}, TierYou, ReasonRequest, ""},
		{"person-owned", Facts{Item: personOwned, Holder: runningHolder}, TierQuiet, ReasonPersonOwned, ""},
		{"person-owned with a request", Facts{Item: personOwned, PendingForPerson: 2}, TierYou, ReasonRequest, ""},
		{"unread answer, nothing running", Facts{Item: open("review"), Holder: ended("completed", time.Hour), AnswerUnread: true, AnswerAt: at(time.Hour)}, TierYou, ReasonUnreadAnswer, "sess_holder"},
		{"unread answer while the holder runs", Facts{Item: open("working"), Holder: runningHolder, AnswerUnread: true}, TierRunning, ReasonHolderRunning, "sess_holder"},
		{"helper stuck in its current turn", Facts{Item: open("working"), Helpers: []Helper{{SessionID: "sess_h", Status: "running", StartedAt: at(5 * time.Hour), StuckSince: at(time.Hour), DeviceOnline: true}}}, TierAttention, ReasonHelperStuck, "sess_h"},
		{"reused helper: stuck from an earlier turn is not stuck", Facts{Item: open("working"), Helpers: []Helper{{SessionID: "sess_h", Status: "running", StartedAt: at(time.Minute), StuckSince: at(time.Hour), DeviceOnline: true}}}, TierRunning, ReasonHelperRunning, "sess_h"},
		{"holder running", Facts{Item: open("working"), Holder: runningHolder}, TierRunning, ReasonHolderRunning, "sess_holder"},
		{"holder blocked counts as running", Facts{Item: open("working"), Holder: &Holder{SessionID: "sess_holder", Status: "blocked", DeviceOnline: true}}, TierRunning, ReasonHolderRunning, "sess_holder"},
		{"helper running", Facts{Item: open("working"), Holder: ended("completed", time.Hour), Helpers: []Helper{{SessionID: "sess_h", Status: "queued", DeviceOnline: true}}}, TierRunning, ReasonHelperRunning, "sess_h"},
		{"dispatching", Facts{Item: open("working"), Holder: ended("completed", time.Hour), Operation: &Operation{Status: "pending", UpdatedAt: at(time.Minute)}}, TierRunning, ReasonDispatching, ""},
		{"waiting on a busy owner is dispatching", Facts{Item: open("working"), Operation: &Operation{Status: "waiting", Reason: "existing_owner_busy"}}, TierRunning, ReasonDispatching, ""},
		{"assistant answering", Facts{Item: open("waiting"), PendingForAssistant: 1}, TierRunning, ReasonAssistantAnswering, ""},
		// pai_7cecd814: the holder's model answered 400 and nothing else ran.
		{"holder failed (pai_7cecd814)", Facts{Item: open("working"), Holder: ended("failed", 3*time.Hour)}, TierAttention, ReasonHolderFailed, "sess_holder"},
		{"archived failed holder is not the item's failure", Facts{Item: open("ready"), Holder: &Holder{SessionID: "sess_holder", Status: "failed", Archived: true, LastTurnFailed: true}}, TierQuiet, ReasonNotStarted, ""},
		{"latest helper failed", Facts{Item: open("working"), Holder: ended("completed", 3*time.Hour), Helpers: []Helper{
			{SessionID: "sess_old", Status: "completed", StartedAt: at(5 * time.Hour), EndedAt: at(4 * time.Hour)},
			{SessionID: "sess_new", Status: "failed", StartedAt: at(2 * time.Hour), EndedAt: at(time.Hour)},
		}}, TierAttention, ReasonHelperFailed, "sess_new"},
		{"a failed helper someone took up since", Facts{Item: open("ready"), Holder: ended("completed", 10*time.Minute), Helpers: []Helper{
			{SessionID: "sess_h", Status: "failed", StartedAt: at(2 * time.Hour), EndedAt: at(time.Hour)},
		}}, TierQuiet, ReasonNotStarted, ""},
		{"dispatch failed", Facts{Item: open("working"), Holder: ended("completed", 3*time.Hour), Operation: &Operation{Status: "failed", Reason: "dispatch_unavailable", UpdatedAt: at(2 * time.Hour)}}, TierAttention, ReasonDispatchFailed, ""},
		{"dispatch unknown", Facts{Item: open("working"), Operation: &Operation{Status: "unknown", UpdatedAt: at(2 * time.Hour)}}, TierAttention, ReasonDispatchFailed, ""},
		// pai_814489d6: the holder dispatched, then its own nextAction edit
		// cancelled the step, and its turn ended.
		{"dispatch cancelled (pai_814489d6)", Facts{Item: open("working"), Holder: ended("completed", 3*time.Hour), Operation: &Operation{Status: "cancelled", Reason: "intent_changed", UpdatedAt: at(3*time.Hour + 30*time.Second)}}, TierAttention, ReasonDispatchCancelled, ""},
		{"a step the assistant withdrew", Facts{Item: open("ready"), Operation: &Operation{Status: "cancelled", Reason: "cancelled_before_dispatch", UpdatedAt: at(time.Hour)}}, TierQuiet, ReasonNotStarted, ""},
		{"a cancelled step the holder took up since", Facts{Item: open("ready"), Holder: &Holder{SessionID: "sess_holder", Status: "completed", StartedAt: at(30 * time.Minute), EndedAt: at(20 * time.Minute)}, Operation: &Operation{Status: "cancelled", Reason: "intent_changed", UpdatedAt: at(time.Hour)}}, TierQuiet, ReasonNotStarted, ""},
		{"holder queued for an offline computer", Facts{Item: open("working"), Holder: &Holder{SessionID: "sess_holder", Status: "queued", DeviceID: "dev_off"}}, TierAttention, ReasonDeviceOffline, "sess_holder"},
		{"helper queued for an offline computer", Facts{Item: open("working"), Helpers: []Helper{{SessionID: "sess_h", Status: "queued", DeviceID: "dev_off"}}}, TierAttention, ReasonDeviceOffline, "sess_h"},
		{"step waits for an offline computer", Facts{Item: open("working"), Operation: &Operation{Status: "waiting", Reason: "device_offline", UpdatedAt: at(time.Minute)}}, TierAttention, ReasonDeviceOffline, ""},
		{"claims working with nothing running", Facts{Item: open("working"), Holder: ended("completed", 10*time.Minute)}, TierAttention, ReasonClaimedWorkingIdle, "sess_holder"},
		{"working just after the holder's turn", Facts{Item: open("working"), Holder: ended("completed", time.Minute)}, TierQuiet, ReasonPaused, ""},
		{"waiting on something else", Facts{Item: open("waiting")}, TierQuiet, ReasonWaitingExternal, ""},
		{"inbox", Facts{Item: open("inbox")}, TierQuiet, ReasonNotStarted, ""},
		{"ready", Facts{Item: open("ready")}, TierQuiet, ReasonNotStarted, ""},
		{"in review", Facts{Item: open("review"), Holder: ended("completed", time.Hour)}, TierQuiet, ReasonInReview, ""},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			got := DeriveActivity(c.facts, now)
			if got.Tier != c.tier || got.Reason != c.reason || got.SessionID != c.session {
				t.Fatalf("activity = %+v, want %s/%s session %q", got, c.tier, c.reason, c.session)
			}
		})
	}
}
