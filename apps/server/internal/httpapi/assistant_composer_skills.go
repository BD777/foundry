package httpapi

import (
	"context"
	"errors"
	"fmt"
	"log"
	"net/http"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/foundry-dev/foundry/apps/server/internal/permission"
	"github.com/foundry-dev/foundry/apps/server/internal/personalagent/flow"
	"github.com/foundry-dev/foundry/apps/server/internal/personalagent/prompt"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

func (s *Server) handleAssistantComposerSkills(w http.ResponseWriter, r *http.Request) {
	started := time.Now()
	agent, ok := s.personalAgentOf(w, r)
	if !ok {
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	ctx := r.Context()
	itemID := r.URL.Query().Get("itemId")
	// A write during a fill makes its result unusable. Read the live scope
	// again so the in-flight response cannot repopulate a revoked catalog.
	for attempt := 1; attempt <= 3; attempt++ {
		scopeStarted := time.Now()
		version := s.composerCatalog.version()
		key, workspaces, scope, err := s.composerCatalogScope(ctx, agent, itemID)
		if err != nil {
			writeResult(w, nil, err)
			return
		}
		authorized := time.Now()
		// A background build outlives this attempt; it keeps this attempt's agent.
		builder := agent
		build := func(ctx context.Context) (store.AssistantComposerSkills, error) {
			return s.buildComposerCatalog(ctx, builder, key, workspaces)
		}
		entry, state := s.composerCatalog.lookup(ctx, key, scope, version)
		switch state {
		case composerCatalogMiss:
			entry, err = s.composerCatalog.fill(ctx, key, scope, version, build)
			if err != nil {
				writeResult(w, nil, err)
				return
			}
		case composerCatalogStale:
			s.composerCatalog.refresh(ctx, key, scope, version, build)
		}
		if s.composerCatalog.version() != version {
			agent, ok = s.personalAgentOf(w, r)
			if !ok {
				return
			}
			continue
		}
		elapsed := time.Since(started)
		w.Header().Set("Server-Timing", fmt.Sprintf("composer_catalog;desc=%s;dur=%.2f", state, elapsed.Seconds()*1000))
		if elapsed >= 500*time.Millisecond {
			log.Printf("composer skills: cache=%s workspaces=%d attempts=%d scope=%s catalog=%s total=%s",
				state, len(workspaces), attempt, authorized.Sub(scopeStarted), time.Since(authorized), elapsed)
		}
		w.Header().Set("ETag", entry.etag)
		if r.Header.Get("If-None-Match") == entry.etag {
			w.WriteHeader(http.StatusNotModified)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write(entry.body)
		return
	}
	writeError(w, http.StatusServiceUnavailable, "The skill catalog changed during the request. Try again.")
}

func (s *Server) composerCatalogScope(ctx context.Context, agent store.PersonalAgent, itemID string) (composerCatalogKey, []store.WorkspaceProjection, string, error) {
	key := composerCatalogKey{user: agent.UserID, assistant: agent.ID, item: itemID != ""}
	const scope = ""
	if itemID != "" {
		item, err := s.store.GetPersonalAgentItem(ctx, agent.ID, itemID)
		if err != nil {
			return key, nil, scope, err
		}
		if item.UserID != agent.UserID {
			return key, nil, scope, store.ErrNotFound
		}
		key.itemHome = item.HomeWorkspaceID
	}

	roles, err := s.store.WorkspaceRolesForUser(ctx, agent.UserID)
	if err != nil {
		return key, nil, scope, err
	}
	if !store.WorkspaceRoleAtLeast(roles[agent.WorkspaceID], store.WorkspaceRoleMember) {
		return key, nil, scope, &statusError{http.StatusForbidden, errors.New("workspace permission does not allow this catalog")}
	}
	pkg, err := s.store.GetPermissionPackage(ctx, agent.UserID, agent.PermissionPackageID)
	if err != nil {
		return key, nil, scope, err
	}
	access := permission.Access{Applicable: true, Agent: agent, Package: pkg}
	workspaces, err := s.store.ComposerWorkspaces(ctx)
	if err != nil {
		return key, nil, scope, err
	}

	workspaces = slices.DeleteFunc(workspaces, func(workspace store.WorkspaceProjection) bool {
		return workspace.ID != agent.WorkspaceID && (workspace.ArchivedAt != "" || workspace.Kind == store.WorkspaceKindPersonalAgent ||
			workspace.ChannelID != "" || !access.WorkspaceAllowed(workspace.ID) ||
			!store.WorkspaceRoleAtLeast(roles[workspace.ID], store.WorkspaceRoleMember))
	})
	// Even on a cache hit, workspace and Assistant grants come from the
	// store. Matching the entire package also covers connector permissions.
	scopeWorkspaces := slices.Clone(workspaces)
	slices.SortFunc(scopeWorkspaces, func(a, b store.WorkspaceProjection) int {
		return strings.Compare(a.ID, b.ID)
	})
	fingerprint, err := flow.Fingerprint(struct {
		Home       string
		Settings   store.PersonalAgentSettings
		Package    store.PermissionPackage
		Workspaces []store.WorkspaceProjection
	}{agent.WorkspaceID, agent.Settings, pkg, scopeWorkspaces})
	return key, workspaces, fingerprint, err
}

func (s *Server) buildComposerCatalog(ctx context.Context, agent store.PersonalAgent, key composerCatalogKey, workspaces []store.WorkspaceProjection) (store.AssistantComposerSkills, error) {
	result := store.AssistantComposerSkills{WorkspaceID: agent.WorkspaceID, Native: []workspaceSkillSummary{}, Projects: []store.AssistantComposerProject{}}
	deviceLabels, err := s.store.ComposerDeviceLabels(ctx)
	if err != nil {
		return result, err
	}
	catalog, err := s.store.ComposerSkillMetadata(ctx)
	if err != nil {
		return result, err
	}
	snapshot, _ := s.runs.Resolve(ctx, agent, "coordinator", agent.WorkspaceID)
	result.Runtime = snapshot.Runtime

	var ids []string
	for _, workspace := range workspaces {
		if workspace.ID == agent.WorkspaceID || !key.item || workspace.ID == key.itemHome {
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
	connectorRefs := s.composerConnectorRefs()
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
			if native && key.item {
				sessionAccess = store.SessionWorkspaceAccessRead
			}
			refs, err := connectorRefs(ctx, workspace, agent.UserID, sessionAccess, sources.Refs, input.Excluded)
			if err != nil {
				return result, err
			}
			project.Skills = mergeComposerDrafts(workspaceSkillSummaries(catalog, refs), input.Drafts)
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
