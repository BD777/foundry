package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"

	"github.com/foundry-dev/foundry/apps/server/internal/permission"
	"github.com/foundry-dev/foundry/apps/server/internal/personalagent"
	"github.com/foundry-dev/foundry/apps/server/internal/personalagent/assistant"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// The Personal Agent's MCP tools (docs/personal-agent.md §5): each resolves
// the calling conversation's scope (paScope), hands its arguments to the
// assistant (personalagent/assistant) and answers what it returns.

// personalAgentMCPTools are the Personal Agent's own tools
// (docs/personal-agent.md §5): only a personal_agent session lists them.
var personalAgentMCPTools = map[string]bool{
	"get_workspace":        true,
	"find_in_projects":     true,
	"create_workspace":     true,
	"update_workspace":     true,
	"archive_workspace":    true,
	"remove_device":        true,
	"remember":             true,
	"update_rules":         true,
	"list_tasks":           true,
	"update_list":          true,
	"dispatch_item":        true,
	"cancel_item_dispatch": true,
	"read_list":            true,
	"read_memory":          true,
	"list_computers":       true,
	"needs_you":            true,
	"assistant_settings":   true,
	"assistant_channels":   true,
}

// workspaceItemMCPTools are the assistant's item tools that a session the
// person started in a workspace also has (itemScope): it reads the person's
// whole ledger and changes only the items homed in its workspace, so the
// assistant and such a session keep the same ledger, at different reach.
var workspaceItemMCPTools = map[string]bool{"read_list": true, "update_list": true}

// errNoItemTools refuses the item tools to a session that keeps no items.
var errNoItemTools = &statusError{http.StatusForbidden, errors.New("read_list and update_list are for the person's assistant and the sessions the person started in a workspace; an Issue's sessions, verifiers and the assistant's helpers do not keep the person's items")}

// itemScope is the scope of the item tools (read_list, update_list): the
// assistant's in its own conversation (paScope), else that of a session the
// person started in a workspace (assistant.WorkspaceScopeFor), which changes
// only that workspace's items. A session another session started counts,
// as it acts for the same person (agentScope); a session in an Issue, a
// verifier and the assistant's helpers with what they start do not.
func (s *Server) itemScope(ctx context.Context, actor Actor) (assistant.Scope, error) {
	scope, err := s.paScope(ctx, actor)
	if !errors.Is(err, assistant.ErrNotAssistant) {
		return scope, err
	}
	if !actor.Agent() {
		return assistant.Scope{}, err
	}
	session, err := s.store.GetAgentSessionRecord(ctx, actor.Identity.SessionID)
	if err != nil {
		return assistant.Scope{}, errNoItemTools
	}
	if session.CreatedByUserID == "" || session.Role != "" || session.IssueID != "" || session.Source == store.SessionSourceVerification {
		return assistant.Scope{}, errNoItemTools
	}
	access, err := permission.Resolve(ctx, s.store, session)
	if err != nil {
		return assistant.Scope{}, err
	}
	if access.Applicable {
		return assistant.Scope{}, errNoItemTools
	}
	return s.assistant.WorkspaceScopeFor(ctx, session.CreatedByUserID, session.ID, session.WorkspaceID, session.Input)
}

// assistantWithheldMCPTools are tools the assistant does not get (§5): work
// needing a device's resources or Feishu events goes to a session in a
// project there.
var assistantWithheldMCPTools = map[string]bool{
	"acquire_resource": true, "operate_resource": true, "release_resource": true, "resource_status": true,
	"feishu_events": true,
}

// workspaceLifecycle is what the assistant's writes apply: the same
// service functions the REST routes call (workspace_lifecycle.go).
type workspaceLifecycle interface {
	CreateWorkspace(ctx context.Context, actor WorkspaceActor, request WorkspaceCreateRequest) (store.WorkspaceProjection, error)
	UpdateWorkspaceDetails(ctx context.Context, actor WorkspaceActor, workspaceID string, details WorkspaceDetails) (store.WorkspaceProjection, error)
	ChangeWorkspaceSkills(ctx context.Context, actor WorkspaceActor, workspaceID string, add, remove []string) ([]store.WorkspaceSkillBinding, error)
	ChangeWorkspaceConnectors(ctx context.Context, actor WorkspaceActor, workspaceID string, add, remove []string) (store.WorkspaceExternalAccounts, error)
	ArchiveWorkspace(ctx context.Context, actor WorkspaceActor, workspaceID string) (store.WorkspaceProjection, error)
	RestoreWorkspace(ctx context.Context, actor WorkspaceActor, workspaceID string) (store.WorkspaceProjection, error)
}

// lifecycleFor is the lifecycle a server applies; package tests override it
// per Server instance via Server.testLifecycle so parallel tests stay isolated.
var lifecycleFor = func(s *Server) workspaceLifecycle {
	if s.testLifecycle != nil {
		return s.testLifecycle
	}
	return s
}

// refuse is personalagent.Refuse: a refusal of kind with status.
func refuse(kind string, status int, format string, args ...any) error {
	return personalagent.Refuse(kind, status, format, args...)
}

// invalid refuses a request whose arguments are wrong (400).
func invalid(format string, args ...any) error { return personalagent.Invalid(format, args...) }

// assistantTool runs one of the assistant's write tools
// (assistant.RunWrite) for the calling conversation.
func (s *Server) assistantTool(call mcpCall, tool string) (string, error) {
	ctx := call.r.Context()
	scope, err := s.paScope(ctx, call.actor)
	if err != nil {
		return "", err
	}
	answer, err := s.assistant.RunTool(ctx, scope, tool, call.args)
	if err != nil {
		return "", err
	}
	return encodeJSON(answer)
}

func (s *Server) createWorkspaceForMCP(call mcpCall) (string, error) {
	return s.assistantTool(call, "create_workspace")
}

func (s *Server) updateWorkspaceForMCP(call mcpCall) (string, error) {
	return s.assistantTool(call, "update_workspace")
}

func (s *Server) archiveWorkspaceForMCP(call mcpCall) (string, error) {
	return s.assistantTool(call, "archive_workspace")
}

func (s *Server) removeDeviceForMCP(call mcpCall) (string, error) {
	return s.assistantTool(call, "remove_device")
}

func (s *Server) rememberForMCP(call mcpCall) (string, error) {
	return s.assistantTool(call, "remember")
}

func (s *Server) updateRulesForMCP(call mcpCall) (string, error) {
	return s.assistantTool(call, "update_rules")
}

// itemVerifierScope admits a standalone verifier to read the item it was
// started to check and record a verdict for it. Issue verifiers keep their own scope.
func (s *Server) itemVerifierScope(ctx context.Context, actor Actor) (assistant.Scope, bool, error) {
	if !actor.Agent() {
		return assistant.Scope{}, false, errNoItemTools
	}
	session, err := s.store.GetAgentSessionRecord(ctx, actor.Identity.SessionID)
	if err != nil || session.Source != store.SessionSourceVerification {
		return assistant.Scope{}, false, errNoItemTools
	}
	if session.IssueID != "" || session.CreatedByUserID == "" {
		return assistant.Scope{}, true, errNoItemTools
	}
	item, err := s.store.PersonalAgentItemForVerifier(ctx, session.CreatedByUserID, session.ID)
	if err != nil {
		return assistant.Scope{}, true, errNoItemTools
	}
	scope, err := s.assistant.WorkspaceScopeFor(ctx, session.CreatedByUserID, session.ID, session.WorkspaceID, session.Input)
	if err != nil {
		return assistant.Scope{}, true, err
	}
	agent, err := s.store.GetAssistant(ctx, item.AssistantID)
	scope.Agent, scope.ItemID, scope.VerifyOnly = agent, item.ID, true
	return scope, true, err
}

// updateListForMCP is update_list, for the assistant or a workspace session
// (itemScope).
func (s *Server) updateListForMCP(call mcpCall) (string, error) {
	ctx := call.r.Context()
	scope, verifier, err := s.itemVerifierScope(ctx, call.actor)
	if !verifier {
		scope, err = s.itemScope(ctx, call.actor)
	}
	if err != nil {
		return "", err
	}
	answer, err := s.assistant.RunTool(ctx, scope, "update_list", call.args)
	if err != nil {
		return "", err
	}
	return encodeJSON(answer)
}

func (s *Server) listTasksForMCP(call mcpCall) (string, error) {
	ctx := call.r.Context()
	scope, err := s.paScope(ctx, call.actor)
	if err != nil {
		return "", err
	}
	tasks, err := s.assistant.ListTasks(ctx, scope, mcpArgList(call.args, "status"))
	if err != nil {
		return "", err
	}
	return encodeJSON(tasks)
}

func (s *Server) getWorkspaceForMCP(call mcpCall) (string, error) {
	ctx := call.r.Context()
	scope, err := s.paScope(ctx, call.actor)
	if err != nil {
		return "", err
	}
	answer, err := s.assistant.GetWorkspace(ctx, scope, mcpArgString(call.args, "workspaceId"), mcpArgList(call.args, "include"))
	if err != nil {
		return "", err
	}
	return encodeJSON(answer)
}

// findInProjectsForMCP is find_in_projects (assistant.FindInProjects).
func (s *Server) findInProjectsForMCP(call mcpCall) (string, error) {
	ctx := call.r.Context()
	scope, err := s.paScope(ctx, call.actor)
	if err != nil {
		return "", err
	}
	answer, err := s.assistant.FindInProjects(ctx, scope, mcpArgString(call.args, "query"), mcpArgNumber(call.args, "offset", 0), mcpArgNumber(call.args, "limit", 0))
	if err != nil {
		return "", err
	}
	return encodeJSON(answer)
}

// readListForMCP is read_list (assistant.ReadList), for the assistant or a
// workspace session (itemScope).
func (s *Server) readListForMCP(call mcpCall) (string, error) {
	ctx := call.r.Context()
	scope, verifier, err := s.itemVerifierScope(ctx, call.actor)
	if !verifier {
		scope, err = s.itemScope(ctx, call.actor)
	}
	if err != nil {
		return "", err
	}
	answer, err := s.assistant.ReadList(ctx, scope, call.args)
	if err != nil {
		return "", err
	}
	return encodeJSON(answer)
}

// readMemoryForMCP is read_memory (assistant.ReadMemory).
func (s *Server) readMemoryForMCP(call mcpCall) (string, error) {
	ctx := call.r.Context()
	scope, err := s.paScope(ctx, call.actor)
	if err != nil {
		return "", err
	}
	answer, err := s.assistant.ReadMemory(ctx, scope, mcpArgString(call.args, "query"), mcpArgNumber(call.args, "offset", 0), mcpArgNumber(call.args, "limit", 0))
	if err != nil {
		return "", err
	}
	return encodeJSON(answer)
}

// listComputersForMCP is list_computers (assistant.ListComputers).
func (s *Server) listComputersForMCP(call mcpCall) (string, error) {
	ctx := call.r.Context()
	scope, err := s.paScope(ctx, call.actor)
	if err != nil {
		return "", err
	}
	return s.assistant.ListComputers(ctx, scope)
}

// dispatchItemForMCP is dispatch_item (assistant.DispatchItem): a session it
// names must be one the caller may control.
func (s *Server) dispatchItemForMCP(call mcpCall) (string, error) {
	ctx := call.r.Context()
	scope, err := s.paScope(ctx, call.actor)
	if err != nil {
		return "", err
	}
	if _, legacy := call.args["executionChoice"]; legacy {
		return "", retiredModelSelection()
	}
	fact, err := s.relayPersonQuoteFact(ctx, call.actor, call.args)
	if err != nil {
		return "", err
	}
	if fact != "" {
		raw, err := json.Marshal(withPersonQuoteFact(mcpArgString(call.args, "prompt"), fact))
		if err != nil {
			return "", err
		}
		call.args["prompt"] = raw
	}
	delete(call.args, "personQuote")
	if err := validateModelChoiceReason(mcpArgString(call.args, "modelChoiceReason")); err != nil {
		return "", err
	}
	op, err := s.assistant.DispatchItem(ctx, scope, call.args, func(sessionID string) (store.AgentSession, error) {
		return s.controlledSession(ctx, call.actor, sessionID, "continue")
	}, func(input store.CreateAgentSessionInput) (*store.ModelLaunchBinding, error) {
		if err := s.chooseLaunchedModel(ctx, call.actor, &input); err != nil {
			return nil, err
		}
		workspace, err := s.store.GetWorkspace(ctx, input.WorkspaceID)
		if err != nil {
			return nil, err
		}
		accounts, err := s.workspaceAccounts(ctx, workspace, scope.Agent.UserID)
		if err != nil {
			return nil, err
		}
		var fingerprint string
		for _, account := range accounts {
			if account.agent.ID == input.AgentID {
				fingerprint = account.agent.ProfileFingerprint
				break
			}
		}
		return &store.ModelLaunchBinding{DeviceID: workspace.DeviceID, AgentID: input.AgentID, ProfileID: input.ProfileID,
			ProfileFingerprint: fingerprint, Runtime: input.Provider, Model: input.Model, Effort: input.Effort(), Reason: input.ModelChoiceReason}, nil
	})
	if err != nil {
		return "", err
	}
	preview := helperPreview{}
	if binding := op.Binding; binding != nil {
		preview = helperPreview{Account: binding.ProfileID, Runtime: binding.Runtime, Model: binding.Model, Effort: binding.Effort, Reason: binding.Reason}
	} else if op.SnapshotID != "" {
		if snapshot, err := s.store.GetPersonalAgentRunSnapshot(ctx, scope.Agent.ID, op.SnapshotID); err == nil {
			preview = helperPreview{Account: snapshot.ProfileID, Runtime: snapshot.Runtime, Model: snapshot.Model,
				Effort: snapshot.Effort, Reason: snapshot.SelectionReason}
		}
	}
	state, started, note := dispatchDelivery(op)
	return encodeJSON(struct {
		store.PersonalAgentOperation
		Helper         helperPreview `json:"helper"`
		DeliveryState  string        `json:"deliveryState"`
		SessionStarted bool          `json:"sessionStarted"`
		DeliveryNote   string        `json:"deliveryNote,omitempty"`
	}{op, preview, state, started, note})
}

// dispatchDelivery says how far a captured step got: queued (no session
// yet), waiting (no session yet, for a named reason), started (a session took
// it) or its settled status (failed, cancelled, review).
func dispatchDelivery(op store.PersonalAgentOperation) (string, bool, string) {
	switch {
	case op.SessionID != "":
		return "started", true, ""
	case op.Status == "pending" || op.Status == "dispatching":
		return "queued", false, "Registered only: no helper session has started yet, and nothing runs until Foundry delivers it in the background. A change to the item's text, time, status, home workspace or mode before then cancels it; plan progress and nextAction do not. If it stalls, fails or is cancelled, the conversation following this item is told."
	case op.Status == "waiting":
		return "waiting", false, "Registered and waiting (" + op.Reason + "): no helper session has started yet. If it keeps waiting, fails or is cancelled, the conversation following this item is told."
	default:
		return op.Status, false, ""
	}
}

// helperPreview reports the captured account, model, effort and reason.
type helperPreview struct {
	// Account is the account's profile id, not its sign-in name (an email
	// the assistant must not repeat).
	Account     string `json:"account,omitempty"`
	Runtime     string `json:"runtime,omitempty"`
	Model       string `json:"model,omitempty"`
	Effort      string `json:"effort,omitempty"`
	Reason      string `json:"reason,omitempty"`
	Unavailable string `json:"unavailable,omitempty"`
	Note        string `json:"note,omitempty"`
}

func (s *Server) cancelPendingDispatchForMCP(call mcpCall) (string, error) {
	scope, e := s.paScope(call.r.Context(), call.actor)
	if e != nil {
		return "", e
	}
	var input struct {
		OperationID string `json:"operationId"`
		Revision    int64  `json:"revision"`
	}
	if e = assistant.DecodeArgs(call.args, &input); e != nil {
		return "", e
	}
	op, e := s.store.CancelPendingPersonalAgentOperation(call.r.Context(), scope.Agent.ID, input.OperationID, input.Revision)
	if e != nil {
		return "", e
	}
	return encodeJSON(op)
}
