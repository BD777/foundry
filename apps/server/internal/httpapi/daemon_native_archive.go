package httpapi

import (
	"context"
	"errors"
	"log"
	"sync"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// nativeArchivePreviewTimeout bounds the device round trips an archive
// confirmation waits for.
const nativeArchivePreviewTimeout = 3 * time.Second

type wsNativeArchivePayload struct {
	DryRun bool                      `json:"dryRun,omitempty"`
	Items  []store.NativeArchiveItem `json:"items"`
}
type wsNativeArchiveResultPayload struct {
	wsReplyError
	Items []store.NativeArchiveTarget `json:"items"`
}

func (h *DaemonHub) reconcileNativeArchives(deviceID string) {
	c := h.connectionFor(deviceID)
	if c == nil {
		return
	}
	c.nativeArchiveMu.Lock()
	defer c.nativeArchiveMu.Unlock()
	ctx, cancel := context.WithTimeout(c.lifetime, 90*time.Second)
	defer cancel()
	targets, err := h.store.NativeArchiveTargets(ctx, deviceID)
	if err != nil {
		return
	}
	items := []store.NativeArchiveTarget{}
	for _, t := range targets {
		if t.State == "pending" || t.State == "unsupported" || t.State == "failed" {
			items = append(items, t)
		}
	}
	if len(items) == 0 {
		return
	}
	defer h.nativeArchivesChanged(deviceID, items)
	// One target per call bounds worker execution and makes a partial transport
	// failure retryable without repeating successful items on reconnect.
	for _, t := range items {
		result, e := callDevice[wsNativeArchiveResultPayload](ctx, c, wsNativeArchiveType, wsNativeArchivePayload{Items: []store.NativeArchiveItem{nativeArchiveItem(t)}})
		if e != nil {
			if errors.Is(e, context.Canceled) {
				return
			}
			t.State = "failed"
			t.Error = e.Error()
			_ = h.store.RecordNativeArchiveResult(ctx, t)
			continue
		}
		for _, v := range result.Items {
			if v.DeviceID != deviceID || v.Provider != t.Provider || v.NativeSessionID != t.NativeSessionID || v.Generation != t.Generation {
				continue
			}
			_ = h.store.RecordNativeArchiveResult(ctx, v)
		}
	}
}

// nativeArchivesChanged announces the chat and session lists where the
// device's archived chats show: the device's workspaces and those of the
// chats' sessions.
func (h *DaemonHub) nativeArchivesChanged(deviceID string, targets []store.NativeArchiveTarget) {
	if h.dataChanges == nil {
		return
	}
	ctx := context.Background()
	workspaces, err := h.store.ListWorkspaces(ctx)
	if err != nil {
		log.Printf("daemon %s: native archive results not announced: %v", deviceID, err)
		return
	}
	changed := map[string]bool{}
	for _, workspace := range workspaces {
		if workspace.DeviceID == deviceID {
			changed[workspace.ID] = true
		}
	}
	for _, target := range targets {
		if target.SessionID == "" {
			continue
		}
		if session, err := h.store.GetAgentSessionSummary(ctx, target.SessionID); err == nil && session.WorkspaceID != "" {
			changed[session.WorkspaceID] = true
		}
	}
	for workspaceID := range changed {
		h.dataChanges.changed(workspaceID, fieldChats, fieldAgentSessions)
	}
}

// Online metadata preflight discloses the exceptional case of a native child
// that is also a separately controlled Foundry session. Offline devices keep
// the generic cascade warning until their native copy can be inspected.
func (s *Server) previewNativeArchives(ctx context.Context, actor Actor, ws string, ids []string) ([]store.ArchiveHiddenChat, error) {
	targets, err := s.store.NativeArchivePreview(ctx, ws, ids)
	if err != nil {
		return nil, err
	}
	// The dialog waits for this preview, so devices are asked together and
	// share one short deadline. One that has not answered by then is treated
	// like an offline device.
	results := make([]*wsNativeArchiveResultPayload, len(targets))
	requestCtx, cancel := context.WithTimeout(ctx, nativeArchivePreviewTimeout)
	defer cancel()
	var wg sync.WaitGroup
	for i, t := range targets {
		if t.Provider != "codex" {
			continue
		}
		c := s.hub.connectionFor(t.DeviceID)
		if c == nil {
			continue
		}
		wg.Add(1)
		go func() {
			defer wg.Done()
			result, e := callDevice[wsNativeArchiveResultPayload](requestCtx, c, wsNativeArchiveType, wsNativeArchivePayload{Items: []store.NativeArchiveItem{nativeArchiveItem(t)}, DryRun: true})
			if e == nil {
				results[i] = &result
			}
		}()
	}
	wg.Wait()
	hidden := []store.ArchiveHiddenChat{}
	seen := map[string]bool{}
	for _, result := range results {
		if result == nil {
			continue
		}
		for _, v := range result.Items {
			for _, native := range v.NativeDescendantIDs {
				owner, e := s.store.NativeSessionOwner(ctx, "codex", native)
				if e != nil {
					return nil, e
				}
				if owner == "" || seen[owner] {
					continue
				}
				member, e := s.store.GetAgentSessionSummary(ctx, owner)
				if e == nil && s.canReadSession(ctx, actor, member) {
					seen[owner] = true
					hidden = append(hidden, store.ArchiveHiddenChat{ID: owner, Title: member.Title})
				}
			}
		}
	}
	return hidden, nil
}

func nativeArchiveItem(t store.NativeArchiveTarget) store.NativeArchiveItem {
	return store.NativeArchiveItem{Provider: t.Provider, NativeSessionID: t.NativeSessionID, DeviceID: t.DeviceID, SessionID: t.SessionID, ProfileID: t.ProfileID, WorkspacePath: t.WorkspacePath, Desired: t.Desired, Generation: t.Generation}
}
