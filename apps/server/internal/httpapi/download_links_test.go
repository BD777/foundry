package httpapi

import (
	"bytes"
	"context"
	"encoding/json"
	"mime"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

func redeem(t *testing.T, f isolationFixture, link string) *httptest.ResponseRecorder {
	t.Helper()
	return doAuthCall(t, f.handler, authCall{method: http.MethodGet, path: link})
}

func mintSessionLink(t *testing.T, f isolationFixture, user, sessionID, path string) *httptest.ResponseRecorder {
	t.Helper()
	return doAuthCall(t, f.handler, f.as(user, http.MethodPost, "/api/agent-sessions/"+sessionID+"/files/download-link?path="+url.QueryEscape(path), ""))
}

func linkOf(t *testing.T, recorder *httptest.ResponseRecorder) downloadLinkReply {
	t.Helper()
	expectStatus(t, recorder, http.StatusOK, "mint")
	var link downloadLinkReply
	if err := json.Unmarshal(recorder.Body.Bytes(), &link); err != nil || link.URL == "" {
		t.Fatalf("link %s (%v)", recorder.Body.String(), err)
	}
	return link
}

func TestSessionFileDownloadLinkIsSingleUseAndKeepsViewerPolicy(t *testing.T) {
	data := bytes.Repeat([]byte("第😀行\r\n"), 40000)
	f, _, session := downloadTestFixture(t, []string{}, func(path string, request wsFileDownloadRequest) any { return downloadAnswer(data, path, request) })
	ownership := f.server.store.(store.OwnershipStore)
	if err := ownership.SetWorkspaceMember(context.Background(), "ws_alice", f.bobID, store.WorkspaceRoleViewer, f.aliceID); err != nil {
		t.Fatal(err)
	}
	// A viewer may link a file inside the workspace, not one outside it.
	outside := mintSessionLink(t, f, f.bob, session.ID, "/tmp/outside/file.json")
	expectStatus(t, outside, http.StatusForbidden, "viewer outside reference")
	inside := linkOf(t, mintSessionLink(t, f, f.bob, session.ID, "/tmp/w/数据.json"))
	if inside.Name != "数据.json" || inside.Size != int64(len(data)) {
		t.Fatalf("link %+v", inside)
	}
	response := redeem(t, f, inside.URL)
	expectStatus(t, response, http.StatusOK, "redeem")
	if !bytes.Equal(response.Body.Bytes(), data) || response.Header().Get("Content-Length") != strconv.Itoa(len(data)) || response.Header().Get("Referrer-Policy") != "no-referrer" {
		t.Fatalf("redeem: %d bytes, %v", response.Body.Len(), response.Header())
	}
	expectStatus(t, redeem(t, f, inside.URL), http.StatusNotFound, "second use")

	// A member's link to a file outside needs Member again when it is used.
	if err := ownership.SetWorkspaceMember(context.Background(), "ws_alice", f.bobID, store.WorkspaceRoleMember, f.aliceID); err != nil {
		t.Fatal(err)
	}
	named := linkOf(t, mintSessionLink(t, f, f.bob, session.ID, "/tmp/outside/file.json"))
	if err := ownership.SetWorkspaceMember(context.Background(), "ws_alice", f.bobID, store.WorkspaceRoleViewer, f.aliceID); err != nil {
		t.Fatal(err)
	}
	expectStatus(t, redeem(t, f, named.URL), http.StatusNotFound, "demoted to viewer before use")
	// The person who lost the workspace altogether.
	again := linkOf(t, mintSessionLink(t, f, f.bob, session.ID, "/tmp/w/数据.json"))
	if err := ownership.RemoveWorkspaceMember(context.Background(), "ws_alice", f.bobID); err != nil {
		t.Fatal(err)
	}
	revoked := redeem(t, f, again.URL)
	expectStatus(t, revoked, http.StatusNotFound, "membership revoked before use")
	if !strings.Contains(revoked.Body.String(), "download_link_invalid") || bytes.Contains(revoked.Body.Bytes(), data[:64]) {
		t.Fatalf("revoked: %s", revoked.Body.String())
	}
}

func TestWorkspaceFileDownloadLinkStreamsTheFileOnce(t *testing.T) {
	data := bytes.Repeat([]byte("辩论赛😀\r\n"), 30000)
	f, device, _ := downloadTestFixture(t, []string{}, func(path string, request wsFileDownloadRequest) any {
		if path == "missing.txt" {
			return map[string]any{"code": "not_found", "error": "not found"}
		}
		return downloadAnswer(data, path, request)
	})
	mint := func(user, path string) *httptest.ResponseRecorder {
		return doAuthCall(t, f.handler, f.as(user, http.MethodPost, "/api/workspace-files/download-link?workspaceId=ws_alice&path="+url.QueryEscape(path), ""))
	}
	expectStatus(t, mint(f.alice, "missing.txt"), http.StatusNotFound, "missing file")
	expectStatus(t, mint(f.alice, " "), http.StatusBadRequest, "no path")
	expectStatus(t, mint(f.bob, "第十届/资料.md"), http.StatusNotFound, "not a member")
	link := linkOf(t, mint(f.alice, "第十届/资料.md"))
	if link.Name != "资料.md" || link.Size != int64(len(data)) {
		t.Fatalf("link %+v", link)
	}
	response := redeem(t, f, link.URL)
	expectStatus(t, response, http.StatusOK, "redeem")
	if !bytes.Equal(response.Body.Bytes(), data) {
		t.Fatalf("redeem: %d bytes, want %d", response.Body.Len(), len(data))
	}
	if _, params, err := mime.ParseMediaType(response.Header().Get("Content-Disposition")); err != nil || params["filename"] != "资料.md" {
		t.Fatalf("filename %v %v", params, err)
	}
	expectStatus(t, redeem(t, f, link.URL), http.StatusNotFound, "second use")
	if len(device.received(wsReadFileType)) == 0 || len(device.received(wsReadSessionFileType)) != 0 {
		t.Fatal("a workspace file link reads through the workspace file reader")
	}
}

func TestDownloadLinkExpiresAndHeadDoesNotSpendIt(t *testing.T) {
	data := []byte("small file")
	f, _, session := downloadTestFixture(t, []string{}, func(path string, request wsFileDownloadRequest) any { return downloadAnswer(data, path, request) })
	link := linkOf(t, mintSessionLink(t, f, f.alice, session.ID, "/tmp/w/a.txt"))
	head := doAuthCall(t, f.handler, authCall{method: http.MethodHead, path: link.URL})
	expectStatus(t, head, http.StatusMethodNotAllowed, "HEAD")
	expectStatus(t, redeem(t, f, link.URL), http.StatusOK, "GET after HEAD")

	old := downloadLinkTTL
	downloadLinkTTL = 30 * time.Millisecond
	defer func() { downloadLinkTTL = old }()
	short := linkOf(t, mintSessionLink(t, f, f.alice, session.ID, "/tmp/w/a.txt"))
	time.Sleep(60 * time.Millisecond)
	expired := redeem(t, f, short.URL)
	expectStatus(t, expired, http.StatusNotFound, "expired")
	if !strings.Contains(expired.Body.String(), "download_link_invalid") {
		t.Fatalf("expired: %s", expired.Body.String())
	}
	for _, token := range []string{"nothing", strings.Repeat("A", 43)} {
		unknown := redeem(t, f, "/api/downloads/"+token)
		expectStatus(t, unknown, http.StatusNotFound, "unknown token")
	}
}

func TestDownloadLinkMintSurfacesEveryRefusalAndCapsBySize(t *testing.T) {
	const gib = int64(1) << 30
	f, _, session := downloadTestFixture(t, []string{}, func(path string, request wsFileDownloadRequest) any {
		switch path {
		case "/tmp/w/missing":
			return map[string]any{"code": "not_found", "error": "not found"}
		case "/tmp/w/sensitive":
			return map[string]any{"code": "sensitive", "error": "looks like a secret"}
		case "/tmp/w/over-device-cap":
			return map[string]any{"code": "too_large", "error": "file exceeds the device limit"}
		}
		size := map[string]int64{"/tmp/w/150MiB": 150 << 20, "/tmp/w/2GiB": 2 * gib, "/tmp/w/3GiB": 3 * gib}[path]
		answer := downloadAnswer(bytes.Repeat([]byte{1}, 3*fileDownloadChunkBytes), path, request)
		chunk := answer["downloadChunk"].(wsFileDownloadChunk)
		chunk.Size = size
		answer["downloadChunk"] = chunk
		return answer
	})
	for path, want := range map[string]int{
		"/tmp/w/missing":         http.StatusNotFound,
		"/tmp/w/sensitive":       http.StatusForbidden,
		"/tmp/w/over-device-cap": http.StatusRequestEntityTooLarge,
		"/tmp/w/3GiB":            http.StatusRequestEntityTooLarge,
	} {
		refused := mintSessionLink(t, f, f.alice, session.ID, path)
		expectStatus(t, refused, want, path)
		if strings.Contains(refused.Body.String(), "/api/downloads/") {
			t.Fatalf("%s: a refusal carries no link: %s", path, refused.Body.String())
		}
	}
	// 100 MiB is the in-page limit; the link path allows up to 2 GiB.
	inPage := doAuthCall(t, f.handler, f.as(f.alice, http.MethodGet, "/api/agent-sessions/"+session.ID+"/files/download?path="+url.QueryEscape("/tmp/w/150MiB"), ""))
	expectStatus(t, inPage, http.StatusRequestEntityTooLarge, "in-page download of 150 MiB")
	if !strings.Contains(inPage.Body.String(), "file_too_large") || !strings.Contains(inPage.Body.String(), "100 MiB") {
		t.Fatalf("in-page refusal %s", inPage.Body.String())
	}
	for path, size := range map[string]int64{"/tmp/w/150MiB": 150 << 20, "/tmp/w/2GiB": 2 * gib} {
		if link := linkOf(t, mintSessionLink(t, f, f.alice, session.ID, path)); link.Size != size {
			t.Fatalf("%s link size %d, want %d", path, link.Size, size)
		}
	}
	tooLarge := mintSessionLink(t, f, f.alice, session.ID, "/tmp/w/3GiB")
	if !strings.Contains(tooLarge.Body.String(), "2 GiB") {
		t.Fatalf("3 GiB refusal %s", tooLarge.Body.String())
	}
}

func TestDownloadLinkMintFailsAtMintWhenTheDeviceIsOffline(t *testing.T) {
	f := newIsolationFixture(t)
	offline := doAuthCall(t, f.handler, f.as(f.alice, http.MethodPost, archiveRoute("/"+testArchiveID+"/download-link", ""), ""))
	expectStatus(t, offline, http.StatusConflict, "offline device")
	if !strings.Contains(offline.Body.String(), "device_offline") || strings.Contains(offline.Body.String(), "/api/downloads/") {
		t.Fatalf("offline: %s", offline.Body.String())
	}
}

func TestDownloadLinkTokensAreNeverLogged(t *testing.T) {
	token := strings.Repeat("S", 43)
	if got := loggablePath(downloadLinkPath + token); strings.Contains(got, token) || !strings.HasPrefix(got, downloadLinkPath) {
		t.Fatalf("loggablePath = %q", got)
	}
	if got := loggablePath("/api/workspace-files/read"); got != "/api/workspace-files/read" {
		t.Fatalf("other paths stay: %q", got)
	}
}

func TestDownloadLinksArePublicRoutesWithUnguessableTokens(t *testing.T) {
	var links downloadLinks
	seen := map[string]bool{}
	for i := 0; i < 500; i++ {
		token, _, err := links.mint(downloadLink{userID: "u"})
		if err != nil || len(token) < 43 || seen[token] {
			t.Fatalf("token %q (%v)", token, err)
		}
		seen[token] = true
	}
	f := newIsolationFixture(t)
	// No credentials at all: an unknown token is "invalid", not "log in".
	unknown := redeem(t, f, "/api/downloads/"+strings.Repeat("B", 43))
	expectStatus(t, unknown, http.StatusNotFound, "unknown token without credentials")
	if !strings.Contains(unknown.Body.String(), "download_link_invalid") {
		t.Fatalf("unknown: %s", unknown.Body.String())
	}
}
