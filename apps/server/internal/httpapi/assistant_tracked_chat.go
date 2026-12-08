package httpapi

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/personalagent"
	"github.com/foundry-dev/foundry/apps/server/internal/sessions"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

type startTrackedChatInput struct {
	Provider    string                         `json:"provider,omitempty"`
	ProfileID   string                         `json:"profileId,omitempty"`
	Model       string                         `json:"model,omitempty"`
	Effort      string                         `json:"effort,omitempty"`
	WorkspaceID string                         `json:"workspaceId"`
	InputID     string                         `json:"inputId"`
	Prompt      string                         `json:"prompt"`
	Title       string                         `json:"title"`
	Annotations []store.SessionInputAnnotation `json:"annotations,omitempty"`
	Attachments []store.ChatAttachment         `json:"attachments,omitempty"`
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
	unlock := s.idempotencyLocks.Lock("direct-chat:" + agent.UserID + ":" + request.InputID)
	defer unlock()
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
	input.Provider, input.ProfileID, input.Model = request.Provider, request.ProfileID, request.Model
	if request.ProfileID != "" {
		input.CreatedByUserID = agent.UserID
		if err := s.chooseLaunchedModel(ctx, actor, &input); err != nil {
			writeResult(w, nil, err)
			return
		}
	}
	start, err := s.resolveNewSession(ctx, actor, &input, true)
	if err != nil {
		writeResult(w, nil, err)
		return
	}
	if request.Effort != "" {
		if !store.ValidRuntimeEffort(input.Provider, request.Effort) {
			writeResult(w, nil, invalid("invalid effort for %s", input.Provider))
			return
		}
		input.SetEffort(input.Provider, request.Effort)
	}
	input.Attachments, err = s.copyTrackedChatAttachments(ctx, agent.WorkspaceID, request.WorkspaceID, request.Attachments)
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

// Relay the files the person already uploaded for this draft to the target's
// ordinary attachment folder. The device enforces real-path containment in the
// source workspace. Only paths under its attachment folder are eligible here.
func (s *Server) copyTrackedChatAttachments(ctx context.Context, sourceID, targetID string, files []store.ChatAttachment) ([]store.ChatAttachment, error) {
	if len(files) == 0 {
		return nil, nil
	}
	source, err := s.store.GetWorkspace(ctx, sourceID)
	if err != nil {
		return nil, err
	}
	target, err := s.store.GetWorkspace(ctx, targetID)
	if err != nil {
		return nil, err
	}
	var size int64
	for _, file := range files {
		if !store.InsideDeviceRoot(attachmentsFolder(source.LocalPath), file.Path) {
			return nil, &statusError{http.StatusForbidden, errors.New("the file is not an attachment from this Assistant")}
		}
		if file.Size <= 0 || file.Size > maxAttachmentUploadBytes-size {
			return nil, &statusError{http.StatusRequestEntityTooLarge, errors.New("attachment size exceeds the upload limit")}
		}
		size += file.Size
	}
	copied := make([]store.ChatAttachment, 0, len(files))
	now := time.Now().UTC()
	for i, file := range files {
		var offset int64
		var revision string
		var pending []byte
		attachment, err := s.storeAttachment(ctx, target, now, i, file.Name, file.MIMEType, file.Size, func(buffer []byte) (int, error) {
			if len(pending) == 0 {
				chunk, err := s.hub.ReadWorkspaceFileChunk(ctx, source, file.Path, offset, file.Size)
				if err != nil {
					return 0, err
				}
				if chunk.Size != file.Size || len(chunk.Data) == 0 || (offset != 0 && chunk.Revision != revision) {
					return 0, io.ErrUnexpectedEOF
				}
				revision = chunk.Revision
				pending = chunk.Data
			}
			count := copy(buffer, pending)
			pending = pending[count:]
			offset += int64(count)
			return count, nil
		})
		if errors.Is(err, sessions.ErrLocalDaemonNotConnected) {
			err = &statusError{http.StatusConflict, errors.New("a workspace device is offline; the chat was not started")}
		}
		if err != nil {
			return nil, err
		}
		copied = append(copied, attachment)
	}
	return copied, nil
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
