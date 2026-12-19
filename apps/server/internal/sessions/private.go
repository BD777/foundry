package sessions

import (
	"strings"
	"sync"

	"github.com/foundry-dev/foundry/apps/server/internal/eventstream"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// PrivateSessions knows which sessions are private chats
// (store.AgentSession.Private) and the person who started each, without a
// store read: live events, agent routes and caches ask on every message.
// The server loads it at start, adds a private session when it is created
// and drops it when it is purged.
type PrivateSessions struct {
	mu     sync.RWMutex
	owners map[string]string
	// files maps a file its person attached to a private session (its
	// device path) to the session, so a read of it is checked as a read
	// of the session.
	files map[string]string
	// purging are the private sessions their person's Done is deleting:
	// nothing new runs in them.
	purging map[string]bool
}

func NewPrivateSessions() *PrivateSessions {
	return &PrivateSessions{owners: map[string]string{}, files: map[string]string{}, purging: map[string]bool{}}
}

// BeginPurge marks a private session as being deleted; false when it
// already is.
func (p *PrivateSessions) BeginPurge(sessionID string) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.purging[sessionID] {
		return false
	}
	p.purging[sessionID] = true
	return true
}

// EndPurge lets a session whose deletion failed run again.
func (p *PrivateSessions) EndPurge(sessionID string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	delete(p.purging, sessionID)
}

// Purging reports whether the session is being deleted.
func (p *PrivateSessions) Purging(sessionID string) bool {
	if p == nil {
		return false
	}
	p.mu.RLock()
	defer p.mu.RUnlock()
	return p.purging[sessionID]
}

// AddFiles records the device paths of files attached to a private session.
func (p *PrivateSessions) AddFiles(sessionID string, paths ...string) {
	if p == nil || sessionID == "" {
		return
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if _, private := p.owners[sessionID]; !private {
		return
	}
	for _, path := range paths {
		if path != "" {
			p.files[path] = sessionID
		}
	}
}

// FileSession is the private session a file was attached to; false for any
// other file. Another name of the file (another case, separators, "." or
// ".." steps, as a device may resolve it) finds it too.
func (p *PrivateSessions) FileSession(path string) (string, bool) {
	if p == nil {
		return "", false
	}
	p.mu.RLock()
	defer p.mu.RUnlock()
	if id, found := p.files[path]; found {
		return id, true
	}
	clean := store.CleanDevicePath(path)
	for file, id := range p.files {
		if strings.EqualFold(store.CleanDevicePath(file), clean) {
			return id, true
		}
	}
	return "", false
}

// Files are the paths of the files attached to a private session.
func (p *PrivateSessions) Files(sessionID string) []string {
	if p == nil {
		return nil
	}
	p.mu.RLock()
	defer p.mu.RUnlock()
	var paths []string
	for path, id := range p.files {
		if id == sessionID {
			paths = append(paths, path)
		}
	}
	return paths
}

// Load adds owners (session id → the person who started it).
func (p *PrivateSessions) Load(owners map[string]string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	for id, owner := range owners {
		p.owners[id] = owner
	}
}

func (p *PrivateSessions) Add(sessionID, owner string) {
	if p == nil || sessionID == "" {
		return
	}
	p.mu.Lock()
	p.owners[sessionID] = owner
	p.mu.Unlock()
}

func (p *PrivateSessions) Remove(sessionID string) {
	if p == nil {
		return
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	delete(p.owners, sessionID)
	delete(p.purging, sessionID)
	for path, id := range p.files {
		if id == sessionID {
			delete(p.files, path)
		}
	}
}

// Owner is the person a private session belongs to; false for any other
// session.
func (p *PrivateSessions) Owner(sessionID string) (string, bool) {
	if p == nil || sessionID == "" {
		return "", false
	}
	p.mu.RLock()
	defer p.mu.RUnlock()
	owner, found := p.owners[sessionID]
	return owner, found
}

// Route is where a message about the session goes: its workspace's
// viewers, or, for a private session, only its person's own streams.
func (p *PrivateSessions) Route(workspaceID, sessionID string) eventstream.Route {
	if owner, private := p.Owner(sessionID); private {
		return eventstream.Route{Account: owner}
	}
	return eventstream.Route{Workspace: workspaceID}
}

// PrivateObserver is an observer that also follows private sessions: only
// the session's own machinery (its queue, inbox, leases, work runs), never
// what tells, summarizes, names or notifies anyone else (titles, digests,
// assistants, pending items, alerts, Feishu, parents).
type PrivateObserver interface {
	ObservesPrivateSessions()
}

func observesPrivate(observer any) bool {
	_, ok := observer.(PrivateObserver)
	return ok
}

// AttachmentPaths are the device paths of attachments.
func AttachmentPaths(attachments []store.ChatAttachment) []string {
	paths := make([]string, 0, len(attachments))
	for _, attachment := range attachments {
		paths = append(paths, attachment.Path)
	}
	return paths
}
