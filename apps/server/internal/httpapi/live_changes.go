package httpapi

import (
	"slices"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/browserevent"
	"github.com/foundry-dev/foundry/apps/server/internal/eventstream"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// Changes to data that no workspace message carries: a person's own data
// (account_data_changed, to that person's streams) and a session's work
// (session_work_changed, to its workspace's viewers). The store tells of
// them once a write commits (store.LiveChangeObserver), from the one write
// path of each table; browsers read what the message names again. Neither
// changes what GET /api/foundry-data serves, so both are notices.
var (
	accountDataChangedEvent = browserevent.Define[browserevent.AccountDataChangedPayload](browserevent.AccountDataChanged, eventstream.Options{KeepsSnapshot: true})
	sessionWorkChangedEvent = browserevent.Define[browserevent.SessionWorkChangedPayload](browserevent.SessionWorkChanged, eventstream.Options{KeepsSnapshot: true})
)

// liveChangeInterval is the most often account_data_changed goes out for
// one person and workspace, and session_work_changed for one session: the
// first change of a burst at once, the rest once at the end of the
// interval, so the last change is never left unannounced.
var liveChangeInterval = time.Second

// observeLiveChanges announces what the store tells of.
func (s *Server) observeLiveChanges() {
	if source, ok := s.store.(store.LiveChangeSource); ok {
		source.ObserveLiveChanges(liveChangeObserver{accounts: s.accountChanges, sessionWork: s.sessionWorkChanges})
	}
}

type liveChangeObserver struct {
	accounts    *accountChanges
	sessionWork *sessionWorkChanges
}

func (o liveChangeObserver) AccountDataChanged(userID, workspaceID string, data ...store.AccountData) {
	o.accounts.changed(userID, workspaceID, data...)
}

func (o liveChangeObserver) SessionWorkChanged(workspaceID, sessionID string) {
	o.sessionWork.changed(workspaceID, sessionID)
}

// accountChanges announces changes to a person's own data, coalesced per
// person and workspace.
type accountChanges struct {
	stream   eventstream.Publisher
	throttle *eventstream.Throttle[accountChangeKey, []store.AccountData]
}

type accountChangeKey struct{ userID, workspaceID string }

func newAccountChanges(stream eventstream.Publisher) *accountChanges {
	changes := &accountChanges{stream: stream}
	changes.throttle = eventstream.NewThrottle(eventstream.ThrottleOptions[accountChangeKey, []store.AccountData]{
		Window:  func() time.Duration { return liveChangeInterval },
		Leading: true,
		Merge:   accountDataWith,
		Emit:    changes.publish,
	})
	return changes
}

// changed announces that the named data of userID changed in workspaceID
// ("" for none).
func (a *accountChanges) changed(userID, workspaceID string, data ...store.AccountData) {
	if userID == "" || len(data) == 0 {
		return
	}
	a.throttle.Add(accountChangeKey{userID, workspaceID}, accountDataWith(nil, data))
}

func (a *accountChanges) publish(key accountChangeKey, data []store.AccountData) {
	accountDataChangedEvent.Publish(a.stream, eventstream.Route{Account: key.userID},
		browserevent.AccountDataChangedPayload{Resources: data, WorkspaceID: key.workspaceID})
}

// accountDataWith is the data both name, sorted, each once.
func accountDataWith(waiting, next []store.AccountData) []store.AccountData {
	merged := append(slices.Clone(waiting), next...)
	slices.Sort(merged)
	return slices.Compact(merged)
}

// sessionWorkChanges announces changes to what sessions' work lists show,
// coalesced per session.
type sessionWorkChanges struct {
	stream   eventstream.Publisher
	throttle *eventstream.Throttle[browserevent.SessionWorkChangedPayload, struct{}]
}

func newSessionWorkChanges(stream eventstream.Publisher) *sessionWorkChanges {
	changes := &sessionWorkChanges{stream: stream}
	changes.throttle = eventstream.NewThrottle(eventstream.ThrottleOptions[browserevent.SessionWorkChangedPayload, struct{}]{
		Window:  func() time.Duration { return liveChangeInterval },
		Leading: true,
		Merge:   func(struct{}, struct{}) struct{} { return struct{}{} },
		Emit: func(change browserevent.SessionWorkChangedPayload, _ struct{}) {
			sessionWorkChangedEvent.Publish(changes.stream, eventstream.Route{Workspace: change.WorkspaceID}, change)
		},
	})
	return changes
}

// changed announces that the work session lists changed.
func (c *sessionWorkChanges) changed(workspaceID, sessionID string) {
	if workspaceID == "" || sessionID == "" {
		return
	}
	c.throttle.Add(browserevent.SessionWorkChangedPayload{WorkspaceID: workspaceID, SessionID: sessionID}, struct{}{})
}
