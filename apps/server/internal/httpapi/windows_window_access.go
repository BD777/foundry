package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"regexp"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

const windowsWindowAccessCapability = "windows_window_access_v1"

var windowChoiceID = regexp.MustCompile(`^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$`)

type windowsWindowAccessRequest struct {
	Action string `json:"action"`
	Choice string `json:"choice,omitempty"`
}

type windowsWindowChoice struct {
	ID    string `json:"id"`
	Title string `json:"title"`
	App   string `json:"app"`
}

type windowsWindowAccessResult struct {
	OK        bool                  `json:"ok"`
	Windows   []windowsWindowChoice `json:"windows,omitempty"`
	Error     string                `json:"error,omitempty"`
	ErrorCode string                `json:"errorCode,omitempty"`
}

func (s *Server) windowsWindowAccess(ctx context.Context, deviceID string, request windowsWindowAccessRequest) (windowsWindowAccessResult, error) {
	if !((request.Action == "list" || request.Action == "revoke") && request.Choice == "" ||
		request.Action == "request" && windowChoiceID.MatchString(request.Choice)) {
		return windowsWindowAccessResult{}, &statusError{http.StatusBadRequest, errors.New("choose a window from the current Windows window list")}
	}
	connection, err := (deviceResourceRouter{hub: s.hub}).operatingConnection(deviceID)
	if err != nil {
		return windowsWindowAccessResult{}, &statusError{http.StatusConflict, err}
	}
	if !connection.hasCapability(windowsWindowAccessCapability) {
		return windowsWindowAccessResult{}, &statusError{http.StatusConflict, errors.New("this operation requires an updated Windows x64 Worker")}
	}
	payload, err := json.Marshal(request)
	if err != nil {
		return windowsWindowAccessResult{}, err
	}
	timeout := 50 * time.Second
	if request.Action == "request" {
		timeout = 145 * time.Second
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	return daemonRequest[windowsWindowAccessResult](ctx, connection, wsWindowsWindowAccessType, payload)
}

func (s *Server) handleWindowsWindowAccess(w http.ResponseWriter, r *http.Request) {
	var request windowsWindowAccessRequest
	if !decodeJSONRequest(w, r, &request) {
		return
	}
	result, err := s.windowsWindowAccess(r.Context(), r.PathValue("deviceId"), request)
	writeResult(w, result, err)
}

func (s *Server) requestWindowsWindowForLease(ctx context.Context, holder resourceToolHolder, instance store.ResourceInstance, choice string) (windowsWindowAccessResult, error) {
	if instance.Type != "computer_use" || instance.Platform != "windows" {
		return windowsWindowAccessResult{}, &statusError{http.StatusBadRequest, errors.New("windowsWindow requires a Windows Computer Use resourceId")}
	}
	settings, err := s.resources.Settings(ctx, instance.Source.ID)
	if err != nil {
		return windowsWindowAccessResult{}, err
	}
	session, err := s.store.GetAgentSessionSummary(ctx, holder.sessionID)
	if err != nil {
		return windowsWindowAccessResult{}, err
	}
	if !settings.LeasesWorkspace(session.WorkspaceID) {
		return windowsWindowAccessResult{}, &statusError{http.StatusForbidden, errors.New("the device's lease policy refuses this session's workspace")}
	}
	request := windowsWindowAccessRequest{Action: "request", Choice: choice}
	if choice == "list" {
		request = windowsWindowAccessRequest{Action: "list"}
	} else if instance.State == store.ResourceBusy {
		return windowsWindowAccessResult{}, &statusError{http.StatusConflict, errors.New("the Windows Computer Use resource is busy")}
	}
	result, err := s.windowsWindowAccess(ctx, instance.Source.ID, request)
	if err != nil {
		return result, err
	}
	if !result.OK {
		return result, &statusError{http.StatusConflict, fmt.Errorf("Windows window access %s: %s", result.ErrorCode, result.Error)}
	}
	return result, nil
}
