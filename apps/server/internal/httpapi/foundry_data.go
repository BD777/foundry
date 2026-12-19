package httpapi

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"slices"
	"sort"
	"strings"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/connectors"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// Top-level fields of GET /api/foundry-data besides `workspace`, which every
// answer carries. A read may select some with ?fields=a,b; a change
// announcement (foundry_data_changed) names the fields it touched, so a
// client reads only those.
const (
	fieldWorkspaces             = "workspaces"
	fieldDevices                = "devices"
	fieldProviderHealth         = "providerHealth"
	fieldAgentProfiles          = "agentProfiles"
	fieldProfiles               = "profiles"
	fieldDeviceProfiles         = "deviceProfiles"
	fieldDeviceSkillRoots       = "deviceSkillRoots"
	fieldPromotedSkills         = "promotedSkills"
	fieldWorkspaceSkills        = "workspaceSkills"
	fieldConnectorSkills        = "connectorSkills"
	fieldBuiltinSkills          = "builtinSkills"
	fieldWorkspaceSkillBindings = "workspaceSkillBindings"
	fieldDefaultSkillIDs        = "defaultSkillIds"
	fieldInheritedSkillIDs      = "inheritedSkillIds"
	fieldOffSkillIDs            = "offSkillIds"
	fieldSkillBundles           = "skillBundles"
	fieldWorkspaceBundleIDs     = "workspaceBundleIds"
	fieldDefaultBundleIDs       = "defaultBundleIds"
	fieldDeviceTools            = "deviceTools"
	fieldConnectorPackages      = "connectorPackages"
	fieldAgents                 = "agents"
	fieldWorkspaceFiles         = "workspaceFiles"
	fieldAgentSessions          = "agentSessions"
	fieldIssues                 = "issues"
	fieldChats                  = "chats"
	fieldAssets                 = "assets"
)

const fieldWorkspace = "workspace"

// foundryDataFields lists every selectable field.
var foundryDataFields = []string{
	fieldWorkspaces, fieldDevices, fieldProviderHealth, fieldAgentProfiles,
	fieldProfiles, fieldDeviceProfiles, fieldDeviceSkillRoots, fieldPromotedSkills,
	fieldWorkspaceSkills, fieldConnectorSkills, fieldBuiltinSkills, fieldWorkspaceSkillBindings,
	fieldDefaultSkillIDs, fieldInheritedSkillIDs, fieldOffSkillIDs, fieldSkillBundles,
	fieldWorkspaceBundleIDs, fieldDefaultBundleIDs, fieldDeviceTools, fieldConnectorPackages, fieldAgents,
	fieldWorkspaceFiles, fieldAgentSessions, fieldIssues, fieldChats, fieldAssets,
}

// Fields a read without ?fields= leaves out: the library's whole catalog,
// which only the Skills and Skill library pages show (they select it; the
// composer's menu has workspaceSkills).
var foundryDataPageFields = map[string]bool{fieldPromotedSkills: true}

// Field groups changes announce together.
var (
	// What a workspace's skill choices derive: its bindings, the skills it
	// gets by default or through bundles, and the composer's menu.
	workspaceSkillFields = []string{fieldWorkspaceSkillBindings, fieldDefaultSkillIDs,
		fieldInheritedSkillIDs, fieldOffSkillIDs, fieldWorkspaceSkills, fieldConnectorSkills}
	// What the library's catalog and bundles derive.
	skillLibraryFields = append([]string{fieldPromotedSkills, fieldSkillBundles,
		fieldWorkspaceBundleIDs, fieldDefaultBundleIDs, fieldDevices}, workspaceSkillFields...)
	// Agents and agent profiles derive from devices, connections and their
	// bindings.
	connectionFields = []string{fieldProfiles, fieldDeviceProfiles, fieldAgentProfiles, fieldAgents}
	// What a device's skill scan changes: its skills version and tools, and
	// the dependencies the catalog finds among the skills it reports.
	deviceScanFields = []string{fieldDevices, fieldDeviceTools, fieldPromotedSkills}
	// What removing a workspace changes beyond its own data, which goes with
	// it: the workspace list, the catalog's list of the workspaces using each
	// skill and, for whoever reached a device only through the workspace,
	// the devices shown and what derives from them.
	workspaceRemovalFields = append([]string{fieldWorkspaces, fieldPromotedSkills, fieldDevices,
		fieldDeviceTools, fieldDeviceSkillRoots, fieldProviderHealth}, connectionFields...)
)

// foundryDataAnswer is what GET /api/foundry-data answers: the projection,
// and the composer's skills, which only this answer carries.
type foundryDataAnswer struct {
	store.FoundryDataProjection
	// WorkspaceSkills: the library skills the workspace's sessions get
	// (selected, from its bundles or its owner's defaults), as the
	// composer's "/" menu lists them.
	WorkspaceSkills []workspaceSkillSummary `json:"workspaceSkills,omitempty"`
	// ConnectorSkills: the Skills the workspace's sessions get from the
	// connectors granted there, by connector. They are among
	// inheritedSkillIds, and among offSkillIds when the workspace turned
	// them off.
	ConnectorSkills []connectorSkillGroup `json:"connectorSkills,omitempty"`
}

// connectorSkillGroup is one connector's Skills in a workspace.
type connectorSkillGroup struct {
	Kind     string   `json:"kind"`
	Label    string   `json:"label"`
	SkillIDs []string `json:"skillIds"`
	// BundleIDs are the library bundles these Skills come from.
	BundleIDs []string `json:"bundleIds"`
}

type workspaceSkillSummary = store.WorkspaceComposerSkill

// fieldSet is a selection of foundry-data fields.
type fieldSet map[string]bool

func (f fieldSet) has(names ...string) bool {
	for _, name := range names {
		if f[name] {
			return true
		}
	}
	return false
}

// requestedFoundryDataFields reads ?fields=. Without it (or empty) a read
// gets every field but the page fields. key names the selection for the
// snapshot cache.
func requestedFoundryDataFields(raw string) (want fieldSet, key string, err error) {
	want = fieldSet{}
	raw = strings.TrimSpace(raw)
	if raw == "" {
		for _, name := range foundryDataFields {
			if !foundryDataPageFields[name] {
				want[name] = true
			}
		}
		return want, "default", nil
	}
	for _, name := range strings.Split(raw, ",") {
		name = strings.TrimSpace(name)
		if name == "" || name == fieldWorkspace {
			continue
		}
		if !slices.Contains(foundryDataFields, name) {
			return nil, "", fmt.Errorf("unknown field %q", name)
		}
		want[name] = true
	}
	names := make([]string, 0, len(want))
	for name := range want {
		names = append(names, name)
	}
	sort.Strings(names)
	return want, strings.Join(names, ","), nil
}

func (s *Server) handleFoundryData(w http.ResponseWriter, r *http.Request) {
	actor := actorFromContext(r.Context())
	workspaceID := requestedWorkspace(actor, r.URL.Query().Get("workspaceId"))
	want, selection, err := requestedFoundryDataFields(r.URL.Query().Get("fields"))
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	sessionView, err := requestedSessionView(r)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	view, err := s.visibilityFor(r.Context(), actor)
	if err != nil {
		writeResult(w, nil, err)
		return
	}
	started := time.Now()
	// The projection is per caller: the key carries the caller's reach, so a
	// membership change never serves a stale view.
	// It keeps the signed-in person's own private chats (hidePrivateSessions).
	viewer := privateViewer(actor)
	cacheKey := workspaceID + "|" + view.scope.fingerprint() + "|" + selection + "|" + sessionView + "|" + viewer
	// A snapshot is served until an event bumps the revision or its short
	// TTL passes, also while sessions run: every session status change
	// publishes an event (or invalidates), and what a running session
	// changes without one (its activity time, which agent_session_event
	// carries live) is bounded by the TTL.
	payload, err := s.projections.load(r.Context(), cacheKey, s.stream.Revision, func() ([]byte, bool, error) {
		data, err := s.foundryData(r.Context(), workspaceID, view, want)
		if err != nil {
			return nil, false, err
		}
		data.AgentSessions = sessionListView(hidePrivateSessions(viewer, data.AgentSessions), sessionView, false)
		encoded, err := encodeFoundryData(data, want)
		if err == nil && len(encoded) > largeProjectionBytes {
			logProjectionSize(workspaceID, encoded)
		}
		return encoded, true, err
	})
	w.Header().Set("Server-Timing", fmt.Sprintf("projection;dur=%.3f", float64(time.Since(started).Microseconds())/1000))
	if err != nil {
		writeResult(w, payload, err)
		return
	}
	writeCacheableJSON(w, r, payload)
}

// encodeFoundryData encodes the selected fields and the workspace, each as
// a whole projection encodes it (an omitted empty field stays omitted).
func encodeFoundryData(data foundryDataAnswer, want fieldSet) ([]byte, error) {
	full, err := json.Marshal(data)
	if err != nil {
		return nil, err
	}
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(full, &fields); err != nil {
		return nil, err
	}
	for name := range fields {
		if name != fieldWorkspace && !want[name] {
			delete(fields, name)
		}
	}
	return json.Marshal(fields)
}

// foundryData projects what one caller may see of the selected fields:
// visible workspaces, the devices it owns or reaches through them, and its
// own connections. Only what the selection needs is read.
func (s *Server) foundryData(ctx context.Context, workspaceID string, view visibility, want fieldSet) (foundryDataAnswer, error) {
	timer := newPhaseTimer("foundry-data")
	defer timer.logIfSlow(time.Second)
	workspaces := view.workspaces
	if view.scope.all {
		timer.mark("ListWorkspaces")
		all, err := s.store.ListWorkspaces(ctx)
		if err != nil {
			return foundryDataAnswer{}, err
		}
		workspaces = view.scope.filterWorkspaces(all)
	}
	if workspaceID != "" && workspaceID != noWorkspaceSelected && !view.scope.can(workspaceID, store.WorkspaceRoleViewer) {
		return foundryDataAnswer{}, store.ErrNotFound
	}
	workspace, err := selectWorkspace(ctx, s.store, s.defaultWorkspacesFirst(ctx, view.scope.userID, workspaces), workspaceID)
	if err != nil {
		return foundryDataAnswer{}, err
	}
	if workspace.ID != "" {
		workspace.AccessRole = view.scope.role(workspace.ID)
	}
	// Message channel workspaces carry their channel id (DEV-234): the chat
	// list groups by source conversation and offers no new chat there.
	if channels, ok := s.store.(store.MessageChannelStore); ok && view.scope.userID != "" {
		records, err := channels.ListMessageChannels(ctx, view.scope.userID, "")
		if err != nil {
			return foundryDataAnswer{}, err
		}
		byWorkspace := map[string]string{}
		for _, record := range records {
			if record.WorkspaceID != "" {
				byWorkspace[record.WorkspaceID] = record.ID
			}
		}
		projected := make([]store.WorkspaceProjection, len(workspaces))
		copy(projected, workspaces)
		for index := range projected {
			projected[index].ChannelID = byWorkspace[projected[index].ID]
		}
		workspaces = projected
		workspace.ChannelID = byWorkspace[workspace.ID]
	}
	data := foundryDataAnswer{FoundryDataProjection: store.FoundryDataProjection{Workspace: workspace, Workspaces: workspaces}}
	if err := loadFoundryDataSections(want, timer, s.deviceSections(ctx, view, workspace, &data)); err != nil {
		return foundryDataAnswer{}, err
	}
	// The library's catalog belongs to no workspace: the Skills pages read
	// it also before there is one.
	var catalog []store.PromotedSkill
	if want.has(fieldPromotedSkills, fieldWorkspaceSkills) {
		timer.mark("ListPromotedSkills")
		if catalog, err = s.store.ListPromotedSkills(ctx); err != nil {
			return foundryDataAnswer{}, err
		}
		if want.has(fieldPromotedSkills) {
			data.PromotedSkills = view.skillUsage(slices.Clone(catalog))
		}
	}
	// Server profiles exist before any workspace does, so the settings and
	// devices views stay accurate on a fresh install.
	if want.has(agentFields...) {
		if err := s.agentProjections(ctx, view, workspace, &data, timer); err != nil {
			return foundryDataAnswer{}, err
		}
	}
	if workspace.ID == "" {
		data.Agents = []store.AgentProjection{}
		data.WorkspaceSkillBindings = []store.WorkspaceSkillBinding{}
		data.WorkspaceFiles = []store.WorkspaceFileEntry{}
		data.AgentSessions = []store.AgentSession{}
		data.Issues = []store.Issue{}
		data.Chats = []store.ChatThread{}
		data.Assets = []store.AssetProjection{}
		return data, nil
	}
	if err := loadFoundryDataSections(want, timer, s.workspaceSections(ctx, workspace, view.scope.userID, catalog, &data)); err != nil {
		return foundryDataAnswer{}, err
	}
	return data, nil
}

// agentFields derive from devices, connections and their bindings.
var agentFields = []string{fieldAgentProfiles, fieldAgents}

// foundryDataSection is one part of an answer, loaded when the selection
// wants any of its fields; phase names it in the slow-read log.
type foundryDataSection struct {
	fields []string
	phase  string
	load   func() error
}

func loadFoundryDataSections(want fieldSet, timer *phaseTimer, sections []foundryDataSection) error {
	for _, section := range sections {
		if !want.has(section.fields...) {
			continue
		}
		if section.phase != "" {
			timer.mark(section.phase)
		}
		if err := section.load(); err != nil {
			return err
		}
	}
	return nil
}

// deviceSections are the devices the caller sees and what they report:
// connections, health, skill roots and tools.
func (s *Server) deviceSections(ctx context.Context, view visibility, workspace store.WorkspaceProjection, data *foundryDataAnswer) []foundryDataSection {
	return []foundryDataSection{
		{append([]string{fieldDevices, fieldDeviceSkillRoots}, agentFields...), "ListDevices", func() error {
			all, err := s.store.ListDevices(ctx)
			if err != nil {
				return err
			}
			data.Devices = s.withAccountShares(ctx, s.liveDevices(view.filterDevices(all)))
			return nil
		}},
		{append([]string{fieldProfiles}, agentFields...), "ListProfiles", func() error {
			all, err := s.store.ListProfiles(ctx)
			if err != nil {
				return err
			}
			data.Profiles = s.overlayProfileCredentials(ctx, view.filterConnections(all))
			return nil
		}},
		{append([]string{fieldDeviceProfiles}, agentFields...), "ListDeviceProfiles", func() error {
			all, err := s.store.ListDeviceProfiles(ctx, "")
			if err != nil {
				return err
			}
			data.DeviceProfiles = filterOwnedDevice(view, all, func(item store.DeviceProfileBinding) string { return item.DeviceID })
			return nil
		}},
		{[]string{fieldProviderHealth}, "ListProviderHealth", func() error {
			all, err := s.store.ListProviderHealth(ctx, "")
			if err != nil {
				return err
			}
			data.ProviderHealth = workspaceOfficialSkills(filterByDevice(view, all, func(item store.ProviderHealth) string { return item.DeviceID }), workspace.DeviceID)
			return nil
		}},
		{[]string{fieldDeviceSkillRoots}, "allEffectiveSkillRoots", func() error {
			all, err := s.allEffectiveSkillRoots(ctx, data.Devices)
			if err != nil {
				return err
			}
			data.DeviceSkillRoots = filterOwnedDevice(view, all, func(item store.DeviceSkillRoot) string { return item.DeviceID })
			return nil
		}},
		{[]string{fieldDeviceTools}, "", func() error {
			all, err := s.store.ListDeviceTools(ctx, "")
			if err != nil {
				return err
			}
			data.DeviceTools = filterByDevice(view, all, func(item store.DeviceTool) string { return item.DeviceID })
			return nil
		}},
	}
}

// agentProjections are the agent profiles the caller's devices run and,
// in a workspace, its agents, server profiles among them.
func (s *Server) agentProjections(ctx context.Context, view visibility, workspace store.WorkspaceProjection, data *foundryDataAnswer, timer *phaseTimer) error {
	timer.mark("ListAgentProfiles")
	listed, err := s.store.ListAgentProfiles(ctx, "")
	if err != nil {
		return err
	}
	agentProfiles := filterByDevice(view, s.overlayServerCredential(ctx, listed),
		func(item store.AgentProfileProjection) string { return item.DeviceID })
	agents := []store.AgentProjection{}
	if workspace.ID != "" {
		timer.mark("ListAgents")
		if agents, err = s.store.ListAgents(ctx, workspace.ID, strings.TrimSpace(workspace.DeviceID)); err != nil {
			return err
		}
	}
	timer.mark("serverProfileProjections")
	data.AgentProfiles, data.Agents, err = s.serverProfileProjections(ctx, workspace, data.Devices, data.Profiles, data.DeviceProfiles, agentProfiles, agents)
	return err
}

// workspaceSections are the workspace's own records and skill choices, in
// order: its skill menu derives from the resolved skills before it.
func (s *Server) workspaceSections(ctx context.Context, workspace store.WorkspaceProjection, userID string, catalog []store.PromotedSkill, data *foundryDataAnswer) []foundryDataSection {
	workspaceID := workspace.ID
	var resolved []store.SessionSkillRef
	return []foundryDataSection{
		{[]string{fieldWorkspaceFiles}, "ListWorkspaceFiles", func() (err error) {
			data.WorkspaceFiles, err = s.store.ListWorkspaceFiles(ctx, workspaceID)
			return err
		}},
		{[]string{fieldAgentSessions}, "ListAgentSessionSummaries", func() error {
			sessions, err := s.store.ListAgentSessionSummaries(ctx, workspaceID)
			if err != nil {
				return err
			}
			sessions = withoutRepeatedPrompts(summarizeAgentSessionsForList(s.sessionService.ReconcileAll(ctx, sessions)))
			sessions, err = s.withWaitingChildCounts(ctx, sessions)
			if err != nil {
				return err
			}
			data.AgentSessions = s.presentSessions(ctx, sessions)
			return nil
		}},
		{[]string{fieldAssets}, "ListAssets", func() (err error) {
			data.Assets, err = s.store.ListAssets(ctx, workspaceID)
			return err
		}},
		{[]string{fieldIssues}, "ListIssues", func() (err error) {
			data.Issues, err = s.store.ListIssues(ctx, workspaceID)
			return err
		}},
		{[]string{fieldChats}, "ListChats", func() (err error) {
			data.Chats, err = s.store.ListChats(ctx, workspaceID)
			return err
		}},
		{[]string{fieldWorkspaceSkillBindings}, "ListWorkspaceSkillBindings", func() (err error) {
			data.WorkspaceSkillBindings, err = s.store.ListWorkspaceSkillBindings(ctx, workspaceID)
			return err
		}},
		{[]string{fieldDefaultSkillIDs, fieldInheritedSkillIDs, fieldOffSkillIDs, fieldWorkspaceSkills, fieldConnectorSkills}, "", func() error {
			sources, err := resolveWorkspaceSkills(ctx, s.store, workspaceID)
			if err != nil {
				return err
			}
			connector, err := s.workspaceConnectorSkillView(ctx, workspace, userID, sources.Refs)
			if err != nil {
				return err
			}
			data.DefaultSkillIDs = sources.DefaultIDs
			data.InheritedSkillIDs = appendNew(sources.InheritedIDs, connector.Inherited)
			data.OffSkillIDs = appendNew(sources.OffIDs, connector.Off)
			data.ConnectorSkills = connector.Connectors
			resolved = connector.Refs
			return nil
		}},
		{[]string{fieldWorkspaceSkills}, "", func() error {
			data.WorkspaceSkills = s.composerWorkspaceSkills(ctx, workspaceID, catalog, resolved)
			return nil
		}},
		{[]string{fieldBuiltinSkills}, "", func() error {
			data.BuiltinSkills = builtinSkillProjections()
			return nil
		}},
		{[]string{fieldSkillBundles, fieldWorkspaceBundleIDs, fieldDefaultBundleIDs}, "bundleProjection", func() (err error) {
			data.SkillBundles, data.WorkspaceBundleIDs, data.DefaultBundleIDs, err = s.bundleProjection(ctx, workspaceID)
			return err
		}},
	}
}

// workspaceOfficialSkills keeps the skills agents ship only on the workspace
// device's rows: the composer and the Skills page show that device's alone,
// and every device's list runs to tens of kilobytes.
func workspaceOfficialSkills(rows []store.ProviderHealth, deviceID string) []store.ProviderHealth {
	for index := range rows {
		if deviceID == "" || rows[index].DeviceID != deviceID {
			rows[index].OfficialSkills = nil
		}
	}
	return rows
}

// workspaceSkillSummaries lists, in catalog order, the library skills a
// workspace's sessions get: resolveWorkspaceSkills' refs.
func (s *Server) composerWorkspaceSkills(ctx context.Context, workspaceID string, catalog []store.PromotedSkill, refs []store.SessionSkillRef) []workspaceSkillSummary {
	library := workspaceSkillSummaries(catalog, refs)
	drafts, err := s.store.WorkspaceDrafts(ctx, workspaceID, workspaceID)
	if err != nil || !drafts.Enabled {
		return library
	}
	return mergeComposerDrafts(library, drafts)
}

func mergeComposerDrafts(library []workspaceSkillSummary, drafts store.WorkspaceDraftSkills) []workspaceSkillSummary {
	result := make([]workspaceSkillSummary, 0, len(library)+len(drafts.Skills))
	taken := make(map[string]bool)
	for _, draft := range drafts.Skills {
		key := strings.ToLower(draft.Name)
		if draft.Status == "ready" && !taken[key] {
			taken[key] = true
			result = append(result, workspaceSkillSummary{ID: draft.ID, Name: draft.Name, Description: draft.Description, Draft: true})
		}
	}
	for _, skill := range library {
		if !taken[strings.ToLower(skill.Name)] {
			result = append(result, skill)
		}
	}
	return result
}

func workspaceSkillSummaries(catalog []store.PromotedSkill, refs []store.SessionSkillRef) []workspaceSkillSummary {
	byID := make(map[string]store.SessionSkillRef, len(refs))
	for _, ref := range refs {
		byID[ref.SkillID] = ref
	}
	summaries := []workspaceSkillSummary{}
	for _, skill := range catalog {
		if ref, ok := byID[skill.ID]; ok {
			summary := workspaceSkillSummary{ID: skill.ID, Name: skill.Name, Description: skill.Description}
			if ref.Bundle != nil {
				summary.Package = ref.Bundle.Name
			}
			summaries = append(summaries, summary)
		}
	}
	return summaries
}

// workspaceConnectorView is what the Skills page and the composer read of
// the connector Skills a new session in the workspace would get.
type workspaceConnectorView struct {
	// Refs is the workspace's refs with the connector Skills added; only
	// those carry a Bundle: a Workspace's own choices stay as selected, even
	// from a bundle.
	Refs       []store.SessionSkillRef
	Inherited  []string
	Off        []string
	Connectors []connectorSkillGroup
}

// workspaceConnectorSkillView resolves the connector Skills of a new session
// in the workspace as session dispatch does (workspaceConnectorSkills), with
// the connectors granted to the workspace for userID.
func (s *Server) workspaceConnectorSkillView(ctx context.Context, workspace store.WorkspaceProjection, userID string, refs []store.SessionSkillRef) (workspaceConnectorView, error) {
	return s.workspaceConnectorSkillViewForAccess(ctx, workspace, userID, refs, "")
}

func (s *Server) workspaceConnectorSkillViewForAccess(ctx context.Context, workspace store.WorkspaceProjection, userID string, refs []store.SessionSkillRef, workspaceAccess string) (workspaceConnectorView, error) {
	view := workspaceConnectorView{Refs: refs}
	deviceID := strings.TrimSpace(workspace.DeviceID)
	if deviceID == "" || userID == "" || s.connectors == nil {
		return view, nil
	}
	deviceOwner, err := s.store.DeviceOwner(ctx, deviceID)
	if err != nil {
		return view, nil
	}
	request := connectors.SessionRequest{
		Session:     store.AgentSession{WorkspaceID: workspace.ID, DeviceID: deviceID, CreatedByUserID: userID, WorkspaceAccess: workspaceAccess},
		DeviceOwner: deviceOwner,
	}
	kinds, err := s.connectors.BoundKinds(ctx, request)
	if err != nil {
		return view, nil
	}
	plain := make([]store.SessionSkillRef, len(refs))
	for i, ref := range refs {
		ref.Bundle = nil
		plain[i] = ref
	}
	if len(kinds) == 0 {
		view.Refs = plain
		return view, nil
	}
	toolBundles, err := connectorToolBundles(ctx, s.store, s.connectors.Devices, deviceID, kinds)
	if err != nil {
		return view, err
	}
	deviceOwn, err := deviceOwnSkillNames(ctx, s.store, deviceID, workspace.LocalPath, "")
	if err != nil {
		return view, err
	}
	resolved, err := workspaceConnectorSkills(ctx, s.store, deviceOwner, workspace.ID, deviceID, kinds, toolBundles, deviceOwn, plain)
	if err != nil {
		return view, err
	}
	view.Refs, view.Off = resolved.Refs, resolved.Off
	byKind := map[string]*connectorSkillGroup{}
	var order []string
	for skillID, origin := range resolved.Contributed {
		view.Inherited = append(view.Inherited, skillID)
		entry := byKind[origin.Kind]
		if entry == nil {
			entry = &connectorSkillGroup{Kind: origin.Kind, Label: s.connectorKindLabel(ctx, deviceOwner, deviceID, origin.Kind)}
			byKind[origin.Kind] = entry
			order = append(order, origin.Kind)
		}
		entry.SkillIDs = append(entry.SkillIDs, skillID)
		if !slices.Contains(entry.BundleIDs, origin.BundleID) {
			entry.BundleIDs = append(entry.BundleIDs, origin.BundleID)
		}
	}
	sort.Strings(view.Inherited)
	sort.Strings(view.Off)
	sort.Strings(order)
	for _, kind := range order {
		entry := byKind[kind]
		sort.Strings(entry.SkillIDs)
		view.Connectors = append(view.Connectors, *entry)
	}
	return view, nil
}

// connectorKindLabel is the name the person knows a connector by.
func (s *Server) connectorKindLabel(ctx context.Context, ownerUserID, deviceID, kind string) string {
	if descriptor, ok := s.connectors.Lookup(kind); ok && descriptor.Label != "" {
		return descriptor.Label
	}
	if descriptor, err := s.connectors.Devices.ServerHeldDescriptorForOwner(ctx, ownerUserID, kind); err == nil && descriptor.Label != "" {
		return descriptor.Label
	}
	if descriptor, err := s.connectors.Devices.ConnectorOn(ctx, deviceID, kind); err == nil && descriptor.Label != "" {
		return descriptor.Label
	}
	return kind
}

// appendNew appends the ids not yet in ids.
func appendNew(ids, more []string) []string {
	seen := make(map[string]bool, len(ids))
	for _, id := range ids {
		seen[id] = true
	}
	for _, id := range more {
		if !seen[id] {
			seen[id] = true
			ids = append(ids, id)
		}
	}
	return ids
}
