package sessions

import (
	"context"
	"slices"
	"strings"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// Messages between turns wait in two cases instead of starting a turn at
// once (DEV-119):
//
//   - A turn_end message a child sends its idle parent waits for the turn
//     the child sent it in to end, at most InboxTurnEndFlush: the progress
//     note then arrives together with that turn's report, and a child's
//     several notes start one parent turn, not one each. Messages down to
//     a child, or between sessions not so related, go as before.
//   - A turn that failed before its model answered (its provider or runtime
//     is failing) did not deliver the messages it carried: they are held
//     again. While the session's last turn ended that way, messages wait
//     before they start another turn, longer after each failed turn that
//     carried them, so a failing provider does not take one turn per
//     message. A turn that runs meanwhile (the person's) takes them.
//
// And a third: while the person's own message for the conversation waits
// to be delivered (SetPersonFirst), the conversation's held messages from
// other sessions wait for it, so the person's message starts the next turn
// and theirs follow. A question's answer is the person's words and does not
// wait.
//
// A next_turn message (store.DeliveryNextTurn) never starts a turn alone: it
// waits for the session's next one, at most inboxNextTurnKeep.

const (
	// inboxReasonSenderTurn: a child's turn_end message to its idle parent
	// waits for the child's turn.
	inboxReasonSenderTurn = "sender_turn"
	// inboxReasonTurnFailed: the session's last turn failed before its
	// model answered; the message waits to start (or join) the next one.
	inboxReasonTurnFailed = "turn_failed"
	// inboxReasonTurnFailedExhausted: automatic failed-turn retries stopped
	// after hitting the retry cap or a non-retryable account/context failure.
	inboxReasonTurnFailedExhausted = "turn_failed_exhausted"
	// inboxReasonPersonFirst: the person's own message for the idle
	// session waits to be delivered; this one follows it.
	inboxReasonPersonFirst = "person_first"
	// inboxReasonNextTurn: a next_turn message waits for the idle session's
	// next turn.
	inboxReasonNextTurn = "next_turn"
	// inboxNextTurnKeep is how long one waits before nobody needs it.
	inboxNextTurnKeep  = 7 * 24 * time.Hour
	failedTurnRetryMax = 30 * time.Minute
	// failedTurnRetryMaxAttempts bounds automatic failed-turn retries so a
	// broken session does not wake forever every 30 minutes (DEV-357).
	failedTurnRetryMaxAttempts = 5
	// turnAnswerWindow is how many of a session's newest events are read
	// to tell whether its last turn's model answered.
	turnAnswerWindow = 200
)

// isPermanentTurnFailure reports whether a turn error is an account, quota,
// auth or context-limit failure that automatic retries on the same session
// cannot fix.
func isPermanentTurnFailure(errText string) bool {
	if strings.TrimSpace(errText) == "" {
		return false
	}
	lower := strings.ToLower(errText)
	for _, needle := range []string{
		"weekly limit",
		"usage limit",
		"quota exhausted",
		"insufficient_quota",
		"quota exceeded",
		"credit balance",
		"out of credits",
		"prompt is too long",
		"context length exceeded",
		"maximum context length",
		"invalid api key",
		"authentication failed",
		"unauthorized",
		"billing",
		"account disabled",
	} {
		if strings.Contains(lower, needle) {
			return true
		}
	}
	return false
}

// FailedTurnRetryBase is how long messages wait after the first failed
// turn; each failed turn that carried them doubles it, up to 30 minutes.
var FailedTurnRetryBase = time.Minute

// failedTurnRetryDelay is how long after a failed turn messages wait,
// given how many failed turns carried them already.
func failedTurnRetryDelay(attempts int) time.Duration {
	return min(FailedTurnRetryBase<<min(attempts, 5), failedTurnRetryMax)
}

// withoutWaitingInboxItems returns those of due (indexes into items, the
// idle session's pending messages) that may start its next turn now; the
// held ones that wait say why.
func (s *Service) withoutWaitingInboxItems(ctx context.Context, session store.AgentSession, items []store.SessionInboxItem, due []int, now time.Time) []int {
	if session.Status == "failed" {
		permanent := isPermanentTurnFailure(session.Error)
		kept := due[:0]
		for _, index := range due {
			item := items[index]
			if item.Reason == inboxReasonTurnFailed && (permanent || item.Attempts >= failedTurnRetryMaxAttempts) {
				items[index] = s.ChangeInboxItem(ctx, item, store.SessionInboxChange{
					From: []string{store.InboxHeld}, State: store.InboxFailed, Reason: inboxReasonTurnFailedExhausted,
				})
				continue
			}
			kept = append(kept, index)
		}
		due = kept
		if len(due) == 0 {
			return nil
		}
	}
	if s.failedTurnWaits(ctx, session, items, due, now) {
		for _, index := range due {
			items[index] = s.holdInboxItemFor(ctx, items[index], inboxReasonTurnFailed)
		}
		return nil
	}
	senders := map[string]store.AgentSession{}
	personFirst := s.personFirst != nil && s.personFirst(ctx, session)
	ready := due[:0]
	for _, index := range due {
		if personFirst && !isQuestionAnswer(items[index].InputSource) {
			items[index] = s.holdInboxItemFor(ctx, items[index], inboxReasonPersonFirst)
			continue
		}
		if s.waitsForSenderTurn(ctx, session, items[index], senders, now) {
			items[index] = s.holdInboxItemFor(ctx, items[index], inboxReasonSenderTurn)
			continue
		}
		ready = append(ready, index)
	}
	return s.withoutNextTurnAlone(ctx, items, ready, now)
}

// withoutNextTurnAlone returns ready, or nothing when only next_turn
// messages are: those wait for a turn something else starts.
func (s *Service) withoutNextTurnAlone(ctx context.Context, items []store.SessionInboxItem, ready []int, now time.Time) []int {
	if slices.ContainsFunc(ready, func(index int) bool { return items[index].Delivery != store.DeliveryNextTurn }) {
		return ready
	}
	for _, index := range ready {
		change := store.SessionInboxChange{
			From:  []string{store.InboxHeld, store.InboxAccepted, store.InboxUnknown},
			State: store.InboxHeld, Reason: inboxReasonNextTurn,
		}
		if now.Sub(items[index].CreatedAt) >= inboxNextTurnKeep {
			change.State, change.Reason = store.InboxFailed, "the session took no turn in time"
		} else if items[index].State == change.State && items[index].Reason == change.Reason {
			continue
		}
		items[index] = s.ChangeInboxItem(ctx, items[index], change)
	}
	return nil
}

// SetPersonFirst has waiting say whether the person's own message for an
// idle session waits to be delivered to it; while it does, the session's
// held messages from other sessions wait for it (withoutWaitingInboxItems).
func (s *Service) SetPersonFirst(waiting func(context.Context, store.AgentSession) bool) {
	s.personFirst = waiting
}

func (s *Service) holdInboxItemFor(ctx context.Context, item store.SessionInboxItem, reason string) store.SessionInboxItem {
	if item.State != store.InboxHeld || item.Reason == reason {
		return item
	}
	return s.ChangeInboxItem(ctx, item, store.SessionInboxChange{From: []string{store.InboxHeld}, State: store.InboxHeld, Reason: reason})
}

// waitsForSenderTurn: item is a turn_end message to session from a child
// of it that is still in the turn it sent it from, or ended it less than
// ChildReportGather ago, and it has not waited InboxTurnEndFlush yet.
func (s *Service) waitsForSenderTurn(ctx context.Context, session store.AgentSession, item store.SessionInboxItem, senders map[string]store.AgentSession, now time.Time) bool {
	if item.State != store.InboxHeld || item.Delivery != store.DeliveryTurnEnd || item.SenderSessionID == "" || now.Sub(item.CreatedAt) >= InboxTurnEndFlush {
		return false
	}
	sender, known := senders[item.SenderSessionID]
	if !known {
		var err error
		if sender, err = s.store.GetAgentSessionSummary(ctx, item.SenderSessionID); err != nil {
			return false
		}
		senders[item.SenderSessionID] = sender
	}
	if sender.ParentSessionID != session.ID {
		return false
	}
	if sender.Status == "running" || sender.Status == "blocked" {
		started, err := time.Parse(time.RFC3339Nano, sender.StartedAt)
		return err == nil && !started.After(item.CreatedAt)
	}
	// Its turn just ended: the report of that turn is on its way (the
	// pump wakes before it is admitted), and the two start one turn.
	ended, err := time.Parse(time.RFC3339Nano, sender.CompletedAt)
	return err == nil && ended.After(item.CreatedAt) && now.Sub(ended) < ChildReportGather
}

// failedTurnWaits: the session's last turn failed before its model
// answered, and the messages have not waited their retry delay since.
func (s *Service) failedTurnWaits(ctx context.Context, session store.AgentSession, items []store.SessionInboxItem, due []int, now time.Time) bool {
	if session.Status != "failed" {
		return false
	}
	ended, err := time.Parse(time.RFC3339Nano, session.CompletedAt)
	if err != nil {
		return false
	}
	if now.Sub(ended) >= failedTurnRetryMax || s.turnAnswered(ctx, session) {
		return false
	}
	// The wait grows with the failed turns any of its messages went in,
	// not only those placed now: a new message alone must not cut it short.
	attempts := 0
	for _, index := range due {
		if items[index].Reason == inboxReasonTurnFailed {
			attempts = max(attempts, items[index].Attempts)
		}
	}
	if pending, err := s.store.SessionInboxItems(ctx, session.ID, now.Add(-24*time.Hour), 200); err == nil {
		for _, item := range pending {
			if item.State == store.InboxHeld && item.Reason == inboxReasonTurnFailed {
				attempts = max(attempts, item.Attempts)
			}
		}
	}
	return now.Sub(ended) < failedTurnRetryDelay(attempts)
}

// reopenFailedTurnInbox holds again the messages a turn that failed before
// its model answered carried, as its input or steered into it: they never
// reached the model.
func (s *Service) reopenFailedTurnInbox(ctx context.Context, session store.AgentSession) {
	if session.Status != "failed" || session.Input.ID == "" || s.turnAnswered(ctx, session) {
		return
	}
	started, err := time.Parse(time.RFC3339Nano, session.StartedAt)
	if err != nil {
		started = time.Now()
	}
	items, err := s.store.SessionInboxItems(ctx, session.ID, time.Now().Add(-24*time.Hour), 200)
	if err != nil {
		return
	}
	permanent := isPermanentTurnFailure(session.Error)
	for _, item := range items {
		carried := item.DeliveredAs == "turn" && item.DeliveredInputID == session.Input.ID
		steered := item.DeliveredAs == "steer" && item.DeliveredAt != nil && !item.DeliveredAt.Before(started)
		if carried || steered {
			if permanent || item.Attempts+1 >= failedTurnRetryMaxAttempts {
				s.ChangeInboxItem(ctx, item, store.SessionInboxChange{
					From: []string{store.InboxDelivered, store.InboxConsumed}, State: store.InboxFailed,
					Reason: inboxReasonTurnFailedExhausted, CountAttempt: true,
				})
				continue
			}
			s.ChangeInboxItem(ctx, item, store.SessionInboxChange{
				From: []string{store.InboxDelivered, store.InboxConsumed}, State: store.InboxHeld,
				Reason: inboxReasonTurnFailed, Reopen: true, CountAttempt: true,
			})
		}
	}
}

// turnAnswered reports whether the model of the session's current input
// produced anything: an answer, commentary, reasoning or a tool call. A
// turn that cannot be read counts as answered, so nothing waits on a guess.
func (s *Service) turnAnswered(ctx context.Context, session store.AgentSession) bool {
	key := session.ID + "\x00" + session.Input.ID
	if answered, known := s.inbox.answeredTurn(key); known {
		return answered
	}
	events, _, err := s.store.AgentSessionEventWindow(ctx, session.ID, "", turnAnswerWindow)
	if err != nil {
		return true
	}
	answered := true // its start lies beyond the window: it ran long enough
	start := store.SessionInputEventID(session.Input.ID)
	for index := len(events) - 1; index >= 0; index-- {
		event := events[index]
		if event.ID == start {
			answered = false
			break
		}
		if modelSpoke(event) {
			break
		}
	}
	s.inbox.rememberTurn(key, answered)
	return answered
}

func modelSpoke(event store.AgentSessionEvent) bool {
	if event.Label == store.EventLabelResponseStream {
		return true
	}
	if event.Message == nil {
		return false
	}
	switch event.Message.Kind {
	case "assistant", "reasoning", "commentary", "tool":
		return true
	}
	return false
}
