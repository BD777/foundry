package httpapi

import (
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"mime"
	"net/http"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/sessions"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

const fileDownloadChunkBytes = 64 * 1024

// maxFileDownloadBytes limits the downloads a page reads into memory (a
// preview, the editor); maxLinkedDownloadBytes those the browser's own
// download manager saves to disk through a single-use link.
const maxFileDownloadBytes = 100 * 1024 * 1024
const maxLinkedDownloadBytes = 2 * 1024 * 1024 * 1024

var fileDownloadChunkTimeout = 30 * time.Second
var fileDownloadTimeout = 10 * time.Minute

// A link download is saved to disk, not held in a page: 2 GiB at the Worker
// transfer rate (about 2 MiB/s measured through the Server, DEV-402) takes
// far longer than a preview.
var linkedDownloadTimeout = time.Hour

type wsFileDownloadRequest struct {
	Offset   int64  `json:"offset"`
	Revision string `json:"revision,omitempty"`
}
type wsFileDownloadChunk struct {
	Offset     int64  `json:"offset"`
	Size       int64  `json:"size"`
	Revision   string `json:"revision"`
	DataBase64 string `json:"dataBase64"`
}
type fileDownloadRefusal struct{ code, message string }

func (e fileDownloadRefusal) Error() string { return e.message }

// A workspace file answer's error is the device refusing the path (missing,
// outside the workspace, not a file, Git internals): not found, as for a
// session file, so a path an answer named reads as gone, not as a fault.
func (p wsFileReadPayload) refusal() error {
	if p.DownloadCode != "" {
		return fileDownloadRefusal{p.DownloadCode, p.Error}
	}
	return sessionFileRefused(p.Error)
}

// sessionFileReader reads a session's file chunks. A file outside the
// workspace that only an answer named needs Member: `allowOutside` says
// whether the caller has it (and answers the caller itself when not).
func sessionFileReader(workspace store.WorkspaceProjection, session store.AgentSession, allowOutside func() bool) fileChunkReader {
	return func(ctx context.Context, c *daemonConnection, path string, request wsFileDownloadRequest) (*wsFileDownloadChunk, error) {
		value, err := callDevice[wsSessionFileReadPayload](ctx, c, wsReadSessionFileType, wsReadSessionFilePayload{WorkspaceID: workspace.ID, SessionID: session.ID, Path: path, Download: &request})
		if err != nil {
			return nil, err
		}
		if request.Offset == 0 && !sessionFileReadableByViewer(value.SessionFileRead) && !allowOutside() {
			return nil, errDownloadForbidden
		}
		return value.DownloadChunk, nil
	}
}

func workspaceFileReader(workspace store.WorkspaceProjection) fileChunkReader {
	return func(ctx context.Context, c *daemonConnection, path string, request wsFileDownloadRequest) (*wsFileDownloadChunk, error) {
		value, err := callDevice[wsFileReadPayload](ctx, c, wsReadFileType, wsReadFilePayload{WorkspaceID: workspace.ID, Path: path, Download: &request})
		return value.DownloadChunk, err
	}
}

func (s *Server) handleDownloadSessionFile(w http.ResponseWriter, r *http.Request) {
	session := guardedSession(r)
	workspace, err := s.store.GetWorkspace(r.Context(), session.WorkspaceID)
	if err != nil {
		writeResult(w, nil, err)
		return
	}
	read := sessionFileReader(workspace, session, func() bool {
		return s.requireWorkspace(w, r, session.WorkspaceID, store.WorkspaceRoleMember)
	})
	s.downloadDeviceFile(w, r, workspace.DeviceID, read)
}

func (s *Server) handleDownloadWorkspaceFile(w http.ResponseWriter, r *http.Request) {
	workspace, err := s.store.GetWorkspace(r.Context(), strings.TrimSpace(r.URL.Query().Get("workspaceId")))
	if err != nil {
		writeResult(w, nil, err)
		return
	}
	s.downloadDeviceFile(w, r, workspace.DeviceID, workspaceFileReader(workspace))
}

// The file's existing reader enforces ledger/path policy on every chunk. The
// revision prevents silently combining bytes from different file versions.
var errDownloadForbidden = errors.New("file download forbidden")

type fileChunkReader func(context.Context, *daemonConnection, string, wsFileDownloadRequest) (*wsFileDownloadChunk, error)

// deviceFileStream is one download: the device's file under the name `name`
// (its base name is the download's file name), read in chunks. `maxBytes` is
// the route's limit (the Worker has its own sanity cap) and `timeout` bounds
// the whole transfer; one chunk always has fileDownloadChunkTimeout.
// contentType "" lets the bytes decide: an image type only when extension and
// bytes agree.
type deviceFileStream struct {
	deviceID    string
	name        string
	contentType string
	maxBytes    int64
	timeout     time.Duration
	read        fileChunkReader
}

// inPageDownload is a file the page reads into memory (previews, the editor):
// the whole file is one blob, so it stays small.
func inPageDownload(deviceID, name string, read fileChunkReader) deviceFileStream {
	return deviceFileStream{deviceID: deviceID, name: name, maxBytes: maxFileDownloadBytes, timeout: fileDownloadTimeout, read: read}
}

func (s *Server) downloadDeviceFile(w http.ResponseWriter, r *http.Request, deviceID string, read fileChunkReader) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Accel-Buffering", "no")
	path := strings.TrimSpace(r.URL.Query().Get("path"))
	if path == "" {
		writeError(w, http.StatusBadRequest, "file path is required")
		return
	}
	s.streamDeviceFile(w, r, inPageDownload(deviceID, path, read))
}

func downloadLimitLabel(bytes int64) string {
	if bytes%(1<<30) == 0 {
		return fmt.Sprintf("%d GiB", bytes>>30)
	}
	return fmt.Sprintf("%d MiB", bytes>>20)
}

type deviceChunkRead func(parent context.Context, offset int64, revision string) (*wsFileDownloadChunk, []byte, error)

// chunkReader reads and checks one chunk of the stream's file: the device's
// answer must be what was asked, within the route's limit.
func (s *Server) chunkReader(stream deviceFileStream) (deviceChunkRead, error) {
	connection := s.hub.connectionFor(stream.deviceID)
	if connection == nil {
		return nil, sessions.ErrLocalDaemonNotConnected
	}
	return func(parent context.Context, offset int64, revision string) (*wsFileDownloadChunk, []byte, error) {
		chunkCtx, done := context.WithTimeout(parent, fileDownloadChunkTimeout)
		defer done()
		chunk, err := stream.read(chunkCtx, connection, stream.name, wsFileDownloadRequest{Offset: offset, Revision: revision})
		if err != nil {
			return nil, nil, err
		}
		if chunk != nil && chunk.Size > stream.maxBytes {
			return nil, nil, fileDownloadRefusal{"too_large", "file exceeds the " + downloadLimitLabel(stream.maxBytes) + " download limit"}
		}
		if chunk == nil || chunk.Offset != offset || chunk.Size < 0 || chunk.Revision == "" || (revision != "" && revision != chunk.Revision) {
			return nil, nil, fmt.Errorf("invalid file chunk from device")
		}
		data, err := base64.StdEncoding.DecodeString(chunk.DataBase64)
		if err != nil || len(data) > fileDownloadChunkBytes || offset+int64(len(data)) > chunk.Size || (len(data) == 0 && offset < chunk.Size) {
			return nil, nil, fmt.Errorf("invalid file bytes from device")
		}
		return chunk, data, nil
	}, nil
}

// probeDeviceFile reads the stream's first chunk: what a download would
// refuse (missing, too large, forbidden, offline) is refused here, and its
// size is known. errDownloadForbidden means the read has already answered.
func (s *Server) probeDeviceFile(ctx context.Context, stream deviceFileStream) (int64, error) {
	readChunk, err := s.chunkReader(stream)
	if err != nil {
		return 0, err
	}
	chunk, _, err := readChunk(ctx, 0, "")
	if err != nil {
		return 0, err
	}
	return chunk.Size, nil
}

// streamDeviceFile streams the device's file chunk by chunk.
func (s *Server) streamDeviceFile(w http.ResponseWriter, r *http.Request, stream deviceFileStream) {
	readChunk, err := s.chunkReader(stream)
	if err != nil {
		writeDownloadError(w, err)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), stream.timeout)
	defer cancel()
	chunk, data, err := readChunk(ctx, 0, "")
	if err != nil {
		if !errors.Is(err, errDownloadForbidden) {
			writeDownloadError(w, err)
		}
		return
	}
	size, revision := chunk.Size, chunk.Revision
	// HEAD answers the same size and safe type from the first chunk, then stops.
	contentType := stream.contentType
	if contentType == "" {
		contentType = downloadImageContentType(stream.name, data)
	}
	if contentType == "" {
		contentType = "application/octet-stream"
	}
	w.Header().Set("Content-Type", contentType)
	w.Header().Set("Content-Disposition", mime.FormatMediaType("attachment", map[string]string{"filename": filepath.Base(stream.name)}))
	w.Header().Set("Content-Length", strconv.FormatInt(size, 10))
	w.Header().Set("X-Foundry-File-Size", strconv.FormatInt(size, 10))
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Content-Security-Policy", "sandbox; default-src 'none'")
	w.Header().Set("Cross-Origin-Resource-Policy", "same-origin")
	if r.Method == http.MethodHead {
		return
	}
	if _, err = w.Write(data); err != nil {
		return
	}
	offset := int64(len(data))
	if offset >= size {
		return
	}
	_ = pipelineFileChunks(ctx, offset, fileDownloadChunkBytes, &size, func(partCtx context.Context, offset int64) ([]byte, error) {
		chunk, data, err := readChunk(partCtx, offset, revision)
		if err != nil {
			return nil, err
		}
		if chunk.Size != size || len(data) != int(min(int64(fileDownloadChunkBytes), size-offset)) {
			return nil, errors.New("file changed or incomplete chunk")
		}
		return data, nil
	}, func(_ int64, data []byte) error { _, err := w.Write(data); return err }) // a failed stream ends short; the browser retries the whole read
}

func writeDownloadError(w http.ResponseWriter, err error) {
	status := http.StatusBadGateway
	code := "file_unavailable"
	var refusal fileDownloadRefusal
	var sessionRefusal sessionFileRefusal
	var archiveRefusal workspaceArchiveRefusal
	switch {
	case errors.As(err, &archiveRefusal):
		status, code = archiveRefusal.status(), archiveRefusal.apiCode()
	case errors.Is(err, sessions.ErrLocalDaemonNotConnected), errors.Is(err, store.ErrNotFound):
		status = http.StatusConflict
		code = "device_offline"
	case errors.Is(err, context.DeadlineExceeded):
		status = http.StatusGatewayTimeout
		code = "device_slow"
	case errors.As(err, &refusal):
		switch refusal.code {
		case "too_large":
			status = http.StatusRequestEntityTooLarge
			code = "file_too_large"
		case "changed":
			status = http.StatusConflict
			code = "file_changed"
		case "invalid_offset":
			status = http.StatusBadRequest
		case "sensitive":
			status = http.StatusForbidden
			code = "file_sensitive"
		default:
			status = http.StatusNotFound
			code = "file_missing"
		}
	case errors.As(err, &sessionRefusal):
		status = http.StatusNotFound
		code = "file_missing"
	}
	if status == http.StatusConflict || status == http.StatusGatewayTimeout || status == http.StatusTooManyRequests {
		w.Header().Set("Retry-After", "1")
	}
	writeJSON(w, status, map[string]string{"code": code, "error": err.Error()})
}
