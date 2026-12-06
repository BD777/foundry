package assistant

import (
	"context"

	"github.com/foundry-dev/foundry/apps/server/internal/permission"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

func (s *Service) sendWorkspaceChatReview(ctx context.Context, agent store.PersonalAgent, day string) error {
	user, err := s.store.GetUser(ctx, agent.UserID)
	if err != nil || !user.Active() {
		return err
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
	note := store.PendingItem{
		UserID: agent.UserID, AssistantID: agent.ID, WorkspaceID: agent.WorkspaceID,
		Source: store.PendingSourceNotice, Handler: store.PendingHandlerPerson,
		Key: "workspace-chat-review:" + agent.ID + ":" + day, Rule: "workspace_chat_review",
		Title:   s.sayList(ctx, agent, "workspaceChatReviewTitle"),
		Excerpt: s.sayList(ctx, agent, "workspaceChatReviewSummary", unread, waiting),
	}
	return s.store.RecordWorkspaceChatReview(ctx, note, day, page.Sessions)
}
