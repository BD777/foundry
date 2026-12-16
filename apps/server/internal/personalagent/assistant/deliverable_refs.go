package assistant

import (
	"context"
	"errors"
	"fmt"
	"log"
	"maps"
	"net/http"
	"net/url"
	"path"
	"slices"
	"strings"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// A deliverable marked delivered, and an item closed done, rest on their
// references (PA-30): Foundry checks that each one resolves before it saves
// the claim, and refuses with what it found when one does not. A session
// reference names a session the person can read, a pull request or link a
// well-formed http(s) URL, and a file one that exists in its workspace, read
// through the workspace's device.

// checkDeliveredRefs checks the references of the deliverables of item's
// plan that this write delivers: each one newly delivered or whose
// references changed, and with closing (the item becomes done) every
// delivered one. previous is the plan before the write. A delivery the
// person accepted without the check, its references unchanged, is not
// checked again.
//
// When a saved deliverable is refused only because its files could not be
// checked (their computer offline or not answering), Foundry records that on
// the deliverable (uncheckedDelivery), so the item page shows it and the
// person may accept it without the check.
func (s *Service) checkDeliveredRefs(ctx context.Context, agent store.PersonalAgent, item store.PersonalAgentListItem, previous *store.PersonalAgentItemPlan, closing bool) error {
	if item.Plan == nil {
		return nil
	}
	before := map[string]store.PersonalAgentItemDeliverable{}
	if previous != nil {
		for _, d := range previous.Deliverables {
			before[d.ID] = d
		}
	}
	delivering := map[string]bool{}
	for i, d := range item.Plan.Deliverables {
		if d.State != store.PersonalAgentItemDeliverableStateDelivered || len(d.Refs) == 0 {
			continue
		}
		old, existed := before[d.ID]
		if existed && old.State == store.PersonalAgentItemDeliverableStateDelivered && slices.Equal(old.Refs, d.Refs) &&
			old.UncheckedDelivery != nil && old.UncheckedDelivery.AcceptedAt != "" {
			continue
		}
		if closing || d.ID == "" || !existed || old.State != store.PersonalAgentItemDeliverableStateDelivered || !slices.Equal(old.Refs, d.Refs) {
			delivering[deliverableKey(d, i)] = true
		}
	}
	if len(delivering) == 0 {
		return nil
	}
	var helpers []store.PersonalAgentTask
	if item.ID != "" {
		var err error
		if helpers, err = s.store.ListPersonalAgentItemHelpers(ctx, item.AssistantID, item.ID); err != nil {
			return err
		}
	}
	plan := store.ItemFileRefWorkspaces(item, helpers, s.isAssistantWorkspace(ctx))
	user, err := s.store.GetUser(ctx, agent.UserID)
	if err != nil {
		return err
	}
	roles, err := s.store.WorkspaceRolesForUser(ctx, agent.UserID)
	if err != nil {
		return err
	}
	var problems []string
	unchecked := map[string]store.PersonalAgentItemDeliverableUncheckedDelivery{}
	for i, d := range plan.Deliverables {
		if !delivering[deliverableKey(d, i)] {
			continue
		}
		record := store.PersonalAgentItemDeliverableUncheckedDelivery{SessionID: item.WritingSessionID, Refs: d.Refs, Conclusion: d.Conclusion}
		checked := false
		for _, ref := range d.Refs {
			finding := s.refProblem(ctx, user, roles, ref)
			if finding.problem == "" {
				continue
			}
			problems = append(problems, fmt.Sprintf("%s %s %q: %s", deliverableLabel(d, i), ref.Kind, ref.Ref, finding.problem))
			if finding.unchecked == nil {
				checked = true
				continue
			}
			finding.unchecked.Ref = ref
			record.Problems = append(record.Problems, *finding.unchecked)
		}
		if _, saved := before[d.ID]; saved && !checked && len(record.Problems) > 0 {
			unchecked[d.ID] = record
		}
	}
	if len(problems) == 0 {
		return nil
	}
	recorded := s.recordUncheckedDeliveries(ctx, agent, item, unchecked)
	note := ""
	if len(recorded) > 0 {
		note = fmt.Sprintf(" Foundry recorded on deliverable %s that it could not check these files; only the person may accept it without the check, on the item page.", strings.Join(recorded, ", "))
	}
	return refuse(store.PersonalAgentRefusalInvalid, http.StatusConflict,
		"not saved: a delivered deliverable's references must resolve, and these do not: %s. Correct the references, or keep the deliverable in_progress until what they name exists.%s",
		strings.Join(problems, "; "), note)
}

// recordUncheckedDeliveries records on each saved deliverable the delivery
// Foundry refused only because it could not check its files, and answers
// the deliverables it recorded on.
func (s *Service) recordUncheckedDeliveries(ctx context.Context, agent store.PersonalAgent, item store.PersonalAgentListItem, unchecked map[string]store.PersonalAgentItemDeliverableUncheckedDelivery) []string {
	if len(unchecked) == 0 || item.ID == "" {
		return nil
	}
	ids := slices.Sorted(maps.Keys(unchecked))
	var recorded []string
	for _, id := range ids {
		stored, err := s.store.GetPersonalAgentItem(ctx, agent.ID, item.ID)
		if err != nil {
			log.Printf("personal agent item %s: read to record an unchecked delivery: %v", item.ID, err)
			return recorded
		}
		record := unchecked[id]
		stored.WritingSessionID = item.WritingSessionID
		stored.DeliverableAction = &store.ItemDeliverableAction{Kind: "unchecked", ID: id, UncheckedDelivery: &record}
		actor := store.PersonalAgentActorAssistant
		if item.WritingSessionID != "" {
			actor = store.PersonalAgentActorSession
		}
		if _, err := s.store.SavePersonalAgentItem(ctx, actor, stored); err != nil {
			log.Printf("personal agent item %s: record unchecked delivery of %s: %v", item.ID, id, err)
			continue
		}
		recorded = append(recorded, id)
	}
	return recorded
}

// deliverableKey names a deliverable of a plan by its id, or by its place
// for one not saved yet.
func deliverableKey(d store.PersonalAgentItemDeliverable, i int) string {
	if d.ID != "" {
		return d.ID
	}
	return fmt.Sprintf("#%d", i)
}

func deliverableLabel(d store.PersonalAgentItemDeliverable, i int) string {
	if d.ID != "" {
		return "deliverable " + d.ID
	}
	return fmt.Sprintf("plan.deliverables[%d]", i)
}

// refFinding is why a reference does not resolve ("" when it does), and,
// when Foundry could not check it at all, why (unchecked).
type refFinding struct {
	problem   string
	unchecked *store.PersonalAgentItemDeliverableUncheckedRef
}

// refProblem is why ref does not resolve.
func (s *Service) refProblem(ctx context.Context, user store.User, roles map[string]string, ref store.PersonalAgentItemDeliverableRef) refFinding {
	value := strings.TrimSpace(ref.Ref)
	switch ref.Kind {
	case store.PersonalAgentItemDeliverableRefKindSession:
		id := sessionRefID(value)
		session, err := s.store.GetAgentSessionSummary(ctx, id)
		if err != nil || !s.server.CanReadSession(ctx, user, session) {
			return refFinding{problem: fmt.Sprintf("no session %s the person can read", id)}
		}
	case store.PersonalAgentItemDeliverableRefKindPr, store.PersonalAgentItemDeliverableRefKindURL:
		u, err := url.Parse(value)
		if err != nil || (u.Scheme != "https" && u.Scheme != "http") || u.Host == "" || u.User != nil {
			return refFinding{problem: "not an http(s) URL with a host and no credentials"}
		}
		if ref.Kind == store.PersonalAgentItemDeliverableRefKindPr && strings.Trim(u.Path, "/") == "" {
			return refFinding{problem: "a pull request URL names the pull request, not only the site"}
		}
	case store.PersonalAgentItemDeliverableRefKindFile:
		return s.fileRefProblem(ctx, roles, ref.WorkspaceID, value)
	}
	return refFinding{}
}

// fileRefProblem is why a file reference does not resolve: no workspace to
// look in, one the person cannot reach, a path outside it, a computer that
// is offline or does not answer (unchecked), or no such file or folder there.
func (s *Service) fileRefProblem(ctx context.Context, roles map[string]string, workspaceID, filePath string) refFinding {
	if workspaceID == "" {
		return refFinding{problem: "no workspace to look in: give the reference's workspaceId"}
	}
	if roles[workspaceID] == "" {
		return refFinding{problem: fmt.Sprintf("workspace %s is not one the person can reach", workspaceID)}
	}
	if strings.HasPrefix(filePath, "/") || strings.Contains(filePath, "\\") || slices.Contains(strings.Split(filePath, "/"), "..") {
		return refFinding{problem: "a file reference is a path relative to its workspace"}
	}
	workspace, err := s.store.GetWorkspace(ctx, workspaceID)
	if errors.Is(err, store.ErrNotFound) {
		return refFinding{problem: fmt.Sprintf("no workspace %s", workspaceID)}
	}
	if err != nil {
		return refFinding{problem: fmt.Sprintf("workspace %s could not be read: %v", workspaceID, err)}
	}
	if workspace.DeviceID == "" {
		return refFinding{problem: fmt.Sprintf("workspace %s is on no computer", workspaceID)}
	}
	if !s.devices.Connected(workspace.DeviceID) {
		return s.uncheckedFile(ctx, workspace, store.PersonalAgentItemDeliverableUncheckedRefReasonDeviceOffline,
			fmt.Sprintf("the computer of workspace %s is offline, so Foundry cannot check the file now", workspaceID))
	}
	readCtx, cancel := context.WithTimeout(ctx, s.fileTimeout)
	defer cancel()
	_, readErr := s.devices.ReadWorkspaceFile(readCtx, workspace, filePath)
	if readErr == nil {
		return refFinding{}
	}
	// A folder is no file to read, and still exists.
	_, listErr := s.devices.ListWorkspaceTree(readCtx, workspace, filePath)
	if listErr == nil {
		return refFinding{}
	}
	switch {
	case !s.devices.Connected(workspace.DeviceID):
		return s.uncheckedFile(ctx, workspace, store.PersonalAgentItemDeliverableUncheckedRefReasonDeviceOffline,
			fmt.Sprintf("the computer of workspace %s went offline, so Foundry cannot check the file now", workspaceID))
	case errors.Is(readErr, context.DeadlineExceeded) || errors.Is(listErr, context.DeadlineExceeded):
		return s.uncheckedFile(ctx, workspace, store.PersonalAgentItemDeliverableUncheckedRefReasonDeviceUnreachable,
			fmt.Sprintf("the computer of workspace %s did not answer, so Foundry cannot check the file now", workspaceID))
	}
	return refFinding{problem: fmt.Sprintf("not found in workspace %s (%v)", workspaceID, readErr)}
}

func (s *Service) uncheckedFile(ctx context.Context, workspace store.WorkspaceProjection, reason store.PersonalAgentItemDeliverableUncheckedRefReason, problem string) refFinding {
	return refFinding{problem: problem, unchecked: &store.PersonalAgentItemDeliverableUncheckedRef{
		Reason: reason, DeviceID: workspace.DeviceID, DeviceLabel: s.devices.Label(ctx, workspace.DeviceID)}}
}

// sessionRefID is the session id of a session reference: the id, a chat
// link (/chats/<id>), or either with a #fragment.
func sessionRefID(ref string) string {
	ref, _, _ = strings.Cut(ref, "#")
	ref, _, _ = strings.Cut(ref, "?")
	if strings.Contains(ref, "/") {
		ref = path.Base(strings.TrimRight(ref, "/"))
	}
	return ref
}

// maxDoneRefs bounds the references an item's completion notice shows, as
// a question's.
const maxDoneRefs = 8

// itemDeliveredRefs are the references of the item's delivered
// deliverables, each file one with its workspace, for its completion notice.
func (s *Service) itemDeliveredRefs(ctx context.Context, item store.PersonalAgentListItem) []store.PersonalAgentItemDeliverableRef {
	if item.Plan == nil {
		return nil
	}
	helpers, err := s.store.ListPersonalAgentItemHelpers(ctx, item.AssistantID, item.ID)
	if err != nil {
		helpers = nil
	}
	plan := store.ItemFileRefWorkspaces(item, helpers, s.isAssistantWorkspace(ctx))
	var refs []store.PersonalAgentItemDeliverableRef
	for _, d := range plan.Deliverables {
		if d.State != store.PersonalAgentItemDeliverableStateDelivered {
			continue
		}
		for _, ref := range d.Refs {
			if len(refs) < maxDoneRefs && !slices.Contains(refs, ref) {
				refs = append(refs, ref)
			}
		}
	}
	return refs
}

// isAssistantWorkspace reports whether a workspace is an assistant's own, for
// placing file refs that name none (store.ItemFileRefWorkspaces).
func (s *Service) isAssistantWorkspace(ctx context.Context) func(string) bool {
	return func(id string) bool {
		workspace, err := s.store.GetWorkspace(ctx, id)
		return err == nil && workspace.Kind == store.WorkspaceKindPersonalAgent
	}
}
