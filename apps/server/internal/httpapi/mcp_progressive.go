package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"slices"
	"strings"

	"github.com/foundry-dev/foundry/apps/server/internal/runtimes"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

const foundryToolsMetaName = "foundry_tools"

// mcpCoreCommonTools are the high-frequency tools exposed directly in compact
// MCP surfaces (for runtimes without native MCP tool search, such as Codex and
// Antigravity). Every other role-allowed tool remains callable directly via
// tools/call AND discoverable/callable via foundry_tools.
var mcpCoreCommonTools = map[string]bool{
	"list_sessions":   true,
	"get_session":     true,
	"create_session":  true,
	"send_message":    true,
	"read_context":    true,
	"cancel_session":  true,
	"list_workspaces": true,
	"list_resources":  true,
}

var mcpCoreAssistantTools = map[string]bool{
	"read_list":        true,
	"update_list":      true,
	"needs_you":        true,
	"dispatch_item":    true,
	"find_in_projects": true,
}

// Claude's native Tool Search reads this flag. Ordinary chats retain their
// smaller always-loaded set. The flag affects discovery only.
func mcpNativeToolDefinition(tool mcpTool, role string) json.RawMessage {
	if role != store.AgentSessionRolePersonalAgent {
		return tool.definition
	}
	switch tool.name {
	case "create_session", "update_list", "dispatch_item", "find_in_projects":
		var definition map[string]json.RawMessage
		if err := json.Unmarshal(tool.definition, &definition); err != nil {
			return tool.definition
		}
		meta := map[string]json.RawMessage{}
		if raw := definition["_meta"]; raw != nil {
			if err := json.Unmarshal(raw, &meta); err != nil {
				return tool.definition
			}
		}
		meta["anthropic/alwaysLoad"] = json.RawMessage("true")
		definition["_meta"], _ = json.Marshal(meta)
		result, _ := json.Marshal(definition)
		return result
	default:
		return tool.definition
	}
}

var mcpCoreIssueExecutionTools = map[string]bool{
	"ask_person": true,
	"get_issue":  true,
}

func isMCPCoreToolForRole(role, name string) bool {
	if mcpCoreCommonTools[name] {
		return true
	}
	switch role {
	case store.AgentSessionRolePersonalAgent:
		return mcpCoreAssistantTools[name]
	case store.AgentSessionRoleIssueExecution:
		return mcpCoreIssueExecutionTools[name]
	default:
		return false
	}
}

// mcpCompactSurface reports whether tools/list for this request should use
// Foundry's progressive-disclosure compact surface (core tools + foundry_tools)
// rather than sending every role-allowed schema up front.
//
// Explicit ?surface=compact / ?surface=full always wins; otherwise agent
// sessions follow their runtime's NativeMCPToolSearch capability (Claude uses
// native Tool Search; Codex and Antigravity use compact progressive disclosure).
func (s *Server) mcpCompactSurface(ctx context.Context, r *http.Request, actor Actor) bool {
	if r != nil {
		switch strings.ToLower(strings.TrimSpace(r.URL.Query().Get("surface"))) {
		case "compact":
			return true
		case "full":
			return false
		}
	}
	if !actor.Agent() || actor.CommandLease() != "" {
		return false
	}
	session, err := s.store.GetAgentSessionRecord(ctx, actor.Identity.SessionID)
	if err != nil || session.Provider == "" {
		return false
	}
	return !runtimes.Caps(session.Provider).NativeMCPToolSearch
}

func mcpToolCategoryAndHint(tool mcpTool) (category, hint string) {
	var meta struct {
		Meta struct {
			SearchHint string `json:"anthropic/searchHint"`
		} `json:"_meta"`
	}
	if err := json.Unmarshal(tool.definition, &meta); err == nil && meta.Meta.SearchHint != "" {
		if idx := strings.Index(meta.Meta.SearchHint, ":"); idx > 0 {
			return strings.TrimSpace(meta.Meta.SearchHint[:idx]), strings.TrimSpace(meta.Meta.SearchHint[idx+1:])
		}
		return "", meta.Meta.SearchHint
	}
	return "", tool.summary
}

func foundryToolsMetaDefinition(categories []string) json.RawMessage {
	catText := ""
	if len(categories) > 0 {
		catText = " Categories: " + strings.Join(categories, ", ") + "."
	}
	desc := "Discover and call additional Foundry tools not listed at top level." + catText +
		" op search: list available tools (optional query/category) or fetch full schema by name (<=3 matches also include inputSchema)." +
		" op call: invoke a tool by name with arguments (same permissions and limits as direct calls)."
	definition := map[string]any{
		"name":        foundryToolsMetaName,
		"description": desc,
		"inputSchema": map[string]any{
			"type": "object",
			"properties": map[string]any{
				"op": map[string]any{
					"type": "string",
					"enum": []string{"search", "call"},
				},
				"query": map[string]any{
					"type":        "string",
					"description": "search: keyword filter across tool names and descriptions.",
				},
				"category": map[string]any{
					"type":        "string",
					"description": "search: category filter (e.g. models, devices, connectors, skills, issues).",
				},
				"name": map[string]any{
					"type":        "string",
					"description": "search: exact tool name to inspect schema; call: tool name to invoke.",
				},
				"arguments": map[string]any{
					"type":        "object",
					"description": "call: JSON arguments object for the target tool.",
				},
			},
			"required":             []string{"op"},
			"additionalProperties": false,
		},
	}
	raw, _ := json.Marshal(definition)
	return raw
}

func (s *Server) mcpToolsForRequest(ctx context.Context, r *http.Request, actor Actor) []json.RawMessage {
	if !s.mcpCompactSurface(ctx, r, actor) {
		return s.mcpToolsFor(ctx, actor)
	}
	available := s.mcpToolAvailability(ctx, actor)
	role, _, _ := s.mcpCallerRole(ctx, actor)
	core := []json.RawMessage{}
	categories := []string{}
	deferredCount := 0
	for _, tool := range remoteMCPTools {
		if legacyModelTool(tool.name) || available(tool.name) != nil {
			continue
		}
		if isMCPCoreToolForRole(role, tool.name) {
			core = append(core, tool.definition)
			continue
		}
		deferredCount++
		if cat, _ := mcpToolCategoryAndHint(tool); cat != "" && !slices.Contains(categories, cat) {
			categories = append(categories, cat)
		}
	}
	if deferredCount == 0 {
		return core
	}
	return append(core, foundryToolsMetaDefinition(categories))
}

func (s *Server) executeFoundryToolsMeta(r *http.Request, actor Actor, args map[string]json.RawMessage) (string, map[string]json.RawMessage, []any, error) {
	op := strings.ToLower(strings.TrimSpace(mcpArgString(args, "op")))
	switch op {
	case "search":
		text, err := s.searchFoundryToolsForMCP(r.Context(), actor, args)
		if err != nil {
			return foundryToolsMetaName, args, nil, err
		}
		return foundryToolsMetaName, args, []any{map[string]any{"type": "text", "text": text}}, nil
	case "call":
		targetName := strings.TrimSpace(mcpArgString(args, "name"))
		if targetName == "" {
			return foundryToolsMetaName, args, nil, invalid("name is required for op call")
		}
		if targetName == foundryToolsMetaName {
			return foundryToolsMetaName, args, nil, invalid("foundry_tools cannot call itself")
		}
		targetArgs := map[string]json.RawMessage{}
		if raw, ok := args["arguments"]; ok && len(raw) > 0 && string(raw) != "null" {
			if err := json.Unmarshal(raw, &targetArgs); err != nil {
				return targetName, nil, nil, invalid("arguments must be a JSON object")
			}
		}
		content, err := s.executeMCPToolContent(r, targetName, targetArgs)
		return targetName, targetArgs, content, err
	default:
		return foundryToolsMetaName, args, nil, invalid("op must be search or call")
	}
}

type foundryToolSearchItem struct {
	Name        string          `json:"name"`
	Category    string          `json:"category,omitempty"`
	Hint        string          `json:"hint,omitempty"`
	ReadOnly    bool            `json:"readOnly,omitempty"`
	TopLevel    bool            `json:"topLevel,omitempty"`
	Description string          `json:"description,omitempty"`
	InputSchema json.RawMessage `json:"inputSchema,omitempty"`
}

func (s *Server) searchFoundryToolsForMCP(ctx context.Context, actor Actor, args map[string]json.RawMessage) (string, error) {
	available := s.mcpToolAvailability(ctx, actor)
	role, _, _ := s.mcpCallerRole(ctx, actor)
	exactName := strings.TrimSpace(mcpArgString(args, "name"))
	categoryFilter := strings.ToLower(strings.TrimSpace(mcpArgString(args, "category")))
	query := strings.ToLower(strings.TrimSpace(mcpArgString(args, "query")))
	terms := strings.Fields(query)
	unfiltered := exactName == "" && categoryFilter == "" && len(terms) == 0

	matches := []mcpTool{}
	for _, tool := range remoteMCPTools {
		if legacyModelTool(tool.name) || available(tool.name) != nil {
			continue
		}
		if exactName != "" {
			if tool.name == exactName {
				matches = append(matches, tool)
			}
			continue
		}
		if unfiltered && isMCPCoreToolForRole(role, tool.name) {
			continue
		}
		cat, hint := mcpToolCategoryAndHint(tool)
		if categoryFilter != "" && !strings.Contains(strings.ToLower(cat), categoryFilter) {
			continue
		}
		if len(terms) > 0 {
			haystack := strings.ToLower(tool.name + " " + cat + " " + hint + " " + tool.summary)
			matchedAll := true
			for _, term := range terms {
				if !strings.Contains(haystack, term) {
					matchedAll = false
					break
				}
			}
			if !matchedAll {
				continue
			}
		}
		matches = append(matches, tool)
	}

	if exactName != "" && len(matches) == 0 {
		if knownMCPTool(exactName) {
			if err := available(exactName); err != nil {
				return "", err
			}
		}
		return "", &statusError{http.StatusBadRequest, errors.New("unknown tool: " + exactName)}
	}

	includeSchema := exactName != "" || (len(matches) > 0 && len(matches) <= 3 && !unfiltered)
	items := make([]foundryToolSearchItem, 0, len(matches))
	for _, tool := range matches {
		cat, hint := mcpToolCategoryAndHint(tool)
		item := foundryToolSearchItem{
			Name:     tool.name,
			Category: cat,
			Hint:     hint,
			ReadOnly: tool.readOnly,
			TopLevel: isMCPCoreToolForRole(role, tool.name),
		}
		if includeSchema {
			var parsed struct {
				Description string          `json:"description"`
				InputSchema json.RawMessage `json:"inputSchema"`
			}
			if err := json.Unmarshal(tool.definition, &parsed); err == nil {
				item.Description = parsed.Description
				item.InputSchema = parsed.InputSchema
			}
		}
		items = append(items, item)
	}
	return encodeJSON(map[string]any{
		"total": len(items),
		"tools": items,
	})
}
