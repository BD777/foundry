package httpapi

import (
	"context"
	"errors"
	"log"
	"slices"
	"sort"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

func (h *DaemonHub) DispatchReady() {
	h.mu.Lock()
	connections := make([]*daemonConnection, 0, len(h.connections))
	for _, connection := range h.connections {
		connections = append(connections, connection)
	}
	h.mu.Unlock()

	for _, connection := range connections {
		connection.claimAndSend()
	}
}

func (c *daemonConnection) claimAndSend() {
	c.claimMu.Lock()
	defer c.claimMu.Unlock()
	deviceID, registration := c.registrationSnapshot()
	if deviceID == "" || registration.Workspace.ID == "" {
		return
	}
	c.registrationMu.Lock()
	ids := make([]string, 0, len(c.registrations))
	for id := range c.registrations {
		ids = append(ids, id)
	}
	c.registrationMu.Unlock()
	if len(ids) == 0 {
		ids = append(ids, registration.Workspace.ID)
	}
	sort.Strings(ids)
	// One read of the workspaces and one of the Issues per pass, not one of
	// each per workspace: every registration of a reconnecting device asked
	// for a pass, and these reads crowded the read pool (DEV-399, CHAT-9).
	ctx := context.Background()
	workspaces, err := c.hub.store.ListWorkspaces(ctx)
	if err != nil {
		return
	}
	byID := make(map[string]store.WorkspaceProjection, len(workspaces))
	for _, workspace := range workspaces {
		byID[workspace.ID] = workspace
	}
	// An archived workspace starts no work, its Issues' included.
	ids = slices.DeleteFunc(ids, func(id string) bool {
		workspace, known := byID[id]
		return known && (workspace.ArchivedAt != "" || frozenWorkspace(workspace) != nil)
	})
	if len(ids) == 0 {
		return
	}
	capacity := 4
	if registration.Device.RuntimeSettings != nil && registration.Device.RuntimeSettings.MaxConcurrentTasks > 0 {
		capacity = registration.Device.RuntimeSettings.MaxConcurrentTasks
	}
	issues, err := c.hub.store.ListIssues(ctx, "")
	if err != nil {
		return
	}
	served := make(map[string]bool, len(ids))
	for _, id := range ids {
		served[id] = true
	}
	producing, claimable := 0, false
	for _, issue := range issues {
		if served[issue.WorkspaceID] && issue.Status == "in_progress" {
			producing++
		}
		// The store's claim takes a confirmed pending Issue of the
		// workspace or of none (claimableIssueSQL).
		if (served[issue.WorkspaceID] || issue.WorkspaceID == "") && issue.Status == "pending" && issue.ContractState == "confirmed" {
			claimable = true
		}
	}
	if producing >= capacity || !claimable {
		return
	}
	var session store.AgentSession
	for offset := 0; offset < len(ids); offset++ {
		index := (c.claimCursor + offset) % len(ids)
		_, session, err = c.hub.store.ClaimIssueExecution(ctx, deviceID, ids[index])
		if !errors.Is(err, store.ErrNotFound) {
			c.claimCursor = (index + 1) % len(ids)
			break
		}
	}
	if errors.Is(err, store.ErrNotFound) {
		return
	}
	if err != nil {
		c.reply(wsEnvelope{Type: wsErrorType, Error: err.Error()})
		return
	}
	// The claim started the Issue and queued its session without an event.
	c.hub.dataChanges.changed(session.WorkspaceID, fieldIssues, fieldAgentSessions)
	// A dispatch that does not reach the worker leaves the session queued;
	// the device's next registration sends it again.
	if err := c.dispatchAgentSession(context.Background(), session); err != nil {
		log.Printf("dispatch issue execution %s: %v", session.ID, err)
	}
}
