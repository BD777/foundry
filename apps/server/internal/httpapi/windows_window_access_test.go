package httpapi

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/foundry-dev/foundry/apps/server/internal/resources"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

func TestWindowsWindowAccessIsOwnerOnly(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	path := "/api/devices/dev_alice/resources/windows-window-access"
	for _, action := range []string{"list", "revoke"} {
		body := `{"action":"` + action + `"}`
		code := doAuthCall(t, f.handler, f.as(f.bob, http.MethodPost, path, body)).Code
		if code != http.StatusNotFound && code != http.StatusForbidden {
			t.Fatalf("another account can %s: HTTP %d", action, code)
		}
	}
	expectStatus(t, doAuthCall(t, f.handler, f.as(f.alice, http.MethodPost, path,
		`{"action":"request","choice":"48f8d964-f695-4cbc-ad46-4365f1833684","approved":true}`)),
		http.StatusBadRequest, "a client cannot supply an approval")
	expectStatus(t, doAuthCall(t, f.handler, f.as(f.alice, http.MethodPost, path,
		`{"action":"list"}`)), http.StatusConflict, "the owner reaches the offline device")
}

func TestWindowsWindowAccessForLeaseRequiresLocalConsent(t *testing.T) {
	t.Parallel()
	f := newReachFixture(t)
	ctx := context.Background()
	session, err := f.db.CreateAgentSession(ctx, store.CreateAgentSessionInput{
		CreatedByUserID: f.aliceID, WorkspaceID: "ws_alice", AgentID: "agent_alice", Provider: "claude", Prompt: "Use the Windows window",
	})
	if err != nil {
		t.Fatal(err)
	}
	token, err := f.db.MintAgentSessionToken(ctx, session.ID)
	if err != nil {
		t.Fatal(err)
	}
	live := httptest.NewServer(f.handler)
	defer live.Close()
	const key = "computer_use/windows/desktop"
	const choice = "48f8d964-f695-4cbc-ad46-4365f1833684"
	source := store.ResourceSource{Kind: "device", ID: "dev_alice", Label: "Alice's PC"}
	report := func(readiness store.ResourceReadiness) error {
		_, err := f.server.resources.Report(ctx, source, store.ResourcesReport{Instances: []store.DetectedResource{{
			Key: key, Name: "Windows window control", Type: "computer_use", Platform: "windows",
			Detector: "computer_use.windows.cua-driver@1", Readiness: readiness,
			Backends: []store.ResourceBackend{{ID: "cua-driver", Mode: "remote_ops", Version: "0.69.2", Readiness: readiness}},
		}}})
		return err
	}
	device := connectFakeDevice(t, live, f.aliceDevice, map[string]any{
		"capabilities":     []string{windowsWindowAccessCapability},
		"activeSessionIds": []string{session.ID},
		"device":           map[string]any{"id": "dev_alice", "label": source.Label, "status": "connected"},
		"workspace":        map[string]any{"id": "ws_alice", "name": "W", "localPath": `C:\fixture`},
	}, map[string]fakeAnswer{
		wsWindowsWindowAccessType: func(payload json.RawMessage) (string, any) {
			switch string(payload) {
			case `{"action":"list"}`:
				return wsWindowsWindowAccessResultType, store.WindowsWindowAccessResult{OK: true,
					Windows: []store.WindowsWindowChoice{{ID: choice, Title: "Blank document", App: "Notepad"}}}
			case `{"action":"request","choice":"` + choice + `"}`:
				return wsWindowsWindowAccessResultType, store.WindowsWindowAccessResult{ErrorCode: "approval_declined", Error: "The PC user chose Deny."}
			case `{"action":"request","choice":"48f8d964-f695-4cbc-ad46-4365f1833685"}`:
				if err := report(store.ResourceReadiness{Ready: true, Level: "permitted"}); err != nil {
					t.Error(err)
				}
				return wsWindowsWindowAccessResultType, store.WindowsWindowAccessResult{OK: true}
			default:
				t.Errorf("unexpected Worker request %s", payload)
				return wsWindowsWindowAccessResultType, store.WindowsWindowAccessResult{}
			}
		},
	})
	if err := report(store.ResourceReadiness{Level: "configured", Missing: []string{"cua_driver_windows_window_not_approved"}}); err != nil {
		t.Fatal(err)
	}
	id := resources.InstanceID(source.ID, key)
	acquire := func(window string) (string, bool) {
		content, failed := mcpContentCall(t, f.handler, token, "acquire_resource", map[string]any{
			"resourceId": id, "windowsWindow": window,
		})
		return content[0]["text"].(string), failed
	}
	if text, failed := acquire("123456"); !failed || !strings.Contains(text, "current Windows window list") {
		t.Fatalf("raw HWND request = %s", text)
	}
	if text, failed := acquire("list"); failed || !strings.Contains(text, "Blank document") || strings.Contains(text, `"lease":`) {
		t.Fatalf("list without a lease = %s", text)
	}
	if text, failed := acquire(choice); !failed || !strings.Contains(text, "approval_declined") {
		t.Fatalf("locally denied request = %s", text)
	}
	text, failed := acquire("48f8d964-f695-4cbc-ad46-4365f1833685")
	var granted struct {
		Lease resources.View `json:"lease"`
	}
	if err := json.Unmarshal([]byte(text), &granted); failed || err != nil || granted.Lease.State != store.LeaseActive {
		t.Fatalf("locally approved request = %s", text)
	}
	if count := len(device.received(wsWindowsWindowAccessType)); count != 3 {
		t.Fatalf("Worker received %d calls, want list and two prompts", count)
	}
}
