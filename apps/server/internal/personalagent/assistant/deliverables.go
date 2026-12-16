package assistant

import (
	"context"
	"net/http"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

type listDeliverableView struct {
	store.PersonalAgentItemDeliverable
	HelpersEndedSinceUpdate int `json:"helpersEndedSinceUpdate"`
}

func (s *Service) planDeliverableVerification(scope Scope, item store.PersonalAgentListItem, args listItemArgs, actor string, write Write) (Write, error) {
	id := strings.TrimSpace(args.DeliverableID)
	if id == "" || args.Verification == nil || args.Revision == nil {
		return write, invalid("verify requires item.deliverableId, item.verification and item.revision from the result you checked")
	}
	v := args.Verification
	if !v.Verdict.Valid() {
		return write, invalid("item.verification.verdict must be passed, failed or uncertain")
	}
	if n := utf8.RuneCountInString(strings.TrimSpace(v.Method)); n < 1 || n > 300 {
		return write, invalid("item.verification.method must be 1 to 300 characters")
	}
	if n := utf8.RuneCountInString(strings.TrimSpace(v.Conclusion)); n < 1 || n > 1000 {
		return write, invalid("item.verification.conclusion must be 1 to 1000 characters")
	}
	if err := validateDeliverableRefs("item.verification.refs", v.Refs); err != nil {
		return write, err
	}
	item.WritingSessionID = scope.SessionID
	item.DeliverableAction = &store.ItemDeliverableAction{Kind: "verify", ID: id, Verification: v}
	write.WorkspaceID = item.HomeWorkspaceID
	write.Apply = func(ctx context.Context) (any, error) {
		saved, err := s.store.SavePersonalAgentItem(ctx, actor, item)
		if err != nil {
			return nil, itemRefusal(err)
		}
		return map[string]any{"status": "applied", "item": saved}, nil
	}
	return write, nil
}

// ActOnDeliverable applies the person's accept or reject to the revision the
// person saw. The rejection text is recorded on the deliverable; the Web sends
// it to the item conversation with the person's other changes, as one message.
func (s *Service) ActOnDeliverable(ctx context.Context, agent store.PersonalAgent, itemID, kind string, input store.PersonalAgentItemDeliverableActionInput) (store.PersonalAgentListItem, error) {
	id := strings.TrimSpace(input.DeliverableID)
	if input.Revision <= 0 || id == "" {
		return store.PersonalAgentListItem{}, invalid("revision and deliverableId are required")
	}
	item, err := s.conversationItem(ctx, agent, itemID)
	if err != nil {
		return store.PersonalAgentListItem{}, err
	}
	if int64(input.Revision) != item.Revision {
		return store.PersonalAgentListItem{}, itemRefusal(store.ErrPersonalAgentRevision)
	}
	action := &store.ItemDeliverableAction{Kind: kind, ID: id}
	if kind == "reject" {
		if item.ArchivedAt != "" {
			return store.PersonalAgentListItem{}, refuse(store.PersonalAgentRefusalInvalid, http.StatusConflict, "restore the item before rejecting a deliverable")
		}
		if strings.TrimSpace(input.Text) == "" || utf8.RuneCountInString(input.Text) > 500 {
			return store.PersonalAgentListItem{}, invalid("text must be 1 to 500 characters")
		}
		action.Rejection = input.Text
	} else if input.Text != "" {
		return store.PersonalAgentListItem{}, invalid("text belongs to reject")
	}
	if input.Unchecked {
		if kind != "accept" {
			return store.PersonalAgentListItem{}, invalid("unchecked belongs to accept")
		}
		action.Unchecked = true
	}
	item.DeliverableAction = action
	saved, err := s.store.SavePersonalAgentItem(ctx, store.PersonalAgentActorPerson, item)
	if err != nil {
		return saved, itemRefusal(err)
	}
	if kind == "reject" {
		s.resolveItemDoneNotice(ctx, saved.ID, "deliverable_rejected")
	}
	return saved, nil
}

// readVerifierItem supplies the current revision and evidence of the one item
// the verifier is linked to, including after task registration updates its plan.
func (s *Service) readVerifierItem(ctx context.Context, scope Scope) (listPage, error) {
	item, err := s.conversationItem(ctx, scope.Agent, scope.ItemID)
	if err != nil {
		return listPage{}, err
	}
	helpers, err := s.store.ListPersonalAgentItemHelpers(ctx, item.AssistantID, item.ID)
	if err != nil {
		return listPage{}, err
	}
	helpers = slices.DeleteFunc(helpers, func(helper store.PersonalAgentTask) bool {
		return !scope.Reaches(helper.WorkspaceID)
	})
	views, err := s.ItemViews(ctx, scope.Agent.UserID, []store.PersonalAgentListItem{item}, map[string][]store.PersonalAgentTask{item.ID: helpers}, scope.Reaches)
	if err != nil {
		return listPage{}, err
	}
	return listPage{
		Now:   time.Now().In(s.PersonLocation(ctx, scope.Agent)).Format("2006-01-02 15:04 MST"),
		Total: 1, Items: []listItemView{listItemViewOf(views[0])}, Operations: []store.PersonalAgentOperation{},
	}, nil
}
