package httpapi

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"log"
	"sync"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// composerCatalogTTL is how long a built catalog is served; an older one is
// rebuilt on the request path. The TTL covers advisory fields such as device
// availability.
const composerCatalogTTL = 30 * time.Second

type composerCatalogKey struct {
	user, assistant, itemHome string
	item                      bool
}

func (k composerCatalogKey) storeKey() store.ComposerCatalogKey {
	return store.ComposerCatalogKey{UserID: k.user, AssistantID: k.assistant, ItemHome: k.itemHome, Item: k.item}
}

type composerCatalogSnapshot struct {
	scope string
	body  []byte
	etag  string
	until time.Time
}

// composerCatalogStored identifies a catalog copy written to the store.
type composerCatalogStored struct{ scope, etag string }

func (s composerCatalogSnapshot) storedAs() composerCatalogStored {
	return composerCatalogStored{s.scope, s.etag}
}

// composerCatalogState is how a lookup found a catalog: fresh, stale (a
// stored copy, served while a background build replaces it) or missing.
type composerCatalogState string

const (
	composerCatalogHit   composerCatalogState = "hit"
	composerCatalogStale composerCatalogState = "stale"
	composerCatalogMiss  composerCatalogState = "miss"
)

// composerCatalogCopies keeps each view's last catalog in the store.
type composerCatalogCopies interface {
	ComposerCatalogCopy(ctx context.Context, key store.ComposerCatalogKey) (store.ComposerCatalogCopy, error)
	PutComposerCatalogCopy(ctx context.Context, stored store.ComposerCatalogCopy) error
	DeleteComposerCatalogCopies(ctx context.Context) error
}

type composerCatalogCache struct {
	mu         sync.Mutex
	generation uint64
	entries    map[composerCatalogKey]composerCatalogSnapshot
	fills      map[composerCatalogFillKey]*composerCatalogFill
	// refreshing admits one background build at a time.
	refreshing chan struct{}

	// copies, when set, holds the catalogs of the current generation, so a
	// restarted Server answers a view's first request from its copy instead
	// of building on the request path. One writer applies its writes in
	// order: a deletion (requested by invalidate) before the copies saved
	// after it. Copies are read only while every requested deletion is
	// applied, so an invalidation is never undone by a copy written before
	// it.
	copies composerCatalogCopies
	stored map[composerCatalogKey]composerCatalogStored
	// built is every view whose catalog this process has had in memory:
	// only views it has not built yet are answered from their copies.
	built            map[composerCatalogKey]bool
	pendingCopies    map[composerCatalogKey]store.ComposerCatalogCopy
	deletesRequested uint64
	deletesApplied   uint64
	// storeClean is set once a deletion is requested and no copy was
	// written since; until then a copy (perhaps a previous process's) may be
	// stored.
	storeClean    bool
	writerIdle    chan struct{}
	copiesStopped bool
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

// lookup finds key's catalog for the live scope at version. Until this
// process has built a view, its stored copy is read and served as stale;
// after that only memory is, where a catalog past its TTL is missing.
func (c *composerCatalogCache) lookup(ctx context.Context, key composerCatalogKey, scope string, version uint64) (composerCatalogSnapshot, composerCatalogState) {
	c.mu.Lock()
	if c.generation != version {
		c.mu.Unlock()
		return composerCatalogSnapshot{}, composerCatalogMiss
	}
	if entry, ok := c.entries[key]; ok {
		c.mu.Unlock()
		if entry.scope == scope && time.Now().Before(entry.until) {
			return entry, composerCatalogHit
		}
		return composerCatalogSnapshot{}, composerCatalogMiss
	}
	readable := !c.built[key] && c.copies != nil && !c.copiesStopped && c.deletesRequested == c.deletesApplied
	c.mu.Unlock()
	if !readable {
		return composerCatalogSnapshot{}, composerCatalogMiss
	}
	stored, err := c.copies.ComposerCatalogCopy(ctx, key.storeKey())
	if err != nil {
		if !errors.Is(err, store.ErrNotFound) && ctx.Err() == nil {
			log.Printf("composer skills: reading the stored catalog: %v", err)
		}
		return composerCatalogSnapshot{}, composerCatalogMiss
	}
	if stored.Scope != scope {
		return composerCatalogSnapshot{}, composerCatalogMiss
	}
	entry := composerCatalogSnapshot{scope: stored.Scope, body: stored.Body, etag: stored.ETag}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.generation != version || c.deletesRequested != c.deletesApplied || c.built[key] {
		return composerCatalogSnapshot{}, composerCatalogMiss
	}
	if c.stored == nil {
		c.stored = make(map[composerCatalogKey]composerCatalogStored)
	}
	c.stored[key] = entry.storedAs()
	return entry, composerCatalogStale
}

// fill lets readers of the same authorized scope share one build. A closed
// browser can leave without canceling the result for the other readers.
func (c *composerCatalogCache) fill(ctx context.Context, key composerCatalogKey, scope string, version uint64, build func(context.Context) (store.AssistantComposerSkills, error)) (composerCatalogSnapshot, error) {
	entry, pending := c.start(ctx, key, scope, version, build, false)
	if pending == nil {
		return entry, nil
	}
	select {
	case <-ctx.Done():
		return composerCatalogSnapshot{}, ctx.Err()
	case <-pending.done:
		return pending.entry, pending.err
	}
}

// refresh builds a view served from its stored copy in the background.
// Background builds run one at a time, so the views that reconnect after a
// restart do not crowd the store's readers.
func (c *composerCatalogCache) refresh(ctx context.Context, key composerCatalogKey, scope string, version uint64, build func(context.Context) (store.AssistantComposerSkills, error)) {
	c.start(ctx, key, scope, version, build, true)
}

// start returns key's fresh catalog, or the build of it that readers share.
func (c *composerCatalogCache) start(ctx context.Context, key composerCatalogKey, scope string, version uint64, build func(context.Context) (store.AssistantComposerSkills, error), background bool) (composerCatalogSnapshot, *composerCatalogFill) {
	fillKey := composerCatalogFillKey{key, scope, version}
	c.mu.Lock()
	defer c.mu.Unlock()
	entry := c.entries[key]
	if c.generation == version && entry.scope == scope && time.Now().Before(entry.until) {
		return entry, nil
	}
	if pending := c.fills[fillKey]; pending != nil {
		return composerCatalogSnapshot{}, pending
	}
	pending := &composerCatalogFill{done: make(chan struct{})}
	if c.fills == nil {
		c.fills = make(map[composerCatalogFillKey]*composerCatalogFill)
	}
	c.fills[fillKey] = pending
	if c.refreshing == nil {
		c.refreshing = make(chan struct{}, 1)
	}
	refreshing := c.refreshing
	go func() {
		detached := context.WithoutCancel(ctx)
		if background {
			refreshing <- struct{}{}
			defer func() { <-refreshing }()
		}
		fillCtx, cancel := context.WithTimeout(detached, 20*time.Second)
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
	return composerCatalogSnapshot{}, pending
}

// invalidate drops every catalog, in memory and stored.
func (c *composerCatalogCache) invalidate() {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.generation++
	clear(c.entries)
	if c.copies == nil || c.copiesStopped {
		return
	}
	clear(c.stored)
	clear(c.pendingCopies)
	if !c.storeClean {
		c.storeClean = true
		c.deletesRequested++
		c.startWriterLocked()
	}
}

func (c *composerCatalogCache) version() uint64 {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.generation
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
		c.putLocked(key, entry)
		if c.built == nil {
			c.built = make(map[composerCatalogKey]bool)
		}
		c.built[key] = true
		c.storeLocked(key, entry)
	}
	return entry, nil
}

func (c *composerCatalogCache) putLocked(key composerCatalogKey, entry composerCatalogSnapshot) {
	if c.entries == nil {
		c.entries = make(map[composerCatalogKey]composerCatalogSnapshot)
	}
	if _, ok := c.entries[key]; !ok && len(c.entries) >= 128 {
		for key := range c.entries {
			delete(c.entries, key)
			break
		}
	}
	c.entries[key] = entry
}

// storeLocked queues a write of the catalog unless its copy is stored.
func (c *composerCatalogCache) storeLocked(key composerCatalogKey, entry composerCatalogSnapshot) {
	if c.copies == nil || c.copiesStopped || c.stored[key] == entry.storedAs() {
		return
	}
	if c.stored == nil {
		c.stored = make(map[composerCatalogKey]composerCatalogStored)
	}
	if c.pendingCopies == nil {
		c.pendingCopies = make(map[composerCatalogKey]store.ComposerCatalogCopy)
	}
	c.stored[key] = entry.storedAs()
	c.pendingCopies[key] = store.ComposerCatalogCopy{Key: key.storeKey(), Scope: entry.scope, ETag: entry.etag, Body: entry.body}
	c.storeClean = false
	c.startWriterLocked()
}

func (c *composerCatalogCache) startWriterLocked() {
	if c.writerIdle != nil {
		return
	}
	idle := make(chan struct{})
	c.writerIdle = idle
	go c.writeCopies(idle)
}

// writeCopies applies the queued writes until none is left.
func (c *composerCatalogCache) writeCopies(idle chan struct{}) {
	for {
		c.mu.Lock()
		requested, deleting := c.deletesRequested, c.deletesRequested != c.deletesApplied
		pending := c.pendingCopies
		c.pendingCopies = nil
		if c.copiesStopped || !deleting && len(pending) == 0 {
			c.writerIdle = nil
			close(idle)
			c.mu.Unlock()
			return
		}
		c.mu.Unlock()

		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		if deleting {
			err := c.copies.DeleteComposerCatalogCopies(ctx)
			c.mu.Lock()
			if err != nil {
				// Copies are neither read nor written again by this process.
				log.Printf("composer skills: deleting stored catalogs: %v", err)
				c.copiesStopped = true
				c.pendingCopies = nil
				pending = nil
			} else {
				c.deletesApplied = requested
			}
			c.mu.Unlock()
		}
		for key, stored := range pending {
			if err := c.copies.PutComposerCatalogCopy(ctx, stored); err != nil {
				log.Printf("composer skills: storing a catalog: %v", err)
				c.mu.Lock()
				if c.stored[key] == (composerCatalogStored{stored.Scope, stored.ETag}) {
					delete(c.stored, key)
				}
				c.mu.Unlock()
			}
		}
		cancel()
	}
}

// flushCopies waits until the queued writes are applied.
func (c *composerCatalogCache) flushCopies(ctx context.Context) error {
	for {
		c.mu.Lock()
		idle := c.writerIdle
		c.mu.Unlock()
		if idle == nil {
			return nil
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-idle:
		}
	}
}

// stopCopies applies the queued writes and stops storing catalogs: the
// store closes after it.
func (c *composerCatalogCache) stopCopies(ctx context.Context) {
	if err := c.flushCopies(ctx); err != nil {
		log.Printf("composer skills: stored catalogs not written before shutdown: %v", err)
	}
	c.mu.Lock()
	c.copiesStopped = true
	c.mu.Unlock()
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
