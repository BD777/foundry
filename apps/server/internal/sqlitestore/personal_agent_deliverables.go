package sqlitestore

import (
	"context"
	"fmt"
	"slices"
	"strings"
	"unicode/utf8"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

func invalidDeliverable(format string, args ...any) error {
	return fmt.Errorf("%w: %s", store.ErrPersonalAgentItemInvalid, fmt.Sprintf(format, args...))
}

func resolveItemDeliverables(item *store.PersonalAgentListItem, previous *store.PersonalAgentItemPlan, actor, now string) ([]store.PersonalAgentItemDeliverableChange, error) {
	plan := item.Plan
	var resolved *store.PersonalAgentItemPlan
	prior := make(map[string]store.PersonalAgentItemDeliverable)
	used := make(map[string]bool)
	if previous != nil {
		for _, d := range previous.Deliverables {
			prior[d.ID], used[d.ID] = d, true
		}
	}
	var changes []store.PersonalAgentItemDeliverableChange
	seen := make(map[string]bool)
	if plan != nil {
		copy := *plan
		resolved = &copy
		resolved.LegacyDeliverables = false
		if plan.Outcome != nil {
			outcome := strings.TrimSpace(*plan.Outcome)
			resolved.Outcome = nil
			if outcome != "" {
				resolved.Outcome = &outcome
			}
		}
		resolved.Deliverables = slices.Clone(plan.Deliverables)
		for _, d := range resolved.Deliverables {
			used[strings.TrimSpace(d.ID)] = true
		}
		nextID := 1
		for i := range resolved.Deliverables {
			d := &resolved.Deliverables[i]
			d.ID = strings.TrimSpace(d.ID)
			for d.ID == "" {
				id := fmt.Sprintf("d%d", nextID)
				nextID++
				if !used[id] {
					d.ID = id
				}
			}
			if seen[d.ID] {
				return nil, invalidDeliverable("plan.deliverables[%d].id duplicates %q", i, d.ID)
			}
			seen[d.ID] = true
			old, exists := prior[d.ID]
			change, err := resolveDeliverable(d, old, exists, actor, item.WritingSessionID, now, i)
			if err != nil {
				return nil, err
			}
			d.CreatedAt, d.CreatedBy = old.CreatedAt, old.CreatedBy
			if !exists {
				change.Kind = "added"
				if !plan.LegacyDeliverables {
					switch {
					case actor == store.PersonalAgentActorPerson:
						d.CreatedAt = now
						d.CreatedBy = &store.PersonalAgentItemDeliverableCreator{Kind: "person"}
					case item.WritingSessionID != "":
						d.CreatedAt = now
						d.CreatedBy = &store.PersonalAgentItemDeliverableCreator{Kind: "session", SessionID: item.WritingSessionID}
					}
				}
			}
			if change.Kind != "" {
				changes = append(changes, change)
			}
		}
	}
	if previous != nil {
		for _, d := range previous.Deliverables {
			if seen[d.ID] {
				continue
			}
			if actor != store.PersonalAgentActorPerson {
				return nil, invalidDeliverable("deliverable %q is in effect and cannot be removed; set state to dropped with changeReason", d.ID)
			}
			changes = append(changes, store.PersonalAgentItemDeliverableChange{ID: d.ID, Kind: "removed", From: string(d.State)})
		}
	}
	item.Plan = resolved
	return changes, nil
}

// resolveDeliverable applies one written deliverable over its stored self. A
// deliverable is in effect once written (DEV-406): an agent revising the text
// or doneWhen of an existing one, or dropping it, gives changeReason, and every
// revision keeps its before and after in the timeline.
func resolveDeliverable(d *store.PersonalAgentItemDeliverable, old store.PersonalAgentItemDeliverable, exists bool, actor, sessionID, now string, index int) (store.PersonalAgentItemDeliverableChange, error) {
	d.Text, d.DoneWhen = strings.TrimSpace(d.Text), deliverableCriteria(d.DoneWhen)
	d.Note, d.Conclusion = strings.TrimSpace(d.Note), strings.TrimSpace(d.Conclusion)
	d.Refs = normalizeDeliverableRefs(d.Refs)
	reason := strings.TrimSpace(d.ChangeReason)
	d.ChangeReason = ""
	field := fmt.Sprintf("plan.deliverables[%d]", index)
	if utf8.RuneCountInString(reason) > 300 {
		return store.PersonalAgentItemDeliverableChange{}, invalidDeliverable("%s.changeReason must be at most 300 characters", field)
	}
	if utf8.RuneCountInString(d.Conclusion) > 1000 {
		return store.PersonalAgentItemDeliverableChange{}, invalidDeliverable("%s.conclusion must be at most 1000 characters", field)
	}
	revised := old.Text != d.Text || old.DoneWhen != d.DoneWhen
	evidenceChanged := revised || old.Conclusion != d.Conclusion || !slices.Equal(old.Refs, d.Refs)
	stateChanged := old.State != d.State
	changed := evidenceChanged || stateChanged || old.Note != d.Note
	drop := stateChanged && d.State == store.PersonalAgentItemDeliverableStateDropped
	change := store.PersonalAgentItemDeliverableChange{ID: d.ID}
	if changed {
		change.Kind = "updated"
	}
	if stateChanged {
		change.From, change.To = string(old.State), string(d.State)
	}
	// confirmedAt is history from the confirmation step DEV-406 removed.
	d.ConfirmedAt = old.ConfirmedAt
	if exists && (revised || drop) {
		if reason == "" && actor != store.PersonalAgentActorPerson {
			return change, invalidDeliverable("%s.changeReason is required to revise the text or doneWhen of a deliverable in effect, or to drop it", field)
		}
		if revised {
			change.BeforeText, change.AfterText = old.Text, d.Text
			change.BeforeDoneWhen, change.AfterDoneWhen = old.DoneWhen, d.DoneWhen
		}
		change.ChangeReason = reason
	}
	// Plan writes carry editable fields only. Foundry owns the workflow facts.
	d.DeliveredAt, d.DeliveredBySessionID = old.DeliveredAt, old.DeliveredBySessionID
	if d.State == store.PersonalAgentItemDeliverableStateDelivered {
		if changed && len(d.Refs) == 0 && d.Conclusion == "" {
			return change, invalidDeliverable("%s needs refs or conclusion when delivered", field)
		}
		if stateChanged {
			d.DeliveredAt, d.DeliveredBySessionID = now, sessionID
		}
	} else {
		d.DeliveredAt = ""
	}
	d.AcceptedAt = old.AcceptedAt
	if evidenceChanged || stateChanged {
		d.AcceptedAt = ""
	}
	d.RejectedAt, d.Rejection = old.RejectedAt, old.Rejection
	d.UpdatedAt, d.EvidenceUpdatedAt = old.UpdatedAt, old.EvidenceUpdatedAt
	if changed {
		d.UpdatedAt = now
	}
	if evidenceChanged {
		d.EvidenceUpdatedAt = now
	}
	d.Verification = old.Verification
	d.VerificationStale = false
	// Foundry alone records an unchecked delivery; new evidence or another
	// state makes it out of date.
	d.UncheckedDelivery = old.UncheckedDelivery
	if evidenceChanged || stateChanged {
		d.UncheckedDelivery = nil
	}
	return change, nil
}

// deliverableCriteria is doneWhen with each criterion line trimmed and blank
// lines dropped; one criterion per line is the list form the Web renders.
func deliverableCriteria(doneWhen string) string {
	var lines []string
	for _, line := range strings.Split(doneWhen, "\n") {
		if line = strings.TrimSpace(line); line != "" {
			lines = append(lines, line)
		}
	}
	return strings.Join(lines, "\n")
}

func normalizeDeliverableRefs(refs []store.PersonalAgentItemDeliverableRef) []store.PersonalAgentItemDeliverableRef {
	refs = slices.Clone(refs)
	for i := range refs {
		refs[i].Ref = strings.TrimSpace(refs[i].Ref)
		refs[i].Label = strings.TrimSpace(refs[i].Label)
	}
	return refs
}

func itemDeliverableEditReason(previous, plan *store.PersonalAgentItemPlan, changes []store.PersonalAgentItemDeliverableChange) string {
	values := func(plan *store.PersonalAgentItemPlan) (string, []store.PersonalAgentItemDeliverable) {
		if plan == nil {
			return "", nil
		}
		var outcome string
		if plan.Outcome != nil {
			outcome = *plan.Outcome
		}
		return outcome, plan.Deliverables
	}
	oldOutcome, oldDeliverables := values(previous)
	outcome, deliverables := values(plan)
	same := len(changes) == 0 && sameDeliverableOrder(oldDeliverables, deliverables)
	switch {
	case oldOutcome != outcome && !same:
		return "Outcome and deliverables updated"
	case oldOutcome != outcome:
		return "Outcome updated"
	case !same:
		return "Deliverables updated"
	default:
		return ""
	}
}

func sameDeliverableOrder(a, b []store.PersonalAgentItemDeliverable) bool {
	return slices.EqualFunc(a, b, func(left, right store.PersonalAgentItemDeliverable) bool {
		return left.ID == right.ID
	})
}

type deliverableEvent struct {
	kind   string
	detail store.PersonalAgentItemEventDetail
}

func applyDeliverableAction(item *store.PersonalAgentListItem, actor, now string) ([]deliverableEvent, error) {
	action := item.DeliverableAction
	if action == nil {
		return nil, nil
	}
	switch {
	case action.Kind == "verify":
		if (actor != store.PersonalAgentActorAssistant && actor != store.PersonalAgentActorSession) || item.WritingSessionID == "" || action.ID == "" || action.Verification == nil {
			return nil, invalidDeliverable("verification requires a session, deliverableId and verification")
		}
	case action.Kind == "unchecked":
		if actor == store.PersonalAgentActorPerson || action.ID == "" || action.UncheckedDelivery == nil {
			return nil, invalidDeliverable("Foundry records an unchecked delivery of a session's write")
		}
	case actor != store.PersonalAgentActorPerson:
		return nil, invalidDeliverable("deliverable %s is a person action", action.Kind)
	}
	var events []deliverableEvent
	if item.Plan != nil {
		for i := range item.Plan.Deliverables {
			d := &item.Plan.Deliverables[i]
			if action.ID != d.ID {
				continue
			}
			kind, detail, err := changeDeliverable(d, action, item.WritingSessionID, now)
			if err != nil {
				return nil, err
			}
			if kind != "" {
				d.UpdatedAt = now
				detail.DeliverableID = d.ID
				events = append(events, deliverableEvent{kind, detail})
			}
		}
	}
	if action.ID != "" && (item.Plan == nil || !slices.ContainsFunc(item.Plan.Deliverables, func(d store.PersonalAgentItemDeliverable) bool { return d.ID == action.ID })) {
		return nil, invalidDeliverable("unknown deliverableId %q", action.ID)
	}
	return events, nil
}

func changeDeliverable(d *store.PersonalAgentItemDeliverable, action *store.ItemDeliverableAction, sessionID, now string) (string, store.PersonalAgentItemEventDetail, error) {
	var detail store.PersonalAgentItemEventDetail
	switch {
	case action.Kind == "unchecked":
		record := *action.UncheckedDelivery
		record.At = now
		d.UncheckedDelivery = &record
		return "", detail, nil
	case action.Kind == "accept" && action.Unchecked:
		return acceptUnchecked(d, now)
	}
	if d.State != store.PersonalAgentItemDeliverableStateDelivered {
		return "", detail, invalidDeliverable("deliverable %q must be delivered to %s", d.ID, action.Kind)
	}
	switch action.Kind {
	case "verify":
		if d.DeliveredBySessionID == sessionID {
			return "", detail, invalidDeliverable("verification requires a different session from the session that delivered %q", d.ID)
		}
		v := action.Verification
		d.Verification = &store.PersonalAgentItemDeliverableVerification{
			Verdict: v.Verdict, Method: strings.TrimSpace(v.Method), Conclusion: strings.TrimSpace(v.Conclusion),
			Refs: normalizeDeliverableRefs(v.Refs), VerifierSessionID: sessionID, At: now,
		}
		detail.Verdict, detail.SessionID = v.Verdict, sessionID
		return store.PersonalAgentItemEventDeliverableVerified, detail, nil
	case "accept":
		if d.AcceptedAt != "" {
			return "", detail, nil
		}
		d.AcceptedAt = now
		if v := d.Verification; v != nil {
			detail.Verdict, detail.SessionID = v.Verdict, v.VerifierSessionID
			detail.VerificationStale = store.DeliverableVerificationStale(*d)
		}
		return store.PersonalAgentItemEventDeliverableAccepted, detail, nil
	case "reject":
		if strings.TrimSpace(action.Rejection) == "" {
			return "", detail, invalidDeliverable("rejection text is required")
		}
		d.State, d.DeliveredAt, d.AcceptedAt = store.PersonalAgentItemDeliverableStateInProgress, "", ""
		d.RejectedAt, d.Rejection = now, strings.TrimSpace(action.Rejection)
		detail.Quote = d.Rejection
		return store.PersonalAgentItemEventDeliverableRejected, detail, nil
	default:
		return "", detail, invalidDeliverable("unknown deliverable action %q", action.Kind)
	}
}

// acceptUnchecked is the person's accept of a delivery Foundry could not
// check: the deliverable becomes delivered with what the session delivered,
// and accepted, noted as unchecked. A reference Foundry checked and found
// wrong is never recorded as unchecked, so it never passes this way.
func acceptUnchecked(d *store.PersonalAgentItemDeliverable, now string) (string, store.PersonalAgentItemEventDetail, error) {
	var detail store.PersonalAgentItemEventDetail
	record := d.UncheckedDelivery
	if record == nil || record.AcceptedAt != "" {
		return "", detail, invalidDeliverable("deliverable %q has no delivery Foundry could not check: accepting without the check covers only files on a computer that was offline or did not answer, never a reference found missing or wrong", d.ID)
	}
	if d.State != store.PersonalAgentItemDeliverableStateDelivered {
		d.State, d.Refs = store.PersonalAgentItemDeliverableStateDelivered, slices.Clone(record.Refs)
		if record.Conclusion != "" {
			d.Conclusion = record.Conclusion
		}
		d.DeliveredAt, d.DeliveredBySessionID, d.EvidenceUpdatedAt = now, record.SessionID, now
	}
	accepted := *record
	accepted.AcceptedAt, accepted.Note = now, uncheckedNote(record.Problems)
	d.AcceptedAt, d.UncheckedDelivery = now, &accepted
	detail.Reason = accepted.Note
	if v := d.Verification; v != nil {
		detail.Verdict, detail.SessionID = v.Verdict, v.VerifierSessionID
		detail.VerificationStale = store.DeliverableVerificationStale(*d)
	}
	return store.PersonalAgentItemEventDeliverableAccepted, detail, nil
}

// uncheckedNote is the verification note of an unchecked acceptance.
func uncheckedNote(problems []store.PersonalAgentItemDeliverableUncheckedRef) string {
	for _, problem := range problems {
		if problem.Reason == store.PersonalAgentItemDeliverableUncheckedRefReasonDeviceUnreachable {
			return "unchecked: device not answering"
		}
	}
	return "unchecked: device offline"
}

func (s *Store) recordDeliverableChanges(ctx context.Context, item store.PersonalAgentListItem, actor, now string, previous *store.PersonalAgentItemPlan, changes []store.PersonalAgentItemDeliverableChange, events []deliverableEvent) error {
	reordered := len(changes) == 0 && previous != nil && item.Plan != nil &&
		!sameDeliverableOrder(previous.Deliverables, item.Plan.Deliverables)
	if (len(changes) > 0 || reordered) && actor != store.PersonalAgentActorPerson {
		detail := store.PersonalAgentItemEventDetail{SessionID: item.WritingSessionID, DeliverableChanges: changes}
		if reordered {
			detail.Reason = "Deliverable order updated"
		}
		if err := s.recordItemEvent(ctx, item, now, actor, store.PersonalAgentItemEventDeliverablesUpdated, detail); err != nil {
			return err
		}
	}
	for _, event := range events {
		if err := s.recordItemEvent(ctx, item, now, actor, event.kind, event.detail); err != nil {
			return err
		}
	}
	return nil
}

func checkItemClose(item store.PersonalAgentListItem, previousStatus string) error {
	if item.StatusReason != "" && utf8.RuneCountInString(item.StatusReason) > 300 {
		return invalidDeliverable("item.reason must be at most 300 characters")
	}
	if item.Status != store.PersonalAgentItemDone || previousStatus == item.Status || item.Plan == nil || strings.TrimSpace(item.StatusReason) != "" {
		return nil
	}
	for _, d := range item.Plan.Deliverables {
		if d.State != store.PersonalAgentItemDeliverableStateDelivered && d.State != store.PersonalAgentItemDeliverableStateDropped {
			return invalidDeliverable("item.reason is required to mark done with unfinished deliverables")
		}
	}
	return nil
}
