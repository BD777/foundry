package httpapi

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"unicode/utf8"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

type modelSelectionRequired struct {
	Code        string              `json:"code"`
	WorkspaceID string              `json:"workspaceId"`
	Reason      string              `json:"reason"`
	Options     []store.ModelOption `json:"options"`
	NextCursor  string              `json:"nextCursor,omitempty"`
}

func (e *modelSelectionRequired) Error() string {
	return "model_selection_required: " + e.Reason + ". Choose a model for this workspace with model_options."
}

func (e *modelSelectionRequired) mcpText() string {
	raw, _ := json.Marshal(e)
	return string(raw)
}

func (s *Server) modelSelectionRefusal(ctx context.Context, actor Actor, userID string, workspace store.WorkspaceProjection, taskType, reason string) error {
	e := &modelSelectionRequired{Code: "model_selection_required", WorkspaceID: workspace.ID, Reason: reason, Options: []store.ModelOption{}}
	rows, err := s.modelCatalogForWorkspace(ctx, actor, userID, workspace, taskType, 0, modelOptionsDefaultLimit, "", "")
	if err == nil {
		raw, err := pageModelOptions(rows, modelOptionsCursorScope(workspace.ID, taskType), "", modelOptionsDefaultLimit, "")
		var page store.ModelOptionsPage
		if err == nil && json.Unmarshal([]byte(raw), &page) == nil {
			e.Options, e.NextCursor = page.Options, page.NextCursor
		}
	}
	return &statusError{http.StatusConflict, e}
}

func (s *Server) validateSessionModelMetadata(ctx context.Context, userID, taskType, reason string) error {
	if utf8.RuneCountInString(reason) > 300 {
		return invalid("modelChoiceReason must be at most 300 characters")
	}
	if taskType == "" {
		return nil
	}
	if userID == "" || utf8.RuneCountInString(taskType) > 40 {
		return invalid("taskType must name an active task type in model_guides")
	}
	vocabulary, err := s.store.GetModelTaskVocabulary(ctx, userID)
	if err != nil {
		return err
	}
	if !slices.ContainsFunc(vocabulary.TaskTypes, func(entry store.ModelTaskType) bool {
		return entry.ID == taskType && !entry.Archived
	}) {
		return invalid("taskType must name an active task type in model_guides")
	}
	return nil
}

// chooseLaunchedModel resolves agent-owned launches. Runtime-only or
// model-only requests may inherit the caller's account when it is reachable;
// a profile id stored on a device does not prove another device's login.
func (s *Server) chooseLaunchedModel(ctx context.Context, actor Actor, input *store.CreateAgentSessionInput) error {
	workspace, err := s.store.GetWorkspace(ctx, input.WorkspaceID)
	if err != nil {
		return err
	}
	userID := s.sessionUserID(ctx, *input)
	refuse := func(reason string) error {
		return s.modelSelectionRefusal(ctx, actor, userID, workspace, input.TaskType, reason)
	}
	accounts, err := s.workspaceAccounts(ctx, workspace, userID)
	if err != nil {
		return err
	}
	inheritedAnonymous := false
	inheritedFingerprint := ""
	if input.ProfileID == "" && input.AgentID == "" {
		parent, err := s.store.GetAgentSessionSummary(ctx, input.ParentSessionID)
		if err != nil && !errors.Is(err, store.ErrNotFound) {
			return err
		}
		if parent.ID == "" || (input.Provider != "" && input.Provider != parent.Provider) {
			return refuse("there is no compatible caller account to inherit")
		}
		sameDevice := parent.DeviceID == workspace.DeviceID
		sharedProfile := false
		if !sameDevice && parent.ProfileID != "" {
			profile, err := s.hub.serverProfileForSession(ctx, parent)
			if err != nil {
				return err
			}
			sharedProfile = profile != nil && profile.ID == parent.ProfileID
		}
		if !sameDevice && !sharedProfile {
			return refuse("the caller's device-local account cannot be inherited on this device")
		}
		input.ProfileID, input.Provider = parent.ProfileID, parent.Provider
		if sameDevice {
			inheritedFingerprint = parent.ProfileFingerprint
		}
		if input.ProfileID == "" {
			inheritedAnonymous = true
			if parent.WorkspaceID == workspace.ID {
				input.AgentID = parent.AgentID
			}
		}
		input.Model = cmp.Or(input.Model, parent.Model)
		input.FillEffort(parent.Provider, parent.Effort())
		input.ModelChoiceReason = cmp.Or(input.ModelChoiceReason, "inherited")
	}

	index := slices.IndexFunc(accounts, func(account workspaceAccount) bool {
		if input.AgentID != "" && input.AgentID != account.agent.ID {
			return false
		}
		if (inheritedAnonymous || input.ProfileID != "") && input.ProfileID != account.ProfileID {
			return false
		}
		return input.Provider == "" || input.Provider == account.Runtime
	})
	if index < 0 {
		return refuse("the selected account or runtime is unavailable on the target workspace")
	}
	account := accounts[index]
	if inheritedFingerprint != "" && account.agent.ProfileFingerprint != inheritedFingerprint {
		return refuse("the caller's account binding changed on this device")
	}
	if !account.Usable {
		return refuse(cmp.Or(account.Problem, "the selected account is not ready"))
	}
	input.Provider, input.ProfileID, input.AgentID = account.Runtime, account.ProfileID, account.agent.ID
	input.ModelChoiceReason = cmp.Or(strings.TrimSpace(input.ModelChoiceReason), "explicit")
	if effort := input.Effort(); effort != "" && !store.ValidRuntimeEffort(input.Provider, effort) {
		return invalid("invalid effort for %s", input.Provider)
	}
	row, err := s.deviceProfileProjection(ctx, workspace.DeviceID, input.ProfileID)
	if err != nil && !errors.Is(err, store.ErrNotFound) && !errors.Is(err, store.ErrProfileNotFound) {
		return err
	}
	if row.ID != "" {
		input.Model = cmp.Or(input.Model, row.Model)
		input.FillEffort(input.Provider, row.Effort())
	}
	// Enforcement still runs at dispatch time. This preflight catches
	// currently inadmissible bindings before a caller pins one.
	if err := s.checkModelOptionAdmission(ctx, workspace.DeviceID, userID,
		store.AgentProfileProjection{ID: input.ProfileID, Runtime: input.Provider}, input.Model); err != nil {
		return refuse(fmt.Sprintf("the selected binding cannot start (%v)", err))
	}
	return nil
}
