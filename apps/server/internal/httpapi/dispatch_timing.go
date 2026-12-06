package httpapi

import (
	"context"
	"encoding/json"
	"net/http"
	"regexp"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/dispatchtiming"
)

type wsDispatchTimingPayload struct {
	SessionID     string                 `json:"sessionId"`
	InputID       string                 `json:"inputId"`
	DispatchID    string                 `json:"dispatchId"`
	Points        []dispatchtiming.Point `json:"points"`
	SentAt        time.Time              `json:"sentAt"`
	WorkerVersion string                 `json:"workerVersion,omitempty"`
	NativeVersion string                 `json:"nativeVersion,omitempty"`
}

var timingID = regexp.MustCompile(`^[a-zA-Z0-9_.:-]{1,128}$`)

func (c *daemonConnection) onDispatchTiming(_ context.Context, env wsEnvelope) error {
	var payload wsDispatchTimingPayload
	if len(env.Payload) > 8192 || json.Unmarshal(env.Payload, &payload) != nil || len(payload.Points) > 24 {
		return nil
	}
	now := time.Now()
	points := payload.Points[:0]
	for _, p := range payload.Points {
		switch p.Phase {
		case "worker.accepted", "worker.scheduled", "worker.connectors", "worker.role", "worker.profile",
			"worker.skills", "worker.draft_scan", "native.start", "native.init", "native.mcp_wait",
			"native.mcp_bridge_start", "native.mcp_token", "native.mcp_initialize", "native.mcp_catalog",
			"native.prompt_submit", "native.first_text", "native.first_reasoning", "native.first_output",
			"model.stream_start", "model.first_visible", "model.stream_end", "model.planner_record",
			"model.estimated_start", "model.estimated_end", "model.usage", "native.tool_start", "native.tool_end":
		default:
			continue
		}
		if p.At.Before(now.Add(-time.Hour)) || p.At.After(now.Add(time.Hour)) ||
			(p.RequestID != "" && !timingID.MatchString(p.RequestID)) ||
			(p.DurationMs != nil && (*p.DurationMs < 0 || *p.DurationMs > int64(time.Hour/time.Millisecond))) {
			continue
		}
		// Workers provide typed observations only. Server wait reasons and
		// tool names come from Server-owned enums and the MCP catalog.
		p.Reason = ""
		points = append(points, p)
	}
	device, _ := c.registrationSnapshot()
	if !timingID.MatchString(payload.WorkerVersion) {
		payload.WorkerVersion = ""
	}
	if !timingID.MatchString(payload.NativeVersion) {
		payload.NativeVersion = ""
	}
	c.hub.dispatchTiming.Worker(device, payload.SessionID, payload.InputID, payload.DispatchID, payload.WorkerVersion, payload.NativeVersion, payload.SentAt, now, points)
	return nil
}

func (s *Server) handleDispatchTiming(w http.ResponseWriter, r *http.Request) {
	query := r.URL.Query()
	inbox, session, input := query.Get("inboxId"), query.Get("sessionId"), query.Get("inputId")
	if (inbox == "") == (session == "") || (inbox != "" && input != "") {
		writeError(w, http.StatusBadRequest, "provide inboxId or sessionId, optionally with inputId for a session")
		return
	}
	spans := s.dispatchTiming.Timeline(actorFromContext(r.Context()).AccountID(), inbox, session, input)
	if len(spans) == 0 {
		writeError(w, http.StatusNotFound, "no retained dispatch timing")
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusOK, map[string]any{"spans": spans, "hops": dispatchtiming.Hops(spans)})
}

type mcpTimingKey struct{}
type mcpTimingCall struct {
	owner string
	link  dispatchtiming.Link
	id    string
}

type timingResponseWriter struct {
	http.ResponseWriter
	bytes int
}

func (w *timingResponseWriter) Write(data []byte) (int, error) {
	n, err := w.ResponseWriter.Write(data)
	w.bytes += n
	return n, err
}
