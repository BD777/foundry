package httpapi

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
	"github.com/gorilla/websocket"
)

// fakeConnectorWorker is alice's device answering connector_request the way
// the worker's device-held runtime does, with a login it controls.
type fakeConnectorWorker struct {
	t        *testing.T
	conn     *websocket.Conn
	mu       sync.Mutex
	actions  []string
	signedIn bool
	approved bool
	expires  time.Time
	done     chan struct{}
	// stall, when set, holds every status answer until it is closed: a
	// device whose link has silently stopped carrying data.
	stall   chan struct{}
	writeMu sync.Mutex
	// AWS browser sign-in: what the page chose and typed, and whether the
	// device signed in.
	awsOptions       map[string]string
	awsInput         string
	awsSignedIn      bool
	awsConfiguration *store.ConnectorConfiguration
	// Extension requests the device received, and the error it answers
	// installs with when set.
	extensionRequests   []store.ExtensionRequestPayload
	extensionHTTP       []store.ConnectorExtensionHTTPRequest
	extensionError      string
	deviceID            string
	deviceLabel         string
	workspaceID         string
	reportedConnectors  []any
	installedConnectors []any
	// workerVersion, when set, is the Worker build the hello reports.
	workerVersion string
}

func (w *fakeConnectorWorker) connect(serverURL, credential string) {
	w.t.Helper()
	deviceID := w.deviceID
	if deviceID == "" {
		deviceID = "dev_alice"
	}
	deviceLabel := w.deviceLabel
	if deviceLabel == "" {
		deviceLabel = "alice-mac"
	}
	workspaceID := w.workspaceID
	if workspaceID == "" {
		workspaceID = "ws_alice"
	}
	connectors := w.reportedConnectors
	if connectors == nil {
		connectors = []any{corpcliExtension()}
	}
	headers := http.Header{}
	headers.Set(deviceCredentialHeader, credential)
	conn, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(serverURL, "http")+"/api/daemon/ws", headers)
	if err != nil {
		w.t.Fatalf("dial: %v", err)
	}
	w.conn = conn
	w.done = make(chan struct{})
	device := map[string]any{"id": deviceID, "label": deviceLabel, "status": "connected", "lastSeenLabel": "online", "connectors": connectors}
	if w.workerVersion != "" {
		device["worker"] = map[string]any{"version": w.workerVersion}
	}
	writeWSForTest(w.t, conn, "hello", map[string]any{
		"device":    device,
		"workspace": map[string]any{"id": workspaceID, "name": "W", "localPath": "/tmp/w", "baseline": "main"},
	})
	go w.serve()
}

// corpcliExtension is a device-held connector an extension on alice's
// device provides, as the device reports it.
func corpcliExtension() map[string]any {
	return map[string]any{
		"kind": "corpcli", "label": "corpcli", "holding": "device_held", "adapter": "extension:corp",
		"extension":           map[string]any{"id": "corp", "name": "Corp tools", "version": "1.0.0"},
		"tool":                map[string]any{"command": "corpcli", "source": "npm", "package": "@corp/cli", "registry": "device"},
		"isolationEnv":        map[string]any{"CORPCLI_PROFILE": "foundry-no-login"},
		"signIn":              map[string]any{"methods": []any{map[string]any{"id": "device", "kind": "guided", "label": "Scan a code"}}},
		"authorizationGroups": []any{map[string]any{"id": "feishu_web_session", "revision": 1, "label": "Web session", "capabilities": []any{"web"}, "credential": "native_web_session"}},
	}
}

func acmeServerHeldExtension() map[string]any {
	return map[string]any{
		"kind": "acme-api", "label": "Acme API", "holding": "server_held", "adapter": "extension:acme",
		"extension": map[string]any{"id": "acme", "name": "Acme tools", "version": "1.0.0", "bundled": true},
		"tool":      map[string]any{"command": "acme"},
		"serverHeld": map[string]any{
			"instances": "many",
			"fields": []any{
				map[string]any{"id": "baseUrl", "type": "url", "required": true, "label": "Acme address"},
				map[string]any{"id": "readToken", "type": "secret", "required": true, "label": "Read token"},
				map[string]any{"id": "account", "type": "select", "required": false, "label": "Account", "optionsFrom": "probe:accounts"},
			},
			"steps": []any{[]any{"baseUrl", "readToken"}, []any{"account"}},
			"probe": []any{
				map[string]any{
					"id": "accounts", "method": "GET", "path": "/agent/v1/accounts",
					"extract": map[string]any{"options": map[string]any{"items": "/accounts", "value": "/id", "label": "/name"}},
				},
				map[string]any{
					"id": "routes", "method": "GET", "path": "/agent/v1/",
					"extract": map[string]any{"routes": map[string]any{"items": "/routes", "method": "/method", "path": "/path", "access": "/access"}},
				},
			},
			"upstream": map[string]any{
				"baseField": "baseUrl", "pathPrefix": "/agent/v1",
				"headers": map[string]any{"Authorization": "Bearer {secret:readToken}"},
			},
			"access":  map[string]any{"from": "probe:routes", "default": "deny", "allow": []any{"read"}},
			"session": map[string]any{"env": map[string]any{"ACME_BASE": "{gatewayBase}", "ACME_TOKEN": "{standIn}"}},
			"network": map[string]any{"holdings": []any{"server", "device"}, "publicOnly": true},
		},
	}
}

func (w *fakeConnectorWorker) disconnect() {
	_ = w.conn.Close()
	<-w.done
}

func (w *fakeConnectorWorker) state() *store.DeviceConnectorState {
	state := &store.DeviceConnectorState{Kind: "corpcli", Installed: true, InstallSource: "device", Version: "0.170.0", Status: store.DeviceConnectorSignedOut}
	if w.signedIn {
		// The device sends what the tool shows; an email must not survive.
		state.Status, state.SignedIn, state.Identity, state.Sites = store.DeviceConnectorReady, true, "someone@example.com", []string{"cn", "cn"}
		state.ExpiresAt = w.expires.Format(time.RFC3339)
	}
	return state
}

func (w *fakeConnectorWorker) serve() {
	defer close(w.done)
	for {
		var envelope wsEnvelope
		if err := w.conn.ReadJSON(&envelope); err != nil {
			return
		}
		if envelope.Type == wsResourceSettingsType {
			var settings store.ResourceSourceSettings
			_ = json.Unmarshal(envelope.Payload, &settings)
			w.writeMu.Lock()
			_ = w.conn.WriteJSON(map[string]any{"id": envelope.ID, "type": wsResourceSettingsAppliedType, "payload": settings})
			w.writeMu.Unlock()
			continue
		}
		if envelope.Type == wsExtensionRequestType {
			var request store.ExtensionRequestPayload
			_ = json.Unmarshal(envelope.Payload, &request)
			w.mu.Lock()
			w.extensionRequests = append(w.extensionRequests, request)
			reply := store.ExtensionReplyPayload{Action: "removed"}
			var installedConnectors []any
			if request.Action == "install" {
				extensionID, extensionName, connectorKind := "corp", "Corp tools", "corpcli"
				if request.BundledExtensionID != "" {
					extensionID, extensionName, connectorKind = request.BundledExtensionID, request.BundledExtensionID, request.BundledExtensionID
				}
				reply = store.ExtensionReplyPayload{Action: "created", Extension: &store.InstalledExtension{ID: extensionID, Name: extensionName, Version: "1.1.0", Connectors: []string{connectorKind}, Source: request.Source, Commit: strings.Repeat("a", 40)}}
				if w.extensionError != "" {
					reply = store.ExtensionReplyPayload{Error: w.extensionError}
				} else if w.installedConnectors != nil {
					w.reportedConnectors = append([]any(nil), w.installedConnectors...)
					installedConnectors = append([]any(nil), w.installedConnectors...)
				}
			}
			w.mu.Unlock()
			w.writeMu.Lock()
			_ = w.conn.WriteJSON(map[string]any{"id": envelope.ID, "type": wsExtensionReplyType, "payload": reply})
			if installedConnectors != nil {
				deviceID := w.deviceID
				if deviceID == "" {
					deviceID = "dev_alice"
				}
				deviceLabel := w.deviceLabel
				if deviceLabel == "" {
					deviceLabel = "alice-mac"
				}
				writeWSIDForTest(w.t, w.conn, "registration_device_after_extension", wsWorkspaceReadyType, map[string]any{
					"registration": map[string]any{
						"device": map[string]any{"id": deviceID, "label": deviceLabel, "status": "connected", "lastSeenLabel": "online", "connectors": installedConnectors},
					},
				})
			}
			w.writeMu.Unlock()
			continue
		}
		if envelope.Type != wsConnectorRequestType {
			continue
		}
		var request store.ConnectorRequestPayload
		_ = json.Unmarshal(envelope.Payload, &request)
		w.mu.Lock()
		w.actions = append(w.actions, request.Action)
		reply := store.ConnectorReplyPayload{}
		switch {
		case request.Action == "extension_request" && request.Extension != nil:
			w.extensionHTTP = append(w.extensionHTTP, *request.Extension)
			body, _ := base64.StdEncoding.DecodeString(request.Extension.Body)
			httpRequest, err := http.NewRequest(request.Extension.Method, request.Extension.URL, strings.NewReader(string(body)))
			if err == nil {
				for name, value := range request.Extension.Headers {
					httpRequest.Header.Set(name, value)
				}
				client := &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error {
					return http.ErrUseLastResponse
				}}
				response, requestErr := client.Do(httpRequest)
				if requestErr != nil {
					reply.Error = requestErr.Error()
				} else {
					payload, _ := io.ReadAll(response.Body)
					_ = response.Body.Close()
					headers := map[string][]string{}
					for name, values := range response.Header {
						headers[name] = values
					}
					reply.Extension = &store.ConnectorExtensionHTTPResponse{
						Status: response.StatusCode, Headers: headers,
						Body: base64.StdEncoding.EncodeToString(payload),
					}
				}
			} else {
				reply.Error = err.Error()
			}
		case request.Action == "requirements":
			reply.RequirementsCheck = &store.ConnectorRequirementsCheck{
				OK: true, CheckedAt: time.Now().UTC().Format(time.RFC3339),
			}
		case request.Action == "repository_access":
			reply.SourceAccessCheck = &store.ConnectorSourceAccessCheck{
				Status: "ok", Identity: "reader", CheckedAt: time.Now().UTC().Format(time.RFC3339),
			}
		case request.Connector.Kind == "aws" && request.Action == "status" && w.awsOptions != nil:
			configuration := w.awsConfiguration
			if configuration == nil {
				configuration = &store.ConnectorConfiguration{Region: "us-east-1"}
			}
			reply.State = &store.DeviceConnectorState{Kind: "aws", Installed: true, Version: "2.39.1", Status: store.DeviceConnectorSignedOut, Configuration: configuration}
			if w.awsSignedIn {
				reply.State.Status, reply.State.SignedIn, reply.State.Identity = store.DeviceConnectorReady, true, "arn:aws:iam::123456789012:user/me"
			}
		case request.Connector.Kind == "aws" && request.Action == "configure":
			w.awsConfiguration = request.Configuration
			configuration := w.awsConfiguration
			if configuration == nil {
				configuration = &store.ConnectorConfiguration{Region: "us-east-1"}
			}
			reply.State = &store.DeviceConnectorState{Kind: "aws", Installed: true, Version: "2.39.1", Status: store.DeviceConnectorSignedOut, Configuration: configuration}
			if w.awsSignedIn {
				reply.State.Status, reply.State.SignedIn, reply.State.Identity = store.DeviceConnectorReady, true, "arn:aws:iam::123456789012:user/me"
			}
		case (request.Connector.Kind == "aws" || request.Connector.Kind == "github" || request.Connector.Kind == "tencentcloud" || request.Connector.Kind == "alibabacloud") && request.Action == "status":
			reply.State = &store.DeviceConnectorState{Kind: request.Connector.Kind, Status: store.DeviceConnectorNotInstalled}
		case request.Connector.Kind == "aws" && request.Action == "sign_in_begin":
			w.awsOptions = request.SignInOptions
			reply.SignIn = &store.DeviceConnectorSignIn{Status: "pending", VerificationURL: "https://us-east-1.signin.aws.amazon.com/v1/authorize?state=s", CodeEntry: true}
		case request.Connector.Kind == "aws" && request.Action == "sign_in_input":
			w.awsInput = request.Input
			reply.SignIn = &store.DeviceConnectorSignIn{Status: "pending", VerificationURL: "https://us-east-1.signin.aws.amazon.com/v1/authorize?state=s", CodeEntry: true}
		case request.Connector.Kind == "aws" && request.Action == "sign_in_poll" && w.awsInput == "good-code":
			w.awsSignedIn = true
			reply.SignIn = &store.DeviceConnectorSignIn{Status: "complete"}
		case request.Connector.Kind == "aws" && request.Action == "sign_in_poll":
			reply.SignIn = &store.DeviceConnectorSignIn{Status: "pending", VerificationURL: "https://us-east-1.signin.aws.amazon.com/v1/authorize?state=s", CodeEntry: true}
		case request.Connector.Kind == "aws" && request.Action == "sign_in_dismiss":
		case request.Connector.Kind != "corpcli" || request.Connector.Holding != store.ConnectorDeviceHeld:
			reply.Error = "unexpected connector"
		case request.Action == "status":
			reply.State = w.state()
		case request.Action == "sign_in_begin":
			reply.SignIn = &store.DeviceConnectorSignIn{Status: "pending", VerificationURL: "https://sso.corp.example/device?code=x"}
		case request.Action == "sign_in_poll" && !w.approved:
			reply.SignIn = &store.DeviceConnectorSignIn{Status: "pending"}
		case request.Action == "sign_in_poll":
			w.signedIn = true
			reply.SignIn = &store.DeviceConnectorSignIn{Status: "complete"}
			reply.State = w.state()
		case request.Action == "sign_out":
			w.signedIn = false
			reply.State = w.state()
		default:
			reply.Error = "unknown action"
		}
		stall := w.stall
		w.mu.Unlock()
		answer := func() {
			w.writeMu.Lock()
			defer w.writeMu.Unlock()
			_ = w.conn.WriteJSON(map[string]any{"id": envelope.ID, "type": wsConnectorReplyType, "payload": reply})
		}
		if stall != nil && request.Action == "status" {
			go func() { <-stall; answer() }()
			continue
		}
		answer()
	}
}

func (w *fakeConnectorWorker) count(action string) int {
	w.mu.Lock()
	defer w.mu.Unlock()
	count := 0
	for _, done := range w.actions {
		if done == action {
			count++
		}
	}
	return count
}

func TestDeviceHeldConnectorThroughTheDevice(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	now := time.Now().UTC()
	var clock atomic.Int64
	clock.Store(now.UnixNano())
	f.server.connectors.Devices.Now = func() time.Time { return time.Unix(0, clock.Load()) }
	httpServer := httptest.NewServer(f.handler)
	defer httpServer.Close()
	worker := &fakeConnectorWorker{t: t, signedIn: true, expires: now.Add(48 * time.Hour)}
	worker.connect(httpServer.URL, f.aliceDevice)
	defer worker.disconnect()
	waitFor(t, "the device to connect", func() bool { return f.server.hub.HasConnection("dev_alice") })

	call := func(session, method, path, body string, want int) []byte {
		t.Helper()
		recorder := doAuthCall(t, f.handler, f.as(session, method, path, body))
		expectStatus(t, recorder, want, method+" "+path)
		return recorder.Body.Bytes()
	}

	// The page reads the device, keeps the metadata (no email) and the
	// reminder, and lists only the person's own devices.
	var view store.DeviceConnectorsView
	_ = json.Unmarshal(call(f.alice, http.MethodGet, "/api/connectors/devices?refresh=1", "", http.StatusOK), &view)
	if len(view.Connectors) != 5 || view.Connectors[0].Kind != "aws" || view.Connectors[1].Kind != "github" || view.Connectors[2].Kind != "tencentcloud" || view.Connectors[3].Kind != "alibabacloud" || view.Connectors[4].Kind != "corpcli" || view.Connectors[0].Holding != store.ConnectorDeviceHeld {
		t.Fatalf("connectors = %+v", view.Connectors)
	}
	if len(view.Devices) != 1 || view.Devices[0].DeviceID != "dev_alice" || !view.Devices[0].Online || len(view.Devices[0].States) != 5 {
		t.Fatalf("devices = %+v", view.Devices)
	}
	var state store.DeviceConnectorState
	for _, reading := range view.Devices[0].States {
		if reading.Kind == "corpcli" {
			state = reading
		}
	}
	if state.Status != store.DeviceConnectorExpiring || state.Identity != "someone" || strings.Join(state.Sites, ",") != "cn" || state.ExpiringSince == "" {
		t.Fatalf("state = %+v", state)
	}
	if body := string(call(f.alice, http.MethodGet, "/api/connectors/devices", "", http.StatusOK)); strings.Contains(body, "example.com") {
		t.Fatalf("an email was kept: %s", body)
	}
	// A second view within the stale window does not ask the device again.
	call(f.alice, http.MethodGet, "/api/connectors/devices?refresh=1", "", http.StatusOK)
	if got := worker.count("status"); got != 5 {
		t.Fatalf("status reads = %d, want 5", got)
	}
	var bobView store.DeviceConnectorsView
	_ = json.Unmarshal(call(f.bob, http.MethodGet, "/api/connectors/devices", "", http.StatusOK), &bobView)
	for _, device := range bobView.Devices {
		if device.DeviceID == "dev_alice" {
			t.Fatalf("bob sees alice's device: %+v", bobView)
		}
	}

	// Only the device's owner acts on it; only device-held kinds exist here.
	for _, path := range []string{"check", "install", "sign-in", "sign-in/poll", "sign-out"} {
		call(f.bob, http.MethodPost, "/api/devices/dev_alice/connectors/corpcli/"+path, "", http.StatusNotFound)
	}
	call(f.alice, http.MethodPost, "/api/devices/dev_alice/connectors/feishu/check", "", http.StatusNotFound)

	// Sign-in: the page to approve on, then polls until the device completes.
	worker.mu.Lock()
	worker.signedIn = false
	worker.mu.Unlock()
	var signIn store.DeviceConnectorSignIn
	_ = json.Unmarshal(call(f.alice, http.MethodPost, "/api/devices/dev_alice/connectors/corpcli/sign-in", `{"requestId":"test-start"}`, http.StatusAccepted), &signIn)
	waitFor(t, "authorization challenge", func() bool {
		_ = json.Unmarshal(call(f.alice, http.MethodPost, "/api/devices/dev_alice/connectors/corpcli/sign-in", `{"requestId":"test-start"}`, http.StatusAccepted), &signIn)
		return signIn.VerificationURL != ""
	})
	if signIn.Status != "pending" || !strings.HasPrefix(signIn.VerificationURL, "https://sso.corp.example/") {
		t.Fatalf("sign-in = %+v", signIn)
	}
	_ = json.Unmarshal(call(f.alice, http.MethodPost, "/api/devices/dev_alice/connectors/corpcli/sign-in/poll", `{"operationId":"`+signIn.OperationID+`"}`, http.StatusOK), &signIn)
	now = now.Add(3 * time.Second)
	clock.Store(now.UnixNano())
	_ = json.Unmarshal(call(f.alice, http.MethodPost, "/api/devices/dev_alice/connectors/corpcli/sign-in/poll", `{"operationId":"`+signIn.OperationID+`"}`, http.StatusOK), &signIn)
	waitFor(t, "native pending poll", func() bool { return worker.count("sign_in_poll") == 1 })
	worker.mu.Lock()
	worker.approved = true
	worker.expires = now.Add(30 * 24 * time.Hour)
	worker.mu.Unlock()
	_ = json.Unmarshal(call(f.alice, http.MethodPost, "/api/devices/dev_alice/connectors/corpcli/sign-in/poll", `{"operationId":"`+signIn.OperationID+`"}`, http.StatusOK), &signIn)
	if signIn.Status != "pending" || worker.count("sign_in_poll") != 1 {
		t.Fatalf("a poll right after another asked the device again: %+v, %d polls", signIn, worker.count("sign_in_poll"))
	}
	now = now.Add(3 * time.Second)
	clock.Store(now.UnixNano())
	_ = json.Unmarshal(call(f.alice, http.MethodPost, "/api/devices/dev_alice/connectors/corpcli/sign-in/poll", `{"operationId":"`+signIn.OperationID+`"}`, http.StatusOK), &signIn)
	waitFor(t, "authorization complete", func() bool {
		_ = json.Unmarshal(call(f.alice, http.MethodPost, "/api/devices/dev_alice/connectors/corpcli/sign-in/poll", `{"operationId":"`+signIn.OperationID+`"}`, http.StatusOK), &signIn)
		return signIn.Status == "complete"
	})
	if signIn.Status != "complete" || signIn.State == nil || signIn.State.Status != store.DeviceConnectorReady || signIn.State.ExpiringSince != "" {
		t.Fatalf("completed sign-in = %+v", signIn)
	}

	// A fresh native login is reused without beginning another challenge.
	before := worker.count("sign_in_begin")
	var reused store.DeviceConnectorSignIn
	_ = json.Unmarshal(call(f.alice, http.MethodPost, "/api/devices/dev_alice/connectors/corpcli/sign-in", `{"requestId":"reuse-native"}`, http.StatusAccepted), &reused)
	waitFor(t, "reuse existing login", func() bool {
		_ = json.Unmarshal(call(f.alice, http.MethodPost, "/api/devices/dev_alice/connectors/corpcli/sign-in", `{"requestId":"reuse-native"}`, http.StatusAccepted), &reused)
		return reused.Status == "complete"
	})
	if reused.Status != "complete" || reused.State == nil || worker.count("sign_in_begin") != before {
		t.Fatalf("native reuse: %+v", reused)
	}
	call(f.alice, http.MethodPost, "/api/devices/dev_alice/connectors/corpcli/sign-in/poll", `{"operationId":"stale-id"}`, http.StatusConflict)
	// Sign-out only on request, and the record follows.
	var signedOut store.DeviceConnectorState
	_ = json.Unmarshal(call(f.alice, http.MethodPost, "/api/devices/dev_alice/connectors/corpcli/sign-out", "", http.StatusOK), &signedOut)
	if signedOut.Status != store.DeviceConnectorSignedOut || signedOut.Identity != "" || signedOut.ExpiresAt != "" {
		t.Fatalf("signed out = %+v", signedOut)
	}

	// A completed adapter reply without a usable fresh login is not success.
	descriptor, _ := f.server.connectors.Devices.ConnectorOn(context.Background(), "dev_alice", "corpcli")
	unverified := f.server.signInAnswer(context.Background(), "dev_alice", descriptor, store.ConnectorReplyPayload{SignIn: &store.DeviceConnectorSignIn{Status: "complete"}})
	if unverified.Status != "failed" || unverified.State != nil {
		t.Fatalf("unverified completion: %+v", unverified)
	}
	// Bindings: a maintainer binds their own device's login, not another's.
	call(f.alice, http.MethodPut, "/api/workspaces/ws_alice/device-connectors", `{"bindings":[{"kind":"corpcli","deviceId":"dev_bob"}]}`, http.StatusNotFound)
	call(f.alice, http.MethodPut, "/api/workspaces/ws_alice/device-connectors", `{"bindings":[{"kind":"feishu","deviceId":"dev_alice"}]}`, http.StatusBadRequest)
	call(f.bob, http.MethodPut, "/api/workspaces/ws_alice/device-connectors", `{"bindings":[]}`, http.StatusNotFound)
	var bound store.WorkspaceDeviceConnectors
	_ = json.Unmarshal(call(f.alice, http.MethodPut, "/api/workspaces/ws_alice/device-connectors", `{"bindings":[{"kind":"corpcli","deviceId":"dev_alice"}]}`, http.StatusOK), &bound)
	if len(bound.Bindings) != 1 || bound.Bindings[0].DeviceName != "alice-mac" || bound.Bindings[0].State == nil || bound.Bindings[0].Members {
		t.Fatalf("bindings = %+v", bound.Bindings)
	}

	// The session's run carries the connector for alice's own session there.
	ctx := context.Background()
	session := store.AgentSession{ID: "sess_corpcli", WorkspaceID: "ws_alice", DeviceID: "dev_alice", CreatedByUserID: f.aliceID, Source: "chat"}
	alice, _ := f.server.store.GetUser(ctx, f.aliceID)
	aliceDevice := Actor{Kind: ActorDaemon, DeviceID: "dev_alice", Account: &alice}
	uses := f.server.hub.sessionConnectors(ctx, session, aliceDevice).DeviceConnectors
	if len(uses) != 0 {
		t.Fatalf("signed-out owner got a login: %+v", uses)
	}
	_, err := f.server.connectors.Devices.Record(ctx, "dev_alice", store.DeviceConnectorState{Kind: "corpcli", Status: store.DeviceConnectorReady, SignedIn: true, Identity: "someone"})
	if err != nil {
		t.Fatal(err)
	}
	// Removing the legacy owner-only binding leaves the owner's login available.
	call(f.alice, http.MethodPut, "/api/workspaces/ws_alice/device-connectors", `{"bindings":[]}`, http.StatusOK)
	uses = f.server.hub.sessionConnectors(ctx, session, aliceDevice).DeviceConnectors
	if len(uses) != 1 || uses[0].Access != "device_login" || uses[0].Command != "corpcli" || len(uses[0].IsolationEnv) != 0 {
		t.Fatalf("uses = %+v", uses)
	}
	verifier := session
	verifier.Source = "verification"
	if got := f.server.hub.sessionConnectors(ctx, verifier, aliceDevice); len(got.DeviceConnectors) != 0 {
		t.Fatalf("verifier got connectors: %+v", got)
	}
	// Someone else's session on alice's device is kept from her login.
	bobs := session
	bobs.CreatedByUserID = f.bobID
	uses = f.server.hub.sessionConnectors(ctx, bobs, aliceDevice).DeviceConnectors
	// GitHub declares no isolation variables and is isolated all the same (DEV-128).
	if len(uses) != 5 || uses[0].Kind != "aws" || uses[0].Access != "none" || uses[0].IsolationEnv["AWS_PROFILE"] == "" || uses[1].Kind != "github" || uses[1].Access != "none" ||
		uses[2].Kind != "tencentcloud" || uses[2].Access != "none" || uses[2].IsolationEnv["TCCLI_PROFILE"] == "" ||
		uses[3].Kind != "alibabacloud" || uses[3].Access != "none" || uses[3].IsolationEnv["ALIBABA_CLOUD_IGNORE_PROFILE"] == "" ||
		uses[4].Access != "none" || uses[4].IsolationEnv["CORPCLI_PROFILE"] == "" {
		t.Fatalf("bob's session on alice's device = %+v", uses)
	}

	// An offline device is said to be offline.
	worker.disconnect()
	waitFor(t, "the device to go", func() bool { return !f.server.hub.HasConnection("dev_alice") })
	call(f.alice, http.MethodPost, "/api/devices/dev_alice/connectors/corpcli/check", "", http.StatusConflict)
}

func TestServerHeldExtensionDeviceNetworkProbesThroughTheDaemon(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	var upstreamCalls []string
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamCalls = append(upstreamCalls, r.URL.Path)
		if r.Header.Get("Authorization") != "Bearer fixture-secret" {
			http.Error(w, "missing token", http.StatusUnauthorized)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/openlark/agent/v1/accounts":
			_, _ = w.Write([]byte(`{"accounts":[{"id":"42","name":"Ada"}]}`))
		case "/openlark/agent/v1/":
			_, _ = w.Write([]byte(`{"routes":[{"method":"GET","path":"/agent/v1/read","access":"read"}]}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer upstream.Close()
	httpServer := httptest.NewServer(f.handler)
	defer httpServer.Close()
	worker := &fakeConnectorWorker{
		t: t, reportedConnectors: []any{acmeServerHeldExtension()},
	}
	worker.connect(httpServer.URL, f.aliceDevice)
	defer worker.disconnect()
	waitFor(t, "the extension device to connect", func() bool { return f.server.hub.HasConnection("dev_alice") })

	body := `{"label":"Intranet OpenLark","network":"device","deviceId":"dev_alice","fields":{` +
		`"baseUrl":"` + upstream.URL + `/openlark","readToken":"fixture-secret","account":"42"}}`
	probe := doAuthCall(t, f.handler, f.as(f.alice, http.MethodPost, "/api/connectors/extensions/acme-api/instances/probe", body))
	expectStatus(t, probe, http.StatusOK, "probe through daemon")
	var result store.ConnectorServerHeldProbeResult
	if err := json.Unmarshal(probe.Body.Bytes(), &result); err != nil {
		t.Fatal(err)
	}
	if result.Network != "device" || result.ProbeDeviceID != "dev_alice" || len(result.AvailableDevices) != 1 {
		t.Fatalf("probe result = %+v", result)
	}
	if len(worker.extensionHTTP) < 2 {
		t.Fatalf("device requests = %+v", worker.extensionHTTP)
	}
	for _, call := range worker.extensionHTTP {
		if !strings.HasPrefix(call.URL, upstream.URL+"/openlark/agent/v1/") {
			t.Fatalf("device URL = %s", call.URL)
		}
		if call.Headers["Authorization"] != "Bearer fixture-secret" {
			t.Fatalf("device headers = %#v", call.Headers)
		}
	}
	if strings.Join(upstreamCalls, ",") != "/openlark/agent/v1/accounts,/openlark/agent/v1/" {
		t.Fatalf("upstream calls = %v", upstreamCalls)
	}
}

func TestWorkspaceConnectorsExcludeUnrelatedOwnedDevices(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	pairOverHTTP(t, f.handler, f.alice, "alice-other-machine", "dev_alice_other")
	registerDeviceForTest(t, f.server, registrationBody("dev_alice_other", "ws_alice_other"))
	response := doAuthCall(t, f.handler, f.as(f.alice, http.MethodGet, "/api/workspaces/ws_alice/device-connectors", ""))
	expectStatus(t, response, http.StatusOK, "workspace scope")
	var view store.WorkspaceDeviceConnectors
	_ = json.Unmarshal(response.Body.Bytes(), &view)
	if view.DefaultDeviceID != "dev_alice" || len(view.ExecutionDevices) != 1 || len(view.Devices) != 1 || view.Devices[0].DeviceID != "dev_alice" {
		t.Fatalf("workspace offered unrelated login: %+v", view)
	}
	expectStatus(t, doAuthCall(t, f.handler, f.as(f.alice, http.MethodPut, "/api/workspaces/ws_alice/device-connectors", `{"bindings":[{"kind":"aws","deviceId":"dev_alice_other"}]}`)), http.StatusConflict, "cross-device binding")
	// A pre-existing legacy binding may survive unchanged, but cannot be broadened.
	err := f.server.connectors.Devices.SetBindings(context.Background(), "ws_alice", f.aliceID, []store.DeviceConnectorBindingInput{{Kind: "aws", DeviceID: "dev_alice_other"}}, func(string) bool { return true })
	if err != nil {
		t.Fatal(err)
	}
	expectStatus(t, doAuthCall(t, f.handler, f.as(f.alice, http.MethodPut, "/api/workspaces/ws_alice/device-connectors", `{"bindings":[{"kind":"aws","deviceId":"dev_alice_other","members":false},{"kind":"aws","deviceId":"dev_alice"}]}`)), http.StatusOK, "retain legacy grant")
	expectStatus(t, doAuthCall(t, f.handler, f.as(f.alice, http.MethodPut, "/api/workspaces/ws_alice/device-connectors", `{"bindings":[{"kind":"aws","deviceId":"dev_alice_other","members":true}]}`)), http.StatusConflict, "cannot widen legacy grant")
}

func TestDeviceAuthorizationImageIsOwnerOperationAndGroupScoped(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	reportCorpExtension(t, f)
	descriptor, _ := f.server.connectors.Devices.ConnectorOn(context.Background(), "dev_alice", "corpcli")
	input := connectorAuthorizationInput{AuthorizationID: "feishu_web_session", AuthorizationRevision: 1}
	scope, err := authorizationScope(descriptor, input)
	if err != nil {
		t.Fatal(err)
	}
	begin, err := f.server.connectors.Devices.Authorize(f.aliceID, "dev_alice", scope, "image-request", "", true, func(_, _ string, _ func(string)) (store.DeviceConnectorSignIn, error) {
		return store.DeviceConnectorSignIn{Status: "pending", Image: []byte{137, 80, 78, 71, 13, 10, 26, 10}, Challenge: &store.ConnectorAuthorizationChallenge{Kind: "qr_image"}}, nil
	})
	if err != nil {
		t.Fatal(err)
	}
	waitFor(t, "image prepared", func() bool {
		_, e := f.server.connectors.Devices.AuthorizationImage(f.aliceID, "dev_alice", scope, begin.OperationID)
		return e == nil
	})
	path := "/api/devices/dev_alice/connectors/corpcli/sign-in/image?authorizationId=feishu_web_session&authorizationRevision=1&operationId=" + begin.OperationID
	response := doAuthCall(t, f.handler, f.as(f.alice, http.MethodGet, path, ""))
	expectStatus(t, response, http.StatusOK, "owner's active image")
	if response.Header().Get("Cache-Control") != "no-store, private" || response.Header().Get("Content-Type") != "image/png" {
		t.Fatal(response.Header())
	}
	expectStatus(t, doAuthCall(t, f.handler, f.as(f.bob, http.MethodGet, path, "")), http.StatusNotFound, "another user's image")
	expectStatus(t, doAuthCall(t, f.handler, f.as(f.alice, http.MethodGet, strings.Replace(path, "Revision=1", "Revision=2", 1), "")), http.StatusNotFound, "wrong revision")
	expectStatus(t, doAuthCall(t, f.handler, f.as(f.alice, http.MethodGet, path+"-stale", "")), http.StatusNotFound, "wrong operation")
	expectStatus(t, doAuthCall(t, f.handler, f.as(f.alice, http.MethodPost, "/api/devices/dev_alice/connectors/corpcli/sign-in/dismiss", `{"operationId":"`+begin.OperationID+`","authorizationId":"feishu_web_session","authorizationRevision":1}`)), http.StatusNoContent, "dismiss image")
	expectStatus(t, doAuthCall(t, f.handler, f.as(f.alice, http.MethodGet, path, "")), http.StatusNotFound, "dismissed image")
	// A ready base login does not satisfy the additional credential group.
	if authorizationReady(store.DeviceConnectorState{SignedIn: true, Status: store.DeviceConnectorReady}, input) {
		t.Fatal("base login granted additional capability")
	}
	if !authorizationReady(store.DeviceConnectorState{Authorizations: []store.ConnectorAuthorizationState{{ID: input.AuthorizationID, Revision: 1, Status: "ready"}}}, input) {
		t.Fatal("capability incorrectly depends on base login")
	}
}

// One device whose link has stalled does not hold up the Connectors page:
// the page answers within the refresh wait with the last readings, marks the
// device as checking, never asks it twice at once, and shows the answer
// once it lands.
func TestConnectorsPageDoesNotWaitForAStalledDevice(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	f.server.connectorRefreshes.wait = 200 * time.Millisecond
	httpServer := httptest.NewServer(f.handler)
	defer httpServer.Close()
	stall := make(chan struct{})
	worker := &fakeConnectorWorker{t: t, signedIn: true, expires: time.Now().Add(48 * time.Hour), stall: stall}
	worker.connect(httpServer.URL, f.aliceDevice)
	defer worker.disconnect()
	waitFor(t, "the device to connect", func() bool { return f.server.hub.HasConnection("dev_alice") })

	view := func(path string) store.DeviceConnectorsView {
		t.Helper()
		recorder := doAuthCall(t, f.handler, f.as(f.alice, http.MethodGet, path, ""))
		expectStatus(t, recorder, http.StatusOK, path)
		var view store.DeviceConnectorsView
		_ = json.Unmarshal(recorder.Body.Bytes(), &view)
		return view
	}
	started := time.Now()
	first := view("/api/connectors/devices?refresh=1")
	if elapsed := time.Since(started); elapsed > 2*time.Second {
		t.Fatalf("the page waited %s for a stalled device", elapsed)
	}
	if len(first.Devices) != 1 || strings.Join(first.Devices[0].Checking, ",") != "alibabacloud,aws,corpcli,github,tencentcloud" || len(first.Devices[0].States) != 0 {
		t.Fatalf("first view = %+v", first.Devices)
	}
	// A second page while the reads run joins them instead of asking again.
	second := view("/api/connectors/devices?refresh=1")
	if strings.Join(second.Devices[0].Checking, ",") != "alibabacloud,aws,corpcli,github,tencentcloud" {
		t.Fatalf("second view = %+v", second.Devices)
	}
	if got := worker.count("status"); got != 5 {
		t.Fatalf("status reads while stalled = %d, want 5 (one per kind)", got)
	}
	// The link recovers: the answers land and the next plain read shows them.
	close(stall)
	waitFor(t, "the background reads to land", func() bool {
		return len(view("/api/connectors/devices").Devices[0].Checking) == 0
	})
	landed := view("/api/connectors/devices").Devices[0]
	if len(landed.States) != 5 {
		t.Fatalf("landed = %+v", landed)
	}
	if got := worker.count("status"); got != 5 {
		t.Fatalf("status reads = %d, want 5", got)
	}
}

// AWS sign-in from the page: the choices go to the device with the begin,
// the page shows the AWS URL and takes the code it gives back, the code goes
// to the device's waiting sign-in, and the sign-in completes once the
// device reads a login. Only the operation's owner may type into it.
func TestAWSBrowserSignInCarriesChoicesAndTheCode(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	httpServer := httptest.NewServer(f.handler)
	defer httpServer.Close()
	worker := &fakeConnectorWorker{t: t, awsOptions: map[string]string{}}
	worker.connect(httpServer.URL, f.aliceDevice)
	defer worker.disconnect()
	waitFor(t, "the device to connect", func() bool { return f.server.hub.HasConnection("dev_alice") })
	call := func(session, method, path, body string, want int) []byte {
		t.Helper()
		recorder := doAuthCall(t, f.handler, f.as(session, method, path, body))
		expectStatus(t, recorder, want, method+" "+path)
		return recorder.Body.Bytes()
	}
	var view store.DeviceConnectorsView
	_ = json.Unmarshal(call(f.alice, http.MethodGet, "/api/connectors/devices", "", http.StatusOK), &view)
	for _, c := range view.Connectors {
		if c.Kind == "aws" && (c.SignIn == nil || len(c.SignIn.Methods) != 3 || c.SignIn.Methods[0].ID != "console" || c.SignIn.Methods[1].ID != "sso") {
			t.Fatalf("aws descriptor = %+v", c)
		}
	}

	begin := `{"requestId":"aws-1","signInOptions":{"method":"console"}}`
	var signIn store.DeviceConnectorSignIn
	waitFor(t, "the AWS sign-in page", func() bool {
		_ = json.Unmarshal(call(f.alice, http.MethodPost, "/api/devices/dev_alice/connectors/aws/sign-in", begin, http.StatusAccepted), &signIn)
		return signIn.VerificationURL != ""
	})
	if !signIn.CodeEntry || !strings.HasPrefix(signIn.VerificationURL, "https://us-east-1.signin.aws.amazon.com/") {
		t.Fatalf("sign-in = %+v", signIn)
	}
	worker.mu.Lock()
	options := worker.awsOptions
	worker.mu.Unlock()
	if options["method"] != "console" || options["region"] != "" {
		t.Fatalf("options on the device = %+v", options)
	}
	codePath := "/api/devices/dev_alice/connectors/aws/sign-in/code"
	// Someone else, a wrong operation, an empty code: refused.
	call(f.bob, http.MethodPost, codePath, `{"operationId":"`+signIn.OperationID+`","code":"good-code"}`, http.StatusNotFound)
	call(f.alice, http.MethodPost, codePath, `{"operationId":"other","code":"good-code"}`, http.StatusConflict)
	call(f.alice, http.MethodPost, codePath, `{"operationId":"`+signIn.OperationID+`","code":"  "}`, http.StatusBadRequest)
	call(f.alice, http.MethodPost, codePath, `{"operationId":"`+signIn.OperationID+`","code":" good-code "}`, http.StatusNoContent)
	worker.mu.Lock()
	typed := worker.awsInput
	worker.mu.Unlock()
	if typed != "good-code" {
		t.Fatalf("input on the device = %q", typed)
	}
	poll := `{"operationId":"` + signIn.OperationID + `"}`
	waitFor(t, "the sign-in to complete", func() bool {
		_ = json.Unmarshal(call(f.alice, http.MethodPost, "/api/devices/dev_alice/connectors/aws/sign-in/poll", poll, http.StatusOK), &signIn)
		return signIn.Status == "complete"
	})
	if signIn.State == nil || !signIn.State.SignedIn || signIn.State.Identity != "arn:aws:iam::123456789012:user/me" {
		t.Fatalf("completed = %+v", signIn)
	}

	// The default Region is a profile setting after sign-in, not a login scope.
	var configured store.DeviceConnectorState
	_ = json.Unmarshal(call(f.alice, http.MethodPut, "/api/devices/dev_alice/connectors/aws/configuration", `{"configuration":{"region":"ap-south-1"}}`, http.StatusOK), &configured)
	if configured.Configuration == nil || configured.Configuration.Region != "ap-south-1" {
		t.Fatalf("configured AWS state = %+v", configured)
	}
	call(f.bob, http.MethodPut, "/api/devices/dev_alice/connectors/aws/configuration", `{"configuration":{"region":"eu-west-1"}}`, http.StatusNotFound)
}

// A running install's progress, as the device reports it, is listed with the
// device until the install answers.
func TestInstallProgressIsListedWhileTheInstallRuns(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	httpServer := httptest.NewServer(f.handler)
	defer httpServer.Close()
	worker := &fakeConnectorWorker{t: t}
	worker.connect(httpServer.URL, f.aliceDevice)
	defer worker.disconnect()
	waitFor(t, "the device to connect", func() bool { return f.server.hub.HasConnection("dev_alice") })
	worker.writeMu.Lock()
	writeWSForTest(t, worker.conn, wsConnectorProgressType, map[string]any{"kind": "aws", "phase": "downloading", "receivedBytes": 12 << 20, "totalBytes": 61 << 20, "bytesPerSecond": 350 << 10})
	writeWSForTest(t, worker.conn, wsConnectorProgressType, map[string]any{"kind": "../etc", "phase": "downloading"})
	worker.writeMu.Unlock()
	var view store.DeviceConnectorsView
	waitFor(t, "the progress to be listed", func() bool {
		recorder := doAuthCall(t, f.handler, f.as(f.alice, http.MethodGet, "/api/connectors/devices", ""))
		_ = json.Unmarshal(recorder.Body.Bytes(), &view)
		return len(view.Devices) == 1 && len(view.Devices[0].Progress) > 0
	})
	got := view.Devices[0].Progress
	if len(got) != 1 || got[0].Kind != "aws" || got[0].Phase != "downloading" || got[0].ReceivedBytes != 12<<20 || got[0].TotalBytes != 61<<20 || got[0].At == "" {
		t.Fatalf("progress = %+v", got)
	}
	f.server.hub.connectorProgress.clear("dev_alice", "aws")
	recorder := doAuthCall(t, f.handler, f.as(f.alice, http.MethodGet, "/api/connectors/devices", ""))
	var after store.DeviceConnectorsView
	_ = json.Unmarshal(recorder.Body.Bytes(), &after)
	if len(after.Devices[0].Progress) != 0 {
		t.Fatalf("progress after the install = %+v", after.Devices[0].Progress)
	}
}

// reportCorpExtension registers alice's device again, reporting the corpcli
// extension connector, as its worker does after `extension add`.
func reportCorpExtension(t *testing.T, f isolationFixture) {
	t.Helper()
	var body map[string]any
	if err := json.Unmarshal([]byte(registrationBody("dev_alice", "ws_alice")), &body); err != nil {
		t.Fatal(err)
	}
	extension := corpcliExtension()
	extension["requires"] = []any{map[string]any{"kind": "tcp_reachable", "host": "intranet.corp.example", "port": 443, "label": "Corp network"}}
	body["device"].(map[string]any)["connectors"] = []any{extension}
	raw, _ := json.Marshal(body)
	registerDeviceForTest(t, f.server, string(raw))
}

// A refused extension descriptor is kept with the device and shown to its
// owner instead of disappearing silently.
func TestRefusedExtensionDescriptorIsSavedWithItsDevice(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	rawManifest, err := os.ReadFile("../../../../extensions/open-lark/foundry-extension.json")
	if err != nil {
		t.Fatal(err)
	}
	var manifest struct {
		Connectors []map[string]any `json:"connectors"`
	}
	if err := json.Unmarshal(rawManifest, &manifest); err != nil {
		t.Fatal(err)
	}
	descriptor := manifest.Connectors[0]
	descriptor["holding"] = store.ConnectorServerHeld
	descriptor["adapter"] = "extension:open-lark"
	descriptor["extension"] = map[string]any{
		"id": "open-lark", "name": "OpenLark", "version": "1.0.0",
	}
	serverHeld := descriptor["serverHeld"].(map[string]any)
	upstream := serverHeld["upstream"].(map[string]any)
	headers := upstream["headers"].(map[string]any)
	headers["x-open-lark-account"] = headers["X-Open-Lark-Account"]
	delete(headers, "X-Open-Lark-Account")

	var body map[string]any
	if err := json.Unmarshal([]byte(registrationBody("dev_alice", "ws_alice")), &body); err != nil {
		t.Fatal(err)
	}
	body["device"].(map[string]any)["connectors"] = []any{descriptor}
	raw, _ := json.Marshal(body)
	registerDeviceForTest(t, f.server, string(raw))

	recorder := doAuthCall(t, f.handler, f.as(f.alice, http.MethodGet, "/api/connectors/devices", ""))
	expectStatus(t, recorder, http.StatusOK, "GET /api/connectors/devices")
	var view store.DeviceConnectorsView
	if err := json.Unmarshal(recorder.Body.Bytes(), &view); err != nil {
		t.Fatal(err)
	}
	if len(view.Devices) != 1 || len(view.Devices[0].ExtensionErrors) != 1 {
		t.Fatalf("view = %+v", view)
	}
	refused := view.Devices[0].ExtensionErrors[0]
	if refused.ExtensionID != "open-lark" || refused.Kind != "openlark" || !strings.Contains(refused.Reason, "canonical form") {
		t.Fatalf("refused = %+v", refused)
	}
}

// An extension installs on the owner's own device from a git folder the
// server checks, and is removed there; nobody else can, and the device's
// reason comes back when git could not fetch it.
func TestExtensionInstallAndRemoveOnTheOwnersDevice(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	httpServer := httptest.NewServer(f.handler)
	defer httpServer.Close()
	worker := &fakeConnectorWorker{t: t}
	worker.connect(httpServer.URL, f.aliceDevice)
	defer worker.disconnect()
	waitFor(t, "the device to connect", func() bool { return f.server.hub.HasConnection("dev_alice") })
	call := func(session, method, path, body string, want int) []byte {
		t.Helper()
		recorder := doAuthCall(t, f.handler, f.as(session, method, path, body))
		expectStatus(t, recorder, want, method+" "+path)
		return recorder.Body.Bytes()
	}

	var reply store.ExtensionReplyPayload
	_ = json.Unmarshal(call(f.alice, http.MethodPost, "/api/devices/dev_alice/extensions", `{"source":{"git":" https://github.com/acme/tools.git ","path":"/foundry-extension/","ref":"v1"}}`, http.StatusOK), &reply)
	if reply.Action != "created" || reply.Extension == nil || reply.Extension.ID != "corp" {
		t.Fatalf("reply = %+v", reply)
	}
	worker.mu.Lock()
	got := append([]store.ExtensionRequestPayload(nil), worker.extensionRequests...)
	worker.mu.Unlock()
	if len(got) != 1 || got[0].Action != "install" || got[0].Source == nil ||
		*got[0].Source != (store.ConnectorExtensionRepository{Git: "https://github.com/acme/tools.git", Path: "foundry-extension", Ref: "v1"}) {
		t.Fatalf("device got %+v", got)
	}
	for _, body := range []string{
		`{"source":{"git":"file:///etc"}}`,
		`{"source":{"git":"https://user:secret@github.com/acme/tools.git"}}`,
		`{"source":{"git":"https://github.com/acme/tools.git","path":"../up"}}`,
		`{"source":{"git":"https://github.com/acme/tools.git","ref":"--upload-pack=x"}}`,
		`{"source":{}}`,
	} {
		call(f.alice, http.MethodPost, "/api/devices/dev_alice/extensions", body, http.StatusBadRequest)
	}
	recorder := doAuthCall(t, f.handler, f.as(f.bob, http.MethodPost, "/api/devices/dev_alice/extensions", `{"source":{"git":"https://github.com/acme/tools.git"}}`))
	if recorder.Code == http.StatusOK {
		t.Fatalf("bob installed on alice's device: %d", recorder.Code)
	}
	worker.mu.Lock()
	worker.extensionError = "fatal: repository 'https://github.com/acme/private.git/' not found"
	worker.mu.Unlock()
	failed := string(call(f.alice, http.MethodPost, "/api/devices/dev_alice/extensions", `{"source":{"git":"https://github.com/acme/private.git"}}`, http.StatusBadGateway))
	if !strings.Contains(failed, "repository") || !strings.Contains(failed, "not found") {
		t.Fatalf("failure = %s", failed)
	}
	_ = json.Unmarshal(call(f.alice, http.MethodDelete, "/api/devices/dev_alice/extensions/corp", "", http.StatusOK), &reply)
	if reply.Action != "removed" {
		t.Fatalf("remove reply = %+v", reply)
	}
	call(f.alice, http.MethodDelete, "/api/devices/dev_alice/extensions/Not_An_Id", "", http.StatusBadRequest)
	worker.mu.Lock()
	defer worker.mu.Unlock()
	if last := worker.extensionRequests[len(worker.extensionRequests)-1]; last.Action != "remove" || last.ExtensionID != "corp" {
		t.Fatalf("last request = %+v", last)
	}
	if len(worker.extensionRequests) != 3 {
		t.Fatalf("requests = %+v (bob's and the refused ones must not reach the device)", worker.extensionRequests)
	}
}
