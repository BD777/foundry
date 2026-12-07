package assistant

import (
	"context"

	"github.com/foundry-dev/foundry/apps/server/internal/permission"
	"github.com/foundry-dev/foundry/apps/server/internal/personalagent"
	"github.com/foundry-dev/foundry/apps/server/internal/personalagent/flow"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

func (s *Service) sendWorkspaceChatReview(ctx context.Context, agent store.PersonalAgent, day string) error {
	user, err := s.store.GetUser(ctx, agent.UserID)
	if err != nil || !user.Active() {
		return err
	}
	conversation := s.latestConversation(ctx, agent)
	if conversation == "" {
		return nil
	}
	roles, err := s.store.WorkspaceRolesForUser(ctx, agent.UserID)
	if err != nil {
		return err
	}
	pkg, err := s.store.GetPermissionPackage(ctx, agent.UserID, agent.PermissionPackageID)
	if err != nil {
		return err
	}
	access := permission.Access{Applicable: true, Agent: agent, Package: pkg}
	workspaces, err := s.store.ListWorkspaces(ctx)
	if err != nil {
		return err
	}
	query := store.WorkspaceChatFactsQuery{UserID: agent.UserID, AssistantID: agent.ID, ReviewOnly: true}
	for _, workspace := range workspaces {
		if workspace.ArchivedAt == "" && workspace.Kind != store.WorkspaceKindPersonalAgent && workspace.ChannelID == "" &&
			store.WorkspaceRoleAtLeast(roles[workspace.ID], store.WorkspaceRoleViewer) && access.WorkspaceAllowed(workspace.ID) {
			query.WorkspaceIDs = append(query.WorkspaceIDs, workspace.ID)
		}
	}
	page, err := s.store.ListWorkspaceChatFacts(ctx, query)
	if err != nil || len(page.Sessions) == 0 {
		return err
	}
	var unread, waiting int
	for _, fact := range page.Sessions {
		if fact.UnreadAnswer {
			unread++
		}
		if fact.WaitingForPerson > 0 {
			waiting++
		}
	}
	title := s.sayList(ctx, agent, "workspaceChatReviewTitle")
	facts := s.sayList(ctx, agent, "workspaceChatReviewSummary", unread, waiting)
	notice := store.SessionInboxItem{
		SessionID:         conversation,
		InputID:           flow.InputID("workspace-chat-review:" + agent.ID + ":" + day),
		SenderSessionID:   store.PersonalAgentItemSignalSystemSender,
		RequestedDelivery: store.DeliveryTurnEnd,
		Prompt:            personalagent.Notice(title + "\n" + facts),
		InputSource: &store.AgentSessionInputSource{
			Kind: "foundry_notice", NoticeKind: store.NoticeKindWorkspaceChatReview,
			Notices: []store.AgentSessionNotice{{Kind: store.NoticeKindWorkspaceChatReview, Body: facts}},
		},
	}
	return s.store.RecordWorkspaceChatReview(ctx, agent.ID, day, notice, page.Sessions)
}
