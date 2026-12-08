package httpapi

import (
	"cmp"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/modeladmission"
	"github.com/foundry-dev/foundry/apps/server/internal/redact"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

const (
	modelOptionsMaxBytes     = 3072
	modelOptionsDefaultLimit = 10
)

func (s *Server) modelOptionsForMCP(call mcpCall) (string, error) {
	ctx, actor := call.r.Context(), call.actor
	scope, err := s.contextScope(ctx, actor)
	if err != nil {
		return "", err
	}
	workspaceID := call.workspace
	if err := workspaceRefusal(scope, workspaceID, store.WorkspaceRoleMember); err != nil {
		return "", err
	}
	if assistant, err := s.paScope(ctx, actor); err == nil {
		if err := assistant.StartRefusal(workspaceID); err != nil {
			return "", err
		}
	}
	workspace, err := s.store.GetWorkspace(ctx, workspaceID)
	if err != nil {
		return "", err
	}
	taskType, err := store.NormalizeModelTaskType(mcpArgString(call.args, "taskType"))
	if err != nil {
		return "", modelGuideWriteError(err)
	}
	profileID := mcpArgString(call.args, "profileId")
	cursor := mcpArgString(call.args, "cursor")
	limit := mcpArgNumber(call.args, "limit", modelOptionsDefaultLimit)
	if limit < 1 || limit > 20 {
		return "", invalid("limit must be between 1 and 20")
	}
	if profileID != "" {
		return s.modelOptionDetails(ctx, actor, scope.userID, workspace, profileID, mcpArgString(call.args, "sessionId"), cursor, limit)
	}
	if mcpArgString(call.args, "sessionId") != "" {
		return "", invalid("sessionId requires profileId")
	}
	cursorScope := modelOptionsCursorScope(workspaceID, taskType)
	offset, err := modelOptionsOffset(cursorScope, cursor)
	if err != nil {
		return "", err
	}
	rows, err := s.modelCatalogForWorkspace(ctx, actor, scope.userID, workspace, taskType, offset, limit, "", "")
	if err != nil {
		return "", err
	}
	preference := ""
	if offset == 0 && scope.userID != "" {
		preference, err = s.store.GetModelPreference(ctx, scope.userID)
		if err != nil {
			return "", err
		}
	}
	return pageModelOptions(rows, cursorScope, cursor, limit, preference)
}

func modelOptionsCursorScope(workspaceID, filter string) string {
	sum := sha256.Sum256([]byte(workspaceID + "\x00" + filter))
	return fmt.Sprintf("%x", sum[:8])
}

func modelOptionsOffset(scope, cursor string) (int, error) {
	if cursor == "" {
		return 0, nil
	}
	value, err := base64.RawURLEncoding.DecodeString(cursor)
	if err != nil {
		return 0, invalid("invalid model options cursor")
	}
	key, number, found := strings.Cut(string(value), ":")
	offset, err := strconv.Atoi(number)
	if !found || key != scope || err != nil || offset < 0 {
		return 0, invalid("invalid model options cursor")
	}
	return offset, nil
}

func modelOptionsCursor(scope string, offset int) string {
	return base64.RawURLEncoding.EncodeToString([]byte(scope + ":" + strconv.Itoa(offset)))
}

func pageModelOptions(rows []store.ModelOption, scope, cursor string, limit int, preference string) (string, error) {
	offset, err := modelOptionsOffset(scope, cursor)
	if err != nil {
		return "", err
	}
	offset = min(offset, len(rows))
	end := min(offset+limit, len(rows))
	for {
		page := store.ModelOptionsPage{Options: rows[offset:end], Preference: preference}
		if end < len(rows) {
			page.NextCursor = modelOptionsCursor(scope, end)
		}
		raw, err := json.Marshal(page)
		if len(raw) <= modelOptionsMaxBytes || err != nil {
			return string(raw), err
		}
		if end <= offset+1 {
			if preference != "" {
				preference = ""
				continue
			}
			return "", errors.New("model option exceeds response size")
		}
		end--
	}
}

// The catalog combines reachable device profiles with the person's owned
// endpoints, including disabled endpoints so the choice can explain them.
func (s *Server) modelCatalogForWorkspace(ctx context.Context, actor Actor, userID string, workspace store.WorkspaceProjection, taskType string, offset, limit int, onlyProfile, onlyModel string) ([]store.ModelOption, error) {
	reachable, err := s.deviceAgentProfiles(ctx, actor, workspace.DeviceID)
	if err != nil {
		return nil, err
	}
	reachable = slices.DeleteFunc(reachable, func(row store.AgentProfileProjection) bool { return row.DeviceID != workspace.DeviceID })
	accounts, err := s.workspaceAccounts(ctx, workspace, userID)
	if err != nil {
		return nil, err
	}
	byID := make(map[string]workspaceAccount, len(accounts))
	for _, account := range accounts {
		byID[account.ProfileID] = account
	}
	// Older workers report workspace accounts without a device-profile row.
	for _, account := range accounts {
		if account.ProfileID == "" || slices.ContainsFunc(reachable, func(row store.AgentProfileProjection) bool { return row.ID == account.ProfileID }) {
			continue
		}
		reachable = append(reachable, store.AgentProfileProjection{
			ID: account.ProfileID, DeviceID: workspace.DeviceID, Label: account.Name, Runtime: account.Runtime,
			Status: account.agent.Status, ConnectionType: account.agent.ConnectionType,
		})
	}
	devices, err := s.store.DevicesOwnedBy(ctx, userID)
	if err != nil {
		return nil, err
	}
	ownedDevice := slices.Contains(devices, workspace.DeviceID)
	online := s.hub.HasConnection(workspace.DeviceID)
	definitions, err := s.store.ListProfiles(ctx)
	if err != nil {
		return nil, err
	}
	for _, definition := range definitions {
		if definition.OwnerUserID != userID || slices.ContainsFunc(reachable, func(row store.AgentProfileProjection) bool { return row.ID == definition.ID }) {
			continue
		}
		reachable = append(reachable, store.AgentProfileProjection{
			DeviceID: workspace.DeviceID, ID: definition.ID, Label: definition.Label,
			Runtime: definition.Runtime, Model: definition.Model, Models: definition.Models, Origin: "server",
		})
	}
	bounded, cancel := context.WithTimeout(ctx, 1500*time.Millisecond)
	defer cancel()
	var options []store.ModelOption
	profiles := make(map[string]store.AgentProfileProjection, len(reachable))
	for _, profile := range reachable {
		if onlyProfile != "" && profile.ID != onlyProfile {
			continue
		}
		profiles[profile.ID] = profile
		status := "available"
		account, present := byID[profile.ID]
		switch {
		case profile.Status == "missing_auth":
			status = "not_signed_in"
		case !present:
			status = "provider_not_enabled"
		case !online:
			status = "device_offline"
		case profile.AccountHold != nil:
			status = "account_on_hold"
		case !account.Usable:
			status = cmp.Or(account.Problem, "unavailable")
		}
		kind := rowKind(profile)
		if profile.Origin == profileOriginServer {
			kind = providerKindAPI
		}
		cost := "api"
		if kind == providerKindSubscription {
			cost = "subscription"
		}
		models := []string{onlyModel}
		if onlyModel == "" {
			models = s.catalogModelIDs(bounded, actor, workspace.ID, profile, status == "available" && onlyProfile == "")
		}
		for _, model := range models {
			options = append(options, store.ModelOption{
				ProfileID: profile.ID, Model: model, Runtime: profile.Runtime, CostClass: cost, Status: status,
				Account: modelOptionLine(cmp.Or(profile.Label, profile.ID), 52),
			})
		}
	}
	slices.SortFunc(options, func(a, b store.ModelOption) int {
		return cmp.Or(strings.Compare(a.ProfileID, b.ProfileID), strings.Compare(a.Runtime, b.Runtime), strings.Compare(a.Model, b.Model))
	})

	// Catalog identifiers establish paging. Only rows on this page need
	// provider facts, admission checks or guide resolution.
	offset = min(offset, len(options))
	factsByProfile := make(map[string]store.ModelProviderFacts)
	for i := offset; i < min(offset+limit, len(options)); i++ {
		option := &options[i]
		profile := profiles[option.ProfileID]
		key := store.ModelProviderSettingsKey{OwnerUserID: userID, ProfileID: profile.ID}
		if profile.Origin != profileOriginServer {
			key.DeviceID = workspace.DeviceID
		}
		if key.DeviceID == "" || ownedDevice {
			facts, loaded := factsByProfile[profile.ID]
			if !loaded {
				facts, err = s.readProviderFacts(ctx, key, profile)
				if err != nil {
					return nil, err
				}
				factsByProfile[profile.ID] = facts
			}
			if window, ok := store.CurrentNativeModelQuota(facts.Windows, option.Model, time.Now()); ok {
				option.UsedPercent, option.ResetsAt = window.UsedPercent, window.ResetsAt
			}
			if option.Status == "available" {
				var refusal *modeladmission.Refusal
				if err := s.checkModelOptionAdmission(ctx, workspace.DeviceID, userID, profile, option.Model); errors.As(err, &refusal) {
					option.Status, option.ResetsAt = refusal.Code, refusal.ResetsAt
				} else if err != nil {
					return nil, err
				}
			}
		}
		if option.Model != "" {
			kind := rowKind(profile)
			if profile.Origin == profileOriginServer {
				kind = providerKindAPI
			}
			guide, _, found, err := s.store.ResolveModelGuide(ctx, userID, store.ModelGuideAlias{
				Runtime: profile.Runtime, Model: option.Model, ProviderKind: kind, ProviderID: profile.ID,
			})
			if err != nil {
				return nil, err
			}
			if found {
				option.GuideID = guide.ID
				option.Note = modelOptionLine(cmp.Or(strings.Join(guide.TaskNotes[taskType], " "), guide.Sections.Summary), 100)
			}
		}
	}
	return options, nil
}

func modelOptionLine(value string, size int) string {
	line := strings.Join(strings.Fields(redact.Text(value)), " ")
	runes := []rune(line)
	if len(runes) > size {
		return string(runes[:size-1]) + "…"
	}
	return line
}

func (s *Server) catalogModelIDs(ctx context.Context, actor Actor, workspaceID string, row store.AgentProfileProjection, read bool) []string {
	models := slices.Clone(row.Models)
	if row.Model != "" {
		models = append(models, row.Model)
	}
	if read {
		profile := agentProfileInputFromProjection(row)
		profile.WorkspaceID = workspaceID
		if catalog, err := s.listAgentModels(ctx, actor, profile); err == nil {
			for _, model := range catalog {
				if row.Connector != nil || chatModel(model) {
					models = append(models, model.ID)
				}
			}
		}
	}
	models = slices.DeleteFunc(models, func(id string) bool { return id == "" || len(id) > 200 })
	slices.Sort(models)
	models = slices.Compact(models)
	if len(models) == 0 {
		return []string{""}
	}
	return models
}

func (s *Server) modelOptionDetails(ctx context.Context, actor Actor, userID string, workspace store.WorkspaceProjection, profileID, sessionID, cursor string, limit int) (string, error) {
	devices, err := s.store.DevicesOwnedBy(ctx, userID)
	if err != nil {
		return "", err
	}
	key := store.ModelProviderSettingsKey{OwnerUserID: userID, DeviceID: workspace.DeviceID, ProfileID: profileID}
	var windows []store.ModelQuotaWindow
	status := "unknown"
	profiles, err := s.deviceAgentProfiles(ctx, actor, workspace.DeviceID)
	if err != nil {
		return "", err
	}
	index := slices.IndexFunc(profiles, func(row store.AgentProfileProjection) bool {
		return row.ID == profileID && row.DeviceID == workspace.DeviceID
	})
	if index < 0 {
		return "", &statusError{http.StatusNotFound, errors.New("provider not found on this device")}
	}
	row := profiles[index]
	if slices.Contains(devices, workspace.DeviceID) && row.ConnectionType == "local_login" && row.BaseURL == "" {
		inspection := s.nativeModelQuota(row)
		status, windows = inspection.QuotaStatus, inspectedModelWindows(row, inspection)
	}
	if sessionID != "" {
		observed, err := s.observedModelWindows(ctx, actor, sessionID, key, workspace.ID)
		if err != nil {
			return "", err
		}
		windows = append(windows, observed...)
	}
	scope := modelOptionsCursorScope(workspace.ID, profileID+"\x00"+sessionID)
	offset, err := modelOptionsOffset(scope, cursor)
	if err != nil {
		return "", err
	}
	offset = min(offset, len(windows))
	end := min(offset+limit, len(windows))
	for {
		result := struct {
			QuotaStatus string                   `json:"quotaStatus"`
			Windows     []store.ModelQuotaWindow `json:"windows"`
			NextCursor  string                   `json:"nextCursor,omitempty"`
		}{QuotaStatus: status, Windows: append([]store.ModelQuotaWindow{}, windows[offset:end]...)}
		if end < len(windows) {
			result.NextCursor = modelOptionsCursor(scope, end)
		}
		raw, err := json.Marshal(result)
		if len(raw) <= modelOptionsMaxBytes || err != nil {
			return string(raw), err
		}
		if end == offset+1 {
			return "", errors.New("quota window exceeds response size")
		}
		end--
	}
}

func (s *Server) handleWorkspaceModelOptions(w http.ResponseWriter, r *http.Request) {
	ctx, actor := r.Context(), actorFromContext(r.Context())
	if !s.requireWorkspace(w, r, r.PathValue("id"), store.WorkspaceRoleMember) {
		return
	}
	workspace, err := s.store.GetWorkspace(ctx, r.PathValue("id"))
	if err != nil {
		writeResult(w, nil, err)
		return
	}
	profile, model := strings.TrimSpace(r.URL.Query().Get("profileId")), strings.TrimSpace(r.URL.Query().Get("model"))
	if profile == "" || len(model) > 200 {
		writeResult(w, nil, invalid("profileId is required and model must be at most 200 bytes"))
		return
	}
	query := r.URL.Query()
	cursor := query.Get("cursor")
	limit := 20
	if value := query.Get("limit"); value != "" {
		limit, err = strconv.Atoi(value)
		if err != nil || limit < 1 || limit > 20 {
			writeResult(w, nil, invalid("limit must be between 1 and 20"))
			return
		}
	}
	scope := modelOptionsCursorScope(workspace.ID, "rest\x00"+profile+"\x00"+model)
	offset, err := modelOptionsOffset(scope, cursor)
	if err != nil {
		writeResult(w, nil, err)
		return
	}
	options, err := s.modelCatalogForWorkspace(ctx, actor, actor.AccountID(), workspace, "", offset, limit, profile, model)
	if err != nil {
		writeResult(w, nil, err)
		return
	}
	page, err := pageModelOptions(options, scope, cursor, limit, "")
	writeResult(w, json.RawMessage(page), err)
}
