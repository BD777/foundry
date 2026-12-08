package connectors

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"reflect"
	"testing"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/externalaccounts"
	"github.com/foundry-dev/foundry/apps/server/internal/gateway"
	"github.com/foundry-dev/foundry/apps/server/internal/permission"
	"github.com/foundry-dev/foundry/apps/server/internal/sqlitestore"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// Accepting a proposal makes Foundry replay the recorded request itself
// (DEV-265): the body goes out once, its created message is recorded, and a
// proposal that expired sends nothing.
func TestReplayConfirmedWriteSendsTheRecordedRequest(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	st, err := sqlitestore.OpenTestTemplate(filepath.Join(t.TempDir(), "db"), sqlitestore.Options{SecretKeyPath: filepath.Join(t.TempDir(), "key")})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })

	type upstreamWrite struct {
		Method, URI, Body string
		Length            int64
		Headers           http.Header
	}
	writes := make(chan upstreamWrite, 10)
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/agent/v1/capabilities":
			_, _ = w.Write([]byte(`{"token":{"scope":"full"}}`))
		case "/agent/v1/accounts":
			_, _ = w.Write([]byte(`{"accounts":[{"id":"42","name":"Ada"}],"activeId":"42"}`))
		case "/agent/v1":
			_, _ = w.Write([]byte(`{"routes":[{"method":"POST","path":"/agent/v1/conversations/:feedId/messages","access":"write","domain":"im"}]}`))
		default:
			body, err := io.ReadAll(r.Body)
			if err != nil {
				t.Error(err)
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			writes <- upstreamWrite{r.Method, r.RequestURI, string(body), r.ContentLength, r.Header.Clone()}
			if r.Header.Get("Content-Type") == "" {
				w.WriteHeader(http.StatusUnsupportedMediaType)
				return
			}
			_, _ = w.Write([]byte(`{"messageId":"om_created"}`))
		}
	}))
	t.Cleanup(upstream.Close)

	descriptor := acmeExtensionDescriptor()
	descriptor.ServerHeld.Probe[0].Path = "/agent/v1/capabilities"
	descriptor.ServerHeld.Probe[1].Path = "/agent/v1/accounts"
	descriptor.ServerHeld.Probe[2] = store.ConnectorServerHeldProbe{
		ID: "routes", Method: "GET", Path: "/agent/v1",
		Extract: store.ConnectorServerHeldProbeExtract{
			Routes: store.ConnectorServerHeldRoutesExtract{
				Items: "/routes", Method: "/method", Path: "/path", Access: "/access", Domain: "/domain",
			},
		},
	}
	descriptor.ServerHeld.Upstream.PathPrefix = "/agent/v1"
	descriptor.ServerHeld.Writes = []store.ConnectorServerHeldWrite{{
		Method: "POST", Path: "/agent/v1/conversations/:feedId/messages", CreatedMessageID: "/messageId",
		Objects: []store.ConnectorServerHeldWriteObject{{Type: "conversation", From: ":feedId"}},
	}}
	service := externalaccounts.NewService(st, st, externalaccounts.NewRegistry())
	service.Extensions = externalaccounts.NewExtensionTestClient(upstream.Client())
	instance, err := service.CreateExtensionInstance(ctx, "alice", descriptor, store.ConnectorServerHeldInstanceInput{
		Label:  "OpenLark channel",
		Fields: map[string]string{"baseUrl": upstream.URL, "readToken": "fixture-secret", "account": "42"},
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := st.SetWorkspaceExternalAccounts(ctx, "workspace-pa", "alice", []string{instance.AccountID}); err != nil {
		t.Fatal(err)
	}
	session := store.AgentSession{
		ID: "session-channel", DeviceID: "device-alice", WorkspaceID: "workspace-pa",
		CreatedByUserID: "alice", Status: "running", Role: store.AgentSessionRolePersonalAgent,
		Source: store.SessionSourceChat, WorkspaceAccess: store.SessionWorkspaceAccessRead,
	}
	fake := &cfGatewayStore{Store: st, session: session}
	pkg := permission.DefaultPackage("alice", "pkg-channel")
	pkg.ConnectorAccounts = []store.ConnectorAccountPermission{{AccountID: instance.AccountID, Level: store.ConnectorAccessLevelWrite}}
	permissionStore := &extensionPermissionStore{
		cfGatewayStore: fake, workspaceID: "workspace-pa",
		agent: store.PersonalAgent{ID: "assistant-alice", UserID: "alice", WorkspaceID: "workspace-pa", HomeDeviceID: "device-alice", PermissionPackageID: pkg.ID},
		pkg:   pkg,
	}
	extensionGateway := NewExtensionGateway(permissionStore, service, func(context.Context, string, string) (store.ConnectorDescriptor, error) {
		return descriptor, nil
	})
	account, err := st.GetExternalAccount(ctx, instance.AccountID)
	if err != nil {
		t.Fatal(err)
	}
	handle, err := extensionGateway.IssueHandles(ctx, externalaccounts.HandleRequest{
		SessionID: session.ID, DeviceID: session.DeviceID, WorkspaceID: session.WorkspaceID,
		UserID: "alice", Account: account,
	})
	if err != nil {
		t.Fatal(err)
	}
	const body = `{"text":"hello"}`
	const path = "/agent/v1/conversations/oc%3Fown/messages?z=two%2Bwords&a=first+part&a=second"
	const contentType = "application/json; charset=utf-8"
	send := func() *httptest.ResponseRecorder {
		r := httptest.NewRequest(http.MethodPost, ExtensionGatewayPath(descriptor.Kind)+path, bytes.NewBufferString(body))
		r.Header.Set("Authorization", "Bearer "+handle.UserHandle)
		r.Header.Set("Cookie", "session=private")
		r.Header.Set("Content-Type", contentType)
		r.Header.Add("Content-Language", "en")
		r.Header.Add("Content-Language", "zh")
		r.Header.Set("Connection", "Content-Disposition")
		r.Header.Set("Content-Disposition", "inline")
		r.Header.Set("Content-Length", "1")
		recorder := httptest.NewRecorder()
		extensionGateway.Serve(recorder, r, gateway.Device{ID: session.DeviceID, OwnerUserID: "alice"}, descriptor.Kind)
		return recorder
	}
	readWrite := func() upstreamWrite {
		t.Helper()
		select {
		case request := <-writes:
			return request
		default:
			t.Fatal("no request reached the upstream")
			return upstreamWrite{}
		}
	}

	extensionGateway.UsePermission(permissionStore, &extensionRecordingConfirmer{decision: gateway.ConfirmationDecision{Approved: true}})
	if response := send(); response.Code != http.StatusOK {
		t.Fatalf("direct write: %d %s", response.Code, response.Body)
	}
	direct := readWrite()
	if direct.Method != http.MethodPost || direct.URI != "/agent/v1/conversations/oc%3Fown/messages?a=first+part&a=second&z=two%2Bwords" ||
		direct.Body != body || direct.Length != int64(len(body)) || direct.Headers.Get("Content-Type") != contentType ||
		direct.Headers.Get("Authorization") != "Bearer fixture-secret" || direct.Headers.Get("Cookie") != "" ||
		direct.Headers.Get("Content-Disposition") != "" {
		t.Fatalf("direct request = %+v", direct)
	}

	var proposal store.PersonalAgentProposal
	extensionGateway.UsePermission(permissionStore, &Confirmations{
		Store: permissionStore, ProposalTTL: time.Hour,
		OnCreated: func(p store.PersonalAgentProposal) { proposal = p },
	})
	if response := send(); response.Code != http.StatusForbidden || proposal.ID == "" || len(writes) != 0 {
		t.Fatalf("held write: %d %s, proposal=%q, writes=%d", response.Code, response.Body, proposal.ID, len(writes))
	}
	var spec ConnectorConfirmationSpec
	if err := json.Unmarshal(proposal.Spec, &spec); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(spec.Headers, http.Header{"Content-Type": {contentType}, "Content-Language": {"en", "zh"}}) {
		t.Fatalf("stored request headers = %v", spec.Headers)
	}
	accepted, err := st.SetPersonalAgentProposalStatus(ctx, proposal.AssistantID, proposal.ID,
		[]string{store.PersonalAgentProposalPending}, store.PersonalAgentProposalAccepted, store.PersonalAgentViaWeb, "")
	if err != nil {
		t.Fatal(err)
	}
	if response := send(); response.Code != http.StatusForbidden || len(writes) != 0 {
		t.Fatalf("retry during approval: %d %s, writes=%d", response.Code, response.Body, len(writes))
	}
	detail, err := extensionGateway.ReplayConfirmedWrite(ctx, accepted)
	if err != nil || detail != "message id om_created" {
		t.Fatalf("replay = %q (%v)", detail, err)
	}
	if replayed := readWrite(); !reflect.DeepEqual(replayed, direct) {
		t.Fatalf("replay = %+v, direct = %+v", replayed, direct)
	}

	// Old proposals have no headers field.
	var legacySpec map[string]json.RawMessage
	if err := json.Unmarshal(accepted.Spec, &legacySpec); err != nil {
		t.Fatal(err)
	}
	delete(legacySpec, "headers")
	accepted.Spec, err = json.Marshal(legacySpec)
	if err != nil {
		t.Fatal(err)
	}
	accepted.ID = "proposal-legacy"
	if _, err := extensionGateway.ReplayConfirmedWrite(ctx, accepted); err != nil {
		t.Fatalf("legacy replay: %v", err)
	}
	if legacy := readWrite(); legacy.Headers.Get("Content-Type") != "application/json" ||
		legacy.URI != direct.URI || legacy.Body != direct.Body || legacy.Length != direct.Length {
		t.Fatalf("legacy replay = %+v", legacy)
	}
	// The message it created is recorded for the session, so the channel
	// drops the echo as it does for a write the session forwarded itself.
	events, err := st.ListExternalAccountEventsByKind(ctx, account.ID, ExtensionWriteCreatedMessage, "", 20)
	if err != nil {
		t.Fatal(err)
	}
	found := false
	for _, event := range events {
		if event.SessionID == session.ID {
			found = true
		}
	}
	if !found {
		t.Fatalf("the replayed message was not recorded: %+v", events)
	}

	proposal.ExpiresAt = time.Now().Add(-time.Minute).UTC().Format(time.RFC3339Nano)
	if _, err := extensionGateway.ReplayConfirmedWrite(ctx, proposal); err == nil {
		t.Fatal("an expired proposal replayed")
	}
	if len(writes) != 0 {
		t.Fatal("the expired proposal sent a request")
	}
}
