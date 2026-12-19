package httpapi

import (
	"cmp"
	"context"
	"errors"
	"net/http"
	"strings"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// requireVerifierDevice refuses a verifier on a device whose worker cannot
// sandbox it (on Linux, bubblewrap is missing or user namespaces are
// disabled): it would fail at launch. A device that is not connected is
// left to dispatch, which refuses it.
func (s *Server) requireVerifierDevice(ctx context.Context, input store.CreateAgentSessionInput) error {
	if !input.Verification {
		return nil
	}
	workspace, err := s.store.GetWorkspace(ctx, input.WorkspaceID)
	if err != nil {
		return err
	}
	connection := s.hub.connectionFor(workspace.DeviceID)
	if connection == nil || connection.hasCapability(store.DaemonCapabilityVerificationSessions) {
		return nil
	}
	device := cmp.Or(strings.TrimSpace(workspace.DeviceLabel), "The workspace's device")
	return &statusError{http.StatusConflict, errors.New(device + " cannot run a verifier's commands in a read-only sandbox: bubblewrap is missing or user namespaces are disabled. Install bubblewrap there (sudo apt install -y bubblewrap), or start the verifier in a workspace on another device.")}
}

// privateStartRefusal refuses a private chat anyone but a signed-in person
// starts, or one that would join anything another session, Issue, chat or
// channel could reach: a private chat stands alone.
func privateStartRefusal(actor Actor, isAssistant bool, input store.CreateAgentSessionInput) error {
	if actor.Kind != ActorAccount || actor.AccountID() == "" || isAssistant {
		return &statusError{http.StatusForbidden, errors.New("only a signed-in person starts a private chat")}
	}
	joins := map[string]bool{
		"parentSessionId": strings.TrimSpace(input.ParentSessionID) != "",
		"issueId":         strings.TrimSpace(input.IssueID) != "",
		"forkSessionId":   strings.TrimSpace(input.ForkSessionID) != "",
		"chatId":          strings.TrimSpace(input.ChatID) != "",
		"nativeSessionId": strings.TrimSpace(input.NativeSessionID) != "",
		"verification":    input.Verification,
		"channelOrigin":   input.ChannelOrigin != nil,
		"trackNewChat":    input.TrackNewChat != nil,
		"assistantItem":   input.AssistantItemID != "",
		"feishuRoute":     input.FeishuRouteID != "",
	}
	for _, field := range []string{"parentSessionId", "issueId", "forkSessionId", "chatId", "nativeSessionId", "verification", "channelOrigin", "trackNewChat", "assistantItem", "feishuRoute"} {
		if joins[field] {
			return &statusError{http.StatusBadRequest, errors.New("a private chat cannot be started with " + field + ": it stands alone")}
		}
	}
	return nil
}

// requirePrivateDevice refuses a private chat on a device whose worker cannot
// keep it private: it must be connected and declare private_sessions (its
// read-only sandbox is ready). An offline device is refused too, since a
// worker that cannot sandbox it might take it on reconnect.
func (s *Server) requirePrivateDevice(ctx context.Context, input store.CreateAgentSessionInput) error {
	if !input.Private {
		return nil
	}
	workspace, err := s.store.GetWorkspace(ctx, input.WorkspaceID)
	if err != nil {
		return err
	}
	device := cmp.Or(strings.TrimSpace(workspace.DeviceLabel), "The workspace's device")
	connection := s.hub.connectionFor(workspace.DeviceID)
	if connection == nil {
		return &statusError{http.StatusConflict, errors.New(device + " is offline: a private chat starts only on a connected device")}
	}
	if !connection.hasCapability(store.DaemonCapabilityPrivateSessions) {
		return &statusError{http.StatusConflict, errors.New(device + " cannot run private chats: it needs Foundry's sandbox (bubblewrap on Linux, or macOS) and an up-to-date worker; Windows is not supported")}
	}
	return nil
}
