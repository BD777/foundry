package httpapi

import (
	"bytes"
	"cmp"
	"context"
	"errors"
	"log"
	"net/http"
	"strings"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/eventstream"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// A person's Done deletes their private chat for good (store.AgentSession.
// Private): nothing new runs in it from then on (PrivateSessions.Purging),
// the Server deletes the session and everything it owns at once
// (PurgeAgentSession) and queues a content-free session_purge for its
// device in the same transaction, naming the shared attachments it leaves
// behind; the device removes the session's local files and answers purged.
// A device that is offline, refuses or does not answer keeps the row: every
// registration, a gained capability and a capped backoff while it stays
// connected repeat it until it answers purged (reconcileSessionPurges). Only
// workers that declare session_purge (or, before it existed,
// private_sessions) are asked. Agents never reach this: Done is a person's
// HTTP route and no MCP tool deletes.

const (
	// doneCancelWait bounds how long Done waits for a running turn it
	// canceled to stop before it deletes.
	doneCancelWait = 15 * time.Second
	// doneDeliveryWait bounds how long Done waits for the device's answer: a
	// device at rest answers at once, one that still has to stop a process
	// takes up to 20 s. Done then answers that the device still owes it; the
	// request to the device goes on.
	doneDeliveryWait = 3 * time.Second
	// sessionPurgeCallTimeout bounds one session_purge round trip on
	// reconnect: the worker may wait ~20 s for a process to stop.
	sessionPurgeCallTimeout = 45 * time.Second
	// A connected device that still owes a purge is asked again after
	// sessionPurgeRetryFirst, then twice as long each time up to
	// sessionPurgeRetryMax, for as long as it owes it.
	sessionPurgeRetryFirst = 30 * time.Second
	sessionPurgeRetryMax   = 10 * time.Minute
)

// errSessionPurging refuses anything new in a private chat being deleted.
var errSessionPurging = errors.New("this private chat is being deleted")

type wsSessionPurgePayload struct {
	SessionID   string   `json:"sessionId"`
	WorkspaceID string   `json:"workspaceId"`
	Attachments []string `json:"attachments,omitempty"`
}

type wsSessionPurgeResultPayload struct {
	wsReplyError
	SessionID string `json:"sessionId"`
	Purged    bool   `json:"purged"`
	Removed   int    `json:"removed"`
}

// answersSessionPurge reports whether the worker removes a purged session's
// files: session_purge, or private_sessions on workers that had the handler
// before session_purge was declared.
func (c *daemonConnection) answersSessionPurge() bool {
	return c.hasCapability(store.DaemonCapabilitySessionPurge) || c.hasCapability(store.DaemonCapabilityPrivateSessions)
}

// reconcileSessionPurges sends the device every purge it still owes, one
// at a time, oldest first, and asks again later for what it still owes.
func (h *DaemonHub) reconcileSessionPurges(deviceID string) {
	c := h.connectionFor(deviceID)
	if c == nil || !c.answersSessionPurge() {
		return
	}
	if h.deliverOwedSessionPurges(c, deviceID) {
		h.retrySessionPurgesLater(c, deviceID)
	}
}

// deliverOwedSessionPurges is one pass over what the device owes; true
// when it still owes something after it.
func (h *DaemonHub) deliverOwedSessionPurges(c *daemonConnection, deviceID string) bool {
	c.sessionPurgeMu.Lock()
	defer c.sessionPurgeMu.Unlock()
	ctx, cancel := context.WithTimeout(c.lifetime, 5*time.Minute)
	defer cancel()
	purges, err := h.store.ListSessionPurges(ctx, deviceID)
	if err != nil {
		log.Printf("daemon %s: list session purges: %v", deviceID, err)
		return true
	}
	owed := false
	for _, purge := range purges {
		if ctx.Err() != nil {
			return true
		}
		if !h.deliverSessionPurge(ctx, c, purge, sessionPurgeCallTimeout) {
			owed = true
		}
	}
	return owed
}

// retrySessionPurgesFor asks the device again later, if it is connected
// and answers session_purge; a reconnect asks again anyway.
func (h *DaemonHub) retrySessionPurgesFor(deviceID string) {
	if c := h.connectionFor(deviceID); c != nil && c.answersSessionPurge() {
		h.retrySessionPurgesLater(c, deviceID)
	}
}

// retrySessionPurgesLater asks the connected device again for what it still
// owes, with a capped backoff, until it owes nothing, its connection ends or
// it no longer answers session_purge (a gained capability asks again). One
// loop per connection.
func (h *DaemonHub) retrySessionPurgesLater(c *daemonConnection, deviceID string) {
	c.sessionPurgeRetryMu.Lock()
	if c.sessionPurgeRetrying {
		c.sessionPurgeRetryMu.Unlock()
		return
	}
	c.sessionPurgeRetrying = true
	c.sessionPurgeRetryMu.Unlock()
	stop := func() {
		c.sessionPurgeRetryMu.Lock()
		c.sessionPurgeRetrying = false
		c.sessionPurgeRetryMu.Unlock()
	}
	wait, longest := cmp.Or(h.purgeRetryFirst, sessionPurgeRetryFirst), cmp.Or(h.purgeRetryMax, sessionPurgeRetryMax)
	h.work.Go(func() {
		for {
			select {
			case <-c.lifetime.Done():
				stop()
				return
			case <-time.After(wait):
			}
			if h.connectionFor(deviceID) != c || !c.answersSessionPurge() {
				stop()
				return
			}
			if !h.deliverOwedSessionPurges(c, deviceID) && h.stopSessionPurgeRetry(c, deviceID) {
				return
			}
			wait = min(wait*2, longest)
		}
	})
}

// stopSessionPurgeRetry ends the connection's retry loop when the device
// owes nothing; it decides under the loop's lock, so a purge queued since
// either is seen here or starts a loop of its own.
func (h *DaemonHub) stopSessionPurgeRetry(c *daemonConnection, deviceID string) bool {
	c.sessionPurgeRetryMu.Lock()
	defer c.sessionPurgeRetryMu.Unlock()
	purges, err := h.store.ListSessionPurges(c.lifetime, deviceID)
	if err != nil || len(purges) > 0 {
		return false
	}
	c.sessionPurgeRetrying = false
	return true
}

// deliverSessionPurge asks the device to remove one purged session's files;
// true once it answered purged and the row is gone.
func (h *DaemonHub) deliverSessionPurge(ctx context.Context, c *daemonConnection, purge store.SessionPurge, wait time.Duration) bool {
	callCtx, cancel := context.WithTimeout(ctx, wait)
	result, err := callDevice[wsSessionPurgeResultPayload](callCtx, c, wsSessionPurgeType, wsSessionPurgePayload{
		SessionID: purge.SessionID, WorkspaceID: purge.WorkspaceID, Attachments: purge.Attachments,
	})
	cancel()
	if err == nil && result.SessionID != "" && result.SessionID != purge.SessionID {
		err = errors.New("the device answered for another session")
	}
	if err == nil && !result.Purged {
		err = errors.New("the device has not removed the session's files yet")
	}
	// What is recorded and logged names ids only: the session's content is
	// gone from the Server.
	record := context.WithoutCancel(ctx)
	if err != nil {
		if errors.Is(err, context.Canceled) && ctx.Err() != nil {
			return false
		}
		if e := h.store.RecordSessionPurgeAttempt(record, purge.SessionID, err.Error()); e != nil {
			log.Printf("session purge %s: record attempt: %v", purge.SessionID, e)
		}
		return false
	}
	if err := h.store.CompleteSessionPurge(record, purge.SessionID); err != nil {
		log.Printf("session purge %s: complete: %v", purge.SessionID, err)
		return false
	}
	if h.dataChanges != nil && purge.WorkspaceID != "" {
		h.dataChanges.changed(purge.WorkspaceID, fieldChats, fieldAgentSessions)
	}
	return true
}

// handleChatDone is a person's Done on their private chat (POST
// /api/chats/{id}/done, id a session's): it stops a running turn, deletes
// the session on the Server and then on its device, and answers whether the
// device still owes its removal.
func (s *Server) handleChatDone(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	actor := actorFromContext(ctx)
	session, err := s.store.GetAgentSessionSummary(ctx, strings.TrimSpace(r.PathValue("id")))
	if err != nil || privateHiddenFrom(actor, session) || session.CreatedByUserID != actor.AccountID() {
		writeError(w, http.StatusNotFound, "chat not found")
		return
	}
	if !session.Private {
		writeError(w, http.StatusConflict, "only a private chat is deleted with Done: archive this chat instead")
		return
	}
	if !s.privateSessions.BeginPurge(session.ID) {
		writeError(w, http.StatusConflict, errSessionPurging.Error())
		return
	}
	deleted := false
	defer func() {
		if !deleted {
			s.privateSessions.EndPurge(session.ID)
		}
	}()
	// From here no message is taken (sessionPolicy.PurgingSession), the
	// chat's queue sends nothing and the device is sent nothing; a queue
	// send or a dispatch already under way finishes first, so the status
	// read after it is the last one.
	s.chatQueueLocks.Lock(session.WorkspaceID)()
	s.hub.dispatchLocks.Lock(session.ID)()
	if current, err := s.store.GetAgentSessionSummary(ctx, session.ID); err == nil {
		session = current
	}
	if store.IsActiveSessionStatus(session.Status) {
		if _, err := s.sessionService.Cancel(ctx, session.ID, ""); err != nil && !errors.Is(err, store.ErrNotFound) {
			log.Printf("done %s: cancel: %v", session.ID, err)
		}
		s.awaitSessionSettled(ctx, session.ID, doneCancelWait)
	}
	files := s.privateSessions.Files(session.ID)
	// The queued messages go with the chat (and their files with the
	// device's purge).
	purged, err := s.store.PurgeAgentSession(context.WithoutCancel(ctx), session.ID, store.PurgeAgentSessionOptions{QueueDevicePurge: true})
	if err != nil && !errors.Is(err, store.ErrNotFound) {
		writeResult(w, nil, err)
		return
	}
	deleted = true
	if len(purged) == 0 {
		purged = []store.PurgedAgentSession{{SessionID: session.ID, WorkspaceID: session.WorkspaceID, DeviceID: session.DeviceID}}
	}
	for _, gone := range purged {
		s.forgetPurgedSession(context.WithoutCancel(ctx), gone, session.CreatedByUserID, files)
	}
	pending := false
	for _, gone := range purged {
		if gone.DeviceID == "" {
			continue
		}
		if !s.deliverPurgeNow(ctx, gone) {
			pending = true
		}
	}
	writeJSON(w, http.StatusOK, store.ChatDoneResult{SessionID: session.ID, DevicePending: pending})
}

// awaitSessionSettled waits, bounded, for a canceled session to leave its
// active status.
func (s *Server) awaitSessionSettled(ctx context.Context, sessionID string, wait time.Duration) {
	deadline := time.Now().Add(wait)
	for time.Now().Before(deadline) {
		current, err := s.store.GetAgentSessionSummary(ctx, sessionID)
		if err != nil || !store.IsActiveSessionStatus(current.Status) {
			return
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(250 * time.Millisecond):
		}
	}
}

// deliverPurgeNow asks the device and waits up to doneDeliveryWait for its
// answer; true when nothing is owed. The delivery belongs to the device's
// connection, not to the request: a person who leaves before the answer, or
// a device slower than the wait, neither stops nor repeats it.
func (s *Server) deliverPurgeNow(ctx context.Context, gone store.PurgedAgentSession) bool {
	if pending, err := s.store.SessionPurgePending(context.WithoutCancel(ctx), gone.SessionID); err == nil && !pending {
		return true
	}
	c := s.hub.connectionFor(gone.DeviceID)
	if c == nil || !c.answersSessionPurge() {
		return false
	}
	delivered := make(chan bool, 1)
	if !s.hub.work.Go(func() {
		c.sessionPurgeMu.Lock()
		defer c.sessionPurgeMu.Unlock()
		// A pass over what the device owes may have delivered it meanwhile.
		pending, err := s.store.SessionPurgePending(c.lifetime, gone.SessionID)
		done := err == nil && !pending
		if !done {
			done = s.hub.deliverSessionPurge(c.lifetime, c, store.SessionPurge{
				SessionID: gone.SessionID, WorkspaceID: gone.WorkspaceID, DeviceID: gone.DeviceID,
				CreatedByUserID: gone.CreatedByUserID, Attachments: gone.Attachments,
			}, sessionPurgeCallTimeout)
		}
		if !done {
			s.hub.retrySessionPurgesFor(gone.DeviceID)
		}
		delivered <- done
	}) {
		return false
	}
	select {
	case done := <-delivered:
		return done
	case <-time.After(doneDeliveryWait):
	case <-ctx.Done():
	}
	return false
}

// forgetPurgedSession drops what the Server's memory still holds of a
// purged session (its images, replayable messages, subagent list, dispatch
// claim) and tells its person's views it is gone.
func (s *Server) forgetPurgedSession(ctx context.Context, gone store.PurgedAgentSession, owner string, files []string) {
	id := gone.SessionID
	s.chats.announceQueue(ctx, gone.WorkspaceID, id)
	fileSet := map[string]bool{}
	for _, path := range files {
		fileSet[path] = true
	}
	for _, path := range s.privateSessions.Files(id) {
		fileSet[path] = true
	}
	marker := "/frames/" + id + "/"
	s.attachmentImages.forget(func(path string) bool {
		return fileSet[path] || strings.Contains(strings.ReplaceAll(path, "\\", "/"), marker)
	})
	quoted := []byte(`"` + id + `"`)
	s.stream.Forget(func(route eventstream.Route, frame []byte) bool {
		return (owner == "" || route.Account == owner || route.Workspace == gone.WorkspaceID) && bytes.Contains(frame, quoted)
	})
	s.hub.subagents.invalidate(id)
	if c := s.hub.connectionFor(gone.DeviceID); c != nil {
		c.clearDispatchedSession(id)
	}
	s.privateSessions.Remove(id)
	s.dataChanges.changed(gone.WorkspaceID, fieldChats, fieldAgentSessions)
	s.chats.layoutStale(gone.WorkspaceID)
}

// handleSessionPurges answers how many of the caller's own deleted private
// chats in a workspace still wait for their device (GET
// /api/workspaces/{id}/session-purges): anyone who views the workspace
// learns only of their own.
func (s *Server) handleSessionPurges(w http.ResponseWriter, r *http.Request) {
	count, err := s.store.CountSessionPurges(r.Context(), strings.TrimSpace(r.PathValue("id")), privateViewer(actorFromContext(r.Context())))
	writeResult(w, store.SessionPurgeSummary{Pending: count}, err)
}
