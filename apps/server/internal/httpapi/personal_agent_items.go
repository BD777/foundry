package httpapi

import (
	"context"
	"errors"
	"fmt"
	"log"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/personalagent/assistant"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// 「事项」 (DEV-258) on /api/personal-agent/items: the person's list of what
// they want done, its timeline, its helpers, archive and restore, and the
// review of a range. The contract is contracts/models/personal_agent.yaml
// (PersonalAgentItem*); these handlers map the store's rows to it and drop
// what it does not show (task, source and capture ids, user and assistant
// ids). The older /api/personal-agent/list routes answer the same handlers.

const (
	personalAgentItemDefaultLimit = 50
	personalAgentItemMaxLimit     = 200
)

// personalAgentItemFilter reads the items page's query: view, owner, from,
// to, workspace or inbox, q, limit and offset. Out-of-range values answer 400.
func personalAgentItemFilter(w http.ResponseWriter, r *http.Request) (store.PersonalAgentItemFilter, bool) {
	query := r.URL.Query()
	filter := store.PersonalAgentItemFilter{View: store.PersonalAgentItemViewOpen, Query: strings.TrimSpace(query.Get("q")), Limit: personalAgentItemDefaultLimit,
		WorkspaceID: strings.TrimSpace(query.Get("workspace"))}
	if value := strings.TrimSpace(query.Get("view")); value != "" {
		filter.View = value
	}
	switch filter.View {
	case store.PersonalAgentItemViewOpen, store.PersonalAgentItemViewFinished, store.PersonalAgentItemViewArchived:
	default:
		writeError(w, http.StatusBadRequest, "view must be open, finished or archived")
		return filter, false
	}
	switch owner := strings.TrimSpace(query.Get("owner")); owner {
	case "":
	case store.PersonalAgentItemOwnerPerson, store.PersonalAgentItemOwnerAssistant:
		filter.Owner = owner
	default:
		writeError(w, http.StatusBadRequest, "owner must be person or assistant")
		return filter, false
	}
	if value := strings.TrimSpace(query.Get("inbox")); value != "" {
		inbox, err := strconv.ParseBool(value)
		if err != nil {
			writeError(w, http.StatusBadRequest, "inbox must be true or false")
			return filter, false
		}
		if inbox && filter.WorkspaceID != "" {
			writeError(w, http.StatusBadRequest, "give workspace or inbox, not both")
			return filter, false
		}
		filter.Inbox = inbox
	}
	from, ok := personalAgentItemInstant(w, query, "from")
	if !ok {
		return filter, false
	}
	to, ok := personalAgentItemInstant(w, query, "to")
	if !ok {
		return filter, false
	}
	if from != nil && to != nil && !from.Before(*to) {
		writeError(w, http.StatusBadRequest, "from must be before to")
		return filter, false
	}
	filter.From, filter.To = formatPersonalAgentItemInstant(from), formatPersonalAgentItemInstant(to)
	if value := strings.TrimSpace(query.Get("limit")); value != "" {
		limit, err := strconv.Atoi(value)
		if err != nil || limit < 1 || limit > personalAgentItemMaxLimit {
			writeError(w, http.StatusBadRequest, "limit must be between 1 and 200")
			return filter, false
		}
		filter.Limit = limit
	}
	if value := strings.TrimSpace(query.Get("offset")); value != "" {
		offset, err := strconv.Atoi(value)
		if err != nil || offset < 0 {
			writeError(w, http.StatusBadRequest, "offset must be 0 or more")
			return filter, false
		}
		filter.Offset = offset
	}
	return filter, true
}

// personalAgentItemInstant reads an RFC 3339 query instant; nil when the
// parameter is absent.
func personalAgentItemInstant(w http.ResponseWriter, query url.Values, name string) (*time.Time, bool) {
	value := strings.TrimSpace(query.Get(name))
	if value == "" {
		return nil, true
	}
	at, err := time.Parse(time.RFC3339, value)
	if err != nil {
		writeError(w, http.StatusBadRequest, name+" must be an RFC 3339 time")
		return nil, false
	}
	return &at, true
}

// formatPersonalAgentItemInstant is the store's form of an instant: UTC,
// RFC 3339 with nanoseconds, which SQLite compares as an instant.
func formatPersonalAgentItemInstant(at *time.Time) string {
	if at == nil {
		return ""
	}
	return at.UTC().Format(time.RFC3339Nano)
}

// personalAgentItemError gives a store refusal of an item call its status.
func personalAgentItemError(err error) error {
	switch {
	case errors.Is(err, store.ErrPersonalAgentItemInvalid):
		return &statusError{http.StatusBadRequest, err}
	case errors.Is(err, store.ErrPersonalAgentItemNotArchivable):
		return &statusError{http.StatusConflict, err}
	}
	return err
}

// handleListPersonalAgentItems answers one page of the items page
// (GET /api/personal-agent/items).
// observeItemChanges writes every item change into the item files of the
// homes it concerns (assistant/itemfiles.go), and keeps the person's Needs you
// entries for items that wait on them (item_waits.go).
func (s *Server) observeItemChanges() {
	if source, ok := s.store.(store.PersonalAgentItemChangeSource); ok {
		source.ObservePersonalAgentItemChanges(func(change store.PersonalAgentItemChange) {
			s.assistant.ItemChanged(change)
			s.assistant.ItemWatch().ItemsChanged(store.PersonalAgentItemRef{AssistantID: change.AssistantID, ItemID: change.ItemID})
			// Every change, including one to an item with no home of its own
			// (an inbox item): its waits are kept here, never when read.
			s.itemChangedForWaits(change)
		})
	}
}

func (s *Server) handleListPersonalAgentItems(w http.ResponseWriter, r *http.Request) {
	filter, ok := personalAgentItemFilter(w, r)
	if !ok {
		return
	}
	// The person's ledger (DEV-324: one per person) unless the path names one
	// of their assistants.
	if r.PathValue("assistant") == "" {
		person := s.personFrom(r)
		if person == nil {
			writeResult(w, nil, assistant.ErrNoAssistant)
			return
		}
		filter.UserID = person.ID
		s.writePersonalAgentItemPage(w, r, store.PersonalAgent{}, filter)
		return
	}
	agent, ok := s.personalAgentOf(w, r)
	if !ok {
		return
	}
	s.writePersonalAgentItemPage(w, r, agent, filter)
}

// personalAgentOfItem is the assistant whose list holds the path's item: the
// path's assistant, or on the person's ledger routes the assistant the item
// was found under among the person's.
func (s *Server) personalAgentOfItem(w http.ResponseWriter, r *http.Request) (store.PersonalAgent, bool) {
	if r.PathValue("assistant") != "" {
		return s.personalAgentOf(w, r)
	}
	person := s.personFrom(r)
	if person == nil {
		writeResult(w, nil, assistant.ErrNoAssistant)
		return store.PersonalAgent{}, false
	}
	item, err := s.store.GetPersonalAgentItemOfUser(r.Context(), person.ID, r.PathValue("id"))
	if err != nil {
		writeResult(w, nil, err)
		return store.PersonalAgent{}, false
	}
	agent, err := s.store.GetAssistant(r.Context(), item.AssistantID)
	if err != nil {
		writeResult(w, nil, err)
		return store.PersonalAgent{}, false
	}
	return agent, true
}

// handleLegacyListPersonalAgentItems is the older GET /api/personal-agent/list:
// the same page, and ?closedSince= (an RFC 3339 time) asks for the open
// items and those closed since it, as it always did.
func (s *Server) handleLegacyListPersonalAgentItems(w http.ResponseWriter, r *http.Request) {
	agent, ok := s.personalAgentOf(w, r)
	if !ok {
		return
	}
	filter, ok := personalAgentItemFilter(w, r)
	if !ok {
		return
	}
	if value := strings.TrimSpace(r.URL.Query().Get("closedSince")); value != "" {
		since, err := time.Parse(time.RFC3339Nano, value)
		if err != nil {
			writeError(w, http.StatusBadRequest, "closedSince must be an RFC 3339 time")
			return
		}
		filter.ClosedSince = since.UTC().Format(time.RFC3339Nano)
	}
	s.writePersonalAgentItemPage(w, r, agent, filter)
}

func (s *Server) writePersonalAgentItemPage(w http.ResponseWriter, r *http.Request, agent store.PersonalAgent, filter store.PersonalAgentItemFilter) {
	ctx := r.Context()
	timer := newPhaseTimer("item list")
	defer timer.logIfSlow(time.Second)
	timer.mark("ListPersonalAgentItemPage")
	page, err := s.store.ListPersonalAgentItemPage(ctx, agent.ID, filter)
	if err != nil {
		writeResult(w, nil, personalAgentItemError(err))
		return
	}
	userID := filter.UserID
	if userID == "" {
		userID = agent.UserID
	}
	timer.mark("readItemHelperFacts")
	facts, err := s.readItemHelperFacts(ctx, page.Helpers)
	if err != nil {
		writeResult(w, nil, err)
		return
	}
	timer.mark("itemViews")
	items := make([]store.PersonalAgentItem, 0, len(page.Items))
	for _, item := range page.Items {
		view, err := facts.itemView(ctx, item, page.Helpers[item.ID])
		if err != nil {
			writeResult(w, nil, err)
			return
		}
		items = append(items, view)
	}
	timer.mark("itemRuntimes")
	if err := s.withItemRuntimes(ctx, userID, page.Items, page.Helpers, items); err != nil {
		writeResult(w, nil, err)
		return
	}
	list := store.PersonalAgentItemList{Items: items, Total: page.Total, Offset: page.Offset}
	if page.NextOffset > 0 {
		next := page.NextOffset
		list.NextOffset = &next
	}
	writeResult(w, list, nil)
}

// withItemRuntimes sets what Foundry derives for each item when read
// (assistant.ItemRuntimes, the one assembly read_list shows too): its
// activity, holder, Needs you entries and unread marker (DEV-419, DEV-422).
func (s *Server) withItemRuntimes(ctx context.Context, userID string, items []store.PersonalAgentListItem, helpers map[string][]store.PersonalAgentTask, views []store.PersonalAgentItem) error {
	runtimes, err := s.assistant.ItemRuntimes(ctx, userID, items, helpers, time.Now())
	if err != nil {
		return err
	}
	for i := range views {
		runtime := runtimes[views[i].ID]
		activity := runtime.Activity
		views[i].Activity, views[i].Holder, views[i].NeedsYou = &activity, runtime.Holder, runtime.NeedsYou
		views[i].AnswerAt, views[i].AnswerUnread = runtime.Answer.AnswerAt, runtime.Answer.Unread
	}
	return nil
}

// handleMarkPersonalAgentItemSeen: the person is looking at the item's own
// conversation now, so every answer it holds is seen (DEV-419).
func (s *Server) handleMarkPersonalAgentItemSeen(w http.ResponseWriter, r *http.Request) {
	agent, ok := s.personalAgentOfItem(w, r)
	if !ok {
		return
	}
	if _, err := s.store.GetPersonalAgentItem(r.Context(), agent.ID, r.PathValue("id")); err != nil {
		writeResult(w, nil, err)
		return
	}
	state, err := s.assistant.MarkItemSeen(r.Context(), agent, r.PathValue("id"))
	writeResult(w, state, err)
}

// handleGetPersonalAgentItem answers one item with its helpers and its
// timeline, oldest first (GET /api/personal-agent/items/{id}).
func (s *Server) handleGetPersonalAgentItem(w http.ResponseWriter, r *http.Request) {
	agent, ok := s.personalAgentOfItem(w, r)
	if !ok {
		return
	}
	ctx := r.Context()
	item, err := s.store.GetPersonalAgentItem(ctx, agent.ID, r.PathValue("id"))
	if err != nil {
		writeResult(w, nil, err)
		return
	}
	helpers, err := s.store.ListPersonalAgentItemHelpers(ctx, agent.ID, item.ID)
	if err != nil {
		writeResult(w, nil, err)
		return
	}
	facts, err := s.readItemHelperFacts(ctx, map[string][]store.PersonalAgentTask{item.ID: helpers})
	if err != nil {
		writeResult(w, nil, err)
		return
	}
	view, err := facts.itemView(ctx, item, helpers)
	if err != nil {
		writeResult(w, nil, err)
		return
	}
	views := []store.PersonalAgentItem{view}
	if err := s.withItemRuntimes(ctx, agent.UserID, []store.PersonalAgentListItem{item}, map[string][]store.PersonalAgentTask{item.ID: helpers}, views); err != nil {
		writeResult(w, nil, err)
		return
	}
	view = views[0]
	events, err := s.store.ListPersonalAgentItemEvents(ctx, agent.ID, item.ID)
	if err != nil {
		writeResult(w, nil, err)
		return
	}
	// Model history costs reads per helper: only the tab that shows it asks
	// (?modelHistory=1, or a page of one helper's).
	var history []store.ItemSessionModelHistory
	if query := r.URL.Query(); query.Get("modelHistory") == "1" || query.Get("modelHistorySessionId") != "" {
		history, err = s.itemModelHistory(r, view)
		if err != nil {
			writeResult(w, nil, err)
			return
		}
	}
	homeMessage, err := s.itemHomeMessage(ctx, agent.ID, item)
	if err != nil {
		writeResult(w, nil, err)
		return
	}
	writeResult(w, store.PersonalAgentItemDetail{AssistantID: agent.ID, Item: view, Events: events, ModelHistory: history, HomeMessage: homeMessage}, nil)
}

// itemHomeMessage is the person's Assistant home message an item came from:
// its source message when that was sent in the home conversation and has
// reached a session there (DEV-414). Nil for any other item.
func (s *Server) itemHomeMessage(ctx context.Context, assistantID string, item store.PersonalAgentListItem) (*store.PersonalAgentItemHomeMessage, error) {
	if item.SourceInboxID == "" {
		return nil, nil
	}
	entry, err := s.store.GetPersonalAgentInbox(ctx, assistantID, item.SourceInboxID)
	if errors.Is(err, store.ErrNotFound) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if entry.Channel != assistant.HomeInboxChannel || entry.ItemID != "" || entry.SessionID == "" {
		return nil, nil
	}
	return &store.PersonalAgentItemHomeMessage{SessionID: entry.SessionID, InputID: entry.InputID, SentAt: entry.CreatedAt}, nil
}

func (s *Server) itemModelHistory(r *http.Request, view store.PersonalAgentItem) ([]store.ItemSessionModelHistory, error) {
	ctx := r.Context()
	scope, err := s.requestScope(r)
	if err != nil {
		return nil, err
	}
	filter := r.URL.Query().Get("modelHistorySessionId")
	offset, _ := strconv.Atoi(r.URL.Query().Get("modelHistoryOffset"))
	offset = max(0, offset)
	if filter == "" {
		offset = 0
	}
	const pageSize = 10
	labels := profileLabels{store: s.store, ownerUserID: scope.userID, known: map[string]string{}}
	var history []store.ItemSessionModelHistory
	for _, helper := range view.Helpers {
		if (filter != "" && helper.SessionID != filter) || !scope.can(helper.WorkspaceID, store.WorkspaceRoleViewer) {
			continue
		}
		session, err := s.store.GetAgentSessionSummary(ctx, helper.SessionID)
		if errors.Is(err, store.ErrNotFound) {
			continue
		}
		if err != nil {
			return nil, err
		}
		switches, err := s.store.SessionModelSwitches(ctx, session.ID, offset, pageSize+1)
		if err != nil {
			return nil, err
		}
		entry := store.ItemSessionModelHistory{SessionID: session.ID, Current: store.SessionModelBindingFacts{
			Runtime: session.Provider, ProfileID: session.ProfileID, ProfileLabel: session.ProfileLabel, Model: session.Model, Effort: session.Effort(),
		}, Switches: switches[:min(len(switches), pageSize)]}
		for i := range entry.Switches {
			for _, binding := range []*store.SessionModelBindingFacts{&entry.Switches[i].From, &entry.Switches[i].To} {
				if binding.ProfileLabel, err = labels.of(ctx, binding.ProfileID); err != nil {
					return nil, err
				}
			}
		}
		if len(switches) > pageSize {
			entry.NextOffset = offset + pageSize
		}
		history = append(history, entry)
	}
	return history, nil
}

// handleReportPersonalAgentItems answers the review of [from, to)
// (GET /api/personal-agent/items/report). It is data only; the assistant
// may write prose from it. Registered as a literal route, so it is never
// read as an item id.
func (s *Server) handleReportPersonalAgentItems(w http.ResponseWriter, r *http.Request) {
	agent, ok := s.personalAgentOf(w, r)
	if !ok {
		return
	}
	query := r.URL.Query()
	from, ok := personalAgentItemInstant(w, query, "from")
	if !ok {
		return
	}
	to, ok := personalAgentItemInstant(w, query, "to")
	if !ok {
		return
	}
	if from == nil || to == nil {
		writeError(w, http.StatusBadRequest, "from and to are required RFC 3339 times")
		return
	}
	if !from.Before(*to) {
		writeError(w, http.StatusBadRequest, "from must be before to")
		return
	}
	ctx := r.Context()
	report, err := s.store.ReportPersonalAgentItems(ctx, agent.ID, formatPersonalAgentItemInstant(from), formatPersonalAgentItemInstant(to))
	if err != nil {
		writeResult(w, nil, personalAgentItemError(err))
		return
	}
	facts, err := s.readItemHelperFacts(ctx, report.Helpers)
	if err != nil {
		writeResult(w, nil, err)
		return
	}
	groups := make([]store.PersonalAgentItemReportGroup, 0, len(report.Groups))
	for _, group := range report.Groups {
		items := make([]store.PersonalAgentItem, 0, len(group.Items))
		for _, item := range group.Items {
			view, err := facts.itemView(ctx, item, report.Helpers[item.ID])
			if err != nil {
				writeResult(w, nil, err)
				return
			}
			items = append(items, view)
		}
		groups = append(groups, store.PersonalAgentItemReportGroup{Kind: group.Kind, Items: items})
	}
	writeResult(w, store.PersonalAgentItemReport{From: report.From, To: report.To, Counts: report.Counts, Groups: groups}, nil)
}

// handleEditPersonalAgentItem is the person's own edit
// (PUT /api/personal-agent/items/{id}): the fields the body names and, when it
// names archived, the archive or restore that goes with them. A request the
// store refuses writes nothing: an archive of an open item is 409, a stale
// revision 409, a dependency cycle 400.
func (s *Server) handleEditPersonalAgentItem(w http.ResponseWriter, r *http.Request) {
	agent, ok := s.personalAgentOfItem(w, r)
	if !ok {
		return
	}
	var input struct {
		store.PersonalAgentItemEditInput
		Plan *struct {
			store.PersonalAgentItemPlanChoice
			Acceptance []string `json:"acceptance"`
		} `json:"plan"`
	}
	if !decodeJSONRequest(w, r, &input) {
		return
	}
	ctx := r.Context()
	id := r.PathValue("id")
	fields := store.PersonalAgentListItemInput{Reason: input.Reason, Text: optionalString(input.Text), When: optionalString(input.When), Status: optionalString(input.Status), Owner: optionalString(input.Owner)}
	if input.Revision != 0 {
		revision := int64(input.Revision)
		fields.Revision = &revision
	}
	if input.Plan != nil {
		fields.PlanChoice = &input.Plan.PersonalAgentItemPlanChoice
		if fields.PlanChoice.Deliverables == nil {
			fields.PlanChoice.Deliverables = store.DeliverablesFromAcceptance(input.Plan.Acceptance)
			fields.LegacyDeliverables = input.Plan.Acceptance != nil
		}
	}
	if err := s.editPersonalAgentItem(ctx, agent, id, fields, input.Archived); err != nil {
		writeResult(w, nil, err)
		return
	}
	item, err := s.store.GetPersonalAgentItem(ctx, agent.ID, id)
	if err != nil {
		writeResult(w, nil, err)
		return
	}
	view, err := s.personalAgentItemWithHelpers(ctx, agent.ID, item)
	writeResult(w, view, err)
}

func (s *Server) handlePersonalAgentDeliverableAction(kind string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		agent, ok := s.personalAgentOfItem(w, r)
		if !ok {
			return
		}
		var input store.PersonalAgentItemDeliverableActionInput
		if !decodeJSONRequest(w, r, &input) {
			return
		}
		item, err := s.assistant.ActOnDeliverable(r.Context(), agent, r.PathValue("id"), kind, input)
		if err != nil {
			writeResult(w, nil, err)
			return
		}
		view, err := s.personalAgentItemWithHelpers(r.Context(), agent.ID, item)
		writeResult(w, view, err)
	}
}

func (s *Server) handleDeletePersonalAgentItem(w http.ResponseWriter, r *http.Request) {
	agent, ok := s.personalAgentOfItem(w, r)
	if !ok {
		return
	}
	itemID := r.PathValue("id")
	if err := s.store.DeletePersonalAgentItem(r.Context(), agent.ID, itemID); err != nil {
		writeResult(w, nil, err)
		return
	}
	if _, err := s.store.ResolvePendingItems(r.Context(), store.PendingResolution{
		Key:              store.ItemDonePendingKey(itemID),
		Sources:          []string{store.PendingSourceItemDone},
		State:            store.PendingSuperseded,
		Outcome:          store.PendingOutcomeAutoResolved,
		ResolutionReason: store.PendingResolutionAutoResolved,
		ResolutionDetail: "item_deleted",
	}); err != nil {
		log.Printf("personal agent item %s: supersede done notice after delete: %v", itemID, err)
	}
	w.WriteHeader(http.StatusNoContent)
}

// optionalString is a generated string field's value: nil when the body
// left it out, which the generated type shows as "".
func optionalString(value string) *string {
	if value == "" {
		return nil
	}
	return &value
}

// editPersonalAgentItem is the person's edit of an item (PUT
// /api/personal-agent/items/{id}): the assistant's EditItem, recorded as the
// person. It saves the fields and the archive in one transaction, and the
// item's helper sessions follow its archive.
func (s *Server) editPersonalAgentItem(ctx context.Context, agent store.PersonalAgent, id string, fields store.PersonalAgentListItemInput, archived *bool) error {
	_, err := s.assistant.EditItem(ctx, agent, id, fields, archived, store.PersonalAgentActorPerson)
	return err
}

// archiveItemSessions archives the helper sessions an item takes with it, one
// archive call each, skipping those already archived. Each session the call
// takes gets an archived event on the item, recorded for recordAs; one the call
// refuses gets none. It returns the failures, each named by its session, so
// the sweep and the person's archive can report them.
func (s *Server) archiveItemSessions(ctx context.Context, actor Actor, recordAs, assistantID, itemID string, sessionIDs []string) error {
	var failures []error
	for _, id := range sessionIDs {
		session, err := s.store.GetAgentSessionSummary(ctx, id)
		if err != nil {
			failures = append(failures, fmt.Errorf("session %s: %w", id, err))
			continue
		}
		if session.ArchivedAt != "" {
			continue
		}
		if err := s.setItemSessionArchived(ctx, actor, session, false); err != nil {
			failures = append(failures, fmt.Errorf("session %s: %w", id, err))
			continue
		}
		if err := s.store.RecordPersonalAgentItemSessionEvent(ctx, recordAs, assistantID, itemID, store.PersonalAgentItemEventArchived, id); err != nil {
			failures = append(failures, fmt.Errorf("session %s: %w", id, err))
		}
	}
	return errors.Join(failures...)
}

// restoreItemSessions restores exactly the helper sessions the item's last
// archive took (cascaded: the archived events that named them), and records each restore
// for recordAs. A session is restored only while it still holds the archive
// that its event recorded: one the person archived by hand since then, or one
// never taken by the cascade, stays archived.
func (s *Server) restoreItemSessions(ctx context.Context, actor Actor, recordAs, assistantID, itemID string, cascaded []store.PersonalAgentItemEvent) error {
	var failures []error
	seen := map[string]bool{}
	for index := len(cascaded) - 1; index >= 0; index-- {
		event := cascaded[index]
		id := event.Detail.SessionID
		if seen[id] {
			continue
		}
		seen[id] = true
		session, err := s.store.GetAgentSessionSummary(ctx, id)
		if err != nil {
			failures = append(failures, fmt.Errorf("session %s: %w", id, err))
			continue
		}
		if session.ArchivedAt == "" {
			continue
		}
		archivedAt, err := time.Parse(time.RFC3339Nano, session.ArchivedAt)
		if err != nil {
			failures = append(failures, fmt.Errorf("session %s archive time %q: %w", id, session.ArchivedAt, err))
			continue
		}
		cascadedAt, err := time.Parse(time.RFC3339Nano, event.At)
		if err != nil {
			failures = append(failures, fmt.Errorf("session %s event time %q: %w", id, event.At, err))
			continue
		}
		if archivedAt.After(cascadedAt) {
			continue
		}
		if err := s.setItemSessionArchived(ctx, actor, session, true); err != nil {
			failures = append(failures, fmt.Errorf("session %s: %w", id, err))
			continue
		}
		if err := s.store.RecordPersonalAgentItemSessionEvent(ctx, recordAs, assistantID, itemID, store.PersonalAgentItemEventRestored, id); err != nil {
			failures = append(failures, fmt.Errorf("session %s: %w", id, err))
		}
	}
	return errors.Join(failures...)
}

// setItemSessionArchived archives or restores one helper session through
// archiveChats, the session archive the chat list uses, and checks it took.
func (s *Server) setItemSessionArchived(ctx context.Context, actor Actor, session store.AgentSession, restore bool) error {
	input := store.ArchiveChatsInput{WorkspaceID: session.WorkspaceID, ChatIDs: []string{session.ID}}
	result, err := s.archiveChats(ctx, actor, input, restore)
	if err != nil {
		return err
	}
	if !slices.Contains(result.Archived, session.ID) {
		return errors.New("the session archive did not take it")
	}
	return nil
}

// archiveItemSessionsForAssistant is the assistant's port for an item's archive
// (assistant.Ports.ArchiveItemSessions): the sessions are archived as the person
// whose assistant the item is on, and recorded for recordAs.
func (s *Server) archiveItemSessionsForAssistant(ctx context.Context, recordAs, assistantID, itemID string, sessionIDs []string) error {
	actor, err := s.personActorOf(ctx, assistantID)
	if err != nil {
		return err
	}
	return s.archiveItemSessions(ctx, actor, recordAs, assistantID, itemID, sessionIDs)
}

// restoreItemSessionsForAssistant is the assistant's port for an item's restore
// (assistant.Ports.RestoreItemSessions), as archiveItemSessionsForAssistant.
func (s *Server) restoreItemSessionsForAssistant(ctx context.Context, recordAs, assistantID, itemID string, cascaded []store.PersonalAgentItemEvent) error {
	actor, err := s.personActorOf(ctx, assistantID)
	if err != nil {
		return err
	}
	return s.restoreItemSessions(ctx, actor, recordAs, assistantID, itemID, cascaded)
}

// personActorOf is the person whose assistant assistantID is, the actor the
// session archive of its items runs as.
func (s *Server) personActorOf(ctx context.Context, assistantID string) (Actor, error) {
	agent, err := s.store.GetAssistant(ctx, assistantID)
	if err != nil {
		return Actor{}, err
	}
	person, err := s.store.GetUser(ctx, agent.UserID)
	if err != nil {
		return Actor{}, err
	}
	return Actor{Kind: ActorAccount, Account: &person}, nil
}

// personalAgentItemWithHelpers is one item with the helpers that work on it.
func (s *Server) personalAgentItemWithHelpers(ctx context.Context, assistantID string, item store.PersonalAgentListItem) (store.PersonalAgentItem, error) {
	helpers, err := s.store.ListPersonalAgentItemHelpers(ctx, assistantID, item.ID)
	if err != nil {
		return store.PersonalAgentItem{}, err
	}
	facts, err := s.readItemHelperFacts(ctx, map[string][]store.PersonalAgentTask{item.ID: helpers})
	if err != nil {
		return store.PersonalAgentItem{}, err
	}
	return facts.itemView(ctx, item, helpers)
}

// itemHelperFacts are what the helpers of a page of items show of their
// workspaces and sessions, read once for the page: per helper, they were
// the read pool's busiest callers after a restart and made the item list
// take seconds (DEV-399, CHAT-19).
type itemHelperFacts struct {
	store      Backend
	workspaces map[string]store.WorkspaceProjection
	sessions   map[string]store.HelperSessionState
	// roles are each person's workspace roles, read when a tracked helper
	// asks.
	roles map[string]map[string]string
}

func (s *Server) readItemHelperFacts(ctx context.Context, helpers map[string][]store.PersonalAgentTask) (itemHelperFacts, error) {
	facts := itemHelperFacts{store: s.store, workspaces: map[string]store.WorkspaceProjection{}, roles: map[string]map[string]string{}}
	seenWorkspaces := map[string]bool{}
	var sessionIDs []string
	for _, tasks := range helpers {
		for _, task := range tasks {
			if !seenWorkspaces[task.WorkspaceID] {
				seenWorkspaces[task.WorkspaceID] = true
				workspace, err := s.store.GetWorkspace(ctx, task.WorkspaceID)
				switch {
				case err == nil:
					facts.workspaces[task.WorkspaceID] = workspace
				case !errors.Is(err, store.ErrNotFound):
					return facts, fmt.Errorf("read helper workspace: %w", err)
				}
			}
			if task.SessionID != "" {
				sessionIDs = append(sessionIDs, task.SessionID)
			}
		}
	}
	if len(sessionIDs) == 0 {
		return facts, nil
	}
	sessions, err := s.store.HelperSessionStates(ctx, sessionIDs)
	if err != nil {
		return facts, fmt.Errorf("read helper sessions: %w", err)
	}
	facts.sessions = sessions
	return facts, nil
}

// isAssistantWorkspace reports whether a workspace is a person's assistant
// workspace, reading each one once for the page.
func (facts itemHelperFacts) isAssistantWorkspace(ctx context.Context) func(string) bool {
	return func(id string) bool {
		workspace, known := facts.workspaces[id]
		if !known {
			read, err := facts.store.GetWorkspace(ctx, id)
			if err != nil {
				return false
			}
			facts.workspaces[id], workspace = read, read
		}
		return workspace.Kind == store.WorkspaceKindPersonalAgent
	}
}

// itemView maps a store item and its helper tasks to the contract's
// PersonalAgentItem.
func (facts itemHelperFacts) itemView(ctx context.Context, item store.PersonalAgentListItem, tasks []store.PersonalAgentTask) (store.PersonalAgentItem, error) {
	helpers := make([]store.PersonalAgentItemHelper, 0, len(tasks))
	visibleTasks := make([]store.PersonalAgentTask, 0, len(tasks))
	for _, task := range tasks {
		if task.PersonTracked {
			roles, read := facts.roles[item.UserID]
			if !read {
				var err error
				roles, err = facts.store.WorkspaceRolesForUser(ctx, item.UserID)
				if err != nil {
					return store.PersonalAgentItem{}, err
				}
				facts.roles[item.UserID] = roles
			}
			if roles[task.WorkspaceID] == "" {
				continue
			}
		}
		visibleTasks = append(visibleTasks, task)
		helpers = append(helpers, facts.helperView(task))
	}
	return store.PersonalAgentItem{
		ID:              item.ID,
		AssistantID:     item.AssistantID,
		IntentRevision:  int(item.IntentRevision),
		Revision:        int(item.Revision),
		Owner:           item.Owner,
		Text:            item.Text,
		When:            item.When,
		At:              item.At,
		Remind:          item.Remind,
		Status:          item.Status,
		Summary:         item.Summary,
		Quote:           item.Quote,
		Origin:          item.Origin,
		SourceSessionID: item.SourceSessionID,
		SourceInputID:   item.SourceInputID,
		Plan:            store.ItemFileRefWorkspaces(item, tasks, facts.isAssistantWorkspace(ctx)),
		HomeWorkspaceID: item.HomeWorkspaceID,
		Touches:         store.ItemTouches(item.HomeWorkspaceID, visibleTasks),
		HolderSessionID: item.HolderSessionID,
		ArchivedAt:      item.ArchivedAt,
		RemindedAt:      item.RemindedAt,
		CreatedAt:       item.CreatedAt,
		UpdatedAt:       item.UpdatedAt,
		ClosedAt:        item.ClosedAt,
		Helpers:         helpers,
	}, nil
}

// helperView is one helper of an item: its session, its workspace, and
// whether it is archived.
func (facts itemHelperFacts) helperView(task store.PersonalAgentTask) store.PersonalAgentItemHelper {
	helper := store.PersonalAgentItemHelper{
		PersonTracked: task.PersonTracked,
		SessionID:     task.SessionID,
		Title:         task.Title,
		WorkspaceID:   task.WorkspaceID,
		Status:        task.Status,
		ReadOnly:      task.ReadOnly,
		StartedAt:     task.CreatedAt,
		EndedAt:       task.EndedAt,
	}
	if workspace, ok := facts.workspaces[task.WorkspaceID]; ok {
		helper.Project = workspace.Name
	}
	if session, ok := facts.sessions[task.SessionID]; ok && task.SessionID != "" {
		helper.Archived = session.ArchivedAt != ""
		helper.Model, helper.Effort = session.Model, session.Effort
		if task.PersonTracked {
			helper.StartedAt = session.StartedAt
		}
	}
	return helper
}

// profileLabels names the connections a model history mentions by their
// display name, for the ones the person owns; any other id stays unnamed.
type profileLabels struct {
	store       store.Store
	ownerUserID string
	known       map[string]string
}

func (l profileLabels) of(ctx context.Context, profileID string) (string, error) {
	if profileID == "" {
		return "", nil
	}
	if label, ok := l.known[profileID]; ok {
		return label, nil
	}
	profile, err := l.store.GetProfile(ctx, profileID)
	switch {
	case errors.Is(err, store.ErrProfileNotFound):
	case err != nil:
		return "", err
	case profile.OwnerUserID == l.ownerUserID:
		l.known[profileID] = profile.Label
		return profile.Label, nil
	}
	l.known[profileID] = ""
	return "", nil
}
