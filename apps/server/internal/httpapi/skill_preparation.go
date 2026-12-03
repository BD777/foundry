package httpapi

import (
	"context"
	"encoding/json"
	"log"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/runtimes"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

type wsPrepareSkillsPayload struct {
	Refs []store.SessionSkillRef `json:"refs"`
}

func skillPreparationChanged(resources []string) bool {
	for _, field := range resources {
		switch field {
		case fieldWorkspaces, fieldWorkspaceSkillBindings, fieldDefaultSkillIDs, fieldWorkspaceBundleIDs,
			fieldDefaultBundleIDs, fieldOffSkillIDs, fieldPromotedSkills, fieldSkillBundles:
			return true
		}
	}
	return false
}

// Coalesce changes and recompute current selections, never prewarm the whole
// library. Offline devices catch up on hello. This is disposable preparation,
// not a session, an authorization grant or a durable background job.
func (h *DaemonHub) queueSkillPreparation() {
	if h == nil || h.isShuttingDown() {
		return
	}
	h.mu.Lock()
	connected := len(h.connections) > 0
	h.mu.Unlock()
	if !connected {
		return
	}
	h.skillWarmMu.Lock()
	h.skillWarmDirty = true
	if h.skillWarmRunning {
		h.skillWarmMu.Unlock()
		return
	}
	h.skillWarmRunning = true
	h.skillWarmMu.Unlock()
	started := h.work.Go(func() {
		for {
			time.Sleep(250 * time.Millisecond)
			h.skillWarmMu.Lock()
			h.skillWarmDirty = false
			h.skillWarmMu.Unlock()
			if !h.isShuttingDown() {
				ctx, cancel := context.WithTimeout(h.work.ctx, 15*time.Second)
				if err := h.prepareSelectedSkills(ctx); err != nil && !h.isShuttingDown() {
					log.Printf("Skill prewarm selection: %v", err)
				}
				cancel()
			}
			h.skillWarmMu.Lock()
			if !h.skillWarmDirty || h.isShuttingDown() {
				h.skillWarmRunning = false
				h.skillWarmMu.Unlock()
				return
			}
			h.skillWarmMu.Unlock()
		}
	})
	if !started {
		h.skillWarmMu.Lock()
		h.skillWarmRunning = false
		h.skillWarmMu.Unlock()
	}
}

func (h *DaemonHub) prepareSelectedSkills(ctx context.Context) error {
	workspaces, err := h.store.ListWorkspaces(ctx)
	if err != nil {
		return err
	}
	byDevice := map[string][]store.SessionSkillRef{}
	h.mu.Lock()
	for device := range h.connections {
		byDevice[device] = []store.SessionSkillRef{}
	}
	h.mu.Unlock()
	seen := map[string]map[string]bool{}
	for _, workspace := range workspaces {
		if workspace.ArchivedAt != "" || workspace.UnavailableOnDevice != nil {
			continue
		}
		if h.connectionFor(workspace.DeviceID) == nil {
			continue
		}
		refs, _, err := workspaceSkillRefs(ctx, h.store, workspace.ID)
		if err != nil {
			return err
		}
		if refs, _, err = deviceSkillRefs(ctx, h.store, refs, workspace.DeviceID); err != nil {
			return err
		}
		// Runtime-specific built-ins are small, verified immutable versions.
		for _, rt := range runtimes.All() {
			refs = append(refs, withBuiltinSkills(nil, rt.Name())...)
		}
		if seen[workspace.DeviceID] == nil {
			seen[workspace.DeviceID] = map[string]bool{}
		}
		for _, ref := range refs {
			key := ref.Checksum + ":" + ref.SourceDigest
			if !seen[workspace.DeviceID][key] {
				seen[workspace.DeviceID][key] = true
				byDevice[workspace.DeviceID] = append(byDevice[workspace.DeviceID], ref)
			}
		}
	}
	for device, refs := range byDevice {
		c := h.connectionFor(device)
		if c == nil {
			continue
		}
		payload, err := json.Marshal(wsPrepareSkillsPayload{Refs: refs})
		if err != nil {
			return err
		}
		c.queue(wsEnvelope{Type: wsPrepareSkillsType, Payload: payload})
	}
	return nil
}
