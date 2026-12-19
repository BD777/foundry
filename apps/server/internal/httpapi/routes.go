package httpapi

import (
	"context"
	"errors"
	"net/http"
	"strings"

	"github.com/foundry-dev/foundry/apps/server/internal/feishugateway"
	"github.com/foundry-dev/foundry/apps/server/internal/issues"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// accessRule decides whether an authenticated request may reach a handler.
// Every API route declares exactly one; the coverage test fails on a route
// without one. check writes the refusal itself and returns false.
type accessRule struct {
	kind  string
	check func(s *Server, w http.ResponseWriter, r *http.Request) bool
}

// Rule kinds that delegate the decision to the handler, because the target
// is only known from the body, the result is filtered per caller, or the
// route is the daemon protocol. Tests assert each one individually.
const (
	ruleInHandler = "in-handler"
	ruleFiltered  = "filtered"
	ruleDaemon    = "daemon"
)

var allow = func(*Server, http.ResponseWriter, *http.Request) bool { return true }

func publicRoute() accessRule { return accessRule{kind: "public", check: allow} }

// signedIn routes serve the caller's own account (profile, pairing tokens).
func signedIn() accessRule { return accessRule{kind: "signed-in", check: allow} }

// accountOnly routes report person-level data and never accept a device or
// session credential.
func accountOnly() accessRule {
	return accessRule{kind: "account", check: func(_ *Server, w http.ResponseWriter, r *http.Request) bool {
		if actor := actorFromContext(r.Context()); actor.Kind != ActorAccount || actor.AccountID() == "" {
			writeForbidden(w, "A signed-in account is required.")
			return false
		}
		return true
	}}
}

// personOnly routes act for the signed-in person on their own assistant: a
// device credential or a session token never reaches them, so neither can
// accept a proposal or change a setting (docs/personal-agent.md §4).
func personOnly() accessRule {
	return accessRule{kind: "person", check: func(_ *Server, w http.ResponseWriter, r *http.Request) bool {
		if actor := actorFromContext(r.Context()); actor.Kind != ActorAccount || actor.AccountID() == "" {
			writeForbidden(w, "Only the signed-in person manages their assistant.")
			return false
		}
		return true
	}}
}

// assistantOwner is a person's route to one of their assistants
// (/api/assistants/{assistant}/…, DEV-191): personOnly, and the path's
// assistant must be the signed-in person's; another person's is not found.
// Session tokens never reach these routes: an assistant's own session
// reaches its records through its MCP tools, scoped to the assistant
// whose home workspace the session is in (paScope).
func assistantOwner() accessRule {
	person := personOnly()
	return accessRule{kind: "assistant-owner", check: func(s *Server, w http.ResponseWriter, r *http.Request) bool {
		if !person.check(s, w, r) {
			return false
		}
		agent, err := s.store.GetAssistant(r.Context(), r.PathValue("assistant"))
		if err != nil || agent.UserID != actorFromContext(r.Context()).AccountID() {
			writeError(w, http.StatusNotFound, "assistant not found")
			return false
		}
		return true
	}}
}

func inHandler() accessRule { return accessRule{kind: ruleInHandler, check: allow} }
func filtered() accessRule  { return accessRule{kind: ruleFiltered, check: allow} }
func daemonProtocol() accessRule {
	return accessRule{kind: ruleDaemon, check: func(_ *Server, w http.ResponseWriter, r *http.Request) bool {
		if actorFromContext(r.Context()).Kind != ActorDaemon {
			writeError(w, http.StatusUnauthorized, "device credential required")
			return false
		}
		return true
	}}
}

// adminOnly manages the instance: accounts, invites, the global skill
// catalog and dev reset.
func adminOnly() accessRule {
	return accessRule{kind: "admin", check: func(s *Server, w http.ResponseWriter, r *http.Request) bool {
		scope, err := s.requestScope(r)
		if err != nil {
			writeError(w, http.StatusInternalServerError, "resolve access")
			return false
		}
		if !scope.admin {
			writeForbidden(w, "This action needs the instance Admin role.")
			return false
		}
		return true
	}}
}

// workspaceResolver finds the workspace a request targets; store.ErrNotFound
// means the referenced record does not exist.
type workspaceResolver func(s *Server, r *http.Request) (string, error)

func workspaceRole(need string, resolve workspaceResolver) accessRule {
	return accessRule{kind: "workspace:" + need, check: func(s *Server, w http.ResponseWriter, r *http.Request) bool {
		workspaceID, err := resolve(s, r)
		if errors.Is(err, errWorkspaceRequired) {
			// Package-test servers list across workspaces.
			if scope, scopeErr := s.requestScope(r); scopeErr == nil && scope.all {
				return true
			}
			writeError(w, http.StatusBadRequest, "workspaceId is required")
			return false
		}
		if err != nil || workspaceID == "" {
			writeError(w, http.StatusNotFound, "not found")
			return false
		}
		return s.requireWorkspace(w, r, workspaceID, need)
	}}
}

var errWorkspaceRequired = errors.New("workspaceId is required")

// issueDecision lets whoever may decide for the Issue (issues.DecisionRole)
// act: its creator as a member, anyone else as a maintainer (confirming the
// contract and verifying one's own Issue, §2.1).
func issueDecision() accessRule {
	return accessRule{kind: "workspace:maintainer|creator:member", check: func(s *Server, w http.ResponseWriter, r *http.Request) bool {
		issue, err := s.store.GetIssue(r.Context(), r.PathValue("id"))
		if err != nil || issue.WorkspaceID == "" {
			writeError(w, http.StatusNotFound, "not found")
			return false
		}
		scope, err := s.requestScope(r)
		if err != nil {
			writeError(w, http.StatusInternalServerError, "resolve access")
			return false
		}
		return s.requireWorkspace(w, r, issue.WorkspaceID, issues.DecisionRole(issue, scope.userID))
	}}
}

func pathWorkspace(name string) workspaceResolver {
	return func(_ *Server, r *http.Request) (string, error) {
		return strings.TrimSpace(r.PathValue(name)), nil
	}
}

// queryWorkspace reads ?workspaceId=; an agent defaults to its own workspace.
func queryWorkspace() workspaceResolver {
	return func(_ *Server, r *http.Request) (string, error) {
		if workspaceID := strings.TrimSpace(r.URL.Query().Get("workspaceId")); workspaceID != "" {
			return workspaceID, nil
		}
		if actor := actorFromContext(r.Context()); actor.Agent() {
			return actor.Identity.WorkspaceID, nil
		}
		return "", errWorkspaceRequired
	}
}

func issueWorkspace(name string) workspaceResolver {
	return func(s *Server, r *http.Request) (string, error) {
		issue, err := s.store.GetIssue(r.Context(), r.PathValue(name))
		return issue.WorkspaceID, err
	}
}

func sessionWorkspace(name string) workspaceResolver {
	return func(s *Server, r *http.Request) (string, error) {
		session, err := s.store.GetAgentSessionSummary(r.Context(), r.PathValue(name))
		if err == nil && privateHiddenFrom(actorFromContext(r.Context()), session) {
			return "", store.ErrNotFound
		}
		if err == nil {
			guardedRecordsFrom(r).session = session
		}
		return session.WorkspaceID, err
	}
}

// guardedRecords carries a record a route's access check read to the
// route's handler, so the handler does not read it again.
type guardedRecords struct {
	session store.AgentSession
}

type guardedRecordsKey struct{}

// guardedRecordsFrom is the holder guard puts in every request it checks.
func guardedRecordsFrom(r *http.Request) *guardedRecords {
	return r.Context().Value(guardedRecordsKey{}).(*guardedRecords)
}

// guardedSession is the session (its summary) the route's access check read
// and allowed: routes guarded by sessionWorkspace hand it to their handlers,
// which neither read it again nor check that the caller may read it.
// chatOrSessionWorkspace hands it over when the id is a session's; for a
// native chat it is the zero session.
func guardedSession(r *http.Request) store.AgentSession {
	return guardedRecordsFrom(r).session
}

// chatOrSessionWorkspace resolves a chat-list id: a native chat, or a
// Foundry session (sess_…), whose title the chat list also renames.
func chatOrSessionWorkspace(name string) workspaceResolver {
	return func(s *Server, r *http.Request) (string, error) {
		chat, err := s.store.GetChat(r.Context(), r.PathValue(name))
		if !errors.Is(err, store.ErrNotFound) {
			return chat.WorkspaceID, err
		}
		return sessionWorkspace(name)(s, r)
	}
}

func chatWorkspace(name string) workspaceResolver {
	return func(s *Server, r *http.Request) (string, error) {
		chat, err := s.store.GetChat(r.Context(), r.PathValue(name))
		return chat.WorkspaceID, err
	}
}

// deviceOwner guards device management. Devices paired before device
// credentials have no owner; an admin may still remove those.
func deviceOwner(name string) accessRule {
	return accessRule{kind: "device-owner", check: func(s *Server, w http.ResponseWriter, r *http.Request) bool {
		return s.requireDeviceOwner(w, r, strings.TrimSpace(r.PathValue(name)))
	}}
}

func deviceRemovalOwner(name string) accessRule {
	return accessRule{kind: "device-owner", check: func(s *Server, w http.ResponseWriter, r *http.Request) bool {
		return s.requireDeviceHistoricalOwner(w, r, strings.TrimSpace(r.PathValue(name)))
	}}
}

func (s *Server) requireDeviceOwner(w http.ResponseWriter, r *http.Request, deviceID string) bool {
	if !s.requireDeviceHistoricalOwner(w, r, deviceID) {
		return false
	}
	if err := store.RequireDeviceAvailable(r.Context(), s.store, deviceID); err != nil {
		writeResult(w, nil, err)
		return false
	}
	return true
}

func (s *Server) requireDeviceHistoricalOwner(w http.ResponseWriter, r *http.Request, deviceID string) bool {
	scope, err := s.requestScope(r)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "resolve access")
		return false
	}
	if scope.ownsDevice(deviceID) {
		return true
	}
	if scope.admin && deviceID != "" {
		if owner, err := s.deviceOwnerOf(r, deviceID); err == nil && owner == "" {
			return true
		}
	}
	writeError(w, http.StatusNotFound, "device not found")
	return false
}

func (s *Server) deviceOwnerOf(r *http.Request, deviceID string) (string, error) {
	return s.store.DeviceOwner(r.Context(), deviceID)
}

// connectionOwner guards a server connection (profile) by its owner.
func connectionOwner(name string) accessRule {
	return accessRule{kind: "connection-owner", check: func(s *Server, w http.ResponseWriter, r *http.Request) bool {
		return s.requireConnectionOwner(w, r, strings.TrimSpace(r.PathValue(name)))
	}}
}

func (s *Server) requireConnectionOwner(w http.ResponseWriter, r *http.Request, profileID string) bool {
	scope, err := s.requestScope(r)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "resolve access")
		return false
	}
	profile, err := s.store.GetProfile(r.Context(), profileID)
	if err != nil || scope.userID == "" || profile.OwnerUserID != scope.userID {
		writeError(w, http.StatusNotFound, "connection not found")
		return false
	}
	return true
}

type route struct {
	pattern string
	handler http.Handler
	rule    accessRule
	// agent: a session token may call it. Session tokens reach these routes
	// and no other; the route's access rule still applies.
	agent bool
}

func (s *Server) routeTable() []route {
	viewer, member, maintainer, owner := store.WorkspaceRoleViewer, store.WorkspaceRoleMember,
		store.WorkspaceRoleMaintainer, store.WorkspaceRoleOwner
	fn := func(pattern string, handler http.HandlerFunc, rule accessRule) route {
		return route{pattern: pattern, handler: handler, rule: rule}
	}
	agent := func(r route) route {
		r.agent = true
		return r
	}
	routes := []route{
		// Session event stream: each subscriber only receives its workspaces.
		agent(fn("GET /api/events", s.handleEvents, filtered())),
		agent(fn("POST /api/mcp", s.handleMCP, inHandler())),

		fn("GET /api/auth/state", s.handleAuthState, publicRoute()),
		fn("POST /api/auth/setup", s.handleAuthSetup, publicRoute()),
		fn("POST /api/auth/login", s.handleAuthLogin, publicRoute()),
		fn("POST /api/auth/logout", s.handleAuthLogout, publicRoute()),
		fn("PATCH /api/auth/me", s.handleUpdateMe, signedIn()),
		fn("POST /api/auth/me/password", s.handleChangePassword, signedIn()),
		fn("GET /api/auth/invites/{token}", s.handleGetInvite, publicRoute()),
		fn("POST /api/auth/invites/{token}/accept", s.handleAcceptInvite, publicRoute()),
		fn("GET /api/users", s.handleListUsers, adminOnly()),
		fn("PATCH /api/users/{id}", s.handleUpdateUser, adminOnly()),
		fn("GET /api/invites", s.handleListInvites, adminOnly()),
		fn("POST /api/invites", s.handleCreateInvite, adminOnly()),
		fn("DELETE /api/invites/{id}", s.handleRevokeInvite, adminOnly()),

		agent(fn("GET /api/foundry-data", s.handleFoundryData, filtered())),
		fn("GET /api/usage-stats", s.handleGetUsageStats, accountOnly()),
		fn("GET /api/workspaces", s.handleListWorkspaces, filtered()),
		// The target device comes from the body.
		fn("POST /api/workspaces", s.handleCreateWorkspace, inHandler()),
		fn("POST /api/workspaces/subdirectories", s.handleListWorkspaceSubdirectories, inHandler()),
		fn("GET /api/workspaces/{id}", s.handleGetWorkspace, workspaceRole(viewer, pathWorkspace("id"))),
		fn("PATCH /api/workspaces/{id}", s.handleRenameWorkspace, workspaceRole(owner, pathWorkspace("id"))),
		fn("DELETE /api/workspaces/{id}", s.handleDeleteWorkspace, workspaceRole(owner, pathWorkspace("id"))),
		fn("POST /api/workspaces/{id}/relink", s.handleRelinkWorkspace, workspaceRole(owner, pathWorkspace("id"))),
		fn("GET /api/workspaces/{id}/relink-suggestions", s.handleWorkspaceRelinkSuggestions, workspaceRole(owner, pathWorkspace("id"))),
		// Moving a workspace to another device (workspace_migration_http.go):
		// its owner, who also owns the target device (in handler).
		fn("POST /api/workspaces/{id}/migrations", s.handleCreateWorkspaceMigration, workspaceRole(owner, pathWorkspace("id"))),
		fn("GET /api/workspaces/{id}/migrations/current", s.handleCurrentWorkspaceMigration, workspaceRole(viewer, pathWorkspace("id"))),
		fn("GET /api/workspaces/{id}/migrations/{migrationId}", s.handleGetWorkspaceMigration, workspaceRole(viewer, pathWorkspace("id"))),
		fn("POST /api/workspaces/{id}/migrations/{migrationId}/cancel", s.handleCancelWorkspaceMigration, workspaceRole(owner, pathWorkspace("id"))),
		// And who owns the source device (in handler).
		fn("POST /api/workspaces/{id}/migrations/{migrationId}/purge-source", s.handlePurgeWorkspaceMigrationSource, workspaceRole(owner, pathWorkspace("id"))),
		fn("GET /api/workspaces/{id}/feishu", s.handleGetWorkspaceFeishuBot, workspaceRole(maintainer, pathWorkspace("id"))),
		fn("POST /api/workspaces/{id}/feishu", s.handleSaveWorkspaceFeishuBot, workspaceRole(maintainer, pathWorkspace("id"))),
		fn("POST /api/workspaces/{id}/feishu/pair-code", s.handleGenerateFeishuPairingCode, workspaceRole(maintainer, pathWorkspace("id"))),
		fn("DELETE /api/workspaces/{id}/feishu/chats/{routeId}", s.handleUnbindFeishuChat, workspaceRole(maintainer, pathWorkspace("id"))),
		fn("POST /api/workspaces/{id}/feishu/chats/{routeId}/refresh-name", s.handleRefreshFeishuChatName, workspaceRole(maintainer, pathWorkspace("id"))),
		fn("DELETE /api/workspaces/{id}/feishu", s.handleDeleteWorkspaceFeishuBot, workspaceRole(maintainer, pathWorkspace("id"))),
		fn("GET /api/feishu/app-uses", s.handleFeishuAppUses, inHandler()),
		// Default agents (agent_defaults.go): anyone in the workspace reads
		// what a new chat runs as; maintainers set them.
		fn("GET /api/workspaces/{id}/agent-defaults", s.handleGetAgentDefaults, workspaceRole(viewer, pathWorkspace("id"))),
		fn("PUT /api/workspaces/{id}/agent-defaults", s.handleSetAgentDefault, workspaceRole(maintainer, pathWorkspace("id"))),
		fn("GET /api/workspaces/{id}/members", s.handleListWorkspaceMembers, workspaceRole(viewer, pathWorkspace("id"))),
		fn("POST /api/workspaces/{id}/members", s.handleAddWorkspaceMember, workspaceRole(owner, pathWorkspace("id"))),
		fn("PATCH /api/workspaces/{id}/members/{userId}", s.handleUpdateWorkspaceMember, workspaceRole(owner, pathWorkspace("id"))),
		// Owners remove anyone; any member may leave (in handler).
		fn("DELETE /api/workspaces/{id}/members/{userId}", s.handleRemoveWorkspaceMember, inHandler()),
		fn("GET /api/workspaces/{id}/draft-skills", s.handleWorkspaceDraftSkills, workspaceRole(viewer, pathWorkspace("id"))),
		fn("POST /api/workspaces/{id}/draft-skills/checkout", s.handleCheckoutSkill, workspaceRole(member, pathWorkspace("id"))),
		fn("POST /api/workspaces/{id}/draft-skills/refresh", s.handleWorkspaceDraftSkills, workspaceRole(member, pathWorkspace("id"))),
		fn("PUT /api/workspaces/{id}/draft-skills", s.handleSetWorkspaceDraftSkills, workspaceRole(maintainer, pathWorkspace("id"))),
		fn("GET /api/workspaces/{id}/skills", s.handleListWorkspaceSkills, workspaceRole(viewer, pathWorkspace("id"))),
		fn("PUT /api/workspaces/{id}/skills", s.handleSetWorkspaceSkills, workspaceRole(maintainer, pathWorkspace("id"))),
		fn("PUT /api/workspaces/{id}/skills/{skillId}/pin", s.handleSetWorkspaceSkillPin, workspaceRole(maintainer, pathWorkspace("id"))),
		fn("GET /api/me/default-skills", s.handleListMyDefaultSkills, signedIn()),
		// What waits for the person in their chats and Issues (DEV-079).
		fn("GET /api/unread-workspace-chats", s.handleUnreadWorkspaceChats, personOnly()),
		fn("GET /api/workspace-chat-read-state", s.handleWorkspaceChatReadStates, personOnly()),
		fn("PUT /api/agent-sessions/{id}/chat-read-state", s.handleSetWorkspaceChatReadState, personOnly()),
		fn("GET /api/pending-items", s.handleListPendingItems, personOnly()),
		fn("GET /api/pending-items/counts", s.handlePendingCounts, personOnly()),
		fn("POST /api/pending-items/{id}/state", s.handleSetPendingItemState, personOnly()),
		fn("POST /api/pending-items/{id}/retry", s.handleRetryPendingItem, personOnly()),
		fn("POST /api/pending-items/{id}/decide", s.handleDecidePendingItem, personOnly()),
		fn("POST /api/pending-items/{id}/answer", s.handleAnswerPendingItem, personOnly()),
		fn("PUT /api/me/default-skills", s.handleSetMyDefaultSkills, signedIn()),
		fn("GET /api/workspaces/{id}/service-tunnels", s.handleListServiceTunnels, workspaceRole(viewer, pathWorkspace("id"))),
		fn("POST /api/workspaces/{id}/service-tunnels", s.handleSaveServiceTunnel, workspaceRole(member, pathWorkspace("id"))),
		fn("PUT /api/workspaces/{id}/service-tunnels/{tunnelId}", s.handleSaveServiceTunnel, workspaceRole(member, pathWorkspace("id"))),
		fn("DELETE /api/workspaces/{id}/service-tunnels/{tunnelId}", s.handleDeleteServiceTunnel, workspaceRole(member, pathWorkspace("id"))),
		fn("GET /api/service-tunnels/{tunnelId}/authorize", s.handleAuthorizeServiceTunnel, inHandler()),
		fn("GET /api/daemon/service-tunnels/{streamId}", s.handleServiceTunnelStream, inHandler()),
		// A workspace move's data channel: the device the stream was opened
		// for, on its current connection (in handler).
		fn("GET /api/daemon/migration-streams/{streamId}", s.handleWorkspaceMigrationStream, inHandler()),
		fn("GET /api/workspaces/{id}/services", s.handleWorkspaceServices, workspaceRole(viewer, pathWorkspace("id"))),
		fn("POST /api/workspaces/{id}/services/{workId}/operations", s.handleWorkspaceServiceControl, workspaceRole(member, pathWorkspace("id"))),
		fn("GET /api/workspaces/{id}/inspection", s.handleWorkspaceInspection, workspaceRole(viewer, pathWorkspace("id"))),
		fn("POST /api/workspaces/{id}/inspection/rescan", s.handleWorkspaceInspection, workspaceRole(member, pathWorkspace("id"))),
		// A project's upkeep and the file changes it suggests (DEV-256):
		// reviewed on the project page; governance applies only for owners.
		fn("GET /api/workspaces/{id}/upkeep", s.handleWorkspaceUpkeep, workspaceRole(owner, pathWorkspace("id"))),
		fn("POST /api/workspaces/{id}/upkeep/{job}", s.handleWorkspaceUpkeepAction, workspaceRole(owner, pathWorkspace("id"))),
		fn("POST /api/workspaces/{id}/upkeep/{job}/patch", s.handleWorkspaceUpkeepPatch, workspaceRole(owner, pathWorkspace("id"))),

		fn("GET /api/devices", s.handleListDevices, filtered()),
		fn("POST /api/devices/pairing-tokens", s.handleCreateDevicePairingToken, signedIn()),
		// A pairing that waits for its creator's choice to share a system
		// account (device_sharing.go); the token names it, the caller must
		// have created it.
		fn("POST /api/devices/pairing-tokens/status", s.handleDevicePairingStatus, signedIn()),
		fn("POST /api/devices/pairing-tokens/consent", s.handleDevicePairingConsent, signedIn()),
		fn("POST /api/devices/{deviceId}/system-account-notice/dismiss", s.handleDismissSystemAccountNotice, deviceOwner("deviceId")),
		fn("GET /api/devices/{deviceId}/removal-preview", s.handleGetDeviceRemovalPreview, deviceRemovalOwner("deviceId")),
		fn("DELETE /api/devices/{deviceId}", s.handleDeleteDevice, deviceRemovalOwner("deviceId")),
		fn("PATCH /api/devices/{deviceId}", s.handleRenameDevice, deviceOwner("deviceId")),
		// Labels and detected facts (device_placement.go): the caller's own devices.
		fn("GET /api/device-placements", s.handleListDevicePlacements, filtered()),
		fn("PUT /api/devices/{deviceId}/labels", s.handleSetDeviceLabels, deviceOwner("deviceId")),
		// Files outside the device's workspaces (device_files.go): its owner
		// only, signed in; the handlers refuse admins and session tokens too.
		fn("GET /api/devices/{deviceId}/files", s.handleReadDeviceFile, deviceOwner("deviceId")),
		fn("GET /api/devices/{deviceId}/files/download", s.handleDownloadDeviceFile, deviceOwner("deviceId")),
		fn("PUT /api/devices/{deviceId}/outside-files", s.handleSetDeviceOutsideFiles, deviceOwner("deviceId")),
		fn("POST /api/devices/{deviceId}/worker/update", s.handleUpdateWorker, deviceOwner("deviceId")),
		fn("GET /api/devices/{deviceId}/worker/runner", s.handleReadDeviceRunner, deviceOwner("deviceId")),
		fn("POST /api/devices/{deviceId}/worker/runner/switch", s.handleSwitchDeviceRunner, deviceOwner("deviceId")),
		fn("PUT /api/devices/{deviceId}/worker/proxy", s.handleSetDeviceWorkerProxy, deviceOwner("deviceId")),
		fn("PUT /api/devices/{deviceId}/provider-proxies/{providerId}", s.handleSetDeviceProviderProxy, deviceOwner("deviceId")),
		fn("POST /api/devices/runtime-settings", s.handleUpsertAgentRuntimeSettings, inHandler()),
		fn("POST /api/devices/{id}/resources/refresh", s.handleRefreshDeviceResources, inHandler()),
		fn("GET /api/resources", s.handleListResources, filtered()),
		// A resource's device owner (checked in the handlers).
		fn("POST /api/resources/{id}/release", s.handleReleaseResource, inHandler()),
		fn("POST /api/resources/{id}/extend", s.handleLetResourceFinish, inHandler()),
		fn("GET /api/resources/{id}/operations", s.handleResourceOperations, inHandler()),
		fn("POST /api/devices/{deviceId}/resources/stop", s.handleStopDeviceResources, deviceOwner("deviceId")),
		fn("POST /api/devices/{deviceId}/resources/windows-window-access", s.handleWindowsWindowAccess, deviceOwner("deviceId")),
		fn("POST /api/devices/{deviceId}/resources/install", s.handleInstallResourceBackend, deviceOwner("deviceId")),
		fn("PUT /api/devices/{deviceId}/resources/settings", s.handleResourceSettings, deviceOwner("deviceId")),
		fn("GET /api/provider-health", s.handleProviderHealth, filtered()),
		fn("POST /api/devices/{deviceId}/accounts/{runtime}/inspect", s.handleInspectNativeAccount, deviceOwner("deviceId")),
		fn("POST /api/devices/{deviceId}/accounts/{runtime}/install", s.handleInstallNativeCli, deviceOwner("deviceId")),
		fn("POST /api/devices/{deviceId}/accounts/{runtime}/sign-in", s.handleBeginNativeSignIn, deviceOwner("deviceId")),
		fn("POST /api/devices/{deviceId}/accounts/{runtime}/sign-in/poll", s.handlePollNativeSignIn, deviceOwner("deviceId")),
		fn("POST /api/devices/{deviceId}/accounts/{runtime}/sign-in/code", s.handleNativeSignInCode, deviceOwner("deviceId")),
		fn("POST /api/devices/{deviceId}/accounts/{runtime}/sign-in/dismiss", s.handleDismissNativeSignIn, deviceOwner("deviceId")),
		fn("POST /api/devices/{deviceId}/accounts/{runtime}/sign-out", s.handleNativeSignOut, deviceOwner("deviceId")),
		fn("PUT /api/devices/{deviceId}/profiles", s.handleSetDeviceProfiles, deviceOwner("deviceId")),
		fn("POST /api/devices/{deviceId}/external-connections/{profileId}/check", s.handleCheckExternalConnection, deviceOwner("deviceId")),
		fn("DELETE /api/devices/{deviceId}/external-connections/{profileId}", s.handleRemoveExternalConnection, deviceOwner("deviceId")),
		fn("GET /api/devices/{deviceId}/external-connection-setups", s.handleListExternalConnectionSetups, deviceOwner("deviceId")),
		fn("GET /api/devices/{deviceId}/external-connection-setups/{profileId}", s.handleGetExternalConnectionSetup, deviceOwner("deviceId")),
		fn("POST /api/devices/{deviceId}/external-connection-setups/{profileId}/run", s.handleStartExternalConnectionSetup, deviceOwner("deviceId")),
		fn("DELETE /api/devices/{deviceId}/external-connection-setups/{profileId}/run", s.handleCancelExternalConnectionSetup, deviceOwner("deviceId")),
		fn("PUT /api/devices/{deviceId}/skill-roots", s.handleSetDeviceSkillRoots, deviceOwner("deviceId")),
		fn("GET /api/device-skills", s.handleListDeviceSkills, filtered()),
		fn("POST /api/device-skills/scan", s.handleScanDeviceSkills, inHandler()),

		agent(fn("GET /api/agent-profiles", s.handleListAgentProfiles, filtered())),
		fn("POST /api/agent-profiles", s.handleCreateAgentProfile, inHandler()),
		fn("POST /api/agent-profiles/resume-account", s.handleResumeNativeAccount, inHandler()),
		agent(fn("POST /api/agent-profiles/models", s.handleListAgentModels, inHandler())),
		fn("GET /api/profiles", s.handleListProfiles, filtered()),
		fn("POST /api/profiles", s.handleCreateProfile, signedIn()),
		fn("POST /api/profiles/promote", s.handlePromoteProfile, inHandler()),
		fn("PUT /api/profiles/{id}", s.handleUpdateProfile, connectionOwner("id")),
		fn("DELETE /api/profiles/{id}", s.handleDeleteProfile, connectionOwner("id")),
		fn("POST /api/profiles/{id}/credential/clear", s.handleClearProfileCredential, connectionOwner("id")),
		// And who owns the device it checks on (in handler).
		fn("POST /api/profiles/{id}/check", s.handleCheckProfile, connectionOwner("id")),
		// Model guides: account reads and edits, plus session-scoped MCP access.
		fn("GET /api/model-providers/{id}/facts", s.handleModelProviderFacts, accountOnly()),
		fn("PUT /api/model-providers/{id}/facts", s.handleModelProviderFacts, accountOnly()),
		fn("GET /api/workspaces/{id}/model-options", s.handleWorkspaceModelOptions, accountOnly()),
		fn("GET /api/model-preference", s.handleModelPreference, accountOnly()),
		fn("PUT /api/model-preference", s.handleModelPreference, accountOnly()),
		fn("GET /api/model-guides", s.handleListModelGuides, accountOnly()),
		fn("PUT /api/model-guides/{id}", s.handlePutModelGuide, accountOnly()),
		fn("GET /api/model-guides/resolve", s.handleResolveModelGuide, accountOnly()),
		fn("POST /api/model-guides/resolve", s.handleResolveModelGuides, accountOnly()),
		fn("GET /api/model-guides/{id}", s.handleGetModelGuide, accountOnly()),
		fn("GET /api/model-guides/{id}/revisions/{n}", s.handleGetModelGuideRevision, accountOnly()),
		fn("GET /api/model-guides/{id}/observations", s.handleListModelGuideObservations, accountOnly()),
		// The default execution model (execution_defaults.go).
		fn("GET /api/worker-groups", s.handleListWorkerGroups, accountOnly()),
		fn("POST /api/worker-groups", s.handleCreateWorkerGroup, accountOnly()),
		fn("PUT /api/worker-groups/{id}", s.handleUpdateWorkerGroup, accountOnly()),
		fn("DELETE /api/worker-groups/{id}", s.handleDeleteWorkerGroup, accountOnly()),
		fn("GET /api/execution-default", s.handleGetExecutionDefault, accountOnly()),
		fn("PUT /api/execution-default", s.handleSetExecutionDefault, accountOnly()),
		fn("GET /api/workspaces/{id}/execution-default", s.handleGetWorkspaceExecutionDefault, workspaceRole(viewer, pathWorkspace("id"))),
		fn("PUT /api/workspaces/{id}/execution-default", s.handleSetWorkspaceExecutionDefault, workspaceRole(member, pathWorkspace("id"))),

		// External accounts (external_accounts.go): a person's own logins at
		// third-party platforms; a workspace's bindings.
		fn("GET /api/external-accounts", s.handleExternalAccountsView, filtered()),
		fn("POST /api/external-apps", s.handleCreateExternalApp, inHandler()),
		fn("DELETE /api/external-apps/{id}", s.handleDeleteExternalApp, inHandler()),
		fn("PUT /api/external-apps/{id}/secret", s.handleReplaceExternalAppSecret, inHandler()),
		fn("GET /api/external-apps/{id}/scopes", s.handleExternalAppScopes, inHandler()),
		fn("POST /api/external-accounts/connect", s.handleConnectExternalAccount, inHandler()),
		fn("POST /api/external-accounts/setup", s.handleSetupExternalAccount, inHandler()),
		fn("GET /api/external-accounts/logins/{id}", s.handleExternalAccountLogin, inHandler()),
		fn("GET /api/external-accounts/{id}", s.handleGetExternalAccount, externalAccountOwner("id")),
		fn("PATCH /api/external-accounts/{id}", s.handleUpdateExternalAccount, externalAccountOwner("id")),
		fn("DELETE /api/external-accounts/{id}", s.handleDisconnectExternalAccount, externalAccountOwner("id")),
		fn("POST /api/external-accounts/{id}/refresh", s.handleRefreshExternalAccount, externalAccountOwner("id")),
		fn("POST /api/external-accounts/{id}/revoke", s.handleRevokeExternalAccount, externalAccountOwner("id")),
		// The Feishu gateway (external_accounts_gateway.go): what feishu-cli
		// on a session's device sends through the worker's forwarder, and
		// its audit, read by the people whose sessions made the calls.
		fn("GET "+feishugateway.PathPrefix+"/{path...}", s.handleFeishuGateway, daemonProtocol()),
		fn("POST "+feishugateway.PathPrefix+"/{path...}", s.handleFeishuGateway, daemonProtocol()),
		fn("PUT "+feishugateway.PathPrefix+"/{path...}", s.handleFeishuGateway, daemonProtocol()),
		fn("PATCH "+feishugateway.PathPrefix+"/{path...}", s.handleFeishuGateway, daemonProtocol()),
		fn("DELETE "+feishugateway.PathPrefix+"/{path...}", s.handleFeishuGateway, daemonProtocol()),
		fn("GET "+feishugateway.ConnectorPathPrefix+"/{path...}", s.handleFeishuGateway, daemonProtocol()),
		fn("POST "+feishugateway.ConnectorPathPrefix+"/{path...}", s.handleFeishuGateway, daemonProtocol()),
		fn("PUT "+feishugateway.ConnectorPathPrefix+"/{path...}", s.handleFeishuGateway, daemonProtocol()),
		fn("PATCH "+feishugateway.ConnectorPathPrefix+"/{path...}", s.handleFeishuGateway, daemonProtocol()),
		fn("DELETE "+feishugateway.ConnectorPathPrefix+"/{path...}", s.handleFeishuGateway, daemonProtocol()),
		fn("GET /api/feishu-gateway/requests", s.handleFeishuGatewayRequests, signedIn()),
		fn("GET /api/workspaces/{id}/external-accounts", s.handleWorkspaceExternalAccounts, workspaceRole(viewer, pathWorkspace("id"))),
		fn("PUT /api/workspaces/{id}/external-accounts", s.handleSetWorkspaceExternalAccounts, workspaceRole(maintainer, pathWorkspace("id"))),
		// Device-held connectors (connectors.go): the credential stays on the
		// device; only its owner reads, installs, signs in or out, and binds it
		// (the handlers also refuse an Admin acting on an ownerless device).
		fn("POST /api/connectors/cloudflare/sign-in", s.handleCloudflareBegin, personOnly()),
		fn("GET /api/connectors/cloudflare/scopes", s.handleCloudflareScopes, personOnly()),
		fn("GET /api/connectors/cloudflare/oauth/callback", s.handleCloudflareCallback, personOnly()),
		fn("DELETE /api/connectors/cloudflare/logins/{id}", s.handleCloudflareCancel, personOnly()),
		fn("GET /api/connectors/cloudflare/accounts/{accountId}/zones", s.handleCloudflareZones, externalAccountOwner("accountId")),
		fn("GET /api/connectors/cloudflare/accounts/{accountId}/activity", s.handleCloudflareActivity, externalAccountOwner("accountId")),
		fn("PUT /api/workspaces/{id}/external-accounts/{accountId}/access", s.handleSetCloudflareAccess, workspaceRole(maintainer, pathWorkspace("id"))),
		fn("POST /api/connectors/cloudflare/session-handle", s.handleCloudflareSessionHandle, daemonProtocol()),
		fn("GET /api/connectors/cloudflare/gateway/{path...}", s.handleCloudflareGateway, daemonProtocol()),
		fn("POST /api/connectors/cloudflare/gateway/{path...}", s.handleCloudflareGateway, daemonProtocol()),
		fn("PATCH /api/connectors/cloudflare/gateway/{path...}", s.handleCloudflareGateway, daemonProtocol()),
		fn("PUT /api/connectors/cloudflare/gateway/{path...}", s.handleCloudflareGateway, daemonProtocol()),
		fn("DELETE /api/connectors/cloudflare/gateway/{path...}", s.handleCloudflareGateway, daemonProtocol()),
		// App Store Connect keeps one team key on the server; only its owner
		// validates, replaces or revokes it. Sessions get per-tool stand-ins.
		fn("GET /api/connectors/appstoreconnect/keys", s.handleListAppStoreConnectKeys, personOnly()),
		fn("POST /api/connectors/appstoreconnect/keys", s.handleCreateAppStoreConnectKey, personOnly()),
		fn("PUT /api/connectors/appstoreconnect/keys/{appId}", s.handleReplaceAppStoreConnectKey, personOnly()),
		fn("DELETE /api/connectors/appstoreconnect/keys/{appId}", s.handleRevokeAppStoreConnectKey, personOnly()),
		fn("GET /api/connectors/appstoreconnect/accounts/{accountId}/apps", s.handleListAppStoreConnectApps, externalAccountOwner("accountId")),
		fn("POST /api/connectors/appstoreconnect/session-handle", s.handleAppStoreConnectSessionHandle, daemonProtocol()),
		fn("GET /api/connectors/appstoreconnect/gateway/{path...}", s.handleAppStoreConnectGateway, daemonProtocol()),
		fn("POST /api/connectors/appstoreconnect/gateway/{path...}", s.handleAppStoreConnectGateway, daemonProtocol()),
		fn("PATCH /api/connectors/appstoreconnect/gateway/{path...}", s.handleAppStoreConnectGateway, daemonProtocol()),
		fn("DELETE /api/connectors/appstoreconnect/gateway/{path...}", s.handleAppStoreConnectGateway, daemonProtocol()),
		// Server-held connector extensions are pure descriptor data. The
		// person owns instances; sessions get generic stand-ins and route
		// directory enforcement.
		fn("GET /api/edge-access", s.handleListEdgeAccess, personOnly()),
		fn("POST /api/edge-access", s.handleCreateEdgeAccess, personOnly()),
		fn("POST /api/edge-access/provision", s.handleProvisionEdgeAccess, personOnly()),
		fn("PUT /api/edge-access/{id}", s.handleReplaceEdgeAccess, personOnly()),
		fn("DELETE /api/edge-access/{id}", s.handleDeleteEdgeAccess, personOnly()),
		fn("GET /api/connectors/extensions/{kind}/instances", s.handleListServerHeldExtensionInstances, personOnly()),
		fn("POST /api/connectors/extensions/{kind}/instances/probe", s.handleProbeServerHeldExtensionInstance, personOnly()),
		fn("POST /api/connectors/extensions/{kind}/instances", s.handleCreateServerHeldExtensionInstance, personOnly()),
		fn("PUT /api/connectors/extensions/{kind}/instances/{instanceId}", s.handleReplaceServerHeldExtensionInstance, personOnly()),
		fn("POST /api/connectors/extensions/{kind}/instances/{instanceId}/check", s.handleCheckServerHeldExtensionInstance, personOnly()),
		fn("DELETE /api/connectors/extensions/{kind}/instances/{instanceId}", s.handleRevokeServerHeldExtensionInstance, personOnly()),
		fn("POST /api/connectors/extensions/{kind}/instances/{instanceId}/delete", s.handleDeleteServerHeldExtensionInstance, personOnly()),
		fn("POST /api/connectors/extensions/{kind}/session-handle", s.handleServerHeldExtensionSessionHandle, daemonProtocol()),
		fn("GET /api/connectors/extensions/{kind}/gateway/{path...}", s.handleServerHeldExtensionGateway, daemonProtocol()),
		fn("POST /api/connectors/extensions/{kind}/gateway/{path...}", s.handleServerHeldExtensionGateway, daemonProtocol()),
		fn("PATCH /api/connectors/extensions/{kind}/gateway/{path...}", s.handleServerHeldExtensionGateway, daemonProtocol()),
		fn("PUT /api/connectors/extensions/{kind}/gateway/{path...}", s.handleServerHeldExtensionGateway, daemonProtocol()),
		fn("DELETE /api/connectors/extensions/{kind}/gateway/{path...}", s.handleServerHeldExtensionGateway, daemonProtocol()),
		fn("GET /api/connector-packages", s.handleListConnectorPackages, personOnly()),
		fn("GET /api/connector-packages/{kind}", s.handleGetConnectorPackage, personOnly()),
		fn("PUT /api/connector-packages/{kind}/devices", s.handleSetConnectorPackageDevices, personOnly()),
		fn("DELETE /api/connector-packages/{kind}", s.handleDeleteConnectorPackage, personOnly()),
		fn("GET /api/connectors", s.handleConnectorCatalog, signedIn()),
		fn("POST /api/connectors/recheck-access", s.handleRecheckConnectorVisibility, signedIn()),
		fn("GET /api/connectors/devices", s.handleDeviceConnectorsView, signedIn()),
		fn("POST /api/devices/{deviceId}/connectors/{kind}/check", s.handleCheckDeviceConnector, deviceOwner("deviceId")),
		fn("POST /api/devices/{deviceId}/connectors/{kind}/install", s.handleInstallDeviceConnector, deviceOwner("deviceId")),
		fn("PUT /api/devices/{deviceId}/connectors/{kind}/configuration", s.handleConfigureDeviceConnector, deviceOwner("deviceId")),
		fn("POST /api/devices/{deviceId}/extensions", s.handleInstallDeviceExtension, deviceOwner("deviceId")),
		fn("PATCH /api/devices/{deviceId}/extensions/{extensionId}", s.handleSetDeviceExtensionAutoUpdate, deviceOwner("deviceId")),
		fn("DELETE /api/devices/{deviceId}/extensions/{extensionId}", s.handleRemoveDeviceExtension, deviceOwner("deviceId")),
		fn("POST /api/devices/{deviceId}/connectors/{kind}/sign-in", s.handleBeginDeviceConnectorSignIn, deviceOwner("deviceId")),
		fn("POST /api/devices/{deviceId}/connectors/{kind}/sign-in/poll", s.handlePollDeviceConnectorSignIn, deviceOwner("deviceId")),
		fn("POST /api/devices/{deviceId}/connectors/{kind}/sign-in/code", s.handleDeviceConnectorSignInCode, deviceOwner("deviceId")),
		fn("GET /api/devices/{deviceId}/connectors/{kind}/sign-in/image", s.handleDeviceConnectorAuthorizationImage, deviceOwner("deviceId")),
		fn("POST /api/devices/{deviceId}/connectors/{kind}/sign-in/dismiss", s.handleDismissDeviceConnectorAuthorization, deviceOwner("deviceId")),
		fn("POST /api/devices/{deviceId}/connectors/{kind}/sign-out", s.handleSignOutDeviceConnector, deviceOwner("deviceId")),
		fn("GET /api/workspaces/{id}/device-connectors", s.handleWorkspaceDeviceConnectors, workspaceRole(viewer, pathWorkspace("id"))),
		fn("PUT /api/workspaces/{id}/device-connectors", s.handleSetWorkspaceDeviceConnectors, workspaceRole(maintainer, pathWorkspace("id"))),

		agent(fn("GET /api/agents", s.handleListAgents, workspaceRole(viewer, queryWorkspace()))),
		fn("GET /api/workspace-files", s.handleListWorkspaceFiles, workspaceRole(viewer, queryWorkspace())),
		fn("GET /api/workspace-files/read", s.handleReadWorkspaceFile, workspaceRole(viewer, queryWorkspace())),
		fn("GET /api/workspace-files/download", s.handleDownloadWorkspaceFile, workspaceRole(viewer, queryWorkspace())),
		fn("POST /api/workspace-files/download-link", s.handleMintWorkspaceFileDownloadLink, workspaceRole(viewer, queryWorkspace())),
		fn("GET /api/workspace-files/tree", s.handleListWorkspaceTree, workspaceRole(viewer, queryWorkspace())),
		fn("POST /api/workspace-files/archives", s.handleStartWorkspaceArchive, workspaceRole(viewer, queryWorkspace())),
		fn("GET /api/workspace-files/archives/{archiveId}", s.handleWorkspaceArchiveStatus, workspaceRole(viewer, queryWorkspace())),
		fn("DELETE /api/workspace-files/archives/{archiveId}", s.handleCancelWorkspaceArchive, workspaceRole(viewer, queryWorkspace())),
		fn("POST /api/workspace-files/archives/{archiveId}/download-link", s.handleMintArchiveDownloadLink, workspaceRole(viewer, queryWorkspace())),
		fn("GET /api/downloads/{token}", s.handleRedeemDownloadLink, publicRoute()),
		fn("POST /api/attachments", s.handleUploadAttachments, inHandler()),
		fn("GET /api/local-files/image", s.handleLocalImageFile, inHandler()),
		fn("GET /api/assets", s.handleListAssets, workspaceRole(viewer, queryWorkspace())),
		fn("GET /api/skills/catalog", s.handleListPromotedSkills, signedIn()),
		fn("GET /api/builtin-skills/foundry", s.handleFoundrySkill, signedIn()),
		fn("POST /api/skills/publish", s.handlePublishSkill, inHandler()),
		fn("POST /api/skills/promote", s.handlePromoteSkill, inHandler()),
		fn("POST /api/skills/promote-plan", s.handleSkillPromotionPlan, inHandler()),
		fn("POST /api/skills/compare", s.handleSkillCompare, inHandler()),
		fn("POST /api/skills/compare-file", s.handleSkillCompareFile, inHandler()),
		fn("POST /api/skills/compare-package", s.handleSkillComparePackage, inHandler()),
		fn("DELETE /api/skills/catalog/{id}", s.handleDeletePromotedSkill, adminOnly()),
		fn("GET /api/skill-repositories", s.handleListSkillRepositories, signedIn()),
		fn("GET /api/skill-repositories/preview", s.handlePreviewSkillRepository, adminOnly()),
		fn("POST /api/skill-repositories/{id}/rollback", s.handleRollbackSkillBundle, adminOnly()),
		fn("POST /api/skill-repositories/{id}/resume", s.handleResumeSkillBundle, adminOnly()),
		fn("POST /api/skill-repositories/{id}/update", s.handleUpdateSkillBundle, adminOnly()),
		fn("PUT /api/skill-repositories/{id}/update-policy", s.handleSetSkillBundleUpdatePolicy, adminOnly()),
		fn("POST /api/skill-repositories/{id}/mode", s.handleSetSkillRepositoryMode, adminOnly()),
		fn("PUT /api/workspaces/{id}/skill-bundles", s.handleSetWorkspaceSkillBundles, workspaceRole(maintainer, pathWorkspace("id"))),
		fn("POST /api/devices/{deviceId}/tools/install", s.handleInstallDeviceTool, deviceOwner("deviceId")),
		fn("POST /api/devices/{deviceId}/diagnostics", s.handleRunDeviceDiagnostics, deviceOwner("deviceId")),
		fn("POST /api/devices/{deviceId}/repairs", s.handleRunDeviceRepair, deviceOwner("deviceId")),
		fn("POST /api/skill-repositories", s.handleAddSkillRepository, adminOnly()),
		fn("GET /api/skill-repositories/{id}/skills", s.handleListRepositorySkills, adminOnly()),
		fn("POST /api/skill-repositories/{id}/import", s.handleImportRepositorySkills, adminOnly()),
		fn("POST /api/skill-repositories/{id}/check", s.handleCheckSkillRepository, adminOnly()),
		fn("DELETE /api/skill-repositories/{id}", s.handleDeleteSkillRepository, adminOnly()),
		fn("PUT /api/skill-repositories/{id}/source", s.handleSetSkillRepositorySource, adminOnly()),
		fn("GET /api/skills/catalog/{id}/revisions/{revision}/package", s.handleSkillPackage, signedIn()),

		fn("GET /api/personal-agent", s.handlePersonalAgentOverview, personOnly()),
		fn("GET /api/personal-agent/permission-package", s.handlePersonalAgentPermissionPackage, personOnly()),
		fn("PUT /api/personal-agent/permission-package", s.handleSavePersonalAgentPermissionPackage, personOnly()),
		fn("GET /api/personal-agent/channels", s.handleListMessageChannels, personOnly()),
		fn("POST /api/personal-agent/channels", s.handleCreateMessageChannel, personOnly()),
		fn("POST /api/personal-agent/channels/grant-source", s.handleGrantMessageChannelSource, personOnly()),
		fn("POST /api/personal-agent/channels/test", s.handleTestMessageChannelRules, personOnly()),
		fn("GET /api/personal-agent/channels/peers", s.handleMessageChannelPeers, personOnly()),
		fn("PUT /api/personal-agent/channels/{channel}", s.handleUpdateMessageChannel, personOnly()),
		fn("DELETE /api/personal-agent/channels/{channel}", s.handleDeleteMessageChannel, personOnly()),
		fn("GET /api/personal-agent/channels/{channel}/deliveries", s.handleMessageChannelDeliveries, personOnly()),
		fn("GET /api/personal-agent/channels/{channel}/conversations", s.handleMessageChannelConversations, personOnly()),
		fn("GET /api/personal-agent/sessions/{session}/channel", s.handleSessionChannel, personOnly()),
		fn("POST /api/personal-agent/channels/{channel}/release", s.handleReleaseMessageChannel, personOnly()),
		fn("POST /api/personal-agent/channels/{channel}/new-session", s.handleMessageChannelNewSession, personOnly()),
		// The files of the assistant's workspaces (assistant_files.go).
		fn("GET /api/personal-agent/files/workspaces", s.handleListAssistantWorkspaces, personOnly()),
		fn("GET /api/personal-agent/files", s.handleReadAssistantFile, personOnly()),
		fn("PUT /api/personal-agent/files", s.handleWriteAssistantFile, personOnly()),
		fn("POST /api/personal-agent/files/revert", s.handleRevertAssistantFile, personOnly()),
		fn("POST /api/personal-agent/files/move", s.handleMoveAssistantFile, personOnly()),
		fn("POST /api/personal-agent/files/instructions-default", s.handleAssistantInstructionsDefault, personOnly()),
		fn("GET /api/personal-agent/connectors", s.handlePersonalAgentConnectors, personOnly()),
		fn("PUT /api/personal-agent/connectors", s.handleSetPersonalAgentConnectors, personOnly()),
		fn("GET /api/personal-agent/notify/instances", s.handleListPersonalAgentNotifyInstances, personOnly()),
		fn("POST /api/personal-agent/notify/chat", s.handleFindPersonalAgentNotifyChat, personOnly()),
		fn("POST /api/personal-agent/notify/test", s.handleSendPersonalAgentTestNotice, personOnly()),
		fn("GET /api/personal-agent/dispatch-timing", s.handleDispatchTiming, personOnly()),
		fn("GET /api/personal-agent/inbox", s.handleListPersonalAgentInbox, personOnly()),
		fn("POST /api/personal-agent/inbox", s.handleCapturePersonalAgentInbox, personOnly()),
		fn("POST /api/personal-agent/tracked-chat", s.handleStartTrackedChat, personOnly()),
		fn("POST /api/personal-agent/inbox/{id}/action", s.handlePersonalAgentInboxAction, personOnly()),
		fn("GET /api/personal-agent/home-unread", s.handleAssistantHomeUnread, personOnly()),
		fn("GET /api/personal-agent/home-thread", s.handleGetPersonalAgentHomeThread, personOnly()),
		fn("GET /api/personal-agent/home-reports", s.handleAssistantHomeReports, personOnly()),
		fn("POST /api/personal-agent/home-seen", s.handleMarkAssistantHomeSeen, personOnly()),
		fn("GET /api/personal-agent/conversation-breaks", s.handleConversationBreaks, personOnly()),
		fn("POST /api/personal-agent/new-conversation", s.handleNewConversation, personOnly()),
		fn("POST /api/personal-agent/run-preview", s.handlePersonalAgentRunPreview, personOnly()),
		fn("POST /api/personal-agent/knowledge/vaults/{vault}/assistant-access", s.handleAssistantMemoryAccess, personOnly()),
		fn("POST /api/personal-agent/knowledge/vaults/{vault}/initial-location", s.handleResetPendingKnowledgeLocation, personOnly()),
		fn("POST /api/personal-agent/knowledge/vaults/{vault}/repair-index", s.handleRepairKnowledgeIndex, personOnly()),
		fn("GET /api/personal-agent/knowledge/vaults/{vault}/entries", s.handleKnowledgeEntries, personOnly()),
		fn("POST /api/personal-agent/knowledge/vaults/{vault}/entries", s.handleKnowledgeEntryWrite, personOnly()),
		fn("GET /api/personal-agent/knowledge/vaults/{vault}/entries/{entry}/source-review", s.handleKnowledgeSourceInspect, personOnly()),
		fn("GET /api/personal-agent/knowledge/vaults/{vault}/entries/{entry}", s.handleKnowledgeEntryRead, personOnly()),
		fn("GET /api/personal-agent/knowledge/replica-cleanup", s.handleKnowledgeReplicaCleanup, personOnly()),
		fn("GET /api/personal-agent/knowledge/migrations", s.handleKnowledgeMigrations, personOnly()),
		fn("POST /api/personal-agent/knowledge/vaults/{vault}/migrate", s.handleBeginKnowledgeMigration, personOnly()),
		fn("POST /api/personal-agent/knowledge/migrations/{migration}/cancel", s.handleCancelKnowledgeMigration, personOnly()),
		fn("GET /api/personal-agent/knowledge/mutations", s.handleKnowledgeMutations, personOnly()),
		fn("GET /api/personal-agent/knowledge/publications", s.handleKnowledgePublications, personOnly()),
		fn("POST /api/personal-agent/knowledge/publications", s.handlePublishKnowledge, personOnly()),
		fn("POST /api/personal-agent/knowledge/publications/{publication}/revoke", s.handleRevokeKnowledgePublication, personOnly()),
		fn("GET /api/personal-agent/knowledge/vaults", s.handleKnowledgeVaults, personOnly()),
		fn("POST /api/personal-agent/knowledge/vaults", s.handleCreateKnowledgeVault, personOnly()),
		fn("POST /api/personal-agent/operations/{operation}/cancel-pending", s.handleCancelPendingDispatch, personOnly()),
		fn("POST /api/personal-agent/operations/{operation}/retry", s.handleRetryFailedDispatch, personOnly()),
		fn("GET /api/personal-agent/operations", s.handlePersonalAgentOperations, personOnly()),
		fn("GET /api/personal-agent/run-controls", s.handleAssistantRunControls, personOnly()),
		fn("POST /api/personal-agent/run-controls/{control}/stop", s.handleStopAssistantRun, personOnly()),
		fn("POST /api/personal-agent/memory/{id}/transfer", s.handleLegacyKnowledgeTransfer, personOnly()),
		fn("GET /api/personal-agent/memory/layers", s.handleMemoryLayers, personOnly()),
		fn("POST /api/personal-agent/memory/layers/{scope}/entries", s.handleAddMemoryLayerEntry, personOnly()),
		fn("POST /api/personal-agent/memory/entries/{entry}/move", s.handleMoveMemoryEntry, personOnly()),
		fn("GET /api/personal-agent/memory/sorting", s.handleMemorySorting, personOnly()),
		fn("POST /api/personal-agent/memory/sorting/{record}/action", s.handleMemorySortAction, personOnly()),
		fn("GET /api/personal-agent/maintenance", s.handleMaintenanceList, personOnly()),
		fn("POST /api/personal-agent/maintenance/{job}", s.handleMaintenanceAction, personOnly()),
		fn("GET /api/personal-agent/runs", s.handlePersonalAgentRunSnapshots, personOnly()),
		fn("POST /api/personal-agent", s.handleSetupPersonalAgent, personOnly()),
		fn("PUT /api/personal-agent/settings", s.handleSavePersonalAgentSettings, personOnly()),
		fn("POST /api/personal-agent/timezone", s.handleFillPersonalAgentTimezone, personOnly()),
		fn("POST /api/personal-agent/home", s.handleMovePersonalAgentHome, personOnly()),
		fn("POST /api/personal-agent/stop", s.handleStopPersonalAgent, personOnly()),
		fn("POST /api/personal-agent/resume", s.handleResumePersonalAgent, personOnly()),
		fn("GET /api/personal-agent/memory", s.handleListPersonalAgentMemory, personOnly()),
		fn("POST /api/personal-agent/memory", s.handleAddPersonalAgentMemory, personOnly()),
		fn("DELETE /api/personal-agent/memory", s.handleForgetAllPersonalAgentMemory, personOnly()),
		fn("PUT /api/personal-agent/memory/{id}", s.handleEditPersonalAgentMemory, personOnly()),
		fn("POST /api/personal-agent/memory/{id}/confirm", s.handleConfirmPersonalAgentMemory, personOnly()),
		fn("DELETE /api/personal-agent/memory/{id}", s.handleForgetPersonalAgentMemory, personOnly()),
		fn("GET /api/personal-agent/proposals", s.handleListPersonalAgentProposals, personOnly()),
		fn("POST /api/personal-agent/proposals/{id}/accept", s.handleAcceptPersonalAgentProposal, personOnly()),
		fn("POST /api/personal-agent/proposals/{id}/decline", s.handleDeclinePersonalAgentProposal, personOnly()),
		fn("GET /api/personal-agent/tasks", s.handleListPersonalAgentTasks, personOnly()),
		fn("POST /api/personal-agent/tasks/{id}/stop", s.handleStopPersonalAgentTask, personOnly()),
		fn("GET /api/personal-agent/actions", s.handleListPersonalAgentActions, personOnly()),
		fn("GET /api/personal-agent/list", s.handleLegacyListPersonalAgentItems, personOnly()),
		fn("PUT /api/personal-agent/list/{id}", s.handleEditPersonalAgentItem, personOnly()),
		fn("DELETE /api/personal-agent/list/{id}", s.handleDeletePersonalAgentItem, personOnly()),
		fn("GET /api/personal-agent/items", s.handleListPersonalAgentItems, personOnly()),
		fn("GET /api/personal-agent/items/report", s.handleReportPersonalAgentItems, personOnly()),
		fn("GET /api/personal-agent/items/{id}", s.handleGetPersonalAgentItem, personOnly()),
		fn("PUT /api/personal-agent/items/{id}", s.handleEditPersonalAgentItem, personOnly()),
		fn("GET /api/personal-agent/items/{id}/thread", s.handleGetPersonalAgentItemThread, personOnly()),
		fn("POST /api/personal-agent/items/{id}/seen", s.handleMarkPersonalAgentItemSeen, personOnly()),
		fn("POST /api/personal-agent/items/{id}/deliverables/accept", s.handlePersonalAgentDeliverableAction("accept"), personOnly()),
		fn("POST /api/personal-agent/items/{id}/deliverables/reject", s.handlePersonalAgentDeliverableAction("reject"), personOnly()),
		fn("DELETE /api/personal-agent/items/{id}", s.handleDeletePersonalAgentItem, personOnly()),

		agent(fn("POST /api/chats/archive", s.handleArchiveChats, inHandler())),
		agent(fn("POST /api/chats/unarchive", s.handleUnarchiveChats, inHandler())),
		agent(fn("POST /api/chats/{id}/native-archive/retry", s.handleRetryNativeArchive, inHandler())),
		// A person's Done on their private chat deletes it for good, on the
		// Server and then its device (daemon_session_purge.go); never an
		// agent's. The handler checks the chat is the caller's own.
		fn("POST /api/chats/{id}/done", s.handleChatDone, personOnly()),
		fn("GET /api/workspaces/{id}/session-purges", s.handleSessionPurges, workspaceRole(viewer, pathWorkspace("id"))),
		agent(fn("GET /api/chats", s.handleListChats, workspaceRole(viewer, queryWorkspace()))),
		agent(fn("GET /api/chat-titles", s.handleListChatTitles, workspaceRole(viewer, queryWorkspace()))),
		agent(fn("GET /api/chat-layout", s.handleGetChatLayout, workspaceRole(viewer, queryWorkspace()))),
		fn("GET /api/chat-layout/member-counts", s.handleChatGroupMemberCounts, workspaceRole(viewer, queryWorkspace())),
		fn("GET /api/chat-layout/members", s.handleChatGroupMemberSessions, workspaceRole(viewer, queryWorkspace())),
		fn("POST /api/chat-layout", s.handleSaveChatLayout, inHandler()),
		fn("POST /api/chat-layout/delete-group", s.handleDeleteChatGroup, inHandler()),
		agent(fn("POST /api/chats/{id}/title", s.handleRenameChat, workspaceRole(member, chatOrSessionWorkspace("id")))),
		fn("POST /api/chats/{id}/recap-title", s.handleRecapChatTitle, workspaceRole(member, chatOrSessionWorkspace("id"))),
		agent(fn("GET /api/chats/{id}", s.handleGetChat, workspaceRole(viewer, chatWorkspace("id")))),
		agent(fn("GET /api/chats/{id}/history", s.handleGetChatHistory, workspaceRole(viewer, chatWorkspace("id")))),
		// A chat's queued messages. Changing them takes control of the chat:
		// its starter or a maintainer (in handler).
		agent(fn("GET /api/chats/{id}/queue", s.handleGetChatQueue, workspaceRole(viewer, chatOrSessionWorkspace("id")))),
		fn("POST /api/chats/{id}/queue", s.handleEnqueueChatMessage, workspaceRole(member, chatOrSessionWorkspace("id"))),
		fn("PUT /api/chats/{id}/queue/order", s.handleReorderChatQueue, workspaceRole(member, chatOrSessionWorkspace("id"))),
		fn("PATCH /api/chats/{id}/queue/{itemId}", s.handleEditChatQueueItem, workspaceRole(member, chatOrSessionWorkspace("id"))),
		fn("DELETE /api/chats/{id}/queue/{itemId}", s.handleDeleteChatQueueItem, workspaceRole(member, chatOrSessionWorkspace("id"))),
		fn("POST /api/chats/{id}/queue/{itemId}/steer", s.handleSteerChatQueueItem, workspaceRole(member, chatOrSessionWorkspace("id"))),
		fn("POST /api/chats/{id}/queue/{itemId}/retry", s.handleRetryChatQueueItem, workspaceRole(member, chatOrSessionWorkspace("id"))),

		fn("GET /api/issues", s.handleListIssues, workspaceRole(viewer, queryWorkspace())),
		fn("POST /api/issues", s.handleCreateIssue, inHandler()),
		fn("GET /api/issues/{id}", s.handleGetIssue, workspaceRole(viewer, issueWorkspace("id"))),
		fn("GET /api/issues/{id}/contracts", s.handleContracts, workspaceRole(viewer, issueWorkspace("id"))),
		fn("POST /api/issues/{id}/contracts", s.handleContracts, workspaceRole(member, issueWorkspace("id"))),
		fn("POST /api/issues/{id}/contracts/validate", s.handleValidateContract, workspaceRole(viewer, issueWorkspace("id"))),
		fn("POST /api/issues/{id}/contracts/{revision}/{action}", s.handleContractAction, issueDecision()),
		fn("POST /api/issues/{id}/clarify/retry", s.handleRetryClarification, workspaceRole(member, issueWorkspace("id"))),
		fn("GET /api/issues/{id}/review", s.handleEvidenceReview, workspaceRole(viewer, issueWorkspace("id"))),
		fn("POST /api/issues/{id}/candidate-snapshots", s.handleEvidenceSnapshot, workspaceRole(member, issueWorkspace("id"))),
		fn("POST /api/issues/{id}/verify", s.handleVerifyEvidence, issueDecision()),
		fn("POST /api/issues/{id}/human-assessments", s.handleHumanAssessment, issueDecision()),
		fn("POST /api/issues/{id}/messages", s.handleIssueMessage, workspaceRole(member, issueWorkspace("id"))),
		fn("POST /api/issues/{id}/evidence", s.handleHumanEvidence, workspaceRole(member, issueWorkspace("id"))),
		fn("POST /api/issues/{id}/evidence/export", s.handleEvidenceExport, workspaceRole(member, issueWorkspace("id"))),
		fn("POST /api/issues/{id}/materials", s.handleMaterialUpload, workspaceRole(member, issueWorkspace("id"))),
		fn("GET /api/issues/{id}/materials/{materialId}/content", s.handleMaterialContent, workspaceRole(viewer, issueWorkspace("id"))),
		fn("GET /api/issues/{id}/{collection}", s.handleEvidenceList, workspaceRole(viewer, issueWorkspace("id"))),
		fn("GET /api/issues/{id}/{collection}/{recordId}", s.handleEvidenceList, workspaceRole(viewer, issueWorkspace("id"))),
		fn("POST /api/issues/{id}/accept", s.handleEvidenceAccept, workspaceRole(maintainer, issueWorkspace("id"))),
		fn("POST /api/issues/{id}/abandon", s.handleAbandonIssue, workspaceRole(maintainer, issueWorkspace("id"))),
		fn("POST /api/issues/{id}/request-changes", s.handleRequestChanges, workspaceRole(member, issueWorkspace("id"))),
		fn("POST /api/issues/{id}/answer", s.handleAnswerIssueQuestion, issueDecision()),
		fn("GET /api/issues/{id}/executions", s.handleListIssueExecutions, workspaceRole(viewer, issueWorkspace("id"))),
		fn("GET /api/issues/{id}/candidate-review", s.handleCandidateReview, workspaceRole(viewer, issueWorkspace("id"))),
		fn("GET /api/issues/{id}/environment", s.handleIssueEnvironment, workspaceRole(viewer, issueWorkspace("id"))),
		fn("POST /api/issues/{id}/environment/{action}", s.handleIssueEnvironment, workspaceRole(member, issueWorkspace("id"))),

		agent(fn("GET /api/agent-sessions", s.handleListAgentSessions, workspaceRole(viewer, queryWorkspace()))),
		fn("GET /api/agent-sessions/archive-count", s.handleArchivedCount, workspaceRole(viewer, queryWorkspace())),
		agent(fn("GET /api/agent-session-threads/{id}", s.handleGetAgentSessionThread, workspaceRole(viewer, sessionWorkspace("id")))),
		agent(fn("GET /api/agent-sessions/{id}", s.handleGetAgentSession, workspaceRole(viewer, sessionWorkspace("id")))),
		agent(fn("GET /api/agent-sessions/{id}/subagents", s.handleListAgentSubagents, workspaceRole(viewer, sessionWorkspace("id")))),
		fn("GET /api/agent-sessions/{id}/item-tracking", s.handleGetSessionItemTracking, personOnly()),
		fn("PUT /api/agent-sessions/{id}/item-tracking", s.handleTrackSessionItem, personOnly()),
		fn("DELETE /api/agent-sessions/{id}/item-tracking", s.handleUntrackSessionItem, personOnly()),
		fn("GET /api/agent-sessions/{id}/link", s.handleGetSessionLink, workspaceRole(viewer, sessionWorkspace("id"))),
		fn("GET /api/agent-sessions/{id}/answer", s.handleGetAgentSessionAnswer, workspaceRole(viewer, sessionWorkspace("id"))),
		// Per-session viewer checks happen in the handler, one id at a time.
		fn("GET /api/agent-sessions/links", s.handleGetSessionLinks, signedIn()),
		// A session starting over in a new native session reads its own conversation here.
		agent(fn("GET /api/agent-sessions/{id}/conversation", s.handleGetAgentSessionConversation, workspaceRole(viewer, sessionWorkspace("id")))),
		agent(fn("GET /api/agent-sessions/{id}/subagents/{taskId}", s.handleGetAgentSubagentTranscript, workspaceRole(viewer, sessionWorkspace("id")))),
		// Files outside the workspace that only the answer names need Member (in handler).
		fn("GET /api/agent-sessions/{id}/files/read", s.handleReadSessionFile, workspaceRole(viewer, sessionWorkspace("id"))),
		fn("GET /api/agent-sessions/{id}/files/download", s.handleDownloadSessionFile, workspaceRole(viewer, sessionWorkspace("id"))),
		fn("POST /api/agent-sessions/{id}/files/download-link", s.handleMintSessionFileDownloadLink, workspaceRole(viewer, sessionWorkspace("id"))),
		fn("GET /api/agent-sessions/{id}/files/diff", s.handleReadSessionFileDiff, workspaceRole(viewer, sessionWorkspace("id"))),
		fn("GET /api/agent-sessions/{id}/frames", s.handleListSessionFrames, workspaceRole(viewer, sessionWorkspace("id"))),
		fn("GET /api/agent-sessions/{id}/frames/{frameId}/image", s.handleSessionFrameImage, workspaceRole(viewer, sessionWorkspace("id"))),
		// A background task's output and command line: members (redacted on the device).
		fn("GET /api/agent-sessions/{id}/background-tasks/{taskId}/output", s.handleReadBackgroundTaskOutput, workspaceRole(member, sessionWorkspace("id"))),
		agent(fn("POST /api/agent-sessions", s.handleCreateAgentSession, inHandler())),
		// Members control their own sessions; maintainers anyone's (in handler).
		agent(fn("POST /api/agent-sessions/{id}/messages", s.handleSendAgentSessionMessage, workspaceRole(member, sessionWorkspace("id")))),
		agent(fn("POST /api/agent-sessions/{id}/cancel", s.handleCancelAgentSession, workspaceRole(member, sessionWorkspace("id")))),
		fn("POST /api/agent-sessions/{id}/background-tasks/{taskId}/stop", s.handleStopBackgroundTask, workspaceRole(member, sessionWorkspace("id"))),
		fn("POST /api/agent-sessions/{id}/goal", s.handleControlSessionGoal, workspaceRole(member, sessionWorkspace("id"))),
		agent(fn("GET /api/agent-sessions/{id}/work", s.handleListSessionWork, workspaceRole(member, sessionWorkspace("id")))),
		fn("POST /api/agent-sessions/{id}/work", s.handleCreateSessionWork, workspaceRole(member, sessionWorkspace("id"))),
		fn("POST /api/agent-sessions/{id}/work/operations", s.handleControlSessionWork, workspaceRole(member, sessionWorkspace("id"))),

		// Installing a worker reads these before it has any credential.
		fn("GET /api/worker/release", s.handleWorkerRelease, publicRoute()),
		fn("GET /api/worker/install.ps1", s.handleWindowsInstallScript, publicRoute()),
		fn("GET /api/worker/packages/{file}", s.handleWorkerPackage, publicRoute()),
		fn("GET /api/worker/packages/latest/{file}", s.handleLatestWorkerPackage, publicRoute()),
		fn("POST /api/daemon/pair", s.handleDaemonPair, publicRoute()),
		fn("POST /api/daemon/attachment-previews", s.handlePushAttachmentPreview, daemonProtocol()),
		fn("POST /api/daemon/chats/sync", s.handleDaemonSyncChats, daemonProtocol()),
		fn("GET /api/daemon/chats/running", s.handleDaemonRunningChats, daemonProtocol()),
		fn("GET /api/daemon/chats/digests", s.handleDaemonChatDigests, daemonProtocol()),
		fn("GET /api/daemon/session-work", s.handleDeviceWork, daemonProtocol()),
		fn("POST /api/daemon/session-work", s.handleDeviceWork, daemonProtocol()),
		fn("POST /api/daemon/sessions/{id}/work-fire", s.handleWorkFire, daemonProtocol()),
		fn("POST /api/daemon/sessions/{id}/timer-fire", s.handleDaemonTimerFire, daemonProtocol()),
		fn("POST /api/daemon/sessions/{id}/session-tokens", s.handleDaemonSessionToken, daemonProtocol()),
		fn("POST /api/daemon/skill-repository-fetches/{id}", s.handleDaemonSkillRepositoryUpload, daemonProtocol()),
		fn("GET /api/daemon/repository-tool-archives/{id}", s.handleDaemonRepositoryToolArchive, daemonProtocol()),
		fn("GET /api/daemon/ws", s.handleDaemonWebSocket, daemonProtocol()),
	}
	routes = append(routes, assistantRoutes(routes, fn, s)...)
	if s.options.EnableDevReset {
		routes = append(routes, fn("POST /api/dev/reset-demo", s.handleDevResetDemo, adminOnly()))
	}
	return routes
}

// assistantRoutes are a person's assistants (DEV-191): the list, creating
// and deleting one, and for every /api/personal-agent/… route the same
// handler at /api/assistants/{assistant}/…. The /api/personal-agent routes
// stay as the alias of the person's default assistant (personalAgentOf)
// until the web uses assistant ids; then they go.
func assistantRoutes(routes []route, fn func(string, http.HandlerFunc, accessRule) route, s *Server) []route {
	out := []route{
		fn("GET /api/assistants", s.handleListAssistants, personOnly()),
		fn("POST /api/assistants", s.handleCreateAssistant, personOnly()),
		fn("GET /api/assistants/{assistant}", s.handlePersonalAgentOverview, assistantOwner()),
		fn("GET /api/assistants/{assistant}/composer-skills", s.handleAssistantComposerSkills, assistantOwner()),
		fn("PATCH /api/assistants/{assistant}", s.handleUpdateAssistant, assistantOwner()),
		fn("DELETE /api/assistants/{assistant}", s.handleDeleteAssistant, assistantOwner()),
	}
	for _, alias := range routes {
		method, path, _ := strings.Cut(alias.pattern, " ")
		rest, ok := strings.CutPrefix(path, "/api/personal-agent/")
		if !ok {
			continue
		}
		out = append(out, route{pattern: method + " /api/assistants/{assistant}/" + rest, handler: alias.handler, rule: assistantOwner()})
	}
	return out
}

// guard evaluates the route's rule before the handler and caches the scope
// for the handler's own checks.
func (s *Server) guard(rule accessRule, handler http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		actor := actorFromContext(r.Context())
		if actor.Kind != "" {
			scope, err := s.scopeFor(r.Context(), actor)
			if err != nil {
				writeError(w, http.StatusInternalServerError, "resolve access")
				return
			}
			r = r.WithContext(contextWithScope(r.Context(), scope))
		}
		r = r.WithContext(context.WithValue(r.Context(), guardedRecordsKey{}, &guardedRecords{}))
		if !rule.check(s, w, r) {
			return
		}
		handler.ServeHTTP(w, r)
	})
}
