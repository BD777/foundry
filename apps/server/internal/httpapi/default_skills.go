package httpapi

import (
	"context"
	"errors"
	"net/http"
	"strings"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// defaultSkillStore is the store capability behind default skill sets: the
// library skills a person gives every workspace they own.
type defaultSkillStore interface {
	ListUserDefaultSkills(ctx context.Context, userID string) ([]string, error)
	SetUserDefaultSkills(ctx context.Context, userID string, skillIDs []string) error
	ResolveDefaultSkills(ctx context.Context, workspaceID string) ([]store.SessionSkillRef, error)
}

func accountID(r *http.Request) string {
	if account := actorFromContext(r.Context()).Account; account != nil {
		return account.ID
	}
	return ""
}

// myDefaults answers a person's default skills and bundles.
func (s *Server) myDefaults(ctx context.Context, user string) (map[string]any, error) {
	ids, err := s.store.ListUserDefaultSkills(ctx, user)
	if err != nil {
		return nil, err
	}
	bundleIDs, err := s.store.ListBundleSelection(ctx, bundleScopeUser, user)
	if err != nil {
		return nil, err
	}
	return map[string]any{"skillIds": ids, "bundleIds": bundleIDs}, nil
}

func (s *Server) handleListMyDefaultSkills(w http.ResponseWriter, r *http.Request) {
	user := accountID(r)
	if user == "" {
		writeError(w, http.StatusForbidden, "default skills belong to a signed-in account")
		return
	}
	result, err := s.myDefaults(r.Context(), user)
	writeResult(w, result, err)
}

func (s *Server) handleSetMyDefaultSkills(w http.ResponseWriter, r *http.Request) {
	var input struct {
		SkillIDs []string `json:"skillIds"`
		// BundleIDs, when sent, replaces the default bundles too.
		BundleIDs *[]string `json:"bundleIds"`
	}
	if !decodeJSONRequest(w, r, &input) {
		return
	}
	user := accountID(r)
	if user == "" {
		writeError(w, http.StatusForbidden, "default skills belong to a signed-in account")
		return
	}
	if err := s.store.SetUserDefaultSkills(r.Context(), user, input.SkillIDs); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	if input.BundleIDs != nil {
		if err := s.store.SetBundleSelection(r.Context(), bundleScopeUser, user, *input.BundleIDs); err != nil {
			writeResult(w, nil, err)
			return
		}
	}
	s.projectionsChanged("", append([]string{fieldWorkspaceBundleIDs, fieldDefaultBundleIDs}, workspaceSkillFields...)...)
	result, err := s.myDefaults(r.Context(), user)
	writeResult(w, result, err)
}

// workspaceSkillSources is what a workspace's sessions get and where each
// skill comes from.
type workspaceSkillSources struct {
	// Refs: one skill per name, in this order of precedence: its selected
	// skills, its selected bundles, its owner's default skills, its owner's
	// default bundles; skills the workspace turned off are left out.
	Refs []store.SessionSkillRef
	// DefaultIDs: the refs that come from the owner's defaults.
	DefaultIDs []string
	// InheritedIDs: skills from defaults or bundles, turned off or not;
	// OffIDs: the ones the workspace turned off.
	InheritedIDs []string
	OffIDs       []string
}

// skillExclusionStore is the store capability behind turning off, in one
// workspace, skills its defaults or bundles give it.
type skillExclusionStore interface {
	ListWorkspaceSkillExclusions(ctx context.Context, workspaceID string) ([]string, error)
}

// inheritsOwnerDefaults is false for the person's assistant workspace: it
// plans and judges with its own selection, not the person's default skills
// and bundles, which belong to the project work. A missing workspace
// inherits nothing anyway, so it is not an error here.
func inheritsOwnerDefaults(ctx context.Context, db Backend, workspaceID string) (bool, error) {
	workspace, err := db.GetWorkspace(ctx, workspaceID)
	if errors.Is(err, store.ErrNotFound) {
		return true, nil
	}
	if err != nil {
		return false, err
	}
	return workspace.Kind != store.WorkspaceKindPersonalAgent, nil
}

func resolveWorkspaceSkills(ctx context.Context, db Backend, workspaceID string) (workspaceSkillSources, error) {
	var sources workspaceSkillSources
	refs, err := db.ResolveSessionSkills(ctx, workspaceID)
	if err != nil {
		return sources, err
	}
	bundled, defaultBundled, err := workspaceBundleRefs(ctx, db, workspaceID)
	if err != nil {
		return sources, err
	}
	inherits, err := inheritsOwnerDefaults(ctx, db, workspaceID)
	if err != nil {
		return sources, err
	}
	var defaultSkills []store.SessionSkillRef
	if inherits {
		if defaultSkills, err = db.ResolveDefaultSkills(ctx, workspaceID); err != nil {
			return sources, err
		}
	}
	excluded, err := db.ListWorkspaceSkillExclusions(ctx, workspaceID)
	if err != nil {
		return sources, err
	}
	return mergeWorkspaceSkillSources(refs, bundled, defaultSkills, defaultBundled, excluded, inherits), nil
}

func mergeWorkspaceSkillSources(refs, bundled, defaultSkills, defaultBundled []store.SessionSkillRef, excluded []string, inherits bool) workspaceSkillSources {
	var sources workspaceSkillSources
	off := map[string]bool{}
	for _, id := range excluded {
		off[id] = true
	}
	names := map[string]bool{}
	for _, ref := range refs {
		names[strings.ToLower(ref.Name)] = true
	}
	add := func(extra []store.SessionSkillRef, isDefault bool) {
		for _, ref := range extra {
			if names[strings.ToLower(ref.Name)] {
				continue
			}
			sources.InheritedIDs = append(sources.InheritedIDs, ref.SkillID)
			if off[ref.SkillID] {
				sources.OffIDs = append(sources.OffIDs, ref.SkillID)
				continue
			}
			names[strings.ToLower(ref.Name)] = true
			refs = append(refs, ref)
			if isDefault {
				sources.DefaultIDs = append(sources.DefaultIDs, ref.SkillID)
			}
		}
	}
	add(bundled, false)
	if inherits {
		add(defaultSkills, true)
		add(defaultBundled, true)
	}
	sources.Refs = refs
	return sources
}

// workspaceSkillRefs is everything a workspace's sessions get (see
// workspaceSkillSources.Refs) and the ones from its owner's defaults.
func workspaceSkillRefs(ctx context.Context, db Backend, workspaceID string) ([]store.SessionSkillRef, []string, error) {
	sources, err := resolveWorkspaceSkills(ctx, db, workspaceID)
	return sources.Refs, sources.DefaultIDs, err
}

// sessionSkillRefs is everything a session on this workspace gets: its
// skills, then Foundry's built-in skills for the session's agent.
func sessionSkillRefs(ctx context.Context, db Backend, workspaceID string, runtime string) ([]store.SessionSkillRef, error) {
	refs, _, err := workspaceSkillRefs(ctx, db, workspaceID)
	if err != nil {
		return nil, err
	}
	return withBuiltinSkills(refs, runtime), nil
}
