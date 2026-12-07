package httpapi

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

func mcpCallRaw(t *testing.T, handler http.Handler, path, token, body string) map[string]any {
	t.Helper()
	request := httptest.NewRequest(http.MethodPost, path, strings.NewReader(body))
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set("Authorization", "Bearer "+token)
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, request)
	if response.Code != http.StatusOK {
		t.Fatalf("POST %s: %d %s", path, response.Code, response.Body.String())
	}
	var rpc map[string]any
	if err := json.Unmarshal(response.Body.Bytes(), &rpc); err != nil {
		t.Fatalf("decode rpc: %v (%s)", err, response.Body.String())
	}
	return rpc
}

func mcpListedToolsAt(t *testing.T, handler http.Handler, path, token string) ([]string, int) {
	t.Helper()
	request := httptest.NewRequest(http.MethodPost, path, strings.NewReader(`{"jsonrpc":"2.0","id":1,"method":"tools/list"}`))
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set("Authorization", "Bearer "+token)
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, request)
	if response.Code != http.StatusOK {
		t.Fatalf("tools/list %s: %d %s", path, response.Code, response.Body.String())
	}
	var body struct {
		Result struct {
			Tools []json.RawMessage `json:"tools"`
		} `json:"result"`
	}
	if err := json.Unmarshal(response.Body.Bytes(), &body); err != nil {
		t.Fatalf("decode tools/list: %v", err)
	}
	names := make([]string, 0, len(body.Result.Tools))
	totalBytes := 0
	for _, raw := range body.Result.Tools {
		totalBytes += len(raw)
		var named struct {
			Name string `json:"name"`
		}
		if err := json.Unmarshal(raw, &named); err != nil {
			t.Fatalf("decode tool name: %v", err)
		}
		names = append(names, named.Name)
	}
	return names, totalBytes
}

func TestMCPProgressiveDisclosureCompactsNonSearchRuntimes(t *testing.T) {
	t.Parallel()
	db, claudeChat := lineageFixture(t)
	handler := NewServer(db).Routes()
	ctx := context.Background()

	if err := db.RegisterDaemon(ctx, store.DaemonRegistration{
		Device:    store.DeviceProjection{ID: claudeChat.DeviceID, Label: "Studio", Status: "connected", LastSeenLabel: "online"},
		Workspace: store.WorkspaceProjection{ID: claudeChat.WorkspaceID, Name: "Foundry", LocalPath: t.TempDir()},
		Agents: []store.AgentProjection{
			{
				ID: claudeChat.AgentID, WorkspaceID: claudeChat.WorkspaceID, DeviceID: claudeChat.DeviceID,
				Provider: "claude", ProfileID: "profile_lineage", Status: "healthy", AuthMode: "local_config",
				SecretStored: "local", ConfigScope: "workspace", ConfigLabel: "local", LastSeenLabel: "online",
			},
			{
				ID: "agent_codex", WorkspaceID: claudeChat.WorkspaceID, DeviceID: claudeChat.DeviceID,
				Provider: "codex", ProfileID: "codex_local", Status: "healthy", AuthMode: "local_config",
				SecretStored: "local", ConfigScope: "workspace", ConfigLabel: "local", LastSeenLabel: "online",
			},
			{
				ID: "agent_antigravity", WorkspaceID: claudeChat.WorkspaceID, DeviceID: claudeChat.DeviceID,
				Provider: "antigravity", ProfileID: "antigravity_local", Status: "healthy", AuthMode: "local_config",
				SecretStored: "local", ConfigScope: "workspace", ConfigLabel: "local", LastSeenLabel: "online",
			},
		},
	}); err != nil {
		t.Fatalf("register multi-runtime daemon: %v", err)
	}

	createSession := func(provider, source string, owners ...string) string {
		owner := ""
		if len(owners) > 0 {
			owner = owners[0]
		}
		t.Helper()
		session, err := db.CreateAgentSession(ctx, store.CreateAgentSessionInput{
			WorkspaceID:     claudeChat.WorkspaceID,
			AgentID:         "agent_" + provider,
			Provider:        provider,
			Prompt:          "check progressive disclosure",
			Source:          source,
			CreatedByUserID: owner,
		})
		if err != nil {
			t.Fatalf("create %s session: %v", provider, err)
		}
		token, err := db.MintAgentSessionToken(ctx, session.ID)
		if err != nil {
			t.Fatalf("mint token: %v", err)
		}
		return token
	}

	claudeToken, err := db.MintAgentSessionToken(ctx, claudeChat.ID)
	if err != nil {
		t.Fatal(err)
	}
	codexToken := createSession("codex", "chat")
	agyToken := createSession("antigravity", "chat")
	agyVerifierToken := createSession("antigravity", store.SessionSourceVerification)

	claudeNames, claudeBytes := mcpListedToolsAt(t, handler, "/api/mcp", claudeToken)
	if slices.Contains(claudeNames, foundryToolsMetaName) {
		t.Fatalf("Claude (NativeMCPToolSearch=true) should receive full catalog without %s", foundryToolsMetaName)
	}
	if len(claudeNames) < 30 {
		t.Fatalf("Claude full catalog unexpectedly small: %d", len(claudeNames))
	}

	for name, token := range map[string]string{"codex": codexToken, "antigravity": agyToken} {
		names, bytes := mcpListedToolsAt(t, handler, "/api/mcp", token)
		if !slices.Contains(names, foundryToolsMetaName) {
			t.Fatalf("%s compact surface missing %s: %v", name, foundryToolsMetaName, names)
		}
		if len(names) > 10 {
			t.Fatalf("%s compact surface has %d tools, want <= 10: %v", name, len(names), names)
		}
		if bytes*2 >= claudeBytes {
			t.Fatalf("%s compact surface is %d bytes vs full %d bytes; expected >=50%% reduction", name, bytes, claudeBytes)
		}
		for _, core := range []string{"list_sessions", "create_session", "send_message", "read_context", "list_workspaces", "list_resources"} {
			if !slices.Contains(names, core) {
				t.Errorf("%s compact surface missing core tool %s", name, core)
			}
		}
	}

	owner, err := db.CreateUser(ctx, store.NewUser{Username: "compact_assistant_owner", PasswordHash: "h", Role: store.RoleMember})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.CreatePersonalAgent(ctx, store.PersonalAgent{
		UserID: owner.ID, Name: "Compact Assistant", WorkspaceID: claudeChat.WorkspaceID, HomeDeviceID: claudeChat.DeviceID,
	}); err != nil {
		t.Fatal(err)
	}
	assistantToken := createSession("antigravity", "chat", owner.ID)
	list := mcpCallRaw(t, handler, "/api/mcp", assistantToken, `{"jsonrpc":"2.0","id":1,"method":"tools/list"}`)
	tools := map[string]map[string]any{}
	for _, raw := range list["result"].(map[string]any)["tools"].([]any) {
		tool := raw.(map[string]any)
		tools[tool["name"].(string)] = tool
	}
	schema := func(name string) map[string]any {
		t.Helper()
		if tools[name] == nil {
			t.Fatalf("Antigravity assistant compact list omitted %s", name)
		}
		return tools[name]["inputSchema"].(map[string]any)["properties"].(map[string]any)
	}
	properties := schema("needs_you")
	questions := properties["questions"].(map[string]any)
	fields := questions["items"].(map[string]any)["properties"].(map[string]any)
	options := fields["options"].(map[string]any)
	if questions["minItems"] != float64(1) || questions["maxItems"] != float64(4) ||
		options["minItems"] != float64(2) || options["maxItems"] != float64(4) ||
		fields["header"].(map[string]any)["maxLength"] != float64(12) || fields["recommended"] == nil ||
		fields["multiSelect"] == nil || properties["answers"] == nil || properties["context"] == nil {
		t.Fatalf("Antigravity assistant question constraints missing: %+v", properties)
	}
	if properties["question"] != nil || properties["options"] != nil {
		t.Fatalf("Antigravity assistant still receives retired ask arguments: %+v", properties)
	}
	item := schema("update_list")["item"].(map[string]any)["properties"].(map[string]any)
	plan := item["plan"].(map[string]any)["properties"].(map[string]any)
	for _, field := range []string{"waitingFor", "waitingOn", "waitQuestion"} {
		if plan[field] != nil {
			t.Errorf("Antigravity assistant still receives update_list plan.%s", field)
		}
	}

	// Explicit ?surface=full / ?surface=compact overrides work regardless of runtime.
	agyFull, _ := mcpListedToolsAt(t, handler, "/api/mcp?surface=full", agyToken)
	if len(agyFull) != len(claudeNames) || slices.Contains(agyFull, foundryToolsMetaName) {
		t.Fatalf("?surface=full on antigravity = %d tools, want %d", len(agyFull), len(claudeNames))
	}
	claudeCompact, _ := mcpListedToolsAt(t, handler, "/api/mcp?surface=compact", claudeToken)
	if !slices.Contains(claudeCompact, foundryToolsMetaName) || len(claudeCompact) > 10 {
		t.Fatalf("?surface=compact on claude = %v", claudeCompact)
	}

	// Compact initialize instructions advertise foundry_tools.
	initResp := mcpCallRaw(t, handler, "/api/mcp", agyToken, `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18"}}`)
	instructions, _ := initResp["result"].(map[string]any)["instructions"].(string)
	if !strings.Contains(instructions, foundryToolsMetaName) {
		t.Fatalf("antigravity initialize instructions lack %s: %q", foundryToolsMetaName, instructions)
	}

	// foundry_tools op=search returns matching deferred tools + schemas for narrow matches.
	searchResp := mcpCallRaw(t, handler, "/api/mcp", agyToken, `{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"foundry_tools","arguments":{"op":"search","query":"rename"}}}`)
	searchText := searchResp["result"].(map[string]any)["content"].([]any)[0].(map[string]any)["text"].(string)
	if !strings.Contains(searchText, `"rename_session"`) || !strings.Contains(searchText, `"inputSchema"`) {
		t.Fatalf("narrow search did not return rename_session schema: %s", searchText)
	}

	// foundry_tools op=call invokes deferred tools through the exact same preflight & handler.
	callResp := mcpCallRaw(t, handler, "/api/mcp", agyToken, `{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"foundry_tools","arguments":{"op":"call","name":"list_profiles","arguments":{}}}}`)
	callResult := callResp["result"].(map[string]any)
	if isErr, _ := callResult["isError"].(bool); isErr {
		t.Fatalf("foundry_tools op=call list_profiles failed: %+v", callResult)
	}

	// Direct tools/call for deferred tools remains 100% backwards-compatible.
	directResp := mcpCallRaw(t, handler, "/api/mcp", agyToken, `{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"list_profiles","arguments":{}}}`)
	if isErr, _ := directResp["result"].(map[string]any)["isError"].(bool); isErr {
		t.Fatalf("direct tools/call list_profiles failed: %+v", directResp)
	}

	// Verifier role enforcement applies identically through foundry_tools (search & call).
	verifierSearch := mcpCallRaw(t, handler, "/api/mcp", agyVerifierToken, `{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"foundry_tools","arguments":{"op":"search"}}}`)
	verifierText := verifierSearch["result"].(map[string]any)["content"].([]any)[0].(map[string]any)["text"].(string)
	if strings.Contains(verifierText, `"rename_session"`) || strings.Contains(verifierText, `"save_model_provider"`) {
		t.Fatalf("verifier search leaked write tools: %s", verifierText)
	}
	verifierCall := mcpCallRaw(t, handler, "/api/mcp", agyVerifierToken, `{"jsonrpc":"2.0","id":6,"method":"tools/call","params":{"name":"foundry_tools","arguments":{"op":"call","name":"rename_session","arguments":{"sessionId":"`+claudeChat.ID+`","title":"nope"}}}}`)
	if verifierCall["error"] == nil {
		t.Fatalf("verifier was allowed to call write tool through foundry_tools: %+v", verifierCall)
	}

	// Recursion is refused.
	selfCall := mcpCallRaw(t, handler, "/api/mcp", agyToken, `{"jsonrpc":"2.0","id":7,"method":"tools/call","params":{"name":"foundry_tools","arguments":{"op":"call","name":"foundry_tools","arguments":{"op":"search"}}}}`)
	if isErr, _ := selfCall["result"].(map[string]any)["isError"].(bool); !isErr {
		t.Fatalf("recursive foundry_tools call should return tool error: %+v", selfCall)
	}
}

// The role-specific core remains listed on Codex and Antigravity. Claude's
// native metadata is scoped to an assistant and preserves its search hint.
func TestMCPAssistantRoutingToolsAreCore(t *testing.T) {
	t.Parallel()
	role := store.AgentSessionRolePersonalAgent
	for _, name := range []string{"update_list", "dispatch_item", "find_in_projects"} {
		if !isMCPCoreToolForRole(role, name) || isMCPCoreToolForRole("", name) {
			t.Errorf("%s should be core only for the assistant", name)
		}
	}
	for _, name := range []string{"create_session", "update_list", "dispatch_item", "find_in_projects"} {
		for _, tool := range remoteMCPTools {
			if tool.name != name {
				continue
			}
			native := string(mcpNativeToolDefinition(tool, role))
			if !strings.Contains(native, `"anthropic/alwaysLoad":true`) || !strings.Contains(native, `"anthropic/searchHint"`) {
				t.Errorf("assistant %s metadata: %s", name, native)
			}
			if ordinary := string(mcpNativeToolDefinition(tool, "")); ordinary != string(tool.definition) {
				t.Errorf("ordinary chat %s metadata changed", name)
			}
		}
	}
}
