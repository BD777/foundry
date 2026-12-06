package httpapi

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"strings"

	"github.com/foundry-dev/foundry/apps/server/internal/personalagent"
	"github.com/foundry-dev/foundry/apps/server/internal/sessions"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

type startTrackedChatInput struct {
	WorkspaceID string                         `json:"workspaceId"`
	InputID     string                         `json:"inputId"`
	Prompt      string                         `json:"prompt"`
	Title       string                         `json:"title"`
	Annotations []store.SessionInputAnnotation `json:"annotations,omitempty"`
}

type startTrackedChatResult struct {
	SessionID   string `json:"sessionId"`
	ItemID      string `json:"itemId"`
	WorkspaceID string `json:"workspaceId"`
	Status      string `json:"status"`
}

func (s *Server) handleStartTrackedChat(w http.ResponseWriter, r *http.Request) {
	agent, ok := s.personalAgentOf(w, r)
	if !ok {
		return
	}
	var request startTrackedChatInput
	if !decodeJSONRequest(w, r, &request) {
		return
	}
	if request.InputID == "" || strings.TrimSpace(request.Prompt) == "" {
		writeError(w, http.StatusBadRequest, "Starting a tracked chat requires a message and an input ID.")
		return
	}
	if !validRequestedInputID(w, request.InputID) {
		return
	}
	title, err := personalagent.ListItemText(request.Title)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	ctx := r.Context()
	if err := s.assistantComposerWorkspace(ctx, agent, request.WorkspaceID); err != nil {
		writeResult(w, nil, err)
		return
	}
	// The input ID is reserved with the session and item in the same transaction.
	// Hash the original request so a restart or a changed execution default
	// cannot turn a request replay into a new chat or a different item.
	raw, err := json.Marshal(request)
	if err != nil {
		writeResult(w, nil, err)
		return
	}
	hash := sha256.Sum256(raw)
	item := store.PersonalAgentListItem{
		UserID: agent.UserID, AssistantID: agent.ID, Text: title, Quote: title,
		Owner:      store.PersonalAgentItemOwnerAssistant,
		Origin:     &store.PersonalAgentItemOrigin{Kind: store.PersonalAgentItemOriginWeb},
		CaptureKey: "direct-chat:" + request.InputID, CaptureHash: hex.EncodeToString(hash[:]),
	}
	sessionID, found, err := s.store.ChatQueueInputSession(ctx, request.InputID)
	if err != nil || found {
		if err != nil {
			writeResult(w, nil, err)
			return
		}
		result, err := s.trackedChatResult(ctx, sessionID, request.WorkspaceID, item)
		writeResultWithStatus(w, http.StatusCreated, result, err)
		return
	}

	actor := actorFromContext(ctx)
	input := store.CreateAgentSessionInput{
		WorkspaceID: request.WorkspaceID, InputID: request.InputID, Prompt: request.Prompt,
		Title: title, Source: store.SessionSourceChat, Annotations: request.Annotations, TrackNewChat: &item,
	}
	models, err := s.runs.ResolveExecutionModels(ctx, agent.UserID, nil, request.WorkspaceID)
	if err != nil {
		writeResult(w, nil, err)
		return
	}
	defaultRoute, err := s.startOnExecutionDefault(ctx, actor, &input, models)
	if err != nil {
		writeResult(w, nil, err)
		return
	}
	// The workspace default has already resolved its worker-group member.
	// resolveNewSession applies the normal account and target selection too.
	workerGroupID := input.WorkerGroupID
	if input.ProfileID != "" {
		input.WorkerGroupID = ""
	}
	start, err := s.resolveNewSession(ctx, actor, &input, true)
	input.WorkerGroupID = workerGroupID
	if err != nil {
		writeResult(w, nil, err)
		return
	}
	session, err := s.sessionService.DispatchNew(ctx, input, sessions.StartOptions{Reconcile: true})
	if errors.Is(err, store.ErrSessionInputExists) {
		sessionID, found, err = s.store.ChatQueueInputSession(ctx, request.InputID)
		if err == nil && !found {
			err = store.ErrSessionInputExists
		}
	} else if session.ID != "" {
		// A dispatch refusal after creation still has a real linked chat.
		s.noteMemberRouting(ctx, session, defaultRoute.note)
		s.noteMemberRouting(ctx, session, start.note)
		sessionID, err = session.ID, nil
	}
	if err != nil {
		writeResult(w, nil, err)
		return
	}
	result, err := s.trackedChatResult(ctx, sessionID, request.WorkspaceID, item)
	writeResultWithStatus(w, http.StatusCreated, result, err)
}

func (s *Server) trackedChatResult(ctx context.Context, sessionID, workspaceID string, requested store.PersonalAgentListItem) (startTrackedChatResult, error) {
	result := startTrackedChatResult{}
	session, err := s.store.GetAgentSessionSummary(ctx, sessionID)
	if err != nil {
		return result, err
	}
	if session.WorkspaceID != workspaceID || session.CreatedByUserID != requested.UserID {
		return result, store.ErrIdempotencyConflict
	}
	ref, err := s.store.PersonalAgentSessionTracking(ctx, sessionID)
	if errors.Is(err, store.ErrNotFound) || (err == nil && requested.AssistantID != ref.AssistantID) {
		return result, store.ErrIdempotencyConflict
	}
	if err != nil {
		return result, err
	}
	item, err := s.store.GetPersonalAgentItem(ctx, ref.AssistantID, ref.ItemID)
	if err != nil {
		return result, err
	}
	if item.CaptureKey != requested.CaptureKey || item.CaptureHash != requested.CaptureHash {
		return result, store.ErrIdempotencyConflict
	}
	return startTrackedChatResult{SessionID: sessionID, WorkspaceID: workspaceID, ItemID: item.ID, Status: session.Status}, nil
}
