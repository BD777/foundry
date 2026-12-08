package httpapi

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"path"
	"slices"
	"strings"

	"github.com/foundry-dev/foundry/apps/server/internal/skillarchive"
	"github.com/foundry-dev/foundry/apps/server/internal/skillrepo"
	"github.com/foundry-dev/foundry/apps/server/internal/skilltools"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// bundleStore is the store capability behind following a repository's
// versions (as one bundle or by picked skills): versions, rollback,
// selections and the tools a bundle needs.
type bundleStore interface {
	RecordBundleVersion(ctx context.Context, repositoryID string, version store.SkillBundleVersion, paused bool) (store.SkillBundleVersion, error)
	GetBundleVersion(ctx context.Context, repositoryID string, seq int) (store.SkillBundleVersion, error)
	SetBundlePaused(ctx context.Context, repositoryID string, paused bool) error
	SetBundleTools(ctx context.Context, repositoryID string, tools []store.SkillBundleTool) error
	RetireRepositorySkill(ctx context.Context, skillID string) error
	ListBundleSelection(ctx context.Context, scope, ownerID string) ([]string, error)
	SetBundleSelection(ctx context.Context, scope, ownerID string, repositoryIDs []string) error
	ResolveBundleSkills(ctx context.Context, repositoryIDs []string) ([]store.SessionSkillRef, error)
	WorkspaceOwner(ctx context.Context, workspaceID string) (string, error)
	SetSkillRepositoryMode(ctx context.Context, repositoryID, mode, name string) error
	ListBundleVersions(ctx context.Context, repositoryID string) ([]store.SkillBundleVersion, error)
	SetBundleVersionCheck(ctx context.Context, repositoryID string, seq int, check store.SkillBundleCheck) error
	SetBundleUpdatePolicy(ctx context.Context, repositoryID, policy string) error
	SetBundleRollout(ctx context.Context, repositoryID string, rollout *store.SkillBundleRollout) error
	SkillRevisionRefs(ctx context.Context, members []store.SkillBundleMember) ([]store.SessionSkillRef, error)
}

const (
	bundleScopeWorkspace    = "workspace"
	bundleScopeUser         = "user"
	bundleScopeWorkspaceOff = "workspace-off"
)

// bundleTarget is what a bundle follows now: its branch or tag when one is
// set, else the newest release tag, else the default branch. label is the
// version shown for it: the tag, or the branch and short commit.
func (s *Server) bundleTarget(ctx context.Context, source skillrepo.Source, remote, ref string) (fetchRef, commit, label string, err error) {
	if ref == "" {
		tag, tagCommit, ok, err := source.LatestRelease(ctx, remote)
		if err != nil {
			return "", "", "", err
		}
		if ok {
			return tag, tagCommit, tag, nil
		}
	}
	commit, err = source.Resolve(ctx, remote, ref)
	if err != nil {
		return "", "", "", err
	}
	label = shortCommit(commit)
	if ref != "" {
		label = ref + "@" + label
	}
	return ref, commit, label, nil
}

func shortCommit(commit string) string {
	if len(commit) > 7 {
		return commit[:7]
	}
	return commit
}

// suggestBundle: skills that share a name prefix (feishu-cli-docs,
// feishu-cli-mail, …) or that a manifest lists belong together.
func suggestBundle(available []store.RepositorySkillFolder, checkout *skillrepo.Checkout, subpath string) bool {
	if len(available) < 2 {
		return false
	}
	if checkout.HasFile(path.Join(subpath, "manifest.yaml")) || checkout.HasFile(path.Join(subpath, "manifest.json")) {
		return true
	}
	prefix := available[0].Name
	for _, item := range available[1:] {
		for !strings.HasPrefix(item.Name, prefix) && prefix != "" {
			prefix = prefix[:len(prefix)-1]
		}
	}
	return len(strings.TrimRight(prefix, "-_")) >= 4
}

// repositoryName is the last part of a label like github.com/owner/name.
func repositoryName(label string) string {
	return path.Base(label)
}

// handlePreviewSkillRepository reads a repository without following it: the
// skills of the version it would follow, whether they look like one bundle,
// and its latest release.
func (s *Server) handlePreviewSkillRepository(w http.ResponseWriter, r *http.Request) {
	query := r.URL.Query()
	input := repositoryInput{URL: query.Get("url"), Ref: query.Get("ref"), Subpath: query.Get("subpath"),
		repositorySourceInput: repositorySourceInput{DeviceID: query.Get("deviceId"), Registry: query.Get("registry")}}
	remote, label, ref, subpath, err := input.parsed()
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	source, ok := s.checkedSource(w, r, input.repositorySourceInput, remote)
	if !ok {
		return
	}
	source.Subpath = subpath
	label = sourceLabel(remote, label, source)
	reader := s.sourceFor(source)
	// Both ways of following take the version the repository follows, so
	// the preview lists that version's skills.
	fetchRef, _, _, err := s.bundleTarget(r.Context(), reader, remote, ref)
	if err != nil {
		repositoryError(w, err)
		return
	}
	release := ""
	if fetchRef != ref {
		release = fetchRef
	}
	checkout, err := reader.Fetch(r.Context(), remote, fetchRef)
	if err != nil {
		repositoryError(w, err)
		return
	}
	defer checkout.Close()
	available, err := availableSkills(checkout, store.SkillRepository{Subpath: subpath})
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	if len(available) == 0 {
		writeError(w, http.StatusBadRequest, "no folder with a SKILL.md was found there")
		return
	}
	description, _ := reader.Describe(r.Context(), remote)
	writeResult(w, map[string]any{
		"description":   description,
		"label":         label,
		"name":          repositoryName(label),
		"available":     available,
		"suggestBundle": suggestBundle(available, checkout, subpath),
		"release":       release,
	}, nil)
}

// addSkillBundle follows a repository as one bundle and adds all of its
// skills at the version it follows.
func (s *Server) addSkillBundle(w http.ResponseWriter, r *http.Request, input repositoryInput, source store.SkillRepository, remote, label, ref, subpath string) {
	reader := s.sourceFor(source)
	fetchRef, _, version, err := s.bundleTarget(r.Context(), reader, remote, ref)
	if err != nil {
		repositoryError(w, err)
		return
	}
	checkout, err := reader.Fetch(r.Context(), remote, fetchRef)
	if err != nil {
		repositoryError(w, err)
		return
	}
	defer checkout.Close()
	found, err := checkout.FindSkills(subpath)
	if err != nil || len(found) == 0 {
		writeError(w, http.StatusBadRequest, "no folder with a SKILL.md was found there")
		return
	}
	name := strings.TrimSpace(input.Name)
	if name == "" {
		name = repositoryName(label)
	}
	repo := store.SkillRepository{
		URL: remote, Label: label, Ref: ref, Subpath: subpath, Mode: "bundle", Name: name, DeclaredTools: input.Tools,
		FetchDeviceID: source.FetchDeviceID, FetchDeviceName: source.FetchDeviceName, Registry: source.Registry,
	}
	tools := s.resolveBundleTools(r.Context(), repo, checkout, version)
	s.repoMu.Lock()
	created, createErr := s.store.CreateSkillRepository(r.Context(), repo, accountID(r))
	if createErr == nil {
		_, err = s.applyBundle(r.Context(), created, checkout, version, false, tools)
	}
	s.repoMu.Unlock()
	if createErr != nil {
		writeError(w, http.StatusConflict, createErr.Error())
		return
	}
	if err != nil {
		writeResult(w, nil, err)
		return
	}
	s.describeRepository(r.Context(), created)
	s.projectionsChanged("", skillLibraryFields...)
	updated, err := s.store.GetSkillRepository(r.Context(), created.ID)
	if err != nil {
		writeResult(w, nil, err)
		return
	}
	available, _ := availableSkills(checkout, updated)
	writeResultWithStatus(w, http.StatusCreated, store.SkillRepositoryView{Repository: s.withFetchState(updated)[0], Available: available}, nil)
}

// handleSetSkillRepositoryMode turns a repository followed by picking skills
// into a bundle: it takes the version a bundle follows (its branch or tag,
// else the newest release), adds every skill folder, and keeps the skills
// already picked as the same library entries (same id, new revision only
// when their content differs). Turning a bundle back into picking is not
// offered.
func (s *Server) handleSetSkillRepositoryMode(w http.ResponseWriter, r *http.Request) {
	var input struct {
		Mode string `json:"mode"`
	}
	if !decodeJSONRequest(w, r, &input) {
		return
	}
	if input.Mode != "bundle" {
		writeError(w, http.StatusBadRequest, `only "bundle" is supported`)
		return
	}
	repo, ok := s.loadSkillRepository(w, r)
	if !ok {
		return
	}
	if repo.Mode == "bundle" {
		writeResult(w, repo, nil)
		return
	}
	reader := s.sourceFor(repo)
	fetchRef, _, version, err := s.bundleTarget(r.Context(), reader, repo.URL, repo.Ref)
	if err != nil {
		repositoryError(w, err)
		return
	}
	checkout, err := reader.Fetch(r.Context(), repo.URL, fetchRef)
	if err != nil {
		repositoryError(w, err)
		return
	}
	defer checkout.Close()
	if found, err := checkout.FindSkills(repo.Subpath); err != nil || len(found) == 0 {
		writeError(w, http.StatusBadRequest, "no folder with a SKILL.md was found there")
		return
	}
	tools := s.resolveBundleTools(r.Context(), repo, checkout, version)
	err = func() error {
		s.repoMu.Lock()
		defer s.repoMu.Unlock()
		current, err := s.unchangedRepository(r.Context(), repo)
		if err != nil {
			return err
		}
		if _, err := s.applyBundle(r.Context(), current, checkout, version, false, tools); err != nil {
			return err
		}
		name := current.Name
		if name == "" {
			name = repositoryName(current.Label)
		}
		return s.store.SetSkillRepositoryMode(r.Context(), current.ID, "bundle", name)
	}()
	if err != nil {
		writeResult(w, nil, err)
		return
	}
	s.describeRepository(r.Context(), repo)
	s.projectionsChanged("", skillLibraryFields...)
	updated, err := s.store.GetSkillRepository(r.Context(), repo.ID)
	writeResult(w, updated, err)
}

// resolvedTools are the programs a bundle needs at a version, read from
// their hosts before repoMu is taken (resolveBundleTools), and why some
// could not be read.
type resolvedTools struct {
	tools []store.SkillBundleTool
	err   error
}

// resolveBundleTools reads the programs a bundle needs at the checkout's
// version: GitHub releases, npm and PyPI answer, never under repoMu.
func (s *Server) resolveBundleTools(ctx context.Context, repo store.SkillRepository, checkout *skillrepo.Checkout, version string) resolvedTools {
	tools, err := s.toolResolver.BundleTools(ctx, s.sourceFor(repo), repo, checkout, version)
	return resolvedTools{tools, err}
}

// errRepositoryMoved: another operation moved the repository while this
// one read its source.
var errRepositoryMoved = &statusError{http.StatusConflict, errors.New("the repository changed while it was being read; try again")}

// unchangedRepository reads repo again, under repoMu, and refuses with
// errRepositoryMoved when another operation moved it since repo was read:
// a repository's source and tools are read outside the lock (CHAT-8), and
// what was read applies only to the repository as it was then.
func (s *Server) unchangedRepository(ctx context.Context, repo store.SkillRepository) (store.SkillRepository, error) {
	current, err := s.store.GetSkillRepository(ctx, repo.ID)
	if err != nil {
		return current, err
	}
	if current.Commit != repo.Commit || current.Paused != repo.Paused || current.Mode != repo.Mode ||
		len(current.Versions) != len(repo.Versions) || current.FetchDeviceID != repo.FetchDeviceID || current.Registry != repo.Registry {
		return current, errRepositoryMoved
	}
	return current, nil
}

// applyBundle makes a bundle's skills those of a checkout, as one version:
// new folders are added, changed ones get a revision, folders gone from the
// repository are retired (sessions stop getting them; the library keeps
// them). Renames are a removal and an addition. The caller holds repoMu
// and read the version's tools before taking it (resolveBundleTools).
func (s *Server) applyBundle(ctx context.Context, repo store.SkillRepository, checkout *skillrepo.Checkout, version string, paused bool, resolved resolvedTools) (store.SkillBundleVersion, error) {
	found, err := checkout.FindSkills(repo.Subpath)
	if err != nil {
		return store.SkillBundleVersion{}, err
	}
	if err := s.store.RecordRepositoryFolders(ctx, repo.ID, len(found)); err != nil {
		return store.SkillBundleVersion{}, err
	}
	known := map[string]store.SkillRepositorySkill{}
	for _, skill := range repo.Skills {
		known[skill.Dir] = skill
	}
	applied := store.SkillBundleVersion{Tag: version, Commit: checkout.Commit}
	seen := map[string]bool{}
	var problems []string
	for _, folder := range found {
		if !skillarchive.ValidInvocationName(folder.Name) {
			problems = append(problems, fmt.Sprintf("%s: %q is not a valid skill name", folder.Dir, folder.Name))
			continue
		}
		pkg, count, err := checkout.Pack(folder.Dir)
		if err != nil {
			problems = append(problems, fmt.Sprintf("%s: %v", folder.Dir, err))
			continue
		}
		existing, had := known[folder.Dir]
		skill, created, err := s.store.AddPromotedSkillRevision(ctx, store.PromoteSkillInput{
			DeviceID: store.RepositoryOrigin(repo.ID), Root: repo.Label, DirName: folder.Dir, TargetSkillID: existing.SkillID,
		}, folder.Name, folder.Description, pkg, count)
		if err != nil {
			return applied, err
		}
		if err := s.store.LinkSkillRepositorySkill(ctx, repo.ID, folder.Dir, skill.ID, checkout.Commit); err != nil {
			return applied, err
		}
		seen[folder.Dir] = true
		switch {
		case !had || existing.Retired:
			applied.Added = append(applied.Added, skill.Name)
		case created:
			applied.Changed = append(applied.Changed, skill.Name)
		}
		applied.Members = append(applied.Members, store.SkillBundleMember{Dir: folder.Dir, SkillID: skill.ID, Name: skill.Name, Revision: skill.LatestRevision})
	}
	for _, skill := range repo.Skills {
		if seen[skill.Dir] || skill.Retired {
			continue
		}
		if err := s.store.RetireRepositorySkill(ctx, skill.SkillID); err != nil {
			return applied, err
		}
		applied.Removed = append(applied.Removed, skill.Name)
	}
	tools := resolved.tools
	if resolved.err != nil {
		problems = append(problems, resolved.err.Error())
	}
	applied.Tools = tools
	recorded, err := s.store.RecordBundleVersion(ctx, repo.ID, applied, paused)
	if err != nil {
		return recorded, err
	}
	if err := s.store.SetBundleTools(ctx, repo.ID, tools); err != nil {
		return recorded, err
	}
	if len(problems) > 0 {
		_ = s.store.RecordSkillRepositoryCheck(ctx, repo.ID, checkout.Commit, strings.Join(problems, "; "))
	}
	return recorded, nil
}

// applyPicked moves a repository's picked skills, with the folders newly
// chosen in it (add), to a checkout as one version: a skill whose content
// changed gets a revision, an unchanged one gets none, and a skill whose
// folder is gone keeps its last revision and is flagged. Workspaces pinned
// to a revision keep it. Nothing else in the repository is taken. The
// caller holds repoMu.
func (s *Server) applyPicked(ctx context.Context, repo store.SkillRepository, checkout *skillrepo.Checkout, version string, add []string) (store.SkillBundleVersion, error) {
	found, err := checkout.FindSkills(repo.Subpath)
	if err != nil {
		_ = s.store.RecordSkillRepositoryCheck(ctx, repo.ID, "", err.Error())
		return store.SkillBundleVersion{}, err
	}
	if err := s.store.RecordRepositoryFolders(ctx, repo.ID, len(found)); err != nil {
		return store.SkillBundleVersion{}, err
	}
	folders := map[string]skillrepo.Found{}
	for _, folder := range found {
		folders[folder.Dir] = folder
	}
	picked := map[string]store.SkillRepositorySkill{}
	var dirs []string
	for _, skill := range repo.Skills {
		picked[skill.Dir] = skill
		dirs = append(dirs, skill.Dir)
	}
	for _, dir := range add {
		if _, had := picked[dir]; !had {
			picked[dir] = store.SkillRepositorySkill{Dir: dir}
			dirs = append(dirs, dir)
		}
	}
	applied := store.SkillBundleVersion{Tag: version, Commit: checkout.Commit}
	var problems []string
	for _, dir := range dirs {
		existing := picked[dir]
		folder, present := folders[dir]
		switch {
		case !present && existing.SkillID == "":
			problems = append(problems, fmt.Sprintf("%s: no skill there", dir))
			continue
		case !present:
			if !existing.Missing {
				if err := s.store.MarkRepositorySkillMissing(ctx, existing.SkillID); err != nil {
					return applied, err
				}
				applied.Missing = append(applied.Missing, existing.Name)
			}
			continue
		case !skillarchive.ValidInvocationName(folder.Name):
			problems = append(problems, fmt.Sprintf("%s: %q is not a valid skill name", dir, folder.Name))
			continue
		}
		pkg, count, err := checkout.Pack(dir)
		if err != nil {
			problems = append(problems, fmt.Sprintf("%s: %v", dir, err))
			continue
		}
		skill, created, err := s.store.AddPromotedSkillRevision(ctx, store.PromoteSkillInput{
			DeviceID: store.RepositoryOrigin(repo.ID), Root: repo.Label, DirName: dir, TargetSkillID: existing.SkillID,
		}, folder.Name, folder.Description, pkg, count)
		if err != nil {
			return applied, err
		}
		if err := s.store.LinkSkillRepositorySkill(ctx, repo.ID, dir, skill.ID, checkout.Commit); err != nil {
			return applied, err
		}
		switch {
		case existing.SkillID == "":
			applied.Added = append(applied.Added, skill.Name)
		case created:
			applied.Changed = append(applied.Changed, skill.Name)
		}
		applied.Members = append(applied.Members, store.SkillBundleMember{Dir: dir, SkillID: skill.ID, Name: skill.Name, Revision: skill.LatestRevision})
	}
	recorded, err := s.store.RecordBundleVersion(ctx, repo.ID, applied, false)
	if err != nil {
		return recorded, err
	}
	if len(problems) > 0 {
		_ = s.store.RecordSkillRepositoryCheck(ctx, repo.ID, checkout.Commit, strings.Join(problems, "; "))
	}
	return recorded, nil
}

// checkSkillRepository moves a followed repository to the version it
// follows when that changed: a bundle takes every skill folder, picked
// skills move one by one. A paused (rolled back) repository stays where it
// is, and one with nothing picked has nothing to move. Picked skills from
// before they followed versions take the current one at their first check.
// A declared tool PyPI did not answer for is read again, at the version the
// repository is on. It reads the source and the tools without repoMu and
// takes it only to apply what it read; a repository another operation
// moved meanwhile keeps what that operation applied (CHAT-8). The caller
// does not hold repoMu.
func (s *Server) checkSkillRepository(ctx context.Context, repo store.SkillRepository) error {
	reader := s.sourceFor(repo)
	fetchRef, commit, version, err := s.bundleTarget(ctx, reader, repo.URL, repo.Ref)
	if errors.As(err, &errDeviceOffline{}) {
		if markErr := s.store.MarkSkillRepositoryWaiting(ctx, repo.ID); markErr != nil {
			return markErr
		}
		return err
	}
	if err != nil {
		_ = s.store.RecordSkillRepositoryCheck(ctx, repo.ID, "", err.Error())
		return err
	}
	picked := repo.Mode != "bundle"
	if picked && len(repo.Skills) == 0 {
		return s.store.RecordSkillRepositoryCheck(ctx, repo.ID, commit, "")
	}
	if repo.Paused || (commit == repo.Commit && len(repo.Versions) > 0) {
		problem := ""
		if skilltools.UnresolvedDeclared(repo) {
			tools, err := s.toolResolver.WithDeclared(ctx, s.sourceFor(repo), repo, repo.Tools, repo.Version)
			if err != nil {
				problem = err.Error()
			}
			s.repoMu.Lock()
			defer s.repoMu.Unlock()
			if _, err := s.unchangedRepository(ctx, repo); errors.Is(err, errRepositoryMoved) {
				return nil
			} else if err != nil {
				return err
			}
			if err := s.store.SetBundleTools(ctx, repo.ID, tools); err != nil {
				return err
			}
		}
		return s.store.RecordSkillRepositoryCheck(ctx, repo.ID, "", problem)
	}
	checkout, err := reader.Fetch(ctx, repo.URL, fetchRef)
	if err != nil {
		_ = s.store.RecordSkillRepositoryCheck(ctx, repo.ID, "", err.Error())
		return err
	}
	defer checkout.Close()
	var tools resolvedTools
	if !picked {
		tools = s.resolveBundleTools(ctx, repo, checkout, version)
	}
	err = func() error {
		s.repoMu.Lock()
		defer s.repoMu.Unlock()
		current, err := s.unchangedRepository(ctx, repo)
		if err != nil {
			return err
		}
		if picked {
			_, err = s.applyPicked(ctx, current, checkout, version, nil)
		} else {
			_, err = s.applyBundle(ctx, current, checkout, version, false, tools)
		}
		return err
	}()
	if errors.Is(err, errRepositoryMoved) {
		return nil
	}
	if err != nil {
		return err
	}
	s.projectionsChanged("", skillLibraryFields...)
	// The devices follow, CLI and skills together, unless the bundle
	// updates by hand (docs/skills.md, Bundle 版本).
	s.startAutomaticRollout(ctx, repo)
	return nil
}

// handleRollbackSkillBundle returns a followed repository to an earlier
// version's skills and tools and pauses its automatic updates until it is
// resumed (rollbackBundle).
func (s *Server) handleRollbackSkillBundle(w http.ResponseWriter, r *http.Request) {
	var input struct {
		Seq int `json:"seq"`
	}
	if !decodeJSONRequest(w, r, &input) {
		return
	}
	repo, ok := s.loadSkillRepository(w, r)
	if !ok {
		return
	}
	err := s.rollbackBundle(r.Context(), repo, input.Seq)
	if errors.Is(err, store.ErrNotFound) {
		writeError(w, http.StatusNotFound, "that version of the repository is not recorded")
		return
	}
	if err != nil {
		writeResult(w, nil, err)
		return
	}
	s.projectionsChanged("", skillLibraryFields...)
	updated, err := s.store.GetSkillRepository(r.Context(), repo.ID)
	writeResult(w, updated, err)
}

// rollbackBundle returns a followed repository to an earlier version's
// skills and tools and pauses its automatic updates until it is resumed. A
// bundle's skills that were not in that version leave it; picked skills
// that were not (picked later, or gone from the repository) stay as they
// are. The version's check comes along, since it is the same release. Its
// tools are read before repoMu is taken, and the rollback applies under it
// to the repository as it is then (CHAT-8).
func (s *Server) rollbackBundle(ctx context.Context, repo store.SkillRepository, seq int) error {
	target, err := s.store.GetBundleVersion(ctx, repo.ID, seq)
	if err != nil {
		return store.ErrNotFound
	}
	tools, toolsErr := s.toolResolver.VersionTools(ctx, s.sourceFor(repo), repo, target)
	s.repoMu.Lock()
	defer s.repoMu.Unlock()
	repo, err = s.store.GetSkillRepository(ctx, repo.ID)
	if err != nil {
		return err
	}
	applied := store.SkillBundleVersion{Tag: target.Tag, Commit: target.Commit, RolledBack: true, Check: target.Check}
	keep := map[string]bool{}
	for _, member := range target.Members {
		keep[member.SkillID] = true
		pkg, err := s.store.GetSkillPackage(ctx, member.SkillID, member.Revision)
		if err != nil {
			return err
		}
		item, err := s.store.GetPromotedSkill(ctx, member.SkillID)
		if err != nil {
			return err
		}
		content, err := skillarchive.ExportStored(pkg.Content, pkg.Checksum)
		if err != nil {
			return err
		}
		skill, created, err := s.store.AddPromotedSkillRevision(ctx, store.PromoteSkillInput{
			DeviceID: store.RepositoryOrigin(repo.ID), Root: repo.Label, DirName: member.Dir, TargetSkillID: member.SkillID,
		}, member.Name, item.Description, content, pkg.FileCount)
		if err != nil {
			return err
		}
		if err := s.store.LinkSkillRepositorySkill(ctx, repo.ID, member.Dir, member.SkillID, target.Commit); err != nil {
			return err
		}
		if created {
			applied.Changed = append(applied.Changed, member.Name)
		}
		applied.Members = append(applied.Members, store.SkillBundleMember{Dir: member.Dir, SkillID: member.SkillID, Name: member.Name, Revision: skill.LatestRevision})
	}
	for _, skill := range repo.Skills {
		if repo.Mode != "bundle" || skill.Retired || keep[skill.SkillID] {
			continue
		}
		if err := s.store.RetireRepositorySkill(ctx, skill.SkillID); err != nil {
			return err
		}
		applied.Removed = append(applied.Removed, skill.Name)
	}
	applied.Tools = tools
	if _, err := s.store.RecordBundleVersion(ctx, repo.ID, applied, true); err != nil {
		return err
	}
	if err := s.store.SetBundleTools(ctx, repo.ID, tools); err != nil {
		return err
	}
	if toolsErr != nil {
		_ = s.store.RecordSkillRepositoryCheck(ctx, repo.ID, "", toolsErr.Error())
	}
	return nil
}

// handleResumeSkillBundle turns a paused repository's automatic updates back
// on and brings it to the version it follows.
func (s *Server) handleResumeSkillBundle(w http.ResponseWriter, r *http.Request) {
	repo, ok := s.loadSkillRepository(w, r)
	if !ok {
		return
	}
	if err := s.store.SetBundlePaused(r.Context(), repo.ID, false); err != nil {
		writeResult(w, nil, err)
		return
	}
	repo.Paused = false
	if err := s.checkSkillRepository(r.Context(), repo); err != nil {
		repositoryError(w, err)
		return
	}
	updated, err := s.store.GetSkillRepository(r.Context(), repo.ID)
	writeResult(w, s.withFetchState(updated)[0], err)
}

// handleSetWorkspaceSkillBundles sets the bundles a workspace uses. bundleIds
// is every bundle that should be on: its owner's defaults left out are
// turned off for this workspace, the others are its own selection.
func (s *Server) handleSetWorkspaceSkillBundles(w http.ResponseWriter, r *http.Request) {
	var input struct {
		BundleIDs []string `json:"bundleIds"`
	}
	if !decodeJSONRequest(w, r, &input) {
		return
	}
	workspaceID := strings.TrimSpace(r.PathValue("id"))
	defaults, err := ownerDefaultBundles(r.Context(), s.store, workspaceID)
	if err != nil {
		writeResult(w, nil, err)
		return
	}
	on := map[string]bool{}
	var selected, off []string
	for _, id := range input.BundleIDs {
		on[id] = true
		if !slices.Contains(defaults, id) {
			selected = append(selected, id)
		}
	}
	for _, id := range defaults {
		if !on[id] {
			off = append(off, id)
		}
	}
	if err := s.store.SetBundleSelection(r.Context(), bundleScopeWorkspace, workspaceID, selected); err != nil {
		writeResult(w, nil, err)
		return
	}
	if err := s.store.SetBundleSelection(r.Context(), bundleScopeWorkspaceOff, workspaceID, off); err != nil {
		writeResult(w, nil, err)
		return
	}
	s.projectionsChanged(workspaceID, append([]string{fieldWorkspaceBundleIDs}, workspaceSkillFields...)...)
	_, ids, _, err := s.bundleProjection(r.Context(), workspaceID)
	writeResult(w, map[string]any{"bundleIds": ids}, err)
}

// ownerDefaultBundles is the default bundles of the person who owns a
// workspace's device.
func ownerDefaultBundles(ctx context.Context, bundles bundleStore, workspaceID string) ([]string, error) {
	owner, err := bundles.WorkspaceOwner(ctx, workspaceID)
	if err != nil || owner == "" {
		return nil, err
	}
	return bundles.ListBundleSelection(ctx, bundleScopeUser, owner)
}

// workspaceBundleSelection is the bundles a workspace selected and the
// owner's default bundles it did not turn off.
func workspaceBundleSelection(ctx context.Context, bundles bundleStore, workspaceID string) (selected, defaults []string, err error) {
	if selected, err = bundles.ListBundleSelection(ctx, bundleScopeWorkspace, workspaceID); err != nil {
		return nil, nil, err
	}
	all, err := ownerDefaultBundles(ctx, bundles, workspaceID)
	if err != nil {
		return nil, nil, err
	}
	off, err := bundles.ListBundleSelection(ctx, bundleScopeWorkspaceOff, workspaceID)
	if err != nil {
		return nil, nil, err
	}
	for _, id := range all {
		if !slices.Contains(off, id) && !slices.Contains(selected, id) {
			defaults = append(defaults, id)
		}
	}
	return selected, defaults, nil
}

// workspaceBundleRefs are the skills of a workspace's bundles and of its
// owner's default bundles.
func workspaceBundleRefs(ctx context.Context, bundles bundleStore, workspaceID string) (selected, defaults []store.SessionSkillRef, err error) {
	ids, defaultIDs, err := workspaceBundleSelection(ctx, bundles, workspaceID)
	if err != nil {
		return nil, nil, err
	}
	if selected, err = bundles.ResolveBundleSkills(ctx, ids); err != nil {
		return nil, nil, err
	}
	defaults, err = bundles.ResolveBundleSkills(ctx, defaultIDs)
	return selected, defaults, err
}

// bundleProjection lists the library's bundles with their current skills,
// the ones a workspace uses (selected or from its owner's defaults), and its
// owner's default bundles.
func (s *Server) bundleProjection(ctx context.Context, workspaceID string) (summaries []store.SkillBundleSummary, on, defaults []string, err error) {
	items, err := s.store.ListSkillRepositories(ctx)
	if err != nil {
		return nil, nil, nil, err
	}
	for _, repo := range items {
		if repo.Mode != "bundle" {
			continue
		}
		summary := store.SkillBundleSummary{ID: repo.ID, Name: repo.Name, Label: repo.Label, Version: repo.Version, SkillIDs: []string{}}
		for _, skill := range repo.Skills {
			if !skill.Retired {
				summary.SkillIDs = append(summary.SkillIDs, skill.SkillID)
			}
		}
		summaries = append(summaries, summary)
	}
	selected, inherited, err := workspaceBundleSelection(ctx, s.store, workspaceID)
	if err != nil {
		return nil, nil, nil, err
	}
	if defaults, err = ownerDefaultBundles(ctx, s.store, workspaceID); err != nil {
		return nil, nil, nil, err
	}
	return summaries, append(selected, inherited...), defaults, nil
}
