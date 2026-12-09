package httpapi

import (
	"context"
	"errors"
	"net/http"
	"strings"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// A workspace folder's zip is built on its device into a temporary file
// (packages/worker/src/session/files/workspace-archive.ts): the browser starts
// it, polls its counters, and downloads the finished file through the same
// chunked path as any workspace file, so the Server never holds the archive.

type wsWorkspaceArchivePayload struct {
	WorkspaceID string `json:"workspaceId"`
	Op          string `json:"op"`
	Path        string `json:"path,omitempty"`
	ArchiveID   string `json:"archiveId,omitempty"`
}

// wsWorkspaceArchivedPayload is the device's answer and what the browser
// reads. A refused request has only an error and its code (no state).
type wsWorkspaceArchivedPayload struct {
	WorkspaceID  string `json:"workspaceId"`
	ArchiveID    string `json:"archiveId,omitempty"`
	State        string `json:"state,omitempty"`
	Name         string `json:"name,omitempty"`
	Files        int64  `json:"files"`
	Bytes        int64  `json:"bytes"`
	ArchiveBytes *int64 `json:"archiveBytes,omitempty"`
	// TotalFiles and TotalBytes are what the device's scan of the folder
	// found; they are there once the scan is done.
	TotalFiles *int64 `json:"totalFiles,omitempty"`
	TotalBytes *int64 `json:"totalBytes,omitempty"`
	Skipped    int64  `json:"skipped,omitempty"`
	Code       string `json:"code,omitempty"`
	Error      string `json:"error,omitempty"`
}

// workspaceArchiveRefusal is the device refusing a request: not a folder of
// the workspace, an unknown archive, or too many archives being built.
type workspaceArchiveRefusal struct{ code, message string }

func (e workspaceArchiveRefusal) Error() string { return e.message }

func (e workspaceArchiveRefusal) status() int {
	switch e.code {
	case "not_found":
		return http.StatusNotFound
	case "busy":
		return http.StatusTooManyRequests
	case "too_large", "too_many_files":
		return http.StatusRequestEntityTooLarge
	case "no_space":
		return http.StatusInsufficientStorage
	}
	return http.StatusBadGateway
}

// apiCode is the code the browser reads in the refusal's JSON body.
func (e workspaceArchiveRefusal) apiCode() string {
	switch e.code {
	case "not_found":
		return "file_missing"
	case "busy":
		return "archive_busy"
	case "too_large":
		return "file_too_large"
	case "too_many_files":
		return "archive_too_many_files"
	case "no_space":
		return "archive_no_space"
	}
	return "file_unavailable"
}

func (p wsWorkspaceArchivedPayload) refusal() error {
	if p.State == "" && p.Error != "" {
		return workspaceArchiveRefusal{p.Code, p.Error}
	}
	return nil
}

func (s *Server) callWorkspaceArchive(ctx context.Context, workspace store.WorkspaceProjection, request wsWorkspaceArchivePayload) (wsWorkspaceArchivedPayload, error) {
	ctx, cancel := context.WithTimeout(ctx, deviceFileRequestTimeout)
	defer cancel()
	request.WorkspaceID = workspace.ID
	return callDevice[wsWorkspaceArchivedPayload](ctx, s.hub.connectionFor(workspace.DeviceID), wsWorkspaceArchiveType, request)
}

func (s *Server) workspaceForArchive(w http.ResponseWriter, r *http.Request) (store.WorkspaceProjection, bool) {
	workspace, err := s.store.GetWorkspace(r.Context(), strings.TrimSpace(r.URL.Query().Get("workspaceId")))
	if err != nil {
		writeResult(w, nil, err)
		return workspace, false
	}
	return workspace, true
}

func (s *Server) writeArchiveReply(w http.ResponseWriter, reply wsWorkspaceArchivedPayload, err error) {
	if err != nil {
		writeDownloadError(w, err)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusOK, reply)
}

func (s *Server) handleStartWorkspaceArchive(w http.ResponseWriter, r *http.Request) {
	workspace, ok := s.workspaceForArchive(w, r)
	if !ok {
		return
	}
	reply, err := s.callWorkspaceArchive(r.Context(), workspace, wsWorkspaceArchivePayload{Op: "start", Path: strings.TrimSpace(r.URL.Query().Get("path"))})
	s.writeArchiveReply(w, reply, err)
}

func (s *Server) handleWorkspaceArchiveStatus(w http.ResponseWriter, r *http.Request) {
	workspace, ok := s.workspaceForArchive(w, r)
	if !ok {
		return
	}
	reply, err := s.callWorkspaceArchive(r.Context(), workspace, wsWorkspaceArchivePayload{Op: "status", ArchiveID: r.PathValue("archiveId")})
	s.writeArchiveReply(w, reply, err)
}

// handleCancelWorkspaceArchive stops a running build or removes a finished
// archive; one the device no longer has is already gone.
func (s *Server) handleCancelWorkspaceArchive(w http.ResponseWriter, r *http.Request) {
	workspace, ok := s.workspaceForArchive(w, r)
	if !ok {
		return
	}
	_, err := s.callWorkspaceArchive(r.Context(), workspace, wsWorkspaceArchivePayload{Op: "cancel", ArchiveID: r.PathValue("archiveId")})
	var refusal workspaceArchiveRefusal
	if errors.As(err, &refusal) && refusal.code == "not_found" {
		err = nil
	}
	if err != nil {
		writeDownloadError(w, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
