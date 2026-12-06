package httpapi

import (
	"context"
	"net/http"
	"slices"
	"strings"
	"unicode/utf8"

	"github.com/foundry-dev/foundry/apps/server/internal/permission"
	"github.com/foundry-dev/foundry/apps/server/internal/personalagent/prompt"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

func (s *Server) handleAssistantComposerSkills(w http.ResponseWriter, r *http.Request) {
	agent, ok := s.personalAgentOf(w, r)
	if !ok {
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	result, err := s.assistantComposerSkills(r.Context(), agent, r.URL.Query().Get("itemId"))
	writeResult(w, result, err)
}

func (s *Server) assistantComposerSkills(ctx context.Context, agent store.PersonalAgent, itemID string) (store.AssistantComposerSkills, error) {
	result := store.AssistantComposerSkills{WorkspaceID: agent.WorkspaceID, Native: []workspaceSkillSummary{}, Projects: []store.AssistantComposerProject{}}
	var itemHome string
	if itemID != "" {
		item, err := s.store.GetPersonalAgentItem(ctx, agent.ID, itemID)
		if err != nil {
			return result, err
		}
		if item.UserID != agent.UserID {
			return result, store.ErrNotFound
		}
		itemHome = item.HomeWorkspaceID
	}

	roles, err := s.store.WorkspaceRolesForUser(ctx, agent.UserID)
	if err != nil {
		return result, err
	}
	pkg, err := s.store.GetPermissionPackage(ctx, agent.UserID, agent.PermissionPackageID)
	if err != nil {
		return result, err
	}
	access := permission.Access{Applicable: true, Agent: agent, Package: pkg}
	workspaces, err := s.store.ListWorkspaces(ctx)
	if err != nil {
		return result, err
	}
	devices, err := s.store.ListDevices(ctx)
	if err != nil {
		return result, err
	}
	deviceLabels := make(map[string]string, len(devices))
	for _, device := range devices {
		deviceLabels[device.ID] = device.Label
	}
	catalog, err := s.store.ListPromotedSkills(ctx)
	if err != nil {
		return result, err
	}
	snapshot, _ := s.runs.Resolve(ctx, agent, "coordinator", agent.WorkspaceID)
	result.Runtime = snapshot.Runtime

	workspaces = slices.DeleteFunc(workspaces, func(workspace store.WorkspaceProjection) bool {
		return workspace.ID != agent.WorkspaceID && (workspace.ArchivedAt != "" || workspace.Kind == store.WorkspaceKindPersonalAgent ||
			workspace.ChannelID != "" || !access.WorkspaceAllowed(workspace.ID) ||
			!store.WorkspaceRoleAtLeast(roles[workspace.ID], store.WorkspaceRoleMember))
	})
	var ids []string
	for _, workspace := range workspaces {
		if workspace.ID == agent.WorkspaceID || itemID == "" || workspace.ID == itemHome {
			ids = append(ids, workspace.ID)
		}
	}
	inputs, err := s.store.ComposerSkillInputs(ctx, ids)
	if err != nil {
		return result, err
	}
	selected := make(map[string]bool, len(ids))
	for _, id := range ids {
		selected[id] = true
	}
	for _, workspace := range workspaces {
		native := workspace.ID == agent.WorkspaceID
		// Return names of eligible projects even for an item: its reference
		// needs the same unambiguous workspace name as on Assistant home.
		project := store.AssistantComposerProject{ID: workspace.ID, Name: workspace.Name, DeviceLabel: deviceLabels[workspace.DeviceID],
			Offline: workspace.DeviceID == "" || s.hub.connectionFor(workspace.DeviceID) == nil}
		if selected[workspace.ID] {
			input := inputs[workspace.ID]
			sources := mergeWorkspaceSkillSources(input.Selected, input.Bundled, input.Default, input.DefaultBundled, input.Excluded,
				workspace.Kind != store.WorkspaceKindPersonalAgent)
			var sessionAccess string
			if native && itemID != "" {
				sessionAccess = store.SessionWorkspaceAccessRead
			}
			view, err := s.workspaceConnectorSkillViewForAccess(ctx, workspace, agent.UserID, sources.Refs, sessionAccess)
			if err != nil {
				return result, err
			}
			project.Skills = mergeComposerDrafts(workspaceSkillSummaries(catalog, view.Refs), input.Drafts)
			for i := range project.Skills {
				project.Skills[i].Description = shortComposerDescription(project.Skills[i].Description)
			}
		}
		if native {
			result.Native, err = s.assistantNativeSkillSummaries(ctx, snapshot, project.Skills)
			if err != nil {
				return result, err
			}
		} else {
			result.Projects = append(result.Projects, project)
		}
	}
	return result, nil
}

func (s *Server) assistantNativeSkillSummaries(ctx context.Context, snapshot store.PersonalAgentRunSnapshot, local []workspaceSkillSummary) ([]workspaceSkillSummary, error) {
	var ordered []workspaceSkillSummary
	if snapshot.Runtime != "" {
		for _, skill := range builtinSkillProjections() {
			if string(skill.Runtime) == snapshot.Runtime {
				ordered = append(ordered, workspaceSkillSummary{ID: "builtin:" + skill.Name, Name: skill.Name, Description: skill.Description})
			}
		}
	}
	ordered = append(ordered, local...)
	for _, skill := range prompt.AssistantSkills() {
		// The embedded manifests use a single-line description.
		var description string
		for _, line := range strings.Split(skill.Content, "\n") {
			if value, ok := strings.CutPrefix(line, "description: "); ok {
				description = value
				break
			}
		}
		ordered = append(ordered, workspaceSkillSummary{ID: "procedure:" + skill.Name, Name: skill.Name, Description: description})
	}
	if snapshot.Runtime != "" {
		health, err := s.store.ListProviderHealth(ctx, snapshot.DeviceID)
		if err != nil {
			return nil, err
		}
		for _, entry := range health {
			if string(entry.Provider) == snapshot.Runtime {
				for _, skill := range entry.OfficialSkills {
					ordered = append(ordered, workspaceSkillSummary{ID: "official:" + skill.Name, Name: skill.Name, Description: skill.Description})
				}
			}
		}
	}
	seen := map[string]bool{}
	result := []workspaceSkillSummary{}
	for _, skill := range ordered {
		name := strings.ToLower(skill.Name)
		if !seen[name] {
			seen[name] = true
			result = append(result, skill)
		}
	}
	return result, nil
}

// Trim at a character boundary so a catalog only carries picker metadata.
func shortComposerDescription(value string) string {
	const maxBytes = 320
	if len(value) <= maxBytes {
		return value
	}
	end := maxBytes
	for !utf8.RuneStart(value[end]) {
		end--
	}
	return value[:end] + "…"
}
