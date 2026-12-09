package httpapi

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"mime"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

const testArchiveID = "arc_00000000000000000000000000000001"

// archiveFixture is a device that builds archives on request: `archive`
// answers workspace_archive, and a finished archive's bytes are read in
// chunks with read_file.
func archiveFixture(t *testing.T, zip []byte, archive func(wsWorkspaceArchivePayload) any) (isolationFixture, *fakeDevice) {
	t.Helper()
	f := newIsolationFixture(t)
	live := httptest.NewServer(f.handler)
	t.Cleanup(live.Close)
	var mu sync.Mutex
	device := connectFakeDevice(t, live, f.aliceDevice, map[string]any{
		"capabilities": []string{},
		"device":       map[string]any{"id": "dev_alice", "label": "Alice's laptop", "status": "connected"},
		"workspace":    map[string]any{"id": "ws_alice", "name": "W", "localPath": "/tmp/w"},
	}, map[string]fakeAnswer{
		wsWorkspaceArchiveType: func(raw json.RawMessage) (string, any) {
			var request wsWorkspaceArchivePayload
			if err := json.Unmarshal(raw, &request); err != nil {
				t.Errorf("archive request: %s", raw)
			}
			mu.Lock()
			defer mu.Unlock()
			return wsWorkspaceArchivedType, archive(request)
		},
		wsReadFileType: func(raw json.RawMessage) (string, any) {
			var request struct {
				ArchiveID string                 `json:"archiveId"`
				Download  *wsFileDownloadRequest `json:"download"`
			}
			if err := json.Unmarshal(raw, &request); err != nil || request.Download == nil || request.ArchiveID != testArchiveID {
				t.Errorf("archive chunk request: %s", raw)
				return wsFileReadType, map[string]any{"error": "bad request", "code": "not_found"}
			}
			end := min(request.Download.Offset+fileDownloadChunkBytes, int64(len(zip)))
			return wsFileReadType, map[string]any{"downloadChunk": wsFileDownloadChunk{
				Offset: request.Download.Offset, Size: int64(len(zip)), Revision: "zip-1",
				DataBase64: base64.StdEncoding.EncodeToString(zip[request.Download.Offset:end]),
			}}
		},
	})
	return f, device
}

func archiveRoute(suffix, query string) string {
	return "/api/workspace-files/archives" + suffix + "?workspaceId=ws_alice" + query
}

func TestWorkspaceArchiveStartPollCancelAndDownload(t *testing.T) {
	zip := bytes.Repeat([]byte("PK\x03\x04zip-bytes"), 40000) // several chunks
	size := int64(len(zip))
	state := "running"
	f, device := archiveFixture(t, zip, func(request wsWorkspaceArchivePayload) any {
		reply := wsWorkspaceArchivedPayload{WorkspaceID: request.WorkspaceID, ArchiveID: testArchiveID, State: state, Name: "_work.zip", Files: 3, Bytes: 99}
		switch request.Op {
		case "start":
			if request.Path != "recon/_work" {
				t.Errorf("start path %q", request.Path)
			}
		case "status":
			if request.ArchiveID != testArchiveID {
				t.Errorf("status id %q", request.ArchiveID)
			}
			if state == "ready" {
				reply.ArchiveBytes = &size
			}
		case "cancel":
			reply.State = "cancelled"
		}
		return reply
	})
	call := func(method, path string) *httptest.ResponseRecorder {
		return doAuthCall(t, f.handler, f.as(f.alice, method, path, ""))
	}
	var reply wsWorkspaceArchivedPayload
	started := call(http.MethodPost, archiveRoute("", "&path="+"recon%2F_work"))
	expectStatus(t, started, http.StatusOK, "start")
	if err := json.Unmarshal(started.Body.Bytes(), &reply); err != nil || reply.ArchiveID != testArchiveID || reply.State != "running" || reply.Name != "_work.zip" || reply.Files != 3 || reply.Bytes != 99 {
		t.Fatalf("start reply %s (%v)", started.Body.String(), err)
	}
	polled := call(http.MethodGet, archiveRoute("/"+testArchiveID, ""))
	expectStatus(t, polled, http.StatusOK, "status")
	if !strings.Contains(polled.Body.String(), `"state":"running"`) || strings.Contains(polled.Body.String(), "archiveBytes") {
		t.Fatalf("running status %s", polled.Body.String())
	}

	notReady := call(http.MethodPost, archiveRoute("/"+testArchiveID+"/download-link", ""))
	expectStatus(t, notReady, http.StatusConflict, "link before ready")
	if !strings.Contains(notReady.Body.String(), "archive_not_ready") || len(device.received(wsReadFileType)) != 0 {
		t.Fatalf("not ready: %s", notReady.Body.String())
	}

	state = "ready"
	ready := call(http.MethodGet, archiveRoute("/"+testArchiveID, ""))
	if !strings.Contains(ready.Body.String(), `"archiveBytes":`+strconv.Itoa(len(zip))) {
		t.Fatalf("ready status %s", ready.Body.String())
	}
	minted := call(http.MethodPost, archiveRoute("/"+testArchiveID+"/download-link", ""))
	expectStatus(t, minted, http.StatusOK, "mint")
	var link downloadLinkReply
	if err := json.Unmarshal(minted.Body.Bytes(), &link); err != nil || link.Name != "_work.zip" || link.Size != size || !strings.HasPrefix(link.URL, "/api/downloads/") || len(link.URL) < len("/api/downloads/")+43 || !link.ExpiresAt.After(time.Now()) {
		t.Fatalf("link %s (%v)", minted.Body.String(), err)
	}
	// The link is the credential: no cookie, no Origin.
	download := doAuthCall(t, f.handler, authCall{method: http.MethodGet, path: link.URL})
	expectStatus(t, download, http.StatusOK, "redeem")
	if !bytes.Equal(download.Body.Bytes(), zip) {
		t.Fatalf("download = %d bytes, want %d", download.Body.Len(), len(zip))
	}
	header := download.Header()
	_, params, err := mime.ParseMediaType(header.Get("Content-Disposition"))
	if err != nil || params["filename"] != "_work.zip" {
		t.Fatalf("filename %v %v", params, err)
	}
	if header.Get("Content-Type") != "application/zip" || header.Get("Content-Length") != strconv.Itoa(len(zip)) || header.Get("X-Foundry-File-Size") != strconv.Itoa(len(zip)) ||
		header.Get("Cache-Control") != "no-store" || header.Get("Referrer-Policy") != "no-referrer" || header.Get("X-Content-Type-Options") != "nosniff" || !strings.Contains(header.Get("Content-Security-Policy"), "sandbox") {
		t.Fatalf("download headers %v", header)
	}
	// Chunked, never one read of the whole archive (the mint read the first).
	if chunks := len(device.received(wsReadFileType)); chunks < 8 {
		t.Fatalf("%d chunk reads for %d bytes", chunks, len(zip))
	}
	again := doAuthCall(t, f.handler, authCall{method: http.MethodGet, path: link.URL})
	expectStatus(t, again, http.StatusNotFound, "second redeem")
	if !strings.Contains(again.Body.String(), "download_link_invalid") {
		t.Fatalf("second redeem body %s", again.Body.String())
	}

	cancelled := call(http.MethodDelete, archiveRoute("/"+testArchiveID, ""))
	expectStatus(t, cancelled, http.StatusNoContent, "cancel")
	if requests := device.received(wsWorkspaceArchiveType); len(requests) != 6 || !strings.Contains(string(requests[5]), `"op":"cancel"`) {
		t.Fatalf("archive requests: %d", len(requests))
	}
}

func TestWorkspaceArchiveRefusalsAndFailures(t *testing.T) {
	f, _ := archiveFixture(t, nil, func(request wsWorkspaceArchivePayload) any {
		switch {
		case request.Op == "start" && request.Path == "missing":
			return wsWorkspaceArchivedPayload{WorkspaceID: request.WorkspaceID, Code: "not_found", Error: "requested folder is outside the workspace"}
		case request.Op == "start" && request.Path == "busy":
			return wsWorkspaceArchivedPayload{WorkspaceID: request.WorkspaceID, Code: "busy", Error: "Two archives are already being built"}
		case request.Op == "status" && request.ArchiveID == "arc_gone":
			return wsWorkspaceArchivedPayload{WorkspaceID: request.WorkspaceID, Code: "not_found", Error: "The archive is gone; start it again."}
		case request.Op == "cancel":
			return wsWorkspaceArchivedPayload{WorkspaceID: request.WorkspaceID, Code: "not_found", Error: "The archive is gone; start it again."}
		}
		return wsWorkspaceArchivedPayload{WorkspaceID: request.WorkspaceID, ArchiveID: testArchiveID, State: "failed", Name: "big.zip", Files: 7, Bytes: 5000, Code: "too_large", Error: "The archive would exceed 100 MiB; download a smaller folder."}
	})
	call := func(method, path string) *httptest.ResponseRecorder {
		return doAuthCall(t, f.handler, f.as(f.alice, method, path, ""))
	}
	missing := call(http.MethodPost, archiveRoute("", "&path=missing"))
	expectStatus(t, missing, http.StatusNotFound, "outside folder")
	if !strings.Contains(missing.Body.String(), "file_missing") || !strings.Contains(missing.Body.String(), "outside the workspace") {
		t.Fatalf("missing body %s", missing.Body.String())
	}
	busy := call(http.MethodPost, archiveRoute("", "&path=busy"))
	expectStatus(t, busy, http.StatusTooManyRequests, "busy device")
	if busy.Header().Get("Retry-After") == "" || !strings.Contains(busy.Body.String(), "archive_busy") {
		t.Fatalf("busy: %v %s", busy.Header(), busy.Body.String())
	}
	gone := call(http.MethodGet, archiveRoute("/arc_gone", ""))
	expectStatus(t, gone, http.StatusNotFound, "unknown archive")
	expectStatus(t, call(http.MethodPost, archiveRoute("/arc_gone/download-link", "")), http.StatusNotFound, "link for an unknown archive")
	expectStatus(t, call(http.MethodDelete, archiveRoute("/arc_gone", "")), http.StatusNoContent, "cancel of a gone archive")
	// A job that ran and failed is an answer, with its reason.
	failed := call(http.MethodGet, archiveRoute("/"+testArchiveID, ""))
	expectStatus(t, failed, http.StatusOK, "failed job")
	var reply wsWorkspaceArchivedPayload
	if err := json.Unmarshal(failed.Body.Bytes(), &reply); err != nil || reply.State != "failed" || reply.Code != "too_large" || !strings.Contains(reply.Error, "100 MiB") {
		t.Fatalf("failed reply %s", failed.Body.String())
	}
	expectStatus(t, call(http.MethodPost, archiveRoute("/"+testArchiveID+"/download-link", "")), http.StatusConflict, "link for a failed job")
}

func TestWorkspaceArchiveAccessAndOfflineDevice(t *testing.T) {
	zip := bytes.Repeat([]byte{7}, 100)
	size := int64(len(zip))
	f, _ := archiveFixture(t, zip, func(request wsWorkspaceArchivePayload) any {
		return wsWorkspaceArchivedPayload{WorkspaceID: request.WorkspaceID, ArchiveID: testArchiveID, State: "ready", Name: "w.zip", ArchiveBytes: &size}
	})
	ownership := f.server.store.(store.OwnershipStore)
	// A viewer may build and read an archive, as they may read the files.
	if err := ownership.SetWorkspaceMember(context.Background(), "ws_alice", f.bobID, store.WorkspaceRoleViewer, f.aliceID); err != nil {
		t.Fatal(err)
	}
	as := func(user, method, path string) int {
		return doAuthCall(t, f.handler, f.as(user, method, path, "")).Code
	}
	if status := as(f.bob, http.MethodPost, archiveRoute("", "&path=src")); status != http.StatusOK {
		t.Fatalf("viewer start: %d", status)
	}
	if status := as(f.bob, http.MethodPost, archiveRoute("/"+testArchiveID+"/download-link", "")); status != http.StatusOK {
		t.Fatalf("viewer link: %d", status)
	}
	// Another workspace's id is not reachable through this one's route.
	if status := as(f.bob, http.MethodGet, "/api/workspace-files/archives/"+testArchiveID+"?workspaceId=ws_none"); status != http.StatusNotFound {
		t.Fatalf("unknown workspace: %d", status)
	}
	// A device that is not connected.
	g := newIsolationFixture(t)
	offline := doAuthCall(t, g.handler, g.as(g.alice, http.MethodPost, archiveRoute("", "&path=src"), ""))
	expectStatus(t, offline, http.StatusConflict, "offline device")
	if !strings.Contains(offline.Body.String(), "device_offline") {
		t.Fatalf("offline body %s", offline.Body.String())
	}
}
