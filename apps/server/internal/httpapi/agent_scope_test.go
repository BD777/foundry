package httpapi

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/accounts"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
	"github.com/foundry-dev/foundry/apps/server/internal/testfixture"
)

// Option A (docs/architecture-modules.md §5.6): an agent acts for the person
// who started it, in every workspace that person belongs to, never above
// Member, and loses a workspace the moment its person does.
func TestAgentReachesItsPersonsWorkspaces(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	ctx := context.Background()
	db := f.server.store
	for _, register := range []struct{ device, workspace, agent string }{
		{"dev_alice", "ws_alice", "agent_alice"}, {"dev_bob", "ws_bob", "agent_bob"},
	} {
		if err := db.RegisterDaemon(ctx, store.DaemonRegistration{
			Device:    store.DeviceProjection{ID: register.device, Label: "Device", Status: "connected", LastSeenLabel: "online"},
			Workspace: store.WorkspaceProjection{ID: register.workspace, Name: "W", LocalPath: "/tmp/w"},
			AgentProfiles: []store.AgentProfileProjection{
				{ID: register.device + "_claude", DeviceID: register.device, Runtime: "claude", ConnectionType: "local_login", Status: "healthy"},
			},
			Agents: []store.AgentProjection{{
				ID: register.agent, WorkspaceID: register.workspace, DeviceID: register.device, ProfileID: register.device + "_claude", Provider: "claude", Status: "healthy",
				AuthMode: "local_config", SecretStored: "local", ConfigScope: "workspace", ConfigLabel: "local", LastSeenLabel: "online",
			}},
		}); err != nil {
			t.Fatal(err)
		}
	}
	session, err := db.CreateAgentSession(ctx, store.CreateAgentSessionInput{
		CreatedByUserID: f.bobID, WorkspaceID: "ws_bob", AgentID: "agent_bob", Provider: "claude", Prompt: "work",
	})
	if err != nil {
		t.Fatal(err)
	}
	token, err := db.MintAgentSessionToken(ctx, session.ID)
	if err != nil {
		t.Fatal(err)
	}
	agent := func(method, path, body string) int {
		return doAuthCall(t, f.handler, authCall{method: method, path: path, body: body,
			headers: map[string]string{"Authorization": "Bearer " + token}}).Code
	}
	reachable := func() string {
		body := `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"list_workspaces","arguments":{}}}`
		return doAuthCall(t, f.handler, authCall{method: http.MethodPost, path: "/api/mcp", body: body,
			headers: map[string]string{"Authorization": "Bearer " + token, "Content-Type": "application/json"}}).Body.String()
	}
	createInAlice := `{"workspaceId":"ws_alice","profileId":"dev_alice_claude","provider":"claude","prompt":"help alice"}`

	if got := agent(http.MethodGet, "/api/agent-sessions?workspaceId=ws_alice", ""); got != http.StatusNotFound {
		t.Fatalf("agent reads a workspace its person is not in: %d, want 404", got)
	}
	if got := agent(http.MethodGet, "/api/agent-sessions", ""); got != http.StatusOK {
		t.Fatalf("agent reads its own workspace: %d, want 200", got)
	}
	if got := agent(http.MethodPost, "/api/workspaces/ws_bob/members", `{"username":"owner","role":"viewer"}`); got != http.StatusForbidden {
		t.Fatalf("agent of an Owner manages members: %d, want 403", got)
	}

	expectStatus(t, doAuthCall(t, f.handler, f.as(f.alice, http.MethodPost, "/api/workspaces/ws_alice/members", `{"username":"bob","role":"viewer"}`)),
		http.StatusNoContent, "share with bob as viewer")
	if got := agent(http.MethodGet, "/api/agent-sessions?workspaceId=ws_alice", ""); got != http.StatusOK {
		t.Fatalf("agent reads its person's shared workspace: %d, want 200", got)
	}
	if listed := reachable(); !strings.Contains(listed, `\"id\": \"ws_alice\"`) || !strings.Contains(listed, `\"accessRole\": \"viewer\"`) ||
		!strings.Contains(listed, `\"accessRole\": \"member\"`) || strings.Contains(listed, `\"accessRole\": \"owner\"`) {
		t.Fatalf("list_workspaces = %s, want ws_alice as viewer and ws_bob capped at member", listed)
	}
	if got := agent(http.MethodPost, "/api/agent-sessions", createInAlice); got != http.StatusForbidden {
		t.Fatalf("agent of a Viewer starts a session: %d, want 403", got)
	}

	expectStatus(t, doAuthCall(t, f.handler, f.as(f.alice, http.MethodPatch, "/api/workspaces/ws_alice/members/"+f.bobID, `{"role":"member"}`)),
		http.StatusNoContent, "promote bob to member")
	created := doAuthCall(t, f.handler, authCall{method: http.MethodPost, path: "/api/agent-sessions", body: createInAlice,
		headers: map[string]string{"Authorization": "Bearer " + token}})
	// Authorized: no daemon is connected, so it waits for the device.
	if created.Code != http.StatusCreated || !strings.Contains(created.Body.String(), `"status":"queued"`) {
		t.Fatalf("agent of a Member starts a session in the shared workspace: %d %s", created.Code, created.Body.String())
	}

	// The agent can reach the workspace but must choose one of its accounts.
	// It cannot inherit the other device's local login.
	mcpCreate := `{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"create_session","arguments":{"workspaceId":"ws_alice","prompt":"help alice"}}}`
	if body := doAuthCall(t, f.handler, authCall{method: http.MethodPost, path: "/api/mcp", body: mcpCreate,
		headers: map[string]string{"Authorization": "Bearer " + token, "Content-Type": "application/json"}}).Body.String(); !strings.Contains(body, "model_selection_required") {
		t.Fatalf("MCP create across devices without an account = %s, want model selection", body)
	}

	expectStatus(t, doAuthCall(t, f.handler, f.as(f.alice, http.MethodDelete, "/api/workspaces/ws_alice/members/"+f.bobID, "")),
		http.StatusNoContent, "remove bob")
	if got := agent(http.MethodGet, "/api/agent-sessions?workspaceId=ws_alice", ""); got != http.StatusNotFound {
		t.Fatalf("agent reads a workspace its person left: %d, want 404", got)
	}
}

func TestAssistantPermissionPackageFiltersWorkspaceReach(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	ctx := context.Background()
	db := f.server.store
	if err := db.RegisterDaemon(ctx, store.DaemonRegistration{
		Device:    store.DeviceProjection{ID: "dev_alice", Label: "Device", Status: "connected", LastSeenLabel: "online"},
		Workspace: store.WorkspaceProjection{ID: "ws_pa", Name: "Assistant", LocalPath: "/tmp/ws_pa"},
		Agents: []store.AgentProjection{{
			ID: "agent_pa", WorkspaceID: "ws_pa", DeviceID: "dev_alice", Provider: "claude", Status: "healthy",
			AuthMode: "local_config", SecretStored: "local", ConfigScope: "workspace", ConfigLabel: "local", LastSeenLabel: "online",
		}},
	}); err != nil {
		t.Fatal(err)
	}
	if err := db.SetWorkspaceKind(ctx, "ws_pa", store.WorkspaceKindPersonalAgent); err != nil {
		t.Fatal(err)
	}
	agent, err := db.CreatePersonalAgent(ctx, store.PersonalAgent{UserID: f.aliceID, WorkspaceID: "ws_pa", HomeDeviceID: "dev_alice"})
	if err != nil {
		t.Fatal(err)
	}
	pkg, err := db.GetPermissionPackage(ctx, agent.UserID, agent.PermissionPackageID)
	if err != nil {
		t.Fatal(err)
	}
	pkg.Workspaces.Exclude = []string{"ws_alice"}
	if _, err := db.SavePermissionPackage(ctx, pkg); err != nil {
		t.Fatal(err)
	}
	session, err := db.CreateAgentSession(ctx, store.CreateAgentSessionInput{
		CreatedByUserID: f.aliceID, WorkspaceID: "ws_pa", AgentID: "agent_pa", Provider: "claude",
		Prompt: "assistant conversation", Source: store.SessionSourceChat,
	})
	if err != nil {
		t.Fatal(err)
	}
	token, err := db.MintAgentSessionToken(ctx, session.ID)
	if err != nil {
		t.Fatal(err)
	}
	body := `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"list_workspaces","arguments":{}}}`
	raw := doAuthCall(t, f.handler, authCall{method: http.MethodPost, path: "/api/mcp", body: body,
		headers: map[string]string{"Authorization": "Bearer " + token, "Content-Type": "application/json"}}).Body.String()
	if strings.Contains(raw, `\"id\": \"ws_alice\"`) || !strings.Contains(raw, `\"id\": \"ws_pa\"`) {
		t.Fatalf("assistant workspace reach = %s", raw)
	}
}

// D1: an agent controls only the sessions its person started (its own
// agents' included), even where its person is a Member beside others. It
// still reads everyone's sessions there.
func TestAgentControlsOnlyItsPersonsSessions(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	ctx := context.Background()
	db := f.server.store
	for _, register := range []struct{ device, workspace, agent string }{
		{"dev_alice", "ws_alice", "agent_alice"}, {"dev_bob", "ws_bob", "agent_bob"},
	} {
		if err := db.RegisterDaemon(ctx, store.DaemonRegistration{
			Device:    store.DeviceProjection{ID: register.device, Label: "Device", Status: "connected", LastSeenLabel: "online"},
			Workspace: store.WorkspaceProjection{ID: register.workspace, Name: "W", LocalPath: "/tmp/w"},
			Agents: []store.AgentProjection{{
				ID: register.agent, WorkspaceID: register.workspace, DeviceID: register.device, Provider: "claude", Status: "healthy",
				AuthMode: "local_config", SecretStored: "local", ConfigScope: "workspace", ConfigLabel: "local", LastSeenLabel: "online",
			}},
		}); err != nil {
			t.Fatal(err)
		}
	}
	expectStatus(t, doAuthCall(t, f.handler, f.as(f.alice, http.MethodPost, "/api/workspaces/ws_alice/members", `{"username":"bob","role":"member"}`)),
		http.StatusNoContent, "share ws_alice with bob as member")
	create := func(user, prompt string) store.AgentSession {
		session, err := db.CreateAgentSession(ctx, store.CreateAgentSessionInput{
			CreatedByUserID: user, WorkspaceID: "ws_alice", AgentID: "agent_alice", Provider: "claude", Prompt: prompt,
		})
		if err != nil {
			t.Fatal(err)
		}
		return session
	}
	alices, bobs := create(f.aliceID, "alice's chat"), create(f.bobID, "bob's chat")
	orchestrator := create(f.bobID, "bob's orchestrator")
	token, err := db.MintAgentSessionToken(ctx, orchestrator.ID)
	if err != nil {
		t.Fatal(err)
	}
	child, err := db.CreateAgentSession(ctx, store.CreateAgentSessionInput{
		WorkspaceID: "ws_alice", AgentID: "agent_alice", Provider: "claude", Prompt: "bob's agent's child",
		Source: "agent", ParentSessionID: orchestrator.ID,
	})
	if err != nil || child.CreatedByUserID != f.bobID {
		t.Fatalf("child = %+v (%v), want it to inherit bob as its creator", child, err)
	}
	mcp := func(tool, arguments string) string {
		body := `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"` + tool + `","arguments":` + arguments + `}}`
		return doAuthCall(t, f.handler, authCall{method: http.MethodPost, path: "/api/mcp", body: body,
			headers: map[string]string{"Authorization": "Bearer " + token, "Content-Type": "application/json"}}).Body.String()
	}
	if body := mcp("read_context", `{"sessionId":"`+alices.ID+`"}`); !strings.Contains(body, alices.ID) || strings.Contains(body, `"isError":true`) {
		t.Fatalf("bob's agent reads alice's session: %s", body)
	}
	refusal := "an agent controls only the sessions its person started"
	for tool, arguments := range map[string]string{
		"rename_session": `{"sessionId":"` + alices.ID + `","title":"taken"}`,
		"cancel_session": `{"sessionId":"` + alices.ID + `"}`,
		"send_message":   `{"sessionId":"` + alices.ID + `","prompt":"stop that"}`,
	} {
		if body := mcp(tool, arguments); !strings.Contains(body, refusal) {
			t.Fatalf("%s on alice's session: %s, want %q", tool, body, refusal)
		}
	}
	for _, own := range []store.AgentSession{bobs, child} {
		if body := mcp("rename_session", `{"sessionId":"`+own.ID+`","title":"renamed"}`); strings.Contains(body, `"isError":true`) || !strings.Contains(body, "renamed") {
			t.Fatalf("bob's agent renames %s, a session of bob's: %s", own.Prompt, body)
		}
	}
}

// The Resource Pool directory follows the agent's reach: its person's
// devices, plus devices hosting a workspace shared with that person.
func TestListResourcesFollowsReach(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	ctx := context.Background()
	db := f.server.store
	for _, register := range []struct{ device, workspace, browser string }{
		{"dev_alice", "ws_alice", "Microsoft Edge"}, {"dev_bob", "ws_bob", "Google Chrome"},
	} {
		if err := db.RegisterDaemon(ctx, store.DaemonRegistration{
			Device:    store.DeviceProjection{ID: register.device, Label: register.device, Status: "connected", LastSeenLabel: "online"},
			Workspace: store.WorkspaceProjection{ID: register.workspace, Name: register.workspace, LocalPath: "/tmp/w"},
			Agents: []store.AgentProjection{{
				ID: "agent_" + register.workspace, WorkspaceID: register.workspace, DeviceID: register.device, Provider: "claude", Status: "healthy",
				AuthMode: "local_config", SecretStored: "local", ConfigScope: "workspace", ConfigLabel: "local", LastSeenLabel: "online",
			}},
		}); err != nil {
			t.Fatal(err)
		}
		if _, err := f.server.resources.Report(ctx, store.ResourceSource{Kind: "device", ID: register.device, Label: register.device}, store.ResourcesReport{
			Instances: []store.DetectedResource{
				{Key: "browser/x", Type: "browser", Platform: "macos", Name: register.browser, Detector: "browser@1",
					Readiness: store.ResourceReadiness{Ready: true, Level: "permitted"}},
				{Key: "computer_use/macos/console:501", Type: "computer_use", Platform: "macos", Name: "macOS screen control", Detector: "computer_use.macos.foundry-worker@1",
					Readiness: store.ResourceReadiness{Level: "installed", Reason: "Accessibility not granted"}},
			},
		}); err != nil {
			t.Fatal(err)
		}
	}
	session, err := db.CreateAgentSession(ctx, store.CreateAgentSessionInput{
		CreatedByUserID: f.bobID, WorkspaceID: "ws_bob", AgentID: "agent_ws_bob", Provider: "claude", Prompt: "work",
	})
	if err != nil {
		t.Fatal(err)
	}
	token, err := db.MintAgentSessionToken(ctx, session.ID)
	if err != nil {
		t.Fatal(err)
	}
	type listed struct {
		DeviceID   string `json:"deviceId"`
		Workspaces []struct {
			ID string `json:"id"`
		} `json:"workspaces"`
		Instances []struct {
			Type string `json:"type"`
			Name string `json:"name"`
		} `json:"instances"`
	}
	list := func(arguments string) []listed {
		body := `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"list_resources","arguments":` + arguments + `}}`
		raw := doAuthCall(t, f.handler, authCall{method: http.MethodPost, path: "/api/mcp", body: body,
			headers: map[string]string{"Authorization": "Bearer " + token, "Content-Type": "application/json"}}).Body.Bytes()
		var envelope struct {
			Result struct {
				Content []struct {
					Text string `json:"text"`
				} `json:"content"`
			} `json:"result"`
		}
		if err := json.Unmarshal(raw, &envelope); err != nil || len(envelope.Result.Content) == 0 {
			t.Fatalf("list_resources: %s", raw)
		}
		var devices []listed
		if err := json.Unmarshal([]byte(envelope.Result.Content[0].Text), &devices); err != nil {
			t.Fatalf("list_resources text: %s", envelope.Result.Content[0].Text)
		}
		return devices
	}
	devices := list(`{}`)
	if len(devices) != 1 || devices[0].DeviceID != "dev_bob" || len(devices[0].Instances) != 2 ||
		len(devices[0].Workspaces) != 1 || devices[0].Workspaces[0].ID != "ws_bob" {
		t.Fatalf("bob's agent sees %+v, want only dev_bob with its resources", devices)
	}
	expectStatus(t, doAuthCall(t, f.handler, f.as(f.alice, http.MethodPost, "/api/workspaces/ws_alice/members", `{"username":"bob","role":"member"}`)),
		http.StatusNoContent, "share with bob")
	devices = list(`{"type":"browser"}`)
	names := map[string]string{}
	for _, device := range devices {
		if len(device.Instances) != 1 || device.Instances[0].Type != "browser" {
			t.Fatalf("type filter: %+v", device)
		}
		names[device.DeviceID] = device.Instances[0].Name
	}
	if names["dev_alice"] != "Microsoft Edge" || names["dev_bob"] != "Google Chrome" {
		t.Fatalf("after sharing, browsers = %v", names)
	}

	// A removed device's workspaces leave list_workspaces as its device
	// leaves list_resources.
	if _, err := db.RemoveDevice(ctx, store.RemoveDeviceInput{ID: "dev_alice"}); err != nil {
		t.Fatal(err)
	}
	if devices = list(`{}`); len(devices) != 1 || devices[0].DeviceID != "dev_bob" {
		t.Fatalf("after removing dev_alice, list_resources = %+v", devices)
	}
	body := `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"list_workspaces","arguments":{}}}`
	raw := doAuthCall(t, f.handler, authCall{method: http.MethodPost, path: "/api/mcp", body: body,
		headers: map[string]string{"Authorization": "Bearer " + token, "Content-Type": "application/json"}}).Body.Bytes()
	var envelope struct {
		Result struct {
			Content []struct {
				Text string `json:"text"`
			} `json:"content"`
		} `json:"result"`
	}
	var workspaces []struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(raw, &envelope); err != nil || len(envelope.Result.Content) == 0 ||
		json.Unmarshal([]byte(envelope.Result.Content[0].Text), &workspaces) != nil {
		t.Fatalf("list_workspaces: %s", raw)
	}
	if len(workspaces) != 1 || workspaces[0].ID != "ws_bob" {
		t.Fatalf("after removing dev_alice, list_workspaces = %+v, want only ws_bob", workspaces)
	}
}

// A device its person just paired hosts no workspace yet; the person's
// sessions may lease it (resourceHolder), so list_resources shows it too.
func TestListResourcesShowsOwnedDeviceWithoutWorkspace(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	ctx := context.Background()
	db := f.server.store
	if err := db.RegisterDaemon(ctx, store.DaemonRegistration{
		Device:    store.DeviceProjection{ID: "dev_bob", Label: "dev_bob", Status: "connected", LastSeenLabel: "online"},
		Workspace: store.WorkspaceProjection{ID: "ws_bob", Name: "ws_bob", LocalPath: "/tmp/w"},
		Agents: []store.AgentProjection{{
			ID: "agent_ws_bob", WorkspaceID: "ws_bob", DeviceID: "dev_bob", Provider: "claude", Status: "healthy",
			AuthMode: "local_config", SecretStored: "local", ConfigScope: "workspace", ConfigLabel: "local", LastSeenLabel: "online",
		}},
	}); err != nil {
		t.Fatal(err)
	}
	pairing, _ := accounts.NewToken()
	if err := db.CreateDevicePairingToken(ctx, accounts.HashToken(pairing), f.bobID, time.Now().Add(time.Hour)); err != nil {
		t.Fatal(err)
	}
	credential, _ := accounts.NewToken()
	if _, err := db.PairDevice(ctx, store.PairDeviceInput{TokenHash: accounts.HashToken(pairing), WorkerFingerprint: "fp_new",
		RequestedDeviceID: "dev_bob_new", CredentialHash: accounts.HashToken(credential), Now: time.Now()}); err != nil {
		t.Fatal(err)
	}
	if err := db.RegisterDaemon(ctx, store.DaemonRegistration{
		Device: store.DeviceProjection{ID: "dev_bob_new", Label: "dev_bob_new", Status: "connected", LastSeenLabel: "online"},
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := f.server.resources.Report(ctx, store.ResourceSource{Kind: "device", ID: "dev_bob_new", Label: "dev_bob_new"}, store.ResourcesReport{
		Instances: []store.DetectedResource{{Key: "compute", Type: "compute", Platform: "windows", Name: "Compute (8 CPUs, 40 GiB)", Detector: "compute@1",
			Readiness: store.ResourceReadiness{Ready: true, Level: "configured"}}},
	}); err != nil {
		t.Fatal(err)
	}
	session, err := db.CreateAgentSession(ctx, store.CreateAgentSessionInput{
		CreatedByUserID: f.bobID, WorkspaceID: "ws_bob", AgentID: "agent_ws_bob", Provider: "claude", Prompt: "work",
	})
	if err != nil {
		t.Fatal(err)
	}
	token, err := db.MintAgentSessionToken(ctx, session.ID)
	if err != nil {
		t.Fatal(err)
	}
	body := `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"list_resources","arguments":{"deviceId":"dev_bob_new"}}}`
	raw := doAuthCall(t, f.handler, authCall{method: http.MethodPost, path: "/api/mcp", body: body,
		headers: map[string]string{"Authorization": "Bearer " + token, "Content-Type": "application/json"}}).Body.String()
	if !strings.Contains(raw, `dev_bob_new`) || !strings.Contains(raw, `Compute (8 CPUs, 40 GiB)`) {
		t.Fatalf("bob's agent does not see his new device: %s", raw)
	}
}

// Only a device's owner may make it ask its person for access.
func TestRefreshDeviceResourcesIsOwnerOnly(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	path := "/api/devices/dev_alice/resources/refresh"
	body := `{"requestAccess":"computer_use:macos"}`
	if got := doAuthCall(t, f.handler, f.as(f.bob, http.MethodPost, path, body)).Code; got != http.StatusForbidden && got != http.StatusNotFound {
		t.Fatalf("a stranger asks alice's device for access: %d", got)
	}
	expectStatus(t, doAuthCall(t, f.handler, f.as(f.alice, http.MethodPost, "/api/workspaces/ws_alice/members", `{"username":"bob","role":"maintainer"}`)),
		http.StatusNoContent, "share with bob")
	if got := doAuthCall(t, f.handler, f.as(f.bob, http.MethodPost, path, body)).Code; got != http.StatusForbidden && got != http.StatusNotFound {
		t.Fatalf("a maintainer of a workspace on it asks alice's device for access: %d", got)
	}
	// The owner reaches the device; it is not connected in this fixture.
	if got := doAuthCall(t, f.handler, f.as(f.alice, http.MethodPost, path, body)).Code; got != http.StatusConflict {
		t.Fatalf("owner, device offline: %d, want 409", got)
	}
}

// D6 (architecture-modules.md §6): an agent working in an Issue's candidate
// reaches only that Issue. It starts sessions only inside the Issue, controls
// only the Issue's sessions, and does not reach its person's other workspaces.
func TestAgentInAnIssueStaysInThatIssue(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	ctx := context.Background()
	db := f.server.store
	for _, register := range []struct{ device, workspace, agent string }{
		{"dev_alice", "ws_alice", "agent_alice"}, {"dev_bob", "ws_bob", "agent_bob"},
	} {
		if err := db.RegisterDaemon(ctx, store.DaemonRegistration{
			Device:    store.DeviceProjection{ID: register.device, Label: "Device", Status: "connected", LastSeenLabel: "online"},
			Workspace: store.WorkspaceProjection{ID: register.workspace, Name: "W", LocalPath: "/tmp/w"},
			Agents: []store.AgentProjection{{
				ID: register.agent, WorkspaceID: register.workspace, DeviceID: register.device, Provider: "claude", Status: "healthy",
				AuthMode: "local_config", SecretStored: "local", ConfigScope: "workspace", ConfigLabel: "local", LastSeenLabel: "online",
			}},
		}); err != nil {
			t.Fatal(err)
		}
	}
	expectStatus(t, doAuthCall(t, f.handler, f.as(f.alice, http.MethodPost, "/api/workspaces/ws_alice/members", `{"username":"bob","role":"member"}`)),
		http.StatusNoContent, "share ws_alice with bob as member")
	issue, err := db.CreateIssue(ctx, store.CreateIssueInput{WorkspaceID: "ws_bob", Title: "scoped", Runtime: "claude", CreatedByUserID: f.bobID})
	if err != nil {
		t.Fatal(err)
	}
	testfixture.ConfirmContract(t, db.(store.EvidenceStore), issue.ID)
	_, executor, err := db.(store.IssueExecutionStore).ClaimIssueExecution(ctx, "dev_bob", "ws_bob")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.StartAgentSession(ctx, executor.ID); err != nil {
		t.Fatal(err)
	}
	chat, err := db.CreateAgentSession(ctx, store.CreateAgentSessionInput{
		CreatedByUserID: f.bobID, WorkspaceID: "ws_bob", AgentID: "agent_bob", Provider: "claude", Prompt: "an ordinary chat",
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.StartAgentSession(ctx, chat.ID); err != nil {
		t.Fatal(err)
	}
	token, err := db.MintAgentSessionToken(ctx, executor.ID)
	if err != nil {
		t.Fatal(err)
	}
	call := func(method, path, body string) *httptest.ResponseRecorder {
		return doAuthCall(t, f.handler, authCall{method: method, path: path, body: body,
			headers: map[string]string{"Authorization": "Bearer " + token, "Content-Type": "application/json"}})
	}
	mcp := func(tool, arguments string) string {
		return call(http.MethodPost, "/api/mcp", `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"`+tool+`","arguments":`+arguments+`}}`).Body.String()
	}

	if got := call(http.MethodGet, "/api/agent-sessions?workspaceId=ws_alice", "").Code; got != http.StatusNotFound {
		t.Fatalf("an Issue's agent reads its person's other workspace: %d, want 404", got)
	}
	if got := call(http.MethodGet, "/api/agent-sessions?workspaceId=ws_bob", "").Code; got != http.StatusOK {
		t.Fatalf("an Issue's agent reads its own workspace: %d, want 200", got)
	}
	if got := call(http.MethodPost, "/api/agent-sessions", `{"workspaceId":"ws_alice","provider":"claude","prompt":"elsewhere"}`).Code; got != http.StatusForbidden {
		t.Fatalf("an Issue's agent starts a session in another workspace: %d, want 403", got)
	}
	if got := call(http.MethodPost, "/api/agent-sessions", `{"issueId":"iss_other","provider":"claude","prompt":"another issue"}`).Code; got != http.StatusForbidden {
		t.Fatalf("an Issue's agent starts a session in another Issue: %d, want 403", got)
	}
	if body := mcp("cancel_session", `{"sessionId":"`+chat.ID+`"}`); !strings.Contains(body, "cannot cancel "+chat.ID+": a session working in an Issue controls only that Issue's sessions") {
		t.Fatalf("an Issue's agent cancels a chat outside its Issue: %s", body)
	}
	if current, _ := db.GetAgentSession(ctx, chat.ID); current.Status != "running" {
		t.Fatalf("the chat outside the Issue was stopped: %s", current.Status)
	}
	// A child it starts without naming anything lands in the same Issue.
	actor := Actor{Kind: ActorAgent, Identity: store.SessionTokenIdentity{SessionID: executor.ID, WorkspaceID: "ws_bob", DeviceID: "dev_bob"}}
	input := store.CreateAgentSessionInput{Prompt: "help in the candidate"}
	if err := f.server.keepAgentInIssue(ctx, actor, &input); err != nil || input.IssueID != issue.ID || input.WorkspaceID != "ws_bob" {
		t.Fatalf("a child of the Issue's agent = %q in %q (%v), want the Issue's candidate", input.IssueID, input.WorkspaceID, err)
	}
	// The child belongs to the Issue: it gets no Chats group, and the Issue
	// lists it beside its execution.
	input.CreatedByUserID, input.AgentID, input.Provider, input.ParentSessionID = f.bobID, "agent_bob", "claude", executor.ID
	child, err := db.CreateAgentSession(ctx, input)
	if err != nil {
		t.Fatal(err)
	}
	if child.CreatedGroupID != "" {
		t.Fatalf("a session in an Issue got a Chats group %q", child.CreatedGroupID)
	}
	listed := doAuthCall(t, f.handler, f.as(f.bob, http.MethodGet, "/api/agent-sessions?workspaceId=ws_bob&issueId="+issue.ID, ""))
	var sessions []store.AgentSession
	if err := json.Unmarshal(listed.Body.Bytes(), &sessions); err != nil {
		t.Fatal(err, listed.Body.String())
	}
	ids := map[string]bool{}
	for _, session := range sessions {
		ids[session.ID] = true
	}
	if len(sessions) != 2 || !ids[executor.ID] || !ids[child.ID] {
		t.Fatalf("the Issue's sessions = %v, want its execution and the child", ids)
	}
}
