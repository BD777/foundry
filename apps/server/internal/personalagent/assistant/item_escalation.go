package assistant

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"log"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/foundry-dev/foundry/apps/server/internal/personalagent"
	"github.com/foundry-dev/foundry/apps/server/internal/personalagent/assistant/itemwatch"
	"github.com/foundry-dev/foundry/apps/server/internal/personalagent/item"
	"github.com/foundry-dev/foundry/apps/server/internal/sessions"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
	"github.com/foundry-dev/foundry/apps/server/internal/textcut"
)

// The assistant's side of the item escalator (itemwatch, DEV-422): it
// derives the watched items' activity with the same batched loader the items
// page and read_list use (ItemRuntimes), and carries out what
// personalagent/item.Escalate decides: a fact for the item's follower (the
// signal path above, which starts a new item conversation on the current
// coordinator when the holder failed or is gone), the person's
// item_attention entry in Needs you, and its resolution. Every item-level
// escalation goes through here: supervision, dispatched steps and helper
// endings only report what changed.

// Notice kinds of the facts the escalator states about an item.
const (
	ItemAttentionNoticeKind = "item_attention"
	ItemIdleNoticeKind      = "item_idle"
)

// ItemIdleAfter is how long a ready item's work may stand still before its
// follower is told (the backstop for quiet items no attention covers).
const ItemIdleAfter = 24 * time.Hour

// itemEscalates reports whether the item watch escalates the item: an open
// item the assistant owns (DeriveActivity keeps the person's own items quiet).
func (s *Service) itemEscalates(ctx context.Context, assistantID, itemID string) bool {
	if itemID == "" {
		return false
	}
	listItem, err := s.store.GetPersonalAgentItem(ctx, assistantID, itemID)
	return err == nil && listItem.Owner == store.PersonalAgentItemOwnerAssistant && listItem.Status == store.PersonalAgentItemOpen
}

// itemNow is the item escalator's clock: a fact is checked against the same
// time its activity was derived at.
func (s *Service) itemNow() time.Time {
	if s.watch != nil && s.watch.Now != nil {
		return s.watch.Now()
	}
	return time.Now()
}

// ItemWatch is the item escalator.
func (s *Service) ItemWatch() *itemwatch.Watcher { return s.watch }

// WatchItems runs the item escalator until ctx ends.
func (s *Service) WatchItems(ctx context.Context) { s.watch.Run(ctx) }

// DeviceSessionsChanged: a computer came back; the items its sessions hold
// or help with are looked at again.
func (s *Service) DeviceSessionsChanged(ctx context.Context, deviceID string) {
	sessions, err := s.store.UnsettledAgentSessionsOnDevice(ctx, deviceID)
	if err != nil {
		log.Printf("item watch: sessions on %s: %v", deviceID, err)
		return
	}
	ids := make([]string, 0, len(sessions))
	for _, session := range sessions {
		ids = append(ids, session.ID)
	}
	s.watch.SessionsChanged(ids...)
}

// itemWatchReactions tells the escalator of every session change: the items
// a session holds or helps with are looked at, and an ended turn of a told
// follower counts as its answer.
type itemWatchReactions struct{ s *Service }

func (r itemWatchReactions) SessionChanged(ctx context.Context, change sessions.Change, session store.AgentSession) {
	switch change {
	case sessions.Completed:
		r.s.watch.FollowerTurnEnded(ctx, session.ID, session.StartedAt, sessionEndedAt(session))
	case sessions.Queued, sessions.Started, sessions.Blocked, sessions.Resumed:
		r.s.watch.SessionsChanged(session.ID)
	}
}

// itemLooks is itemwatch.Items over ItemRuntimes.
type itemLooks struct{ s *Service }

func (l itemLooks) Look(ctx context.Context, refs []store.PersonalAgentItemRef, now time.Time) (map[store.PersonalAgentItemRef]itemwatch.Look, error) {
	looks := make(map[store.PersonalAgentItemRef]itemwatch.Look, len(refs))
	byUser := map[string][]store.PersonalAgentListItem{}
	helpers := map[string][]store.PersonalAgentTask{}
	for _, ref := range refs {
		listItem, err := l.s.store.GetPersonalAgentItem(ctx, ref.AssistantID, ref.ItemID)
		if errors.Is(err, store.ErrNotFound) || (err == nil && listItem.Text == "") {
			looks[ref] = itemwatch.Look{PersonalAgentItemRef: ref, UserID: listItem.UserID, Gone: true}
			continue
		}
		if err != nil {
			return nil, err
		}
		tasks, err := l.s.store.ListPersonalAgentItemHelpers(ctx, ref.AssistantID, ref.ItemID)
		if err != nil {
			return nil, err
		}
		helpers[listItem.ID] = tasks
		byUser[listItem.UserID] = append(byUser[listItem.UserID], listItem)
	}
	for userID, items := range byUser {
		runtimes, err := l.s.ItemRuntimes(ctx, userID, items, helpers, now)
		if err != nil {
			return nil, err
		}
		for _, listItem := range items {
			runtime := runtimes[listItem.ID]
			look := itemwatch.Look{PersonalAgentItemRef: store.PersonalAgentItemRef{AssistantID: listItem.AssistantID, ItemID: listItem.ID},
				UserID: userID, Facts: runtime.facts, Activity: runtime.Activity}
			look.IdleKey = l.s.idleKey(ctx, listItem, runtime.Activity, now)
			looks[look.PersonalAgentItemRef] = look
		}
	}
	return looks, nil
}

// idleKey names the stretch a ready item's work has stood still for longer
// than ItemIdleAfter (the time it last moved), "" for any other item: one
// quiet because it waits, is in review or belongs to the person is no one's
// to nudge, and one working with nothing running is attention already.
func (s *Service) idleKey(ctx context.Context, listItem store.PersonalAgentListItem, activity item.Activity, now time.Time) string {
	if activity.Tier != item.TierQuiet || activity.Reason != item.ReasonNotStarted || listItem.Owner != store.PersonalAgentItemOwnerAssistant ||
		listItem.Plan == nil || listItem.Plan.Progress != "ready" {
		return ""
	}
	moved, err := s.store.LatestPersonalAgentItemProgress(ctx, listItem.AssistantID, listItem.ID)
	if err != nil {
		return ""
	}
	if moved.IsZero() {
		moved, _ = parsePATime(listItem.CreatedAt)
	}
	if moved.IsZero() || now.Sub(moved) < ItemIdleAfter {
		return ""
	}
	return formatPATime(moved)
}

// itemEscalations is itemwatch.Actions.
type itemEscalations struct{ s *Service }

func (e itemEscalations) Signal(ctx context.Context, look itemwatch.Look, action item.Action) (string, error) {
	s := e.s
	listItem := look.Facts.Item
	agent, err := s.store.GetAssistant(ctx, look.AssistantID)
	if err != nil {
		return "", err
	}
	if agent.State != store.PersonalAgentActive {
		// Nothing is told while the assistant is stopped; the person is
		// asked once NeedsYouAfter passes.
		return "", nil
	}
	text := s.itemAttentionFact(ctx, look)
	notice := store.AgentSessionNotice{Kind: ItemAttentionNoticeKind, ItemID: listItem.ID, Title: listItem.Text, SessionID: look.Activity.SessionID}
	if _, err := s.store.QueuePersonalAgentItemSignal(ctx, store.PersonalAgentItemSignal{
		ID: uuid.NewString(), AssistantID: look.AssistantID, ItemID: look.ItemID, SenderSessionID: store.PersonalAgentItemSignalSystemSender,
		Prompt: personalagent.Notice(text), Delivery: store.DeliveryTurnEnd, MergeKey: ItemAttentionNoticeKind + ":" + look.ItemID,
		Source: &store.AgentSessionInputSource{Kind: "foundry_notice", NoticeKind: ItemAttentionNoticeKind, Notices: []store.AgentSessionNotice{notice}},
	}); err != nil {
		return "", err
	}
	return s.SendWaitingItemSignals(ctx, s.ItemSignalTarget(ctx, look.PersonalAgentItemRef)), nil
}

func (e itemEscalations) IdleFact(ctx context.Context, look itemwatch.Look) error {
	s := e.s
	listItem := look.Facts.Item
	requests := look.Facts.PendingForPerson
	if _, err := s.store.QueuePersonalAgentItemSignal(ctx, store.PersonalAgentItemSignal{
		ID: uuid.NewString(), AssistantID: look.AssistantID, ItemID: look.ItemID, SenderSessionID: store.PersonalAgentItemSignalSystemSender,
		Prompt: personalagent.Notice(itemIdleFact(listItem, requests, look.IdleKey)), Delivery: store.DeliveryTurnEnd, MergeKey: ItemIdleNoticeKind + ":" + look.ItemID,
		Source: &store.AgentSessionInputSource{Kind: "foundry_notice", NoticeKind: ItemIdleNoticeKind, Notices: []store.AgentSessionNotice{{Kind: ItemIdleNoticeKind, ItemID: listItem.ID, Title: listItem.Text}}},
	}); err != nil {
		return err
	}
	s.SendWaitingItemSignals(ctx, s.ItemSignalTarget(ctx, look.PersonalAgentItemRef))
	return nil
}

// TellPerson tells the person, as Foundry, of an episode the item's own
// conversation cannot speak to (item.FoundrySpeaks): a report written by
// Foundry, once per episode, where the person asked for the item (PA-37).
func (e itemEscalations) TellPerson(ctx context.Context, look itemwatch.Look, action item.Action) error {
	s := e.s
	listItem := look.Facts.Item
	agent, err := s.store.GetAssistant(ctx, look.AssistantID)
	if err != nil {
		return err
	}
	events, err := s.store.ListPersonalAgentItemEvents(ctx, agent.ID, listItem.ID)
	if err != nil {
		return err
	}
	since, _ := parsePATime(action.Since)
	for _, event := range events {
		at, _ := parsePATime(event.At)
		if event.Kind == store.PersonalAgentItemEventReport && event.Detail != nil && event.Detail.Notice == store.PersonalAgentReportNoticeItemAttention &&
			event.Detail.Reason == action.Reason && !at.Before(since) {
			return nil
		}
	}
	language := personalagent.LanguageOf(agent.Settings, s.AccountLocale(ctx, agent.UserID))
	note := itemAttentionWords(language, action.Reason, s.attentionTried(ctx, look.PersonalAgentItemRef, action.Since))
	_, err = s.noticeToPerson(ctx, agent, listItem, store.PersonalAgentReportNoticeItemAttention, action.Reason, listItem.Text, note)
	return err
}

func (e itemEscalations) ResolveNeedsYou(ctx context.Context, ref store.PersonalAgentItemRef, reason, since, detail string) error {
	_, err := e.s.store.ResolvePendingItems(ctx, store.PendingResolution{
		Key: store.ItemAttentionPendingKey(ref.ItemID, reason, since), Sources: []string{store.PendingSourceItemAttention},
		State: store.PendingSuperseded, Outcome: store.PendingOutcomeAutoResolved,
		ResolutionReason: store.PendingResolutionAutoResolved, ResolutionDetail: detail,
	})
	return err
}

// itemAttentionFact states an item's attention as its follower reads it:
// what is wrong, since when and on which session, where the item stands as
// its plan records it, and, for a dispatched step, the step. It names no tool
// and suggests no step; what to do is the assistant's call.
func (s *Service) itemAttentionFact(ctx context.Context, look itemwatch.Look) string {
	listItem, activity := look.Facts.Item, look.Activity
	var b strings.Builder
	fmt.Fprintf(&b, "Open assistant-owned item %s: %q\n", listItem.ID, listItem.Text)
	fmt.Fprintf(&b, "Needs attention: %s since %s", activity.Reason, cmp.Or(activity.Since, "-"))
	if activity.SessionID != "" {
		fmt.Fprintf(&b, " (session %s)", activity.SessionID)
	}
	if activity.DeviceID != "" {
		fmt.Fprintf(&b, " (computer %s)", activity.DeviceID)
	}
	b.WriteString(".\n")
	switch activity.Reason {
	case item.ReasonDispatchFailed, item.ReasonDispatchCancelled:
		if ops, err := s.store.LatestPersonalAgentOperations(ctx, look.UserID, []string{listItem.ID}); err == nil {
			if op, found := ops[listItem.ID]; found {
				fmt.Fprintf(&b, "Step: %s\n", operationNoticeText("en", op, time.Now()))
			}
		}
	case item.ReasonHolderFailed:
		if holder := look.Facts.Holder; holder != nil {
			if session, err := s.store.GetAgentSessionSummary(ctx, holder.SessionID); err == nil && session.Error != "" {
				fmt.Fprintf(&b, "Its last turn failed: %s\n", textcut.Excerpt(firstLineOf(session.Error), 300))
			}
		}
	}
	writePlanFacts(&b, listItem.Plan)
	fmt.Fprintf(&b, "Unanswered person requests: %d.", look.Facts.PendingForPerson)
	return b.String()
}

// itemIdleFact states where a ready item whose work stood still stands, as
// its plan records it.
func itemIdleFact(listItem store.PersonalAgentListItem, unanswered int, lastProgress string) string {
	var b strings.Builder
	fmt.Fprintf(&b, "Open assistant-owned item %s: %q\n", listItem.ID, listItem.Text)
	writePlanFacts(&b, listItem.Plan)
	fmt.Fprintf(&b, "No helper running.\nUnanswered person requests: %d.\nLast recorded progress: %s.", unanswered, lastProgress)
	return b.String()
}

func writePlanFacts(b *strings.Builder, plan *store.PersonalAgentItemPlan) {
	if plan == nil {
		return
	}
	fmt.Fprintf(b, "Progress: %s.\n", cmp.Or(plan.Progress, "-"))
	if next := strings.TrimSpace(plan.NextAction); next != "" {
		fmt.Fprintf(b, "Next action: %s\n", next)
	}
	if waiting := strings.TrimSpace(plan.WaitingFor); waiting != "" {
		fmt.Fprintf(b, "Waiting for: %s\n", waiting)
	}
	if counts := deliverableCounts(plan.Deliverables); counts != "" {
		fmt.Fprintf(b, "Deliverables: %s.\n", counts)
	}
}

// deliverableCounts is "2 delivered (1 accepted), 1 in_progress": the
// deliverables by state, in the order work moves.
func deliverableCounts(deliverables []store.PersonalAgentItemDeliverable) string {
	counts := map[store.PersonalAgentItemDeliverableState]int{}
	accepted := 0
	for _, d := range deliverables {
		counts[d.State]++
		if d.State == store.PersonalAgentItemDeliverableStateDelivered && d.AcceptedAt != "" {
			accepted++
		}
	}
	var parts []string
	for _, state := range []store.PersonalAgentItemDeliverableState{
		store.PersonalAgentItemDeliverableStatePlanned, store.PersonalAgentItemDeliverableStateInProgress,
		store.PersonalAgentItemDeliverableStateDelivered, store.PersonalAgentItemDeliverableStateDropped,
	} {
		if counts[state] == 0 {
			continue
		}
		part := fmt.Sprintf("%d %s", counts[state], state)
		if state == store.PersonalAgentItemDeliverableStateDelivered && accepted > 0 {
			part += fmt.Sprintf(" (%d accepted by the person)", accepted)
		}
		parts = append(parts, part)
	}
	return strings.Join(parts, ", ")
}

// What Foundry tried before it asked the person (attentionTried).
const (
	// attentionTold: the item's follower was told.
	attentionTold = "told"
	// attentionToldNew: a new item conversation started for it.
	attentionToldNew = "told_new"
	// attentionWaiting: no session could take it yet; the fact waits on the
	// item for the next one that follows it.
	attentionWaiting = "waiting"
)

// attentionTried is what Foundry tried for the item's attention episode
// begun at since: the follower it told, and whether that follower is a
// conversation that started after the episode began (a new item
// conversation, as for a failed holder).
func (s *Service) attentionTried(ctx context.Context, ref store.PersonalAgentItemRef, since string) string {
	states, err := s.store.PersonalAgentItemEscalations(ctx, []store.PersonalAgentItemRef{ref})
	if err != nil {
		return attentionTold
	}
	follower := states[ref].FollowerSessionID
	if follower == "" {
		return attentionWaiting
	}
	session, err := s.store.GetAgentSessionSummary(ctx, follower)
	began, _ := parsePATime(since)
	created, _ := parsePATime(session.CreatedAt)
	if err == nil && !began.IsZero() && !created.IsZero() && !created.Before(began) {
		return attentionToldNew
	}
	return attentionTold
}

// itemAttentionTexts say, for the person, why an item needs attention,
// [Chinese, English]; what was tried (attentionTried) follows each.
var itemAttentionTexts = map[string][2]string{
	item.ReasonHolderFailed:       {"跟进这件事的对话上一轮失败了。", "The conversation following this item failed its last turn."},
	item.ReasonHelperFailed:       {"做这件事的帮手会话失败了，之后没人接手。", "The helper session working on it failed and nobody took it up since."},
	item.ReasonDispatchFailed:     {"派发的步骤失败了，没有会话接手。", "A dispatched step failed before any session took it."},
	item.ReasonDispatchCancelled:  {"派发的步骤在会话接手前被取消了，之后没有新进展。", "A dispatched step was cancelled before any session took it, and nothing moved since."},
	item.ReasonDeviceOffline:      {"它等的电脑不在线。", "The computer it waits for is offline."},
	item.ReasonClaimedWorkingIdle: {"事项标着进行中，但没有任何会话在做。", "It says work is under way, but no session is working on it."},
	item.ReasonHelperStuck:        {"帮手会话运行超过了你设的时限，仍没有结果。", "A helper session ran past your time limit without a result."},
	attentionTold:                 {"已经告诉跟进它的会话，仍没有恢复。", "Its follower was told and it is still not back on track."},
	attentionToldNew:              {"已开了一个新的事项对话接手，仍没有恢复。", "A new item conversation was started for it, and it is still not back on track."},
	attentionWaiting:              {"还没有会话能接手，已留给下一个跟进它的会话。", "No session could take it up yet; the note waits for the next one that follows it."},
}

// itemAttentionWords is why an item needs attention and what was tried, in
// language.
func itemAttentionWords(language, reason, tried string) string {
	index := languageIndex(language)
	triedWords, found := itemAttentionTexts[tried]
	if !found {
		triedWords = itemAttentionTexts[attentionTold]
	}
	words, found := itemAttentionTexts[reason]
	if !found {
		return triedWords[index]
	}
	separator := ""
	if index == 1 {
		separator = " "
	}
	return words[index] + separator + triedWords[index]
}

// StaleItemNotice reports whether a held item fact (attention or idle) no
// longer holds right before it would start a turn of session: its item
// closed, was deleted or no longer stands as the fact said.
func (s *Service) StaleItemNotice(ctx context.Context, session store.AgentSession, inbox store.SessionInboxItem) (string, bool) {
	source := inbox.InputSource
	if source == nil || source.Kind != "foundry_notice" || !itemFactNotice(source) || len(source.Notices) == 0 || source.Notices[0].ItemID == "" {
		return "", false
	}
	listItem, err := s.store.GetPersonalAgentItemOfUser(ctx, session.CreatedByUserID, source.Notices[0].ItemID)
	if errors.Is(err, store.ErrNotFound) {
		return "item_deleted", true
	}
	if err != nil {
		return "", false
	}
	return s.staleItemFact(ctx, listItem.AssistantID, listItem.ID, source.NoticeKind, inbox.CreatedAt)
}

// staleItemFact reports whether a fact of noticeKind stated at since about
// the item no longer holds: an attention fact once the item left attention,
// an idle fact once the item is no longer quiet or its work moved since.
func (s *Service) staleItemFact(ctx context.Context, assistantID, itemID, noticeKind string, since time.Time) (string, bool) {
	ref := store.PersonalAgentItemRef{AssistantID: assistantID, ItemID: itemID}
	looks, err := itemLooks{s}.Look(ctx, []store.PersonalAgentItemRef{ref}, s.itemNow())
	if err != nil {
		return "", false
	}
	look, found := looks[ref]
	if !found || look.Gone {
		return "item_deleted", true
	}
	listItem := look.Facts.Item
	if listItem.Status != store.PersonalAgentItemOpen || listItem.ArchivedAt != "" {
		return "item_closed", true
	}
	switch noticeKind {
	case ItemAttentionNoticeKind:
		if look.Activity.Tier != item.TierAttention {
			return "item_left_attention", true
		}
	case ItemIdleNoticeKind:
		if look.Activity.Tier != item.TierQuiet {
			return "item_" + look.Activity.Tier, true
		}
		if !since.IsZero() {
			if moved, err := s.store.LatestPersonalAgentItemProgress(ctx, assistantID, itemID); err == nil && moved.After(since) {
				return "item_progressed", true
			}
		}
	}
	return "", false
}
