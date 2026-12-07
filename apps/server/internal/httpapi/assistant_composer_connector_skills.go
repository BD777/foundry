package httpapi

import (
	"context"
	"maps"
	"slices"
	"strings"

	"github.com/foundry-dev/foundry/apps/server/internal/connectors"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

type composerConnectorBundleKey struct {
	device, owner, kinds string
}

type composerConnectorBundle struct {
	refs   []store.SessionSkillRef
	origin map[string]connectorSkillOrigin
}

// A catalog may choose versions of the same bundle on several devices.
// Keep the repository metadata and version rows for the entire build.
type composerBundleStore struct {
	Backend
	repos    []store.SkillRepository
	loaded   bool
	versions map[string][]store.SkillBundleVersion
}

func (s *composerBundleStore) repositories(ctx context.Context) ([]store.SkillRepository, error) {
	if !s.loaded {
		var err error
		s.repos, err = s.Backend.ComposerSkillRepositories(ctx)
		if err != nil {
			return nil, err
		}
		s.loaded = true
	}
	return s.repos, nil
}

func (s *composerBundleStore) GetSkillRepository(ctx context.Context, id string) (store.SkillRepository, error) {
	repos, err := s.repositories(ctx)
	if err != nil {
		return store.SkillRepository{}, err
	}
	for _, repo := range repos {
		if repo.ID == id {
			return repo, nil
		}
	}
	return store.SkillRepository{}, store.ErrNotFound
}

func (s *composerBundleStore) ListBundleVersions(ctx context.Context, id string) ([]store.SkillBundleVersion, error) {
	versions, read := s.versions[id]
	if !read {
		var err error
		versions, err = s.Backend.ListBundleVersions(ctx, id)
		if err != nil {
			return nil, err
		}
		s.versions[id] = versions
	}
	return versions, nil
}

// composerConnectorRefs reuses the work that depends only on a device and
// the connector kinds its session would receive. Workspace grants and
// exclusions are applied separately, using the same rules as dispatch.
func (s *Server) composerConnectorRefs() func(context.Context, store.WorkspaceProjection, string, string, []store.SessionSkillRef, []string) ([]store.SessionSkillRef, error) {
	owners := map[string]string{}
	ownSkills := map[string][]store.DeviceSkill{}
	bundles := map[composerConnectorBundleKey]composerConnectorBundle{}
	if s.connectors == nil {
		return func(_ context.Context, _ store.WorkspaceProjection, _, _ string, refs []store.SessionSkillRef, _ []string) ([]store.SessionSkillRef, error) {
			return refs, nil
		}
	}
	boundKinds := s.connectors.ComposerBoundKinds()
	storeForBundles := &composerBundleStore{Backend: s.store, versions: map[string][]store.SkillBundleVersion{}}
	return func(ctx context.Context, workspace store.WorkspaceProjection, userID, sessionAccess string, refs []store.SessionSkillRef, excluded []string) ([]store.SessionSkillRef, error) {
		device := strings.TrimSpace(workspace.DeviceID)
		if device == "" || userID == "" {
			return refs, nil
		}
		owner, exists := owners[device]
		if !exists {
			var err error
			owner, err = s.store.DeviceOwner(ctx, device)
			if err != nil {
				return refs, nil
			}
			owners[device] = owner
		}
		kinds, err := boundKinds(ctx, connectors.SessionRequest{
			Session:     store.AgentSession{WorkspaceID: workspace.ID, DeviceID: device, CreatedByUserID: userID, WorkspaceAccess: sessionAccess},
			DeviceOwner: owner,
		})
		if err != nil {
			return refs, nil
		}
		for i := range refs {
			refs[i].Bundle = nil
		}
		if len(kinds) == 0 {
			return refs, nil
		}
		key := composerConnectorBundleKey{device, owner, strings.Join(slices.Sorted(maps.Keys(kinds)), "\x00")}
		bundle, read := bundles[key]
		if !read {
			tools, err := connectorToolBundlesFrom(ctx, s.connectors.Devices, device, kinds, storeForBundles.repositories)
			if err != nil {
				return nil, err
			}
			sources, err := receivedSkillSources(ctx, s.store, owner, device, kinds, tools)
			if err != nil {
				return nil, err
			}
			bundle.refs, _, bundle.origin, err = sourceSkills(ctx, storeForBundles, device, sources)
			if err != nil {
				return nil, err
			}
			bundles[key] = bundle
		}
		if len(bundle.refs) == 0 {
			return refs, nil
		}
		inventory, read := ownSkills[device]
		if !read {
			inventory, err = s.store.DeviceSkillNames(ctx, device)
			if err != nil {
				return nil, err
			}
			ownSkills[device] = inventory
		}
		available := withoutDeviceOwn(bundle.refs, skillNamesInWorkspace(inventory, workspace.LocalPath, ""))
		return mergeConnectorSkills(connectorSkillsResolution{Refs: refs}, available, excluded, bundle.origin).Refs, nil
	}
}
