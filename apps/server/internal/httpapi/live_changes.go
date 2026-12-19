package httpapi

import (
	"slices"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/browserevent"
	"github.com/foundry-dev/foundry/apps/server/internal/eventstream"
	"github.com/foundry-dev/foundry/apps/server/internal/personalagent/assistant/itemwatch"
	"github.com/foundry-dev/foundry/apps/server/internal/sessions"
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
		source.ObserveLiveChanges(liveChangeObserver{accounts: s.accountChanges, sessionWork: s.sessionWorkChanges, items: s.assistant.ItemWatch()})
	}
}

type liveChangeObserver struct {
	accounts    *accountChanges
	sessionWork *sessionWorkChanges
	// items is the item escalator: a person's Needs you entries settle the
	// attention of their items.
	items *itemwatch.Watcher
}

func (o liveChangeObserver) AccountDataChanged(userID, workspaceID string, data ...store.AccountData) {
	o.accounts.changed(userID, workspaceID, data...)
	if o.items != nil && slices.Contains(data, store.AccountDataPendingItems) {
		o.items.UserChanged(userID)
	}
}

func (o liveChangeObserver) AssistantItemsSeen(userID string, itemIDs ...string) {
	o.accounts.seen(userID, itemIDs...)
}

func (o liveChangeObserver) ItemDataChanged(userID string, data store.AccountData, inPlace bool, itemIDs ...string) {
	o.accounts.itemData(userID, data, inPlace, itemIDs...)
}

func (o liveChangeObserver) SessionWorkChanged(workspaceID, sessionID string) {
	o.sessionWork.changed(workspaceID, sessionID)
}

// accountChanges announces changes to a person's own data, coalesced per
// person and workspace.
type accountChanges struct {
	stream   eventstream.Publisher
	throttle *eventstream.Throttle[accountChangeKey, accountChange]
}

type accountChangeKey struct{ userID, workspaceID string }

// accountChange is what one announcement names: the data that changed and,
// for assistantItemSeen, the items whose answers the person saw. changed
// are the items the item data changes (assistantItems, assistantOperations)
// named; unnamed: one of them did not name its items; moved: one of them
// moved an item in, out of or within a list.
type accountChange struct {
	data    []store.AccountData
	items   []string
	changed []string
	unnamed bool
	moved   bool
}

// namesItemData reports whether data holds item data, whose changes name
// their items when they can (store.ItemDataObserver).
func namesItemData(data []store.AccountData) bool {
	return slices.Contains(data, store.AccountDataAssistantItems) || slices.Contains(data, store.AccountDataAssistantOperations)
}

func newAccountChanges(stream eventstream.Publisher) *accountChanges {
	changes := &accountChanges{stream: stream}
	changes.throttle = eventstream.NewThrottle(eventstream.ThrottleOptions[accountChangeKey, accountChange]{
		Window:  func() time.Duration { return liveChangeInterval },
		Leading: true,
		Merge:   accountChangeWith,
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
	a.throttle.Add(accountChangeKey{userID, workspaceID}, accountChange{data: accountDataWith(nil, data), unnamed: namesItemData(data)})
}

// itemData announces that data of these items changed (store.ItemDataObserver).
func (a *accountChanges) itemData(userID string, data store.AccountData, inPlace bool, itemIDs ...string) {
	if userID == "" {
		return
	}
	a.throttle.Add(accountChangeKey{userID, ""}, accountChange{
		data:    []store.AccountData{data},
		changed: idsWith(nil, itemIDs),
		unnamed: len(itemIDs) == 0,
		moved:   !inPlace && data == store.AccountDataAssistantItems,
	})
}

// seen announces that the person saw the answers of these items: readers
// clear their unread marks without reading the list again (DEV-422).
func (a *accountChanges) seen(userID string, itemIDs ...string) {
	if userID == "" || len(itemIDs) == 0 {
		return
	}
	a.throttle.Add(accountChangeKey{userID, ""}, accountChange{data: []store.AccountData{store.AccountDataAssistantItemSeen}, items: idsWith(nil, itemIDs)})
}

func (a *accountChanges) publish(key accountChangeKey, change accountChange) {
	payload := browserevent.AccountDataChangedPayload{Resources: change.data, WorkspaceID: key.workspaceID, ItemIDs: change.items}
	if !change.unnamed && len(change.changed) > 0 {
		payload.ChangedItemIDs = change.changed
		payload.ItemsInPlace = !change.moved
	}
	accountDataChangedEvent.Publish(a.stream, eventstream.Route{Account: key.userID}, payload)
}

// accountChangeWith is what both announcements name.
func accountChangeWith(waiting, next accountChange) accountChange {
	return accountChange{
		data:    accountDataWith(waiting.data, next.data),
		items:   idsWith(waiting.items, next.items),
		changed: idsWith(waiting.changed, next.changed),
		unnamed: waiting.unnamed || next.unnamed,
		moved:   waiting.moved || next.moved,
	}
}

// accountDataWith is the data both name, sorted, each once.
func accountDataWith(waiting, next []store.AccountData) []store.AccountData {
	merged := append(slices.Clone(waiting), next...)
	slices.Sort(merged)
	return slices.Compact(merged)
}

// idsWith is the ids both name, sorted, each once; nil for none.
func idsWith(waiting, next []string) []string {
	if len(waiting)+len(next) == 0 {
		return nil
	}
	merged := append(slices.Clone(waiting), next...)
	slices.Sort(merged)
	return slices.Compact(merged)
}

// sessionWorkChanges announces changes to what sessions' work lists show,
// coalesced per session.
type sessionWorkChanges struct {
	stream   eventstream.Publisher
	throttle *eventstream.Throttle[browserevent.SessionWorkChangedPayload, struct{}]
	// private sends a private chat's changes to its person only.
	private *sessions.PrivateSessions
}

func newSessionWorkChanges(stream eventstream.Publisher) *sessionWorkChanges {
	changes := &sessionWorkChanges{stream: stream}
	changes.throttle = eventstream.NewThrottle(eventstream.ThrottleOptions[browserevent.SessionWorkChangedPayload, struct{}]{
		Window:  func() time.Duration { return liveChangeInterval },
		Leading: true,
		Merge:   func(struct{}, struct{}) struct{} { return struct{}{} },
		Emit: func(change browserevent.SessionWorkChangedPayload, _ struct{}) {
			sessionWorkChangedEvent.Publish(changes.stream, changes.private.Route(change.WorkspaceID, change.SessionID), change)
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
