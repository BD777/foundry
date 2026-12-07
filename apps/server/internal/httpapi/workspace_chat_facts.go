package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

func (s *Server) visibleChatWorkspaces(ctx context.Context, userID, workspaceID string, allowed func(string) bool) ([]string, error) {
	roles, err := s.store.WorkspaceRolesForUser(ctx, userID)
	if err != nil {
		return nil, err
	}
	workspaces, err := s.store.ListWorkspaces(ctx)
	if err != nil {
		return nil, err
	}
	var ids []string
	for _, workspace := range workspaces {
		if (workspaceID == "" || workspaceID == workspace.ID) &&
			workspace.ArchivedAt == "" && workspace.Kind != store.WorkspaceKindPersonalAgent && workspace.ChannelID == "" &&
			store.WorkspaceRoleAtLeast(roles[workspace.ID], store.WorkspaceRoleViewer) && (allowed == nil || allowed(workspace.ID)) {
			ids = append(ids, workspace.ID)
		}
	}
	return ids, nil
}

func (s *Server) handleUnreadWorkspaceChats(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	userID := actorFromContext(ctx).AccountID()
	ids, err := s.visibleChatWorkspaces(ctx, userID, "", nil)
	if err != nil {
		writeResult(w, nil, err)
		return
	}
	unread := true
	page, err := s.store.ListWorkspaceChatFacts(ctx, store.WorkspaceChatFactsQuery{
		PersonView: true, UserID: userID, WorkspaceIDs: ids, UnreadAnswer: &unread, Cursor: r.URL.Query().Get("cursor"),
	})
	if errors.Is(err, store.ErrSessionListCursor) {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	if err != nil {
		writeResult(w, nil, err)
		return
	}
	roles, err := s.store.WorkspaceRolesForUser(ctx, userID)
	if err != nil {
		writeResult(w, nil, err)
		return
	}
	_, assistantErr := s.store.DefaultAssistant(ctx, userID)
	if assistantErr != nil && !errors.Is(assistantErr, store.ErrNotFound) {
		writeResult(w, nil, assistantErr)
		return
	}
	type unreadChat struct {
		store.WorkspaceChatFact
		AnswerAt      string `json:"answerAt,omitempty"`
		AnswerExcerpt string `json:"answerExcerpt,omitempty"`
		CanTrack      bool   `json:"canTrack"`
	}
	chats := make([]unreadChat, 0, len(page.Sessions))
	for _, chat := range page.Sessions {
		chats = append(chats, unreadChat{chat, chat.AnswerAt, chat.AnswerExcerpt,
			assistantErr == nil && store.WorkspaceRoleAtLeast(roles[chat.WorkspaceID], store.WorkspaceRoleMember)})
	}
	writeResult(w, struct {
		Sessions   []unreadChat `json:"sessions"`
		NextCursor string       `json:"nextCursor,omitempty"`
		Total      int          `json:"total"`
	}{chats, page.NextCursor, page.Total}, nil)
}

func (s *Server) handleWorkspaceChatReadStates(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	userID := actorFromContext(ctx).AccountID()
	id := r.URL.Query().Get("workspaceId")
	if id == "" {
		writeError(w, http.StatusBadRequest, "workspaceId is required")
		return
	}
	ids, err := s.visibleChatWorkspaces(ctx, userID, id, nil)
	if err != nil {
		writeResult(w, nil, err)
		return
	}
	if len(ids) == 0 {
		writeResult(w, nil, store.ErrNotFound)
		return
	}
	states, err := s.store.WorkspaceChatReadStates(ctx, userID, id)
	writeResult(w, states, err)
}

func (s *Server) handleSetWorkspaceChatReadState(w http.ResponseWriter, r *http.Request) {
	var request struct {
		Revision string `json:"revision"`
		Unread   bool   `json:"unread"`
		Open     bool   `json:"open"`
	}
	if !decodeJSONRequest(w, r, &request) {
		return
	}
	if len(request.Revision) > 256 || (request.Revision == "" && !request.Open && !request.Unread) {
		writeError(w, http.StatusBadRequest, "answer revision is required to mark an answer read")
		return
	}
	ctx := r.Context()
	actor := actorFromContext(ctx)
	chat, err := s.store.GetAgentSessionSummary(ctx, r.PathValue("id"))
	if err != nil {
		writeResult(w, nil, err)
		return
	}
	if chat.CreatedByUserID != actor.AccountID() || !s.canReadSession(ctx, actor, chat) {
		writeResult(w, nil, store.ErrNotFound)
		return
	}
	ids, err := s.visibleChatWorkspaces(ctx, actor.AccountID(), chat.WorkspaceID, nil)
	if err != nil {
		writeResult(w, nil, err)
		return
	}
	if len(ids) == 0 {
		writeResult(w, nil, store.ErrNotFound)
		return
	}
	state, err := s.store.SetWorkspaceChatReadState(r.Context(), chat.CreatedByUserID, chat.ID, request.Revision, request.Unread, request.Open)
	writeResult(w, state, err)
}

func usesWorkspaceChatFacts(args map[string]json.RawMessage) bool {
	for _, key := range []string{"unreadAnswer", "waitingForPerson", "activityBefore", "openedAfter", "tracked"} {
		if _, ok := args[key]; ok {
			return true
		}
	}
	return false
}

func (s *Server) listWorkspaceChatFactsForMCP(call mcpCall) (string, error) {
	ctx, args := call.r.Context(), call.args
	scope, err := s.paScope(ctx, call.actor)
	if err != nil {
		return "", err
	}
	if mcpArgBool(args, "parentOnly") || mcpArgString(args, "parentSessionId") != "" || (mcpArgString(args, "archived") != "" && mcpArgString(args, "archived") != "exclude") {
		return "", invalid("chat fact filters list only unarchived chats the person started")
	}
	var filters struct {
		UnreadAnswer     *bool  `json:"unreadAnswer"`
		WaitingForPerson *bool  `json:"waitingForPerson"`
		Tracked          *bool  `json:"tracked"`
		ActivityBefore   string `json:"activityBefore"`
		OpenedAfter      string `json:"openedAfter"`
	}
	encoded, err := json.Marshal(args)
	if err != nil {
		return "", err
	}
	if err := json.Unmarshal(encoded, &filters); err != nil {
		return "", invalid("invalid workspace chat fact filter")
	}
	for _, value := range []string{filters.ActivityBefore, filters.OpenedAfter} {
		if value != "" {
			if _, err := time.Parse(time.RFC3339Nano, value); err != nil {
				return "", invalid("activityBefore and openedAfter must be RFC3339 timestamps")
			}
		}
	}
	workspace := mcpArgString(args, "workspaceId")
	ids, err := s.visibleChatWorkspaces(ctx, scope.Agent.UserID, workspace, func(id string) bool {
		return store.WorkspaceRoleAtLeast(scope.Role(id), store.WorkspaceRoleViewer)
	})
	if err != nil {
		return "", err
	}
	if workspace != "" && len(ids) == 0 {
		return "", store.ErrNotFound
	}
	page, err := s.store.ListWorkspaceChatFacts(ctx, store.WorkspaceChatFactsQuery{
		UserID: scope.Agent.UserID, AssistantID: scope.Agent.ID, WorkspaceIDs: ids,
		UnreadAnswer: filters.UnreadAnswer, WaitingForPerson: filters.WaitingForPerson, Tracked: filters.Tracked,
		ActivityBefore: filters.ActivityBefore, OpenedAfter: filters.OpenedAfter,
		Cursor: mcpArgString(args, "cursor"), Limit: mcpArgNumber(args, "limit", 20),
	})
	if errors.Is(err, store.ErrSessionListCursor) {
		return "", invalid("unknown cursor: pass the nextCursor a previous list_sessions call returned")
	}
	if err != nil {
		return "", err
	}
	return encodeJSON(page)
}
