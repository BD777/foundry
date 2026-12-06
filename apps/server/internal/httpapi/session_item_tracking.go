package httpapi

import (
	"context"
	"errors"
	"log"
	"net/http"

	"github.com/foundry-dev/foundry/apps/server/internal/permission"
	"github.com/foundry-dev/foundry/apps/server/internal/personalagent"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
	"github.com/google/uuid"
)

const trackedChatNotice = personalagent.TrackedChatNotice

type trackChatRequest struct {
	ItemID string `json:"itemId,omitempty"`
	Text   string `json:"text,omitempty"`
}

type trackChatResponse struct {
	ItemID string `json:"itemId,omitempty"`
	Text   string `json:"text,omitempty"`
}

func (s *Server) trackableChat(r *http.Request) (store.AgentSession, error) {
	ctx := r.Context()
	actor := actorFromContext(ctx)
	session, err := s.controlledSession(ctx, actor, r.PathValue("id"), "track")
	if err != nil {
		return session, err
	}
	if session.CreatedByUserID != actor.AccountID() || session.ParentSessionID != "" || session.IssueID != "" ||
		session.Role != "" || session.Source != store.SessionSourceChat || session.ArchivedAt != "" {
		return session, store.ErrNotFound
	}
	workspace, err := s.store.GetWorkspace(ctx, session.WorkspaceID)
	if err != nil {
		return session, err
	}
	if workspace.Kind == store.WorkspaceKindPersonalAgent || workspace.ArchivedAt != "" {
		return session, store.ErrNotFound
	}
	return session, nil
}

func (s *Server) assistantCanFollowChat(ctx context.Context, agent store.PersonalAgent, session store.AgentSession) (bool, error) {
	if agent.UserID != session.CreatedByUserID {
		return false, nil
	}
	return s.assistantCanFollowWorkspace(ctx, agent, session.WorkspaceID, "")
}

func (s *Server) assistantCanFollowWorkspace(ctx context.Context, agent store.PersonalAgent, workspaceID, minimumRole string) (bool, error) {
	roles, err := s.store.WorkspaceRolesForUser(ctx, agent.UserID)
	if err != nil || roles[workspaceID] == "" || (minimumRole != "" && !store.WorkspaceRoleAtLeast(roles[workspaceID], minimumRole)) {
		return false, err
	}
	pkg, err := s.store.GetPermissionPackage(ctx, agent.UserID, agent.PermissionPackageID)
	return err == nil && (permission.Access{Applicable: true, Agent: agent, Package: pkg}).WorkspaceAllowed(workspaceID), err
}

// An explicit target in Assistant home has the same scope as the composer catalog.
func (s *Server) assistantComposerWorkspace(ctx context.Context, agent store.PersonalAgent, workspaceID string) error {
	workspace, err := s.store.GetWorkspace(ctx, workspaceID)
	if err != nil {
		return err
	}
	if workspace.ArchivedAt != "" || workspace.Kind == store.WorkspaceKindPersonalAgent || workspace.ChannelID != "" {
		return store.ErrNotFound
	}
	allowed, err := s.assistantCanFollowWorkspace(ctx, agent, workspaceID, store.WorkspaceRoleMember)
	if err != nil {
		return err
	}
	if !allowed {
		return store.ErrNotFound
	}
	return nil
}

func (s *Server) handleGetSessionItemTracking(w http.ResponseWriter, r *http.Request) {
	session, err := s.trackableChat(r)
	if err != nil {
		writeResult(w, nil, err)
		return
	}
	ctx := r.Context()
	ref, err := s.store.PersonalAgentSessionTracking(ctx, session.ID)
	if errors.Is(err, store.ErrNotFound) {
		if _, err := s.store.DefaultAssistant(ctx, session.CreatedByUserID); err != nil {
			writeResult(w, nil, err)
			return
		}
		writeResult(w, trackChatResponse{}, nil)
		return
	}
	if err != nil {
		writeResult(w, nil, err)
		return
	}
	item, err := s.store.GetPersonalAgentItemOfUser(ctx, session.CreatedByUserID, ref.ItemID)
	writeResult(w, trackChatResponse{ItemID: item.ID, Text: item.Text}, err)
}

func (s *Server) handleTrackSessionItem(w http.ResponseWriter, r *http.Request) {
	session, err := s.trackableChat(r)
	if err != nil {
		writeResult(w, nil, err)
		return
	}
	var input trackChatRequest
	if !decodeJSONRequest(w, r, &input) {
		return
	}
	ctx := r.Context()
	personID := session.CreatedByUserID
	item := store.PersonalAgentListItem{UserID: personID}
	var agent store.PersonalAgent
	if input.ItemID != "" {
		if input.Text != "" {
			writeError(w, http.StatusBadRequest, "Choose an existing item or enter a new title.")
			return
		}
		item, err = s.store.GetPersonalAgentItemOfUser(ctx, personID, input.ItemID)
		if err == nil {
			agent, err = s.store.GetAssistant(ctx, item.AssistantID)
		}
	} else {
		item.Text, err = personalagent.ListItemText(input.Text)
		if err != nil {
			writeError(w, http.StatusBadRequest, err.Error())
			return
		}
		agent, err = s.store.DefaultAssistant(ctx, personID)
		item.AssistantID = agent.ID
		item.Owner = store.PersonalAgentItemOwnerAssistant
		item.Quote = item.Text
		item.Origin = &store.PersonalAgentItemOrigin{Kind: store.PersonalAgentItemOriginWeb}
	}
	if err != nil {
		writeResult(w, nil, err)
		return
	}
	allowed, err := s.assistantCanFollowChat(ctx, agent, session)
	if err != nil {
		writeResult(w, nil, err)
		return
	}
	if !allowed {
		writeError(w, http.StatusForbidden, "This assistant cannot access the chat's workspace.")
		return
	}

	request, handled := s.beginIdempotentRequest(w, r, "track-chat:"+personID+":"+session.ID, input, http.StatusOK)
	if handled {
		return
	}
	defer request.release()
	signal := personalagent.TrackedChatSignal(session, "The person linked this existing chat to the item for follow-up.", "tracked_chat_linked")
	if item.ID == "" {
		item.CaptureKey = "tracked-chat:" + session.ID + ":" + request.key
		if request.key == "" {
			item.CaptureKey += signal.ID
		}
		item.CaptureHash = uuid.NewSHA1(uuid.NameSpaceOID, []byte(item.Text)).String()
	}
	item, err = s.store.TrackPersonalAgentSession(ctx, session.ID, item, signal)
	if err != nil {
		writeResult(w, nil, err)
		return
	}
	response := trackChatResponse{ItemID: item.ID, Text: item.Text}
	request.record(ctx, response)
	writeResult(w, response, nil)
}

func (s *Server) handleUntrackSessionItem(w http.ResponseWriter, r *http.Request) {
	session, err := s.trackableChat(r)
	if err != nil {
		writeResult(w, nil, err)
		return
	}
	itemID := r.URL.Query().Get("itemId")
	if itemID == "" {
		writeError(w, http.StatusBadRequest, "itemId is required")
		return
	}
	err = s.store.UntrackPersonalAgentSession(r.Context(), session.CreatedByUserID, session.ID, itemID)
	writeResult(w, trackChatResponse{}, err)
}

func (s *Server) reportTrackedChatTurn(ctx context.Context, session store.AgentSession) {
	if session.Source != store.SessionSourceChat || session.ParentSessionID != "" || session.Input.ID == "" {
		return
	}
	ref, err := s.store.PersonalAgentSessionTracking(ctx, session.ID)
	if errors.Is(err, store.ErrNotFound) {
		return
	}
	if err != nil {
		log.Printf("session %s: read tracked item: %v", session.ID, err)
		return
	}
	signal := personalagent.TrackedChatSignal(session, "A chat the person linked to the item ended a turn.", "tracked_chat_ended")
	signal.ID = uuid.NewSHA1(uuid.NameSpaceOID, []byte("tracked-chat:"+ref.ItemID+":"+session.ID+":"+session.Input.ID)).String()
	signal.AssistantID, signal.ItemID = ref.AssistantID, ref.ItemID
	if _, err := s.store.QueuePersonalAgentItemSignal(ctx, signal); err != nil {
		log.Printf("session %s: queue tracked chat turn: %v", session.ID, err)
	}
}

func (s *Server) trackedChatSignalAllowed(ctx context.Context, signal store.PersonalAgentItemSignal) (bool, error) {
	session, err := s.store.GetAgentSessionSummary(ctx, signal.Source.SessionID)
	if errors.Is(err, store.ErrNotFound) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	ref, err := s.store.PersonalAgentSessionTracking(ctx, session.ID)
	if errors.Is(err, store.ErrNotFound) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if ref.ItemID != signal.ItemID || ref.AssistantID != signal.AssistantID {
		return false, nil
	}
	agent, err := s.store.GetAssistant(ctx, signal.AssistantID)
	if err != nil {
		return false, err
	}
	return s.assistantCanFollowChat(ctx, agent, session)
}
