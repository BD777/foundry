package assistant

import (
	"cmp"
	"context"
	"errors"
	"log"
	"net/http"
	"net/url"
	"strings"
	"unicode/utf8"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// Reports (PA-36): what an item's conversation tells the person. Foundry
// stores each once, as the item's report event, and delivers it where the
// person asked for the item: on the Assistant home it shows in that
// conversation signed with the item, without being any home session's input;
// from the Feishu direct chat it is posted there; anywhere else it stays in
// the item's own conversation. Whether to report and what to say are the
// item conversation's to decide.

// planItemReport checks a report of the item scope follows.
func (s *Service) planItemReport(scope Scope, agent store.PersonalAgent, item store.PersonalAgentListItem, args listItemArgs, write Write) (Write, error) {
	write.WorkspaceID = item.HomeWorkspaceID
	if scope.Workspace != "" || (scope.ItemID != item.ID && item.HolderSessionID != scope.SessionID) {
		return write, refuse(store.PersonalAgentRefusalNotAllowed, http.StatusForbidden, "op report is for the conversation that follows item %q", item.ID)
	}
	detail, err := reportDetail(scope, item, args)
	if err != nil {
		return write, err
	}
	write.Apply = func(ctx context.Context) (any, error) {
		event, err := s.reportToPerson(ctx, agent, item, store.PersonalAgentActorAssistant, detail)
		if err != nil {
			return nil, itemRefusal(err)
		}
		return map[string]any{"status": "applied", "reportId": event.ID, "deliveredTo": event.Detail.DeliveredTo}, nil
	}
	return write, nil
}

// reportDetail is the report args name: what the person should know (note)
// and the documents it points to (refs), from scope's turn.
func reportDetail(scope Scope, item store.PersonalAgentListItem, args listItemArgs) (store.PersonalAgentItemEventDetail, error) {
	note := strings.TrimSpace(args.Note)
	if note == "" || utf8.RuneCountInString(note) > store.PersonalAgentItemReportNoteMaxLength {
		return store.PersonalAgentItemEventDetail{}, invalid("item.note is required: what the person should know, at most %d characters", store.PersonalAgentItemReportNoteMaxLength)
	}
	refs, err := NormalizeRefs("item.refs", args.Refs)
	if err != nil {
		return store.PersonalAgentItemEventDetail{}, invalid("%s", err.Error())
	}
	return store.PersonalAgentItemEventDetail{Note: note, Refs: store.PlaceFileRefs(refs, item.HomeWorkspaceID),
		SessionID: scope.SessionID, InputID: scope.Turn.ID}, nil
}

// deliveryReports are the reports of the deliverables an update moves to
// delivered (PA-40): each is a result reaching the person, told in its own
// conclusion (else its text) with its refs, as the item's report.
func deliveryReports(scope Scope, item store.PersonalAgentListItem, previousPlan *store.PersonalAgentItemPlan) []store.PersonalAgentItemEventDetail {
	if item.Plan == nil {
		return nil
	}
	before := map[string]string{}
	if previousPlan != nil {
		for _, d := range previousPlan.Deliverables {
			before[d.ID] = string(d.State)
		}
	}
	var reports []store.PersonalAgentItemEventDetail
	for _, d := range item.Plan.Deliverables {
		if d.State != store.PersonalAgentItemDeliverableStateDelivered || before[d.ID] == string(store.PersonalAgentItemDeliverableStateDelivered) {
			continue
		}
		note := strings.TrimSpace(cmp.Or(strings.TrimSpace(d.Conclusion), d.Text))
		if note == "" {
			continue
		}
		reports = append(reports, store.PersonalAgentItemEventDetail{Note: note, Refs: store.PlaceFileRefs(d.Refs, item.HomeWorkspaceID),
			SessionID: scope.SessionID, InputID: scope.Turn.ID, DeliverableID: d.ID})
	}
	return reports
}

// turnReported says whether the turn of scope already reported on the item
// in its own words (op report, or a close or review note); a deliverable's
// report (deliverableId) does not count.
func (s *Service) turnReported(ctx context.Context, agent store.PersonalAgent, itemID string, scope Scope) bool {
	if scope.SessionID == "" || scope.Turn.ID == "" {
		return false
	}
	events, err := s.store.ListPersonalAgentItemEvents(ctx, agent.ID, itemID)
	if err != nil {
		log.Printf("personal agent %s: read reports of item %s: %v", agent.ID, itemID, err)
		return false
	}
	for _, event := range events {
		if event.Kind == store.PersonalAgentItemEventReport && event.Detail != nil && event.Detail.DeliverableID == "" &&
			event.Detail.SessionID == scope.SessionID && event.Detail.InputID == scope.Turn.ID {
			return true
		}
	}
	return false
}

// noteOutsideClose refuses item.note on an update that reports nothing.
const noteOutsideClose = "item.note and item.refs on an update go with status done or plan.progress review; otherwise use op report"

// closingReport is the report an update carries: required when it closes the
// item as done or moves it into review (results handed to the person), and
// refused on any other update. Nil when the update reports nothing.
func closingReport(scope Scope, item store.PersonalAgentListItem, previousPlan *store.PersonalAgentItemPlan, statusChanged bool, args listItemArgs) (*store.PersonalAgentItemEventDetail, error) {
	closing := statusChanged && item.Status == store.PersonalAgentItemDone
	toReview := item.Status == store.PersonalAgentItemOpen && item.Plan != nil && item.Plan.Progress == "review" &&
		(previousPlan == nil || previousPlan.Progress != "review")
	if !closing && !toReview {
		if args.Note != "" || len(args.Refs) > 0 {
			return nil, invalid("%s", noteOutsideClose)
		}
		return nil, nil
	}
	if strings.TrimSpace(args.Note) == "" {
		return nil, invalid("item.note is required with status done or plan.progress review: what the person is told of the result, at most %d characters (item.refs optional); Foundry delivers it as the item's report", store.PersonalAgentItemReportNoteMaxLength)
	}
	detail, err := reportDetail(scope, item, args)
	if err != nil {
		return nil, err
	}
	return &detail, nil
}

// reportToPerson records the report, by actor, and delivers it.
func (s *Service) reportToPerson(ctx context.Context, agent store.PersonalAgent, item store.PersonalAgentListItem, actor string, detail store.PersonalAgentItemEventDetail) (store.PersonalAgentItemEvent, error) {
	return s.deliverReport(ctx, agent, item, actor, item.Text, detail)
}

// noticeToPerson is what Foundry itself tells the person (PA-37): a reminder
// fell due, the daily digest (no item), or an item needs attention its own
// conversation cannot speak to (reason). It is a report written by Foundry,
// delivered like the item's own but never kept in the item only.
func (s *Service) noticeToPerson(ctx context.Context, agent store.PersonalAgent, item store.PersonalAgentListItem, notice, reason, heading, note string) (store.PersonalAgentItemEvent, error) {
	return s.deliverReport(ctx, agent, item, store.PersonalAgentActorFoundry, heading,
		store.PersonalAgentItemEventDetail{Note: note, Notice: notice, Reason: reason})
}

// deliverReport records a report and delivers it where the person asked:
// the home (unread mark), the Feishu direct chat, or the item's own
// conversation; a paired Feishu direct chat gets one post (heading, note).
func (s *Service) deliverReport(ctx context.Context, agent store.PersonalAgent, item store.PersonalAgentListItem, actor, heading string, detail store.PersonalAgentItemEventDetail) (store.PersonalAgentItemEvent, error) {
	detail.DeliveredTo = s.reportDelivery(ctx, agent, item)
	if detail.Notice != "" && detail.DeliveredTo == store.PersonalAgentItemReportItem {
		detail.DeliveredTo = store.PersonalAgentItemReportHome
	}
	event, err := s.store.RecordPersonalAgentItemReport(ctx, actor, agent.ID, item.ID, detail)
	if err != nil {
		return event, err
	}
	if detail.DeliveredTo == store.PersonalAgentItemReportHome {
		// The home's unread mark (DEV-278) counts the report as an answer.
		if err := s.store.MarkAssistantHomeAnswer(ctx, agent.ID, event.At); err != nil {
			log.Printf("personal agent %s: mark report %s unread at home: %v", agent.ID, event.ID, err)
		}
	}
	if item.ID != "" && actor != store.PersonalAgentActorFoundry {
		// A report is an answer of the item's conversation too (PA-40),
		// whatever turn made it: it is always shown in full there. Foundry's
		// own notices are about the item, not its conversation's answers.
		if err := s.store.MarkPersonalAgentItemAnswer(ctx, agent.ID, item.ID, event.At); err != nil && !errors.Is(err, store.ErrNotFound) {
			log.Printf("personal agent %s: mark report %s unread on item %s: %v", agent.ID, event.ID, item.ID, err)
		}
	}
	// One Feishu post per report when the person pairs the direct chat:
	// the chat the item came from, or the push a web report always had.
	if agent.Settings.FeishuDirectChat && s.channel != nil {
		link := s.ItemURL(item.ID)
		if item.ID == "" {
			link = s.homeURL(agent.ID)
		}
		posted, err := s.channel.TellPerson(ctx, agent, heading, detail.Note, link)
		switch {
		case err != nil:
			log.Printf("personal agent %s: post report %s to Feishu: %v", agent.ID, event.ID, err)
		case posted != "":
			log.Printf("personal agent %s: report %s posted to Feishu as %s", agent.ID, event.ID, posted)
		}
	}
	return event, nil
}

// reportDelivery is where a report of item goes, from where the person
// asked for it: its source message's inbox channel.
func (s *Service) reportDelivery(ctx context.Context, agent store.PersonalAgent, item store.PersonalAgentListItem) string {
	if item.SourceInboxID == "" {
		return store.PersonalAgentItemReportItem
	}
	entry, err := s.store.GetPersonalAgentInbox(ctx, agent.ID, item.SourceInboxID)
	if err != nil {
		if !errors.Is(err, store.ErrNotFound) {
			log.Printf("personal agent %s: read the source of item %s: %v", agent.ID, item.ID, err)
		}
		return store.PersonalAgentItemReportItem
	}
	switch {
	case entry.ItemID != "":
		return store.PersonalAgentItemReportItem
	case entry.Channel == HomeInboxChannel:
		return store.PersonalAgentItemReportHome
	case entry.Channel == FeishuInboxChannel:
		return store.PersonalAgentItemReportFeishu
	}
	return store.PersonalAgentItemReportItem
}

// FeishuInboxChannel is the inbox channel of the person's messages in the
// Feishu direct chat with the assistant.
const FeishuInboxChannel = "feishu"

// ItemURL is the item's page on the web, "" without a known origin.
func (s *Service) ItemURL(itemID string) string {
	origin := strings.TrimRight(s.origin, "/")
	if origin == "" || itemID == "" {
		return ""
	}
	return origin + "/items/" + url.PathEscape(itemID)
}

// homeURL is the Assistant home on the web, "" without a known origin.
func (s *Service) homeURL(agentID string) string {
	origin := strings.TrimRight(s.origin, "/")
	if origin == "" {
		return ""
	}
	return origin + "/assistants/" + url.PathEscape(agentID)
}

// HomeReports are the reports delivered to the Assistant home made at or
// after since: the newest limit, oldest first.
func (s *Service) HomeReports(ctx context.Context, agent store.PersonalAgent, since string, limit int) ([]store.PersonalAgentReport, error) {
	return s.store.ListPersonalAgentReports(ctx, agent.ID, store.PersonalAgentItemReportHome, since, limit)
}

// NormalizeRefs trims refs, keeps a workspace only on a file ref, checks
// them as deliverable refs are checked and drops repeats.
func NormalizeRefs(field string, refs []store.PersonalAgentItemDeliverableRef) ([]store.PersonalAgentItemDeliverableRef, error) {
	for i := range refs {
		refs[i].Ref, refs[i].Label, refs[i].WorkspaceID = strings.TrimSpace(refs[i].Ref), strings.TrimSpace(refs[i].Label), strings.TrimSpace(refs[i].WorkspaceID)
		if refs[i].Kind != store.PersonalAgentItemDeliverableRefKindFile {
			refs[i].WorkspaceID = ""
		}
	}
	if err := ValidateRefs(field, refs); err != nil {
		return nil, err
	}
	out := refs[:0:0]
	seen := map[string]bool{}
	for _, ref := range refs {
		key := string(ref.Kind) + "\x00" + ref.WorkspaceID + "\x00" + ref.Ref
		if seen[key] {
			continue
		}
		seen[key] = true
		out = append(out, ref)
	}
	return out, nil
}
