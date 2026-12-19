package httpapi

import (
	"bytes"
	"cmp"
	"context"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/dispatchtiming"
	"github.com/foundry-dev/foundry/apps/server/internal/modeladmission"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
	"github.com/foundry-dev/foundry/apps/server/internal/textcut"
	"github.com/google/uuid"
)

// The Foundry tools over MCP's Streamable HTTP (POST /api/mcp): one catalog
// (mcp_tools.json) and one policy for every caller, whether the stdio bridge
// `foundry mcp` and the `foundry` CLI on a device (packages/worker
// foundry-mcp.ts, foundry-client.ts) or a remote MCP client. Callers
// authenticate as on any route: a session token acts as the account that
// started its session, its role narrowing the tools (mcpToolAvailability);
// a device credential or a signed-in person acts as that account. Each tool
// checks the caller's reach itself. Responses are plain JSON-RPC over HTTP;
// long waits are server-side polls bounded by maxMCPWaitMs.

const mcpProtocolVersion = "2025-06-18"

const (
	defaultMCPResultBytes = 12_000
	maxMCPResultBytes     = 32_000
	minMCPResultBytes     = 1_000
)

// mcpProtocolVersions are the Streamable HTTP revisions this endpoint serves;
// initialize echoes the client's requested one when it is listed here.
var mcpProtocolVersions = []string{"2025-06-18", "2025-03-26", "2024-11-05"}

type mcpRequest struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id"`
	Method  string          `json:"method"`
	Params  json.RawMessage `json:"params"`
}

// remoteMCPTools is the Foundry tool catalog: one definition with typed
// input schemas, kept beside the handlers that implement it.
//
//go:embed mcp_tools.json
var remoteMCPToolsJSON []byte

type mcpTool struct {
	name       string
	definition json.RawMessage
	// readOnly: the tool changes nothing (MCP's readOnlyHint annotation).
	readOnly bool
	// summary and limits tell people what the tool gives an agent (the
	// foundry skill's page); agents never see them.
	summary string
	limits  []string
	// maxBytes raises or lowers the tools/call text budget. Zero uses the
	// default; values are clamped to minMCPResultBytes..maxMCPResultBytes.
	maxBytes int
}

// mcpToolPeopleFields are the catalog's fields for people, kept beside each
// definition and left out of what agents are sent.
var mcpToolPeopleFields = []string{"summary", "limits", "maxBytes"}

var remoteMCPTools = func() []mcpTool {
	var definitions []json.RawMessage
	if err := json.Unmarshal(remoteMCPToolsJSON, &definitions); err != nil {
		panic("mcp_tools.json: " + err.Error())
	}
	tools := make([]mcpTool, len(definitions))
	for index, definition := range definitions {
		var named struct {
			Name        string `json:"name"`
			Annotations struct {
				ReadOnlyHint bool `json:"readOnlyHint"`
			} `json:"annotations"`
			Summary  string   `json:"summary"`
			Limits   []string `json:"limits"`
			MaxBytes int      `json:"maxBytes"`
		}
		if err := json.Unmarshal(definition, &named); err != nil || named.Name == "" {
			panic(fmt.Sprintf("mcp_tools.json: tool %d has no name", index))
		}
		var fields map[string]json.RawMessage
		if err := json.Unmarshal(definition, &fields); err != nil {
			panic("mcp_tools.json: " + named.Name + ": " + err.Error())
		}
		for _, field := range mcpToolPeopleFields {
			delete(fields, field)
		}
		forAgents, err := json.Marshal(fields)
		if err != nil {
			panic("mcp_tools.json: " + named.Name + ": " + err.Error())
		}
		tools[index] = mcpTool{named.Name, forAgents, named.Annotations.ReadOnlyHint, named.Summary, named.Limits, named.MaxBytes}
	}
	return tools
}()

// clarificationMCPTools are the tools an Issue's clarification may call:
// it only reads sessions. The worker grants it the same ones
// (session-roles.ts clarificationFoundryTools).
var clarificationMCPTools = map[string]bool{"list_sessions": true, "read_context": true}

// Publishing changes the person’s shared library, outside an Issue’s candidate.
var skillPublicationToolNames = []string{"publish_skill"}

// mcpToolAvailability decides which tools a caller may call; tools/list
// shows exactly those. A session's role narrows its tools: an Issue's
// clarification only reads sessions, a verifier only calls the tools that
// change nothing, and only an Issue's execution asks the person. Reach is
// still checked per call.
func (s *Server) mcpToolAvailability(ctx context.Context, actor Actor) func(name string) error {
	if actor.CommandLease() != "" {
		return func(name string) error {
			if !commandLeaseTools[name] {
				return &statusError{http.StatusForbidden, errors.New(name + " is not available to a lease's command token: it operates, reads and releases its lease")}
			}
			return nil
		}
	}
	role, verifier, inIssue := s.mcpCallerRole(ctx, actor)
	if s.mcpCallerPrivate(ctx, actor) {
		return privateMCPToolAvailability(role, inIssue)
	}
	itemVerifier := false
	if verifier && !inIssue {
		_, _, err := s.itemVerifierScope(ctx, actor)
		itemVerifier = err == nil
	}
	return func(name string) error {
		if issueMCPTools[name] && !issuesEnabled {
			return &statusError{http.StatusForbidden, errors.New("Issues are turned off on this Foundry server: " + name + " is not available")}
		}
		if itemVerifier && workspaceItemMCPTools[name] {
			return nil // Its handlers scope the read and verdict to its linked item.
		}
		if (inIssue || verifier) && workspaceItemMCPTools[name] && role != store.AgentSessionRolePersonalAgent {
			return errNoItemTools
		}
		if inIssue && issuesMCPTools[name] {
			return &statusError{http.StatusForbidden, errors.New(name + " is not available to an Issue's own sessions: the person creates and changes Issues in Foundry")}
		}
		if err := mcpToolAllowedInScope(role, verifier, inIssue, name); err != nil {
			return err
		}
		return nil
	}
}

// mcpCallerRole is the role, verifier flag and Issue binding of the caller's
// session (all zero for a person or a device).
func (s *Server) mcpCallerRole(ctx context.Context, actor Actor) (string, bool, bool) {
	if actor.Agent() {
		if session, err := s.store.GetAgentSessionRecord(ctx, actor.Identity.SessionID); err == nil {
			return s.assistant.SessionRole(ctx, session), session.Source == store.SessionSourceVerification, session.IssueID != ""
		}
	}
	return "", false, false
}

// mcpCallerPrivate reports whether the caller is a private chat's own
// session (store.AgentSession.Private). A session that cannot be read is
// taken for one: it gets the read-only tools, never all of them.
func (s *Server) mcpCallerPrivate(ctx context.Context, actor Actor) bool {
	if !actor.Agent() {
		return false
	}
	if s.privateActor(actor) {
		return true
	}
	session, err := s.store.GetAgentSessionSummary(ctx, actor.Identity.SessionID)
	return err != nil || session.Private
}

// privateMCPToolAvailability is a private chat's tools: only those that change
// nothing, less what a verifier is denied too, and no item tools. It writes
// nothing anyone else could read.
func privateMCPToolAvailability(role string, inIssue bool) func(name string) error {
	return func(name string) error {
		if workspaceItemMCPTools[name] || !readOnlyMCPTool(name) {
			return &statusError{http.StatusForbidden, errors.New(name + " is not available in a private chat: it only reads")}
		}
		return mcpToolAllowedInScope(role, true, inIssue, name)
	}
}

// mcpToolAllowed is the rule mcpToolAvailability applies to a session of
// one role ("" for a chat, the sessions agents start and people at a shell).
func mcpToolAllowed(role string, verifier bool, name string) error {
	return mcpToolAllowedInScope(role, verifier, false, name)
}

func mcpToolAllowedInScope(role string, verifier, inIssue bool, name string) error {
	if role == store.AgentSessionRoleIssueClarification && !clarificationMCPTools[name] {
		return &statusError{http.StatusForbidden, errors.New(name + " is not available to an Issue's clarification: it reads sessions with list_sessions and read_context")}
	}
	if verifier && !readOnlyMCPTool(name) {
		return &statusError{http.StatusForbidden, errors.New(name + " is not available to a verifier")}
	}
	if (inIssue || role == store.AgentSessionRoleIssueExecution) && slices.Contains(skillPublicationToolNames, name) {
		return &statusError{http.StatusForbidden, errors.New("an Issue session cannot publish to the shared skill library")}
	}
	if repositorySourceMCPTools[name] && (verifier || role == store.AgentSessionRoleIssueExecution || role == store.AgentSessionRoleIssueClarification) {
		return &statusError{http.StatusForbidden, errors.New(name + " is not available here: only the person's own chats and assistant change where their skill repositories are read")}
	}
	if (connectorInstanceMCPTools[name] || connectorPackageMCPTools[name] || edgeAccessMCPTools[name] || modelGuideMCPTools[name]) && (verifier || role == store.AgentSessionRoleIssueExecution || role == store.AgentSessionRoleIssueClarification) {
		return &statusError{http.StatusForbidden, errors.New(name + " is not available to Issue, clarification or verifier sessions")}
	}
	if modelProviderMCPTools[name] && (verifier || role == store.AgentSessionRoleIssueExecution || role == store.AgentSessionRoleIssueClarification) {
		return &statusError{http.StatusForbidden, errors.New(name + " is not available here: only the person's own chats and assistant manage their model providers")}
	}
	if name == "ask_person" && role != store.AgentSessionRoleIssueExecution {
		return &statusError{http.StatusForbidden, errors.New("only an Issue's execution can ask the person")}
	}
	if personalAgentMCPTools[name] && role != store.AgentSessionRolePersonalAgent && !(workspaceItemMCPTools[name] && role == "") {
		return &statusError{http.StatusForbidden, errors.New(name + " is only available to the person's assistant")}
	}
	if assistantWithheldMCPTools[name] && role == store.AgentSessionRolePersonalAgent {
		return &statusError{http.StatusForbidden, errors.New(name + " is not available to the person's assistant")}
	}
	if issuesMCPTools[name] && role != "" {
		return &statusError{http.StatusForbidden, errors.New(name + " is for the person's own chats and the sessions they start: an Issue, a verifier and the assistant do not create or change Issues with it")}
	}
	if foundrySettingsMCPTools[name] && role != "" {
		return &statusError{http.StatusForbidden, errors.New(name + " is for the person's own chats and the sessions they start: an Issue, a verifier and the assistant do not change Foundry settings with it (the assistant has assistant_settings)")}
	}
	return nil
}

func (s *Server) mcpToolsFor(ctx context.Context, actor Actor) []json.RawMessage {
	available := s.mcpToolAvailability(ctx, actor)
	role, _, _ := s.mcpCallerRole(ctx, actor)
	tools := []json.RawMessage{}
	for _, tool := range remoteMCPTools {
		if !legacyModelTool(tool.name) && available(tool.name) == nil {
			tools = append(tools, mcpNativeToolDefinition(tool, role))
		}
	}
	return tools
}

func knownMCPTool(name string) bool {
	for _, tool := range remoteMCPTools {
		if tool.name == name {
			return true
		}
	}
	return false
}

func readOnlyMCPTool(name string) bool {
	for _, tool := range remoteMCPTools {
		if tool.name == name {
			return tool.readOnly
		}
	}
	return false
}

func (s *Server) handleMCP(w http.ResponseWriter, r *http.Request) {
	arrived := time.Now()
	// Session tokens reach this route (marked agent in routeTable); each tool checks
	// the actor's reach itself.
	if r.Method != http.MethodPost {
		writeError(w, http.StatusMethodNotAllowed, "POST required")
		return
	}
	var request mcpRequest
	if !decodeJSONRequest(w, r, &request) {
		return
	}
	// Notifications (no id) such as notifications/initialized take no reply.
	if len(request.ID) == 0 || string(request.ID) == "null" {
		w.WriteHeader(http.StatusAccepted)
		return
	}
	switch request.Method {
	case "initialize":
		var params struct {
			ProtocolVersion string `json:"protocolVersion"`
		}
		_ = json.Unmarshal(request.Params, &params)
		version := mcpProtocolVersion
		for _, supported := range mcpProtocolVersions {
			if params.ProtocolVersion == supported {
				version = supported
			}
		}
		s.writeMCPResult(w, request.ID, map[string]any{
			"protocolVersion": version,
			"capabilities":    map[string]any{"tools": map[string]any{}},
			"serverInfo":      map[string]any{"name": "foundry", "version": "0.1.0"},
			"instructions":    s.mcpInstructionsForRequest(r.Context(), r, actorFromContext(r.Context())),
		})
	case "ping":
		s.writeMCPResult(w, request.ID, map[string]any{})
	case "tools/list":
		s.writeMCPResult(w, request.ID, map[string]any{"tools": s.mcpToolsForRequest(r.Context(), r, actorFromContext(r.Context()))})
	case "tools/call":
		var params struct {
			Name      string                     `json:"name"`
			Arguments map[string]json.RawMessage `json:"arguments"`
		}
		if err := json.Unmarshal(request.Params, &params); err != nil {
			s.writeMCPError(w, request.ID, -32602, "invalid params")
			return
		}
		actor := actorFromContext(r.Context())
		owner, link := s.dispatchTiming.Active(actor.Identity.SessionID)
		if actor.Agent() && actor.CommandLease() == "" && owner != "" {
			name := params.Name
			if _, known := mcpToolHandlers[name]; !known && name != foundryToolsMetaName {
				name = "unknown"
			}
			callID := uuid.NewString()
			s.dispatchTiming.Record(owner, link, dispatchtiming.Point{Phase: "mcp.arrival", At: arrived, Reason: name, RequestID: callID}, false)
			counter := &timingResponseWriter{ResponseWriter: w}
			w = counter
			defer func() {
				p := dispatchtiming.Mark("mcp.result")
				p.Bytes, p.Reason, p.RequestID = &counter.bytes, name, callID
				s.dispatchTiming.Record(owner, link, p, false)
			}()
			r = r.WithContext(context.WithValue(r.Context(), mcpTimingKey{}, mcpTimingCall{owner, link, callID}))
		}
		budgetName, budgetArgs := params.Name, params.Arguments
		var (
			content []any
			err     error
		)
		if params.Name == foundryToolsMetaName {
			budgetName, budgetArgs, content, err = s.executeFoundryToolsMeta(r, actor, params.Arguments)
		} else {
			content, err = s.executeMCPToolContent(r, params.Name, params.Arguments)
		}
		// A session holding resources hears what happens to them with
		// whatever tool it calls next.
		notices := s.resourceNoticeContent(r.Context(), actor)
		if err != nil {
			status, message := cmp.Or(errorStatus(err), http.StatusConflict), err.Error()
			var structured interface{ mcpText() string }
			var admission *modeladmission.Refusal
			if errors.As(err, &admission) {
				message = modelAdmissionErrorText(admission)
			} else if errors.As(err, &structured) {
				message = structured.mcpText()
			}
			if status == http.StatusUnauthorized || status == http.StatusForbidden {
				s.writeMCPError(w, request.ID, -32600, message)
				return
			}
			// A failed tool call is a result the agent can read and act on.
			content := s.boundMCPResult(r.Context(), budgetName, budgetArgs, append([]any{map[string]any{"type": "text", "text": message}}, notices...))
			s.writeMCPResult(w, request.ID, map[string]any{
				"content": content,
				"isError": true,
			})
			return
		}
		s.writeMCPResult(w, request.ID, map[string]any{"content": s.boundMCPResult(r.Context(), budgetName, budgetArgs, append(content, notices...))})
	default:
		s.writeMCPError(w, request.ID, -32601, "method not found: "+request.Method)
	}
}

func mcpResultBudget(name string) int {
	budget := defaultMCPResultBytes
	for _, tool := range remoteMCPTools {
		if tool.name == name && tool.maxBytes > 0 {
			budget = tool.maxBytes
			break
		}
	}
	return min(max(budget, minMCPResultBytes), maxMCPResultBytes)
}

// boundMCPResult bounds a tool result for a model's context. A lease's
// command token is a command (scripts/remote-check.sh, remote-build.sh), not
// a model: it gets the whole result, within the operation's own limits
// (get_file 25 MB, run tails 128 KB per stream).
func (s *Server) boundMCPResult(ctx context.Context, name string, args map[string]json.RawMessage, content []any) []any {
	if actorFromContext(ctx).CommandLease() != "" {
		return content
	}
	return boundMCPResultContent(name, args, content)
}

// boundMCPResultContent keeps textual tool content within its declared
// budget. Image blocks are media attachments with their own resource limits;
// their payload is not part of the text-context budget. A cut always says the
// original size and how to continue, and the server logs the tool and size.
func boundMCPResultContent(name string, args map[string]json.RawMessage, content []any) []any {
	originalBytes := mcpTextContentBytes(content)
	budget := mcpResultBudget(name)
	if originalBytes <= budget {
		return content
	}
	hint := mcpResultContinuationHint(name, args)
	marker := fmt.Sprintf("\n\n…[truncated: this tool returned %d bytes of text; the budget is %d bytes. %s]", originalBytes, budget, hint)
	textBudget := budget - len(marker)
	if textBudget < 0 {
		textBudget = 0
	}
	result := make([]any, 0, len(content)+1)
	used := 0
	cutText := false
	for _, raw := range content {
		block, ok := raw.(map[string]any)
		if !ok || block["type"] != "text" {
			result = append(result, raw)
			continue
		}
		if cutText {
			continue
		}
		text, _ := block["text"].(string)
		if len(text) == 0 || used >= textBudget {
			continue
		}
		room := textBudget - used
		if len(text) > room {
			text = textcut.Prefix(text, room)
			used += len(text)
			if text != "" {
				copy := make(map[string]any, len(block))
				for key, value := range block {
					copy[key] = value
				}
				copy["text"] = text
				result = append(result, copy)
			}
			cutText = true
			continue
		}
		used += len(text)
		result = append(result, raw)
	}
	result = append(result, map[string]any{"type": "text", "text": marker})
	log.Printf("mcp: result truncated tool=%s originalBytes=%d budgetBytes=%d", name, originalBytes, budget)
	return result
}

func mcpTextContentBytes(content []any) int {
	total := 0
	for _, raw := range content {
		block, ok := raw.(map[string]any)
		if !ok || block["type"] != "text" {
			continue
		}
		text, _ := block["text"].(string)
		total += len(text)
	}
	return total
}

func mcpResultContinuationHint(name string, args map[string]json.RawMessage) string {
	switch name {
	case "list_session_work":
		return "Pass nextCursor (or offset) for the next page, lower limit, or narrow with status or itemSessionId."
	case "model_options":
		return "Pass nextCursor as cursor to read the next page."
	case "list_models":
		return "Pass nextOffset (or offset) for the next page, lower limit, or narrow with query."
	case "list_sessions":
		return "Pass nextCursor for the next page, lower limit, or narrow with workspaceId or parentSessionId."
	case "list_model_providers":
		return "Pass nextOffset for the next page, lower limit, or narrow with kind, runtime, deviceId or providerId."
	case "list_issues":
		return "Filter by status or open a single Issue with get_issue."
	case "read_context":
		return "Read one scope with a smaller maxBytes/limit, use after/before cursors, or filter events."
	case "list_resources":
		return "Set detailed=false, name type or deviceId, or inspect one instance."
	case "operate_resource":
		return "Run fewer actions, reduce max_image_dimension, lower tailBytes, or request one operation at a time."
	case "list_group_sessions":
		return "Read one session with get_session or read_context instead of the whole group."
	default:
		return "Narrow the request with the tool's filters or a smaller limit; use its cursor or offset when it returns one."
	}
}

// mcpCall is one tool call that passed preflight: the caller, the workspace
// the tool acts on and its arguments.
type mcpCall struct {
	r         *http.Request
	actor     Actor
	workspace string
	args      map[string]json.RawMessage
}

// mcpToolHandler runs a tool and answers its MCP content.
type mcpToolHandler func(s *Server, call mcpCall) ([]any, error)

// mcpTextTool is a tool that answers one text block.
func mcpTextTool(run func(s *Server, call mcpCall) (string, error)) mcpToolHandler {
	return func(s *Server, call mcpCall) ([]any, error) {
		text, err := run(s, call)
		if err != nil {
			return nil, err
		}
		return []any{map[string]any{"type": "text", "text": text}}, nil
	}
}

// mcpRequestTool is a text tool implemented on the request, the caller and
// the arguments.
func mcpRequestTool(run func(s *Server, r *http.Request, actor Actor, args map[string]json.RawMessage) (string, error)) mcpToolHandler {
	return mcpTextTool(func(s *Server, call mcpCall) (string, error) { return run(s, call.r, call.actor, call.args) })
}

// mcpToolHandlers implement the catalog in mcp_tools.json, one per tool.
var mcpToolHandlers = map[string]mcpToolHandler{
	"list_workspaces":  mcpTextTool((*Server).listWorkspacesForMCP),
	"list_resources":   mcpTextTool((*Server).listResourcesForMCP),
	"acquire_resource": mcpRequestTool((*Server).acquireResourceForMCP),
	"operate_resource": func(s *Server, call mcpCall) ([]any, error) {
		return s.operateResourceForMCP(call.r, call.actor, call.args)
	},
	"release_resource":    mcpRequestTool((*Server).releaseResourceForMCP),
	"resource_status":     mcpRequestTool((*Server).resourceStatusForMCP),
	"update_worker":       mcpTextTool((*Server).updateWorkerForMCP),
	"list_profiles":       mcpTextTool((*Server).listProfilesForMCP),
	"list_models":         mcpTextTool((*Server).listModelsForMCP),
	"model_options":       mcpTextTool((*Server).modelOptionsForMCP),
	"create_session":      mcpTextTool((*Server).createSessionForMCP),
	"list_sessions":       mcpTextTool((*Server).listSessionsForMCP),
	"list_group_sessions": mcpTextTool((*Server).listGroupSessionsForMCP),
	"get_session": mcpTextTool(func(s *Server, call mcpCall) (string, error) {
		return s.sessionDigestForMCP(call.r.Context(), call.actor, mcpArgString(call.args, "sessionId"))
	}),
	"read_context":             mcpTextTool((*Server).readContextForMCP),
	"checkout_skill":           mcpTextTool((*Server).checkoutSkillForMCP),
	"publish_skill":            mcpTextTool((*Server).publishSkillForMCP),
	"refresh_workspace_skills": mcpTextTool((*Server).refreshWorkspaceSkillsForMCP),
	"register_service":         mcpTextTool((*Server).registerServiceForMCP),
	"list_session_work":        mcpTextTool((*Server).listWorkForMCP),
	"control_session_work":     mcpTextTool((*Server).controlWorkForMCP),
	"create_scheduled_work":    mcpTextTool((*Server).createWorkForMCP),
	"list_issues": mcpTextTool(func(s *Server, call mcpCall) (string, error) {
		return s.listIssuesForMCP(call.r.Context(), call.actor, call.workspace, mcpArgList(call.args, "status"))
	}),
	"get_issue": mcpTextTool(func(s *Server, call mcpCall) (string, error) {
		return s.issueForMCP(call.r.Context(), call.actor, mcpArgString(call.args, "issueId"))
	}),
	"issues":          mcpTextTool((*Server).issuesForMCP),
	"send_message":    mcpTextTool((*Server).sendMessageForMCP),
	"cancel_session":  mcpTextTool((*Server).cancelSessionForMCP),
	"archive_session": mcpTextTool((*Server).archiveSessionForMCP),
	"rename_session":  mcpTextTool((*Server).renameSessionForMCP),
	"ask_person":      mcpRequestTool((*Server).askPersonForMCP),
	"feishu_events":   mcpRequestTool((*Server).feishuEventsForMCP),
	// The Personal Agent's tools (mcp_personal_agent.go).
	"get_workspace":        mcpTextTool((*Server).getWorkspaceForMCP),
	"find_in_projects":     mcpTextTool((*Server).findInProjectsForMCP),
	"create_workspace":     mcpTextTool((*Server).createWorkspaceForMCP),
	"update_workspace":     mcpTextTool((*Server).updateWorkspaceForMCP),
	"archive_workspace":    mcpTextTool((*Server).archiveWorkspaceForMCP),
	"remove_device":        mcpTextTool((*Server).removeDeviceForMCP),
	"remember":             mcpTextTool((*Server).rememberForMCP),
	"update_rules":         mcpTextTool((*Server).updateRulesForMCP),
	"list_tasks":           mcpTextTool((*Server).listTasksForMCP),
	"read_knowledge":       mcpTextTool((*Server).readKnowledgeForMCP),
	"dispatch_item":        mcpTextTool((*Server).dispatchItemForMCP),
	"needs_you":            mcpTextTool((*Server).needsYouForMCP),
	"assistant_settings":   mcpTextTool((*Server).assistantSettingsForMCP),
	"assistant_channels":   mcpTextTool((*Server).assistantChannelsForMCP),
	"foundry_settings":     mcpTextTool((*Server).foundrySettingsForMCP),
	"cancel_item_dispatch": mcpTextTool((*Server).cancelPendingDispatchForMCP),
	"update_list":          mcpTextTool((*Server).updateListForMCP),
	"read_list":            mcpTextTool((*Server).readListForMCP),
	"read_memory":          mcpTextTool((*Server).readMemoryForMCP),
	"list_computers":       mcpTextTool((*Server).listComputersForMCP),
	// Model providers (mcp_model_providers.go).
	"list_model_providers":  mcpTextTool((*Server).listModelProvidersForMCP),
	"save_model_provider":   mcpTextTool((*Server).saveModelProviderForMCP),
	"delete_model_provider": mcpTextTool((*Server).deleteModelProviderForMCP),
	"check_model_provider":  mcpTextTool((*Server).checkModelProviderForMCP),
	"set_model_defaults":    mcpTextTool((*Server).setModelDefaultsForMCP),
	"sign_in_subscription":  mcpTextTool((*Server).signInSubscriptionForMCP),
	"model_guides":          mcpTextTool((*Server).modelGuidesForMCP),
	"get_execution_default": mcpTextTool((*Server).getExecutionDefaultForMCP),
	"worker_groups":         mcpTextTool((*Server).workerGroupsForMCP),
	"connector_instances":   mcpTextTool((*Server).connectorInstancesForMCP),
	"connector_packages":    mcpTextTool((*Server).connectorPackagesForMCP),
	"edge_access":           mcpTextTool((*Server).edgeAccessForMCP),
	// Skill repositories (mcp_skill_repositories.go).
	"set_skill_repository_source": mcpTextTool((*Server).setSkillRepositorySourceForMCP),
}

// executeMCPToolContent runs a tool and answers its MCP content: one text
// block, or for operate_resource text and images.
func (s *Server) executeMCPToolContent(r *http.Request, name string, args map[string]json.RawMessage) ([]any, error) {
	actor := actorFromContext(r.Context())
	// The request log names only POST /api/mcp; a slow tool call says which
	// tool, and how much of it was the preflight (DEV-395).
	started := time.Now()
	var preflight time.Duration
	defer func() {
		if elapsed := time.Since(started); elapsed >= slowRequestThreshold {
			log.Printf("slow mcp tool: %s%s took %s (preflight %s)", name, mcpToolOp(args), elapsed.Round(time.Millisecond), preflight.Round(time.Millisecond))
		}
	}()
	workspace, err := s.mcpToolPreflight(r, actor, name, args)
	preflight = time.Since(started)
	if err != nil {
		return nil, err
	}
	handler, ok := mcpToolHandlers[name]
	if !ok {
		return nil, &statusError{http.StatusBadRequest, errors.New("unknown tool: " + name)}
	}
	if trace, ok := r.Context().Value(mcpTimingKey{}).(mcpTimingCall); ok {
		start := time.Now()
		phase := dispatchtiming.Point{Phase: "mcp.handle_start", At: start, Reason: name, RequestID: trace.id}
		s.dispatchTiming.Record(trace.owner, trace.link, phase, false)
		defer func() {
			p := dispatchtiming.Elapsed("mcp.handle_end", start)
			p.At, p.Reason, p.RequestID = time.Now(), name, trace.id
			s.dispatchTiming.Record(trace.owner, trace.link, p, false)
		}()
	}
	return handler(s, mcpCall{r, actor, workspace, args})
}

// mcpToolOp is " op=<op>" for a category tool's operation, "" otherwise.
func mcpToolOp(args map[string]json.RawMessage) string {
	var op string
	if raw, ok := args["op"]; ok && json.Unmarshal(raw, &op) == nil && op != "" {
		return " op=" + op
	}
	return ""
}

// mcpToolPreflight checks that a tool exists, the caller's role may call it
// and its reach covers what it names; it answers the workspace it acts on.
func (s *Server) mcpToolPreflight(r *http.Request, actor Actor, name string, args map[string]json.RawMessage) (string, error) {
	// A tool acts on the workspace it names; an agent's defaults to its own.
	workspace := mcpArgString(args, "workspaceId")
	if workspace == "" && actor.Agent() {
		workspace = actor.Identity.WorkspaceID
	}
	if !knownMCPTool(name) {
		return "", &statusError{http.StatusBadRequest, errors.New("unknown tool: " + name)}
	}
	if err := s.mcpToolAvailability(r.Context(), actor)(name); err != nil {
		return "", err
	}
	if err := mcpPersonOnly(actor, name, args); err != nil {
		return "", err
	}
	if err := s.checkCommandLease(r.Context(), actor, args); err != nil {
		return "", err
	}
	if err := s.authorizeMCPTool(r, actor, name, workspace, args); err != nil {
		return "", err
	}
	return workspace, nil
}

// authorizeMCPTool applies workspace and device reach to every actor;
// per-session tools are checked by canReadSession / canControlSession.
func (s *Server) authorizeMCPTool(r *http.Request, actor Actor, name, workspace string, args map[string]json.RawMessage) error {
	view, err := s.visibilityFor(r.Context(), actor)
	if err != nil {
		return err
	}
	switch name {
	case "list_profiles", "list_models":
		if !view.seesDevice(mcpDeviceID(actor, args)) {
			return &statusError{http.StatusNotFound, errors.New("device not found")}
		}
	case "get_execution_default":
		if workspace != "" && !view.scope.can(workspace, store.WorkspaceRoleViewer) {
			return &statusError{http.StatusNotFound, errors.New("workspace not found")}
		}
	case "list_sessions", "list_group_sessions", "list_issues":
		if name == "list_sessions" && mcpArgString(args, "parentSessionId") != "" && mcpArgString(args, "workspaceId") == "" {
			// The parent's workspace, which reading the parent checks.
			return nil
		}
		if workspace == "" {
			return &statusError{http.StatusBadRequest, errors.New("workspaceId is required")}
		}
		if !view.scope.can(workspace, store.WorkspaceRoleViewer) {
			return &statusError{http.StatusNotFound, errors.New("workspace not found")}
		}
	}
	return nil
}

// encodeJSON is a tool's structured answer: indented JSON.
// encodeJSON is a tool's answer: indented, and with <, > and & as they are
// (an agent reads it, not a browser).
func encodeJSON(value any) (string, error) {
	var buffer bytes.Buffer
	encoder := json.NewEncoder(&buffer)
	encoder.SetEscapeHTML(false)
	encoder.SetIndent("", "  ")
	if err := encoder.Encode(value); err != nil {
		return "", err
	}
	return strings.TrimSuffix(buffer.String(), "\n"), nil
}

func (s *Server) writeMCPResult(w http.ResponseWriter, id json.RawMessage, result any) {
	writeJSON(w, http.StatusOK, map[string]any{"jsonrpc": "2.0", "id": rawJSON(id), "result": result})
}

func (s *Server) writeMCPError(w http.ResponseWriter, id json.RawMessage, code int, message string) {
	writeJSON(w, http.StatusOK, map[string]any{
		"jsonrpc": "2.0",
		"id":      rawJSON(id),
		"error":   map[string]any{"code": code, "message": message},
	})
}

func rawJSON(raw json.RawMessage) any {
	if len(raw) == 0 {
		return nil
	}
	var value any
	if json.Unmarshal(raw, &value) != nil {
		return nil
	}
	return value
}
