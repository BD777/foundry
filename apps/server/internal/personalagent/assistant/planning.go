package assistant

import (
	"context"
	"fmt"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/foundry-dev/foundry/apps/server/internal/personalagent"
	"github.com/foundry-dev/foundry/apps/server/internal/personalagent/flow"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// Links provide context; they never grant the caller control of a session,
// ownership of a service, or permission to copy another workspace's content.
// home is the item's home as it will be saved: the plan's workspaceId is that
// home, never a second record of it.
func (s *Service) validateItemPlan(ctx context.Context, agent store.PersonalAgent, itemID string, plan *store.PersonalAgentItemPlan, home string) error {
	userID := agent.UserID
	if !slices.Contains([]string{"record", "execute"}, plan.Mode) ||
		!slices.Contains([]string{"inbox", "ready", "waiting", "working", "review"}, plan.Progress) {
		return invalid("plan requires mode record/execute and progress inbox/ready/waiting/working/review")
	}
	if plan.WaitingOn != "" && plan.WaitingOn != store.ItemWaitingOnPerson {
		return invalid("plan.waitingOn is %q (the item waits on the person) or empty", store.ItemWaitingOnPerson)
	}
	if len(plan.NextAction) > 2000 || len(plan.WaitingFor) > 1000 ||
		len(plan.WorkRefs) > 32 || len(plan.Evidence) > 32 {
		return invalid("plan exceeds its size limits")
	}
	if err := validateItemDeliverables(plan.Outcome, plan.Deliverables); err != nil {
		return err
	}
	roles, err := s.store.WorkspaceRolesForUser(ctx, userID)
	if err != nil {
		return err
	}
	if route := plan.Route; route != nil {
		if !slices.Contains([]string{"record", "continue", "existing", "create", "multiple", "clarify"}, route.Kind) || strings.TrimSpace(route.Reason) == "" || len(route.Reason) > 2000 || len(route.Alternatives) > 8 {
			return invalid("invalid routing decision")
		}
		for _, candidate := range route.Alternatives {
			if roles[candidate] == "" {
				return &personalagent.Refusal{Status: http.StatusNotFound, Err: store.ErrNotFound}
			}
		}
		if route.Kind == "clarify" {
			route.NeedsClarification = true
		}
	}
	user, err := s.store.GetUser(ctx, userID)
	if err != nil {
		return err
	}
	for _, ref := range plan.WorkRefs {
		if ref.ID == "" || ref.WorkspaceID == "" || roles[ref.WorkspaceID] == "" ||
			!slices.Contains([]string{"observing", "executing", "dependency"}, ref.Relation) {
			return invalid("invalid work reference")
		}
		switch ref.Kind {
		case "session":
			session, err := s.store.GetAgentSessionSummary(ctx, ref.ID)
			if err != nil || session.WorkspaceID != ref.WorkspaceID || !s.server.CanReadSession(ctx, user, session) {
				return &personalagent.Refusal{Status: http.StatusNotFound, Err: store.ErrNotFound}
			}
			if ref.Relation == "executing" && !s.server.CanControlSession(ctx, user, session) {
				return invalid("this session may only be observed")
			}
		case "issue":
			issue, err := s.store.GetIssue(ctx, ref.ID)
			if err != nil || issue.WorkspaceID != ref.WorkspaceID {
				return &personalagent.Refusal{Status: http.StatusNotFound, Err: store.ErrNotFound}
			}
		case "service":
			services, err := s.store.ListWorkspaceServices(ctx, ref.WorkspaceID)
			if err != nil {
				return err
			}
			if !slices.ContainsFunc(services, func(work store.SessionWork) bool { return work.ID == ref.ID }) {
				return &personalagent.Refusal{Status: http.StatusNotFound, Err: store.ErrNotFound}
			}
			if ref.Relation == "executing" {
				return invalid("a service reference observes its independent lifecycle")
			}
		default:
			return invalid("work reference kind must be session, issue or service")
		}
	}
	for _, evidence := range plan.Evidence {
		if !slices.Contains([]string{"session", "issue", "file", "url", "user"}, evidence.Kind) ||
			strings.TrimSpace(evidence.Ref) == "" || len(evidence.Ref) > 2000 || len(evidence.Summary) > 2000 {
			return invalid("invalid evidence reference")
		}
		if _, err := time.Parse(time.RFC3339, evidence.ObservedAt); err != nil {
			return invalid("evidence requires an observation time")
		}
		switch evidence.Kind {
		case "session":
			id, input, _ := strings.Cut(evidence.Ref, "#")
			session, e := s.store.GetAgentSessionSummary(ctx, id)
			if e != nil || !s.server.CanReadSession(ctx, user, session) {
				return &personalagent.Refusal{Status: http.StatusNotFound, Err: store.ErrNotFound}
			}
			if session.Status != "completed" || (input != "" && session.Input.ID != input) {
				return invalid("completion evidence must point to a completed current input; use a file artifact for historical outputs")
			}
		case "issue":
			issue, e := s.store.GetIssue(ctx, evidence.Ref)
			if e != nil || roles[issue.WorkspaceID] == "" {
				return &personalagent.Refusal{Status: http.StatusNotFound, Err: store.ErrNotFound}
			}
		case "url":
			u, e := url.Parse(evidence.Ref)
			if e != nil || (u.Scheme != "https" && u.Scheme != "http") || u.Host == "" || u.User != nil {
				return invalid("evidence link must be an HTTP(S) URL without credentials")
			}
		case "file":
			if home == "" || strings.HasPrefix(evidence.Ref, "/") || strings.Contains(evidence.Ref, "\\") {
				return invalid("file evidence needs a relative path in the selected workspace")
			}
			for _, part := range strings.Split(evidence.Ref, "/") {
				if part == ".." {
					return invalid("file evidence cannot escape its workspace")
				}
			}
		}
	}
	items, err := s.store.ListPersonalAgentItems(ctx, agent.ID, "0001-01-01")
	if err != nil {
		return err
	}
	graph := map[string][]string{}
	for _, item := range items {
		graph[item.ID] = nil
		if item.Plan != nil {
			graph[item.ID] = item.Plan.Dependencies
		}
	}
	if itemID == "" {
		itemID = "new-item"
	}
	graph[itemID] = plan.Dependencies
	if err := flow.CheckItemDependencies(itemID, graph); err != nil {
		return invalid("%v", err)
	}
	return nil
}

// validateItemDeliverables checks supplied fields for both agent and person edits.
func validateItemDeliverables(outcome *string, deliverables []store.PersonalAgentItemDeliverable) error {
	if outcome != nil && utf8.RuneCountInString(strings.TrimSpace(*outcome)) > 200 {
		return invalid("plan.outcome must be at most 200 characters")
	}
	if len(deliverables) > 12 {
		return invalid("plan.deliverables holds at most 12 deliverables")
	}
	ids := make(map[string]bool, len(deliverables))
	for i, deliverable := range deliverables {
		field := fmt.Sprintf("plan.deliverables[%d]", i)
		id := strings.TrimSpace(deliverable.ID)
		if id != "" {
			if ids[id] {
				return invalid("%s.id duplicates %q", field, id)
			}
			ids[id] = true
		}
		if n := utf8.RuneCountInString(strings.TrimSpace(deliverable.Text)); n < 1 || n > 200 {
			return invalid("%s.text must be 1 to 200 characters", field)
		}
		if n := utf8.RuneCountInString(strings.TrimSpace(deliverable.DoneWhen)); n < 1 || n > 500 {
			return invalid("%s.doneWhen must be 1 to 500 characters: short criteria, one per line", field)
		}
		if !deliverable.State.Valid() {
			return invalid("%s.state must be planned, in_progress, delivered or dropped", field)
		}
		if utf8.RuneCountInString(strings.TrimSpace(deliverable.Note)) > 200 {
			return invalid("%s.note must be at most 200 characters", field)
		}
		if err := validateDeliverableRefs(field+".refs", deliverable.Refs); err != nil {
			return err
		}
	}
	return nil
}

// ValidateRefs checks references outside a plan (a needs_you card's) by the
// rules of a deliverable's.
func ValidateRefs(field string, refs []store.PersonalAgentItemDeliverableRef) error {
	return validateDeliverableRefs(field, refs)
}

func validateDeliverableRefs(field string, refs []store.PersonalAgentItemDeliverableRef) error {
	if len(refs) > 8 {
		return invalid("%s holds at most 8 references", field)
	}
	for i, ref := range refs {
		refField := fmt.Sprintf("%s[%d]", field, i)
		if !ref.Kind.Valid() {
			return invalid("%s.kind must be session, pr, file or url", refField)
		}
		if n := utf8.RuneCountInString(strings.TrimSpace(ref.Ref)); n < 1 || n > 2000 {
			return invalid("%s.ref must be 1 to 2000 characters", refField)
		}
		if utf8.RuneCountInString(strings.TrimSpace(ref.Label)) > 80 {
			return invalid("%s.label must be at most 80 characters", refField)
		}
		if len(strings.TrimSpace(ref.WorkspaceID)) > 200 {
			return invalid("%s.workspaceId must be at most 200 characters", refField)
		}
	}
	return nil
}
