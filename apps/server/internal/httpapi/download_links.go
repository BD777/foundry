package httpapi

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"net/http"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// A download link lets the browser's own download manager fetch a file to
// disk instead of a page holding it in memory. Minting a link does the
// authorization and reads the file's first chunk, so every refusal is a normal
// JSON error at mint time; the link is the credential for one GET, valid for a
// few minutes, held in memory only (a restart ends them all).

const downloadLinkPath = "/api/downloads/"

// downloadLinkTTL is how long a minted link can still be redeemed.
var downloadLinkTTL = 5 * time.Minute

const (
	downloadKindArchive   = "archive"
	downloadKindSession   = "session"
	downloadKindWorkspace = "workspace"
)

type downloadLink struct {
	userID      string
	workspaceID string
	kind        string
	archiveID   string
	sessionID   string
	path        string
	// name is the downloaded file's name; needMember: a session file outside
	// the workspace that only an answer named, which needs Member to read.
	name       string
	needMember bool
	expires    time.Time
}

type downloadLinks struct {
	mu    sync.Mutex
	items map[string]downloadLink
}

// mint stores link and returns its token: 256 random bits.
func (l *downloadLinks) mint(link downloadLink) (string, time.Time, error) {
	raw := make([]byte, 32)
	if _, err := rand.Read(raw); err != nil {
		return "", time.Time{}, err
	}
	token := base64.RawURLEncoding.EncodeToString(raw)
	now := time.Now()
	link.expires = now.Add(downloadLinkTTL)
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.items == nil {
		l.items = map[string]downloadLink{}
	}
	for existing, other := range l.items {
		if now.After(other.expires) {
			delete(l.items, existing)
		}
	}
	l.items[token] = link
	return token, link.expires, nil
}

// redeem takes the link out: a token works once.
func (l *downloadLinks) redeem(token string) (downloadLink, bool) {
	l.mu.Lock()
	defer l.mu.Unlock()
	link, ok := l.items[token]
	if !ok {
		return downloadLink{}, false
	}
	delete(l.items, token)
	return link, time.Now().Before(link.expires)
}

type downloadLinkReply struct {
	URL       string    `json:"url"`
	ExpiresAt time.Time `json:"expiresAt"`
	Name      string    `json:"name"`
	Size      int64     `json:"size"`
}

// linkedStream is the download a link stands for. The role is checked by the
// caller; the device still checks the path on every chunk.
func (s *Server) linkedStream(workspace store.WorkspaceProjection, link downloadLink, session store.AgentSession, allowOutside func() bool) deviceFileStream {
	stream := deviceFileStream{deviceID: workspace.DeviceID, name: link.name, maxBytes: maxLinkedDownloadBytes, timeout: linkedDownloadTimeout}
	switch link.kind {
	case downloadKindArchive:
		stream.contentType = "application/zip"
		stream.read = func(ctx context.Context, c *daemonConnection, path string, request wsFileDownloadRequest) (*wsFileDownloadChunk, error) {
			value, err := callDevice[wsFileReadPayload](ctx, c, wsReadFileType, wsReadFilePayload{WorkspaceID: workspace.ID, Path: path, ArchiveID: link.archiveID, Download: &request})
			return value.DownloadChunk, err
		}
	case downloadKindWorkspace:
		stream.name = link.path
		stream.read = workspaceFileReader(workspace)
	default:
		stream.name = link.path
		stream.read = sessionFileReader(workspace, session, allowOutside)
	}
	return stream
}

func (s *Server) writeDownloadLink(w http.ResponseWriter, token string, expires time.Time, name string, size int64) {
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusOK, downloadLinkReply{URL: downloadLinkPath + token, ExpiresAt: expires, Name: name, Size: size})
}

// mintUser is the signed-in person the link is for.
func mintUser(w http.ResponseWriter, r *http.Request) (string, bool) {
	userID := actorFromContext(r.Context()).AccountID()
	if userID == "" {
		writeForbidden(w, "A signed-in account is required.")
	}
	return userID, userID != ""
}

// handleMintArchiveDownloadLink: a finished archive's single-use link.
func (s *Server) handleMintArchiveDownloadLink(w http.ResponseWriter, r *http.Request) {
	userID, ok := mintUser(w, r)
	if !ok {
		return
	}
	workspace, ok := s.workspaceForArchive(w, r)
	if !ok {
		return
	}
	archiveID := r.PathValue("archiveId")
	status, err := s.callWorkspaceArchive(r.Context(), workspace, wsWorkspaceArchivePayload{Op: "status", ArchiveID: archiveID})
	if err != nil {
		writeDownloadError(w, err)
		return
	}
	if status.State != "ready" || status.Name == "" {
		writeJSON(w, http.StatusConflict, map[string]string{"code": "archive_not_ready", "error": "the archive is not ready to download"})
		return
	}
	link := downloadLink{userID: userID, workspaceID: workspace.ID, kind: downloadKindArchive, archiveID: archiveID, name: status.Name}
	s.mintDownloadLink(w, r, workspace, link, store.AgentSession{}, func() bool { return true })
}

// handleMintSessionFileDownloadLink: a session file's single-use link, with
// the roles the session file download has.
func (s *Server) handleMintSessionFileDownloadLink(w http.ResponseWriter, r *http.Request) {
	userID, ok := mintUser(w, r)
	if !ok {
		return
	}
	path := strings.TrimSpace(r.URL.Query().Get("path"))
	if path == "" {
		writeError(w, http.StatusBadRequest, "file path is required")
		return
	}
	session := guardedSession(r)
	workspace, err := s.store.GetWorkspace(r.Context(), session.WorkspaceID)
	if err != nil {
		writeResult(w, nil, err)
		return
	}
	link := downloadLink{userID: userID, workspaceID: workspace.ID, kind: downloadKindSession, sessionID: session.ID, path: path, name: filepath.Base(path)}
	allowOutside := func() bool {
		return s.requireWorkspace(w, r, session.WorkspaceID, store.WorkspaceRoleMember)
	}
	s.mintDownloadLink(w, r, workspace, link, session, allowOutside)
}

// handleMintWorkspaceFileDownloadLink: a workspace file's single-use link, for
// the folder browser. The device refuses paths outside the workspace.
func (s *Server) handleMintWorkspaceFileDownloadLink(w http.ResponseWriter, r *http.Request) {
	userID, ok := mintUser(w, r)
	if !ok {
		return
	}
	path := strings.TrimSpace(r.URL.Query().Get("path"))
	if path == "" {
		writeError(w, http.StatusBadRequest, "file path is required")
		return
	}
	workspace, err := s.store.GetWorkspace(r.Context(), strings.TrimSpace(r.URL.Query().Get("workspaceId")))
	if err != nil {
		writeResult(w, nil, err)
		return
	}
	link := downloadLink{userID: userID, workspaceID: workspace.ID, kind: downloadKindWorkspace, path: path, name: filepath.Base(path)}
	s.mintDownloadLink(w, r, workspace, link, store.AgentSession{}, func() bool { return true })
}

func (s *Server) mintDownloadLink(w http.ResponseWriter, r *http.Request, workspace store.WorkspaceProjection, link downloadLink, session store.AgentSession, allowOutside func() bool) {
	w.Header().Set("Cache-Control", "no-store")
	ctx, cancel := context.WithTimeout(r.Context(), deviceFileRequestTimeout)
	defer cancel()
	// Asking allowOutside means the file needs Member; the link keeps that.
	needMember := false
	stream := s.linkedStream(workspace, link, session, func() bool {
		needMember = true
		return allowOutside()
	})
	size, err := s.probeDeviceFile(ctx, stream)
	if err != nil {
		if !errors.Is(err, errDownloadForbidden) {
			writeDownloadError(w, err)
		}
		return
	}
	link.needMember = needMember
	token, expires, err := s.downloadLinks.mint(link)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "mint download link")
		return
	}
	s.writeDownloadLink(w, token, expires, link.name, size)
}

func invalidDownloadLink(w http.ResponseWriter) {
	writeJSON(w, http.StatusNotFound, map[string]string{"code": "download_link_invalid", "error": "This download link has expired or was already used; start the download again."})
}

// handleRedeemDownloadLink: the token is the credential, spent by the first
// GET. The person must still hold the role the link was minted under.
func (s *Server) handleRedeemDownloadLink(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Accel-Buffering", "no")
	w.Header().Set("Referrer-Policy", "no-referrer")
	// A HEAD or an OPTIONS must not spend the link.
	if r.Method != http.MethodGet {
		w.Header().Set("Allow", http.MethodGet)
		writeError(w, http.StatusMethodNotAllowed, "download links are fetched with GET")
		return
	}
	link, ok := s.downloadLinks.redeem(r.PathValue("token"))
	if !ok {
		invalidDownloadLink(w)
		return
	}
	roles, err := s.store.WorkspaceRolesForUser(r.Context(), link.userID)
	need := store.WorkspaceRoleViewer
	if link.needMember {
		need = store.WorkspaceRoleMember
	}
	if err != nil || !roleAtLeast(roles[link.workspaceID], need) {
		invalidDownloadLink(w)
		return
	}
	workspace, err := s.store.GetWorkspace(r.Context(), link.workspaceID)
	if err != nil {
		invalidDownloadLink(w)
		return
	}
	var session store.AgentSession
	if link.kind == downloadKindSession {
		if session, err = s.store.GetAgentSession(r.Context(), link.sessionID); err != nil {
			invalidDownloadLink(w)
			return
		}
	}
	s.streamDeviceFile(w, r, s.linkedStream(workspace, link, session, func() bool { return true }))
}

// loggablePath is a request path fit for a log line: a download link's token
// is a credential and never appears in one.
func loggablePath(path string) string {
	if strings.HasPrefix(path, downloadLinkPath) {
		return downloadLinkPath + "…"
	}
	return path
}
