package httpapi

import (
	"context"
	"strings"
	"testing"
	"time"

	storepkg "github.com/foundry-dev/foundry/apps/server/internal/store"
	"github.com/gorilla/websocket"
)

// An input sent on a live connection that the device never starts is sent
// on that connection again once it has waited unstartedResendAfter, and not
// before (DEV-399, 2026-12-09: a Worker lost its execution host's
// acknowledgement and the person's message waited an hour, until the
// device happened to reconnect). Worker and host drop a repeat they hold.
func TestUnstartedInputIsSentAgainOnTheLiveConnection(t *testing.T) {
	t.Parallel()
	store := newEmptyTestStore(t)
	workspace := storepkg.WorkspaceProjection{
		ID:             "ws_resend",
		Name:           "Resend Workspace",
		LocalPath:      "/tmp/ws_resend",
		Baseline:       "main",
		ContextSummary: "resend",
		AcceptedCount:  0,
		ResolvedCount:  0,
		DeviceID:       "dev_resend",
		DeviceLabel:    "Resend Device",
	}
	device := storepkg.DeviceProjection{
		ID:            "dev_resend",
		Label:         "Resend Device",
		Status:        "connected",
		LastSeenLabel: "online",
	}
	agent := storepkg.AgentProjection{
		ID:            "agent_resend_codex",
		WorkspaceID:   "ws_resend",
		DeviceID:      "dev_resend",
		DeviceLabel:   "Resend Device",
		Provider:      "codex",
		Status:        "healthy",
		AuthMode:      "local_config",
		SecretStored:  "local",
		ConfigScope:   "workspace",
		ConfigLabel:   "device local login",
		LastSeenLabel: "online",
	}
	if err := store.RegisterDaemon(context.Background(), storepkg.DaemonRegistration{
		Device:         device,
		Workspace:      workspace,
		ProviderHealth: []storepkg.ProviderHealth{},
		Assets:         []storepkg.AssetProjection{},
		Agents:         []storepkg.AgentProjection{agent},
	}); err != nil {
		t.Fatalf("register daemon seed: %v", err)
	}
	session, err := store.CreateAgentSession(context.Background(), storepkg.CreateAgentSessionInput{
		WorkspaceID: "ws_resend",
		AgentID:     "agent_resend_codex",
		Provider:    "codex",
		Prompt:      "Recover queued session",
	})
	if err != nil {
		t.Fatalf("create queued agent session: %v", err)
	}

	server := NewServer(store)
	testServer := serveForTest(t, server)

	wsURL := "ws" + strings.TrimPrefix(testServer.URL, "http") + "/api/daemon/ws"
	conn, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if err != nil {
		t.Fatalf("dial daemon websocket: %v", err)
	}
	defer conn.Close()
	if err := conn.SetReadDeadline(time.Now().Add(3 * time.Second)); err != nil {
		t.Fatalf("set websocket read deadline: %v", err)
	}

	writeWSForTest(t, conn, "hello", map[string]any{
		"device": map[string]any{
			"id":            "dev_resend",
			"label":         "Resend Device",
			"status":        "connected",
			"lastSeenLabel": "online",
		},
		"workspace": map[string]any{
			"id":             "ws_resend",
			"name":           "Resend Workspace",
			"localPath":      "/tmp/ws_resend",
			"baseline":       "main",
			"contextSummary": "resend",
			"acceptedCount":  0,
			"resolvedCount":  0,
		},
		"providerHealth": []map[string]any{},
		"assets":         []map[string]any{},
		"agents": []map[string]any{{
			"id":            "agent_resend_codex",
			"workspaceId":   "ws_resend",
			"deviceId":      "dev_resend",
			"deviceLabel":   "Resend Device",
			"provider":      "codex",
			"status":        "healthy",
			"authMode":      "local_config",
			"secretStored":  "local",
			"configScope":   "workspace",
			"configLabel":   "device local login",
			"lastSeenLabel": "online",
		}},
	})
	readWSTypeForTest(t, conn, "registered")

	var runSession struct {
		Session map[string]any `json:"session"`
	}
	readWSPayloadForTest(t, conn, "run_session", &runSession)
	if runSession.Session["id"] != session.ID {
		t.Fatalf("first send = %#v; want %s", runSession.Session, session.ID)
	}
	// Not yet due: nothing is sent again. (A read deadline would break the
	// socket, so the log says whether anything went out.)
	if logged := captureLog(func() { server.hub.ResendUnstarted(context.Background(), time.Now()) }); strings.Contains(logged, "unstarted resend: device=dev_resend session="+session.ID) {
		t.Fatalf("resent before the input waited long enough: %q", logged)
	}

	// Due and still queued: the same input goes out again, once.
	logged := captureLog(func() {
		server.hub.ResendUnstarted(context.Background(), time.Now().Add(unstartedResendAfter))
	})
	want := "unstarted resend: device=dev_resend session=" + session.ID + " input=" + session.Input.ID + " age=3m"
	if !strings.Contains(logged, want) {
		t.Fatalf("resend log = %q; want a line with %q", logged, want)
	}
	runSession.Session = nil
	readWSPayloadForTest(t, conn, "run_session", &runSession)
	if runSession.Session["id"] != session.ID {
		t.Fatalf("resend = %#v; want %s", runSession.Session, session.ID)
	}
	// Sent again just now: not due again yet.
	if logged := captureLog(func() { server.hub.ResendUnstarted(context.Background(), time.Now()) }); strings.Contains(logged, "unstarted resend: device=dev_resend session="+session.ID) {
		t.Fatalf("resent twice in a row: %q", logged)
	}
}
