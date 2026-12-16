package httpapi

import (
	"context"
	"sync"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// bundleReadsFresh bounds how long a bundle read is reused even when no
// change was announced (a write that announces none).
const bundleReadsFresh = 30 * time.Second

// bundleReads keeps what deviceSkillRefs reads of each bundle: the
// repository and its versions. Every session dispatch and every skill
// preparation pass read them per bundle per workspace (CHAT-38: the
// largest steady-state reader of the read pool). A change of the skill
// library announced to browsers drops them (dataChanges.announce).
type bundleReads struct {
	mu sync.Mutex
	// generation counts invalidations, so a read that began before one is
	// not kept after it.
	generation uint64
	entries    map[string]bundleRead
}

type bundleRead struct {
	repo     store.SkillRepository
	versions []store.SkillBundleVersion
	at       time.Time
}

// bundle reads the repository and versions of bundle id, from the cache
// while they are fresh; found is false when the repository cannot be read
// (deviceSkillRefs passes over it), err a failure to read its versions. The
// answer is shared: callers do not change it. A nil cache always reads.
func (b *bundleReads) bundle(ctx context.Context, db Backend, id string) (repo store.SkillRepository, versions []store.SkillBundleVersion, found bool, err error) {
	var generation uint64
	if b != nil {
		b.mu.Lock()
		entry, ok := b.entries[id]
		generation = b.generation
		b.mu.Unlock()
		if ok && time.Since(entry.at) < bundleReadsFresh {
			return entry.repo, entry.versions, true, nil
		}
	}
	repo, err = db.GetSkillRepository(ctx, id)
	if err != nil {
		return store.SkillRepository{}, nil, false, nil
	}
	if len(repo.Tools) > 0 {
		if versions, err = db.ListBundleVersions(ctx, id); err != nil {
			return store.SkillRepository{}, nil, false, err
		}
	}
	if b != nil {
		b.mu.Lock()
		if b.generation == generation {
			if b.entries == nil {
				b.entries = map[string]bundleRead{}
			}
			b.entries[id] = bundleRead{repo: repo, versions: versions, at: time.Now()}
		}
		b.mu.Unlock()
	}
	return repo, versions, true, nil
}

// invalidate drops every bundle read.
func (b *bundleReads) invalidate() {
	if b == nil {
		return
	}
	b.mu.Lock()
	b.generation++
	clear(b.entries)
	b.mu.Unlock()
}

// bundleReadsChanged reports whether announced fields may change a
// bundle's repository or versions; nil fields name everything.
func bundleReadsChanged(fields changedFields) bool {
	return fields == nil || fields[fieldSkillBundles] || fields[fieldPromotedSkills]
}
