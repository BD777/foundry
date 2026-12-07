package httpapi

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"sync"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

const composerCatalogTTL = 30 * time.Second

type composerCatalogKey struct {
	user, assistant, itemHome string
	item                      bool
}

type composerCatalogSnapshot struct {
	scope string
	body  []byte
	etag  string
	until time.Time
}

type composerCatalogCache struct {
	mu         sync.Mutex
	generation uint64
	entries    map[composerCatalogKey]composerCatalogSnapshot
	fills      map[composerCatalogFillKey]*composerCatalogFill
}

type composerCatalogFillKey struct {
	key        composerCatalogKey
	scope      string
	generation uint64
}

type composerCatalogFill struct {
	done  chan struct{}
	entry composerCatalogSnapshot
	err   error
}

// fill lets readers of the same authorized scope share one build. A closed
// browser can leave without canceling the result for the other readers.
func (c *composerCatalogCache) fill(ctx context.Context, key composerCatalogKey, scope string, version uint64, build func(context.Context) (store.AssistantComposerSkills, error)) (composerCatalogSnapshot, error) {
	fillKey := composerCatalogFillKey{key, scope, version}
	c.mu.Lock()
	entry := c.entries[key]
	if c.generation == version && entry.scope == scope && time.Now().Before(entry.until) {
		c.mu.Unlock()
		return entry, nil
	}
	pending := c.fills[fillKey]
	if pending == nil {
		pending = &composerCatalogFill{done: make(chan struct{})}
		if c.fills == nil {
			c.fills = make(map[composerCatalogFillKey]*composerCatalogFill)
		}
		c.fills[fillKey] = pending
		go func() {
			fillCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 20*time.Second)
			defer cancel()
			var catalog store.AssistantComposerSkills
			catalog, pending.err = build(fillCtx)
			if pending.err == nil {
				pending.entry, pending.err = c.save(key, scope, version, catalog)
			}
			c.mu.Lock()
			delete(c.fills, fillKey)
			close(pending.done)
			c.mu.Unlock()
		}()
	}
	c.mu.Unlock()
	select {
	case <-ctx.Done():
		return composerCatalogSnapshot{}, ctx.Err()
	case <-pending.done:
		return pending.entry, pending.err
	}
}

func (c *composerCatalogCache) invalidate() {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.generation++
	clear(c.entries)
}

func (c *composerCatalogCache) version() uint64 {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.generation
}

func (c *composerCatalogCache) get(key composerCatalogKey, scope string, version uint64) (composerCatalogSnapshot, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	entry := c.entries[key]
	return entry, c.generation == version && entry.scope == scope && time.Now().Before(entry.until)
}

func (c *composerCatalogCache) save(key composerCatalogKey, scope string, version uint64, catalog store.AssistantComposerSkills) (composerCatalogSnapshot, error) {
	body, err := json.Marshal(catalog)
	if err != nil {
		return composerCatalogSnapshot{}, err
	}
	digest := sha256.Sum256(body)
	entry := composerCatalogSnapshot{scope: scope, body: body, etag: `"` + hex.EncodeToString(digest[:]) + `"`, until: time.Now().Add(composerCatalogTTL)}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.generation == version {
		if c.entries == nil {
			c.entries = make(map[composerCatalogKey]composerCatalogSnapshot)
		}
		if len(c.entries) >= 128 {
			for key := range c.entries {
				delete(c.entries, key)
				break
			}
		}
		c.entries[key] = entry
	}
	return entry, nil
}

// Routine device reports name workspaces and promoted skills because the
// full projections derive from the device. Catalog reads use live workspace
// scope, and the TTL covers advisory fields such as device availability.
func composerCatalogChanged(fields changedFields) bool {
	if fields == nil {
		return true
	}
	for _, field := range []string{fieldWorkspaceSkills, fieldWorkspaceSkillBindings,
		fieldConnectorSkills, fieldConnectorPackages, fieldSkillBundles, fieldDeviceTools} {
		if fields[field] {
			return true
		}
	}
	return fields[fieldWorkspaces] && !fields[fieldDevices]
}
