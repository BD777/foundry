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

func (s *Server) windowsWindowAccess(ctx context.Context, deviceID string, request store.WindowsWindowAccessRequest) (store.WindowsWindowAccessResult, error) {
	if !((request.Action == "list" || request.Action == "revoke") && request.Choice == "" ||
		request.Action == "request" && windowChoiceID.MatchString(request.Choice)) {
		return store.WindowsWindowAccessResult{}, &statusError{http.StatusBadRequest, errors.New("choose a window from the current Windows window list")}
	}
	connection, err := (deviceResourceRouter{hub: s.hub}).operatingConnection(deviceID)
	if err != nil {
		return store.WindowsWindowAccessResult{}, &statusError{http.StatusConflict, err}
	}
	if !connection.hasCapability(windowsWindowAccessCapability) {
		return store.WindowsWindowAccessResult{}, &statusError{http.StatusConflict, errors.New("this operation requires an updated Windows x64 Worker")}
	}
	payload, err := json.Marshal(request)
	if err != nil {
		return store.WindowsWindowAccessResult{}, err
	}
	timeout := 50 * time.Second
	if request.Action == "request" {
		timeout = 145 * time.Second
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	return daemonRequest[store.WindowsWindowAccessResult](ctx, connection, wsWindowsWindowAccessType, payload)
}

func (s *Server) handleWindowsWindowAccess(w http.ResponseWriter, r *http.Request) {
	var request store.WindowsWindowAccessRequest
	if !decodeJSONRequest(w, r, &request) {
		return
	}
	result, err := s.windowsWindowAccess(r.Context(), r.PathValue("deviceId"), request)
	writeResult(w, result, err)
}

func (s *Server) requestWindowsWindowForLease(ctx context.Context, holder resourceToolHolder, instance store.ResourceInstance, choice string) (store.WindowsWindowAccessResult, error) {
	if instance.Type != "computer_use" || instance.Platform != "windows" {
		return store.WindowsWindowAccessResult{}, &statusError{http.StatusBadRequest, errors.New("windowsWindow requires a Windows Computer Use resourceId")}
	}
	settings, err := s.resources.Settings(ctx, instance.Source.ID)
	if err != nil {
		return store.WindowsWindowAccessResult{}, err
	}
	session, err := s.store.GetAgentSessionSummary(ctx, holder.sessionID)
	if err != nil {
		return store.WindowsWindowAccessResult{}, err
	}
	if !settings.LeasesWorkspace(session.WorkspaceID) {
		return store.WindowsWindowAccessResult{}, &statusError{http.StatusForbidden, errors.New("the device's lease policy refuses this session's workspace")}
	}
	request := store.WindowsWindowAccessRequest{Action: "request", Choice: choice}
	if choice == "list" {
		request = store.WindowsWindowAccessRequest{Action: "list"}
	} else if instance.State == store.ResourceBusy {
		return store.WindowsWindowAccessResult{}, &statusError{http.StatusConflict, errors.New("the Windows Computer Use resource is busy")}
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
