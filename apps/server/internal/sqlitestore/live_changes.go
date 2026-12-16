package sqlitestore

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

var _ store.LiveChangeSource = (*Store)(nil)

// ObserveLiveChanges sets the one observer of committed writes to a
// person's own data and to sessions' work. The write paths of those tables
// tell it here, in the store, so that no caller can forget to.
func (s *Store) ObserveLiveChanges(observer store.LiveChangeObserver) {
	s.live = observer
}

// liveChanges is what one transaction wrote that the observer is told once
// it commits, each change once: a transaction that resolves several items of
// a person makes one announcement, not a burst.
type liveChanges struct {
	accounts []accountChange
	seen     []itemsSeen
	items    []itemDataChange
	sessions []sessionWorkChange
}

// itemDataChange is a change of item data that names its items.
type itemDataChange struct {
	userID  string
	data    store.AccountData
	inPlace bool
	itemIDs []string
}

type itemsSeen struct {
	userID  string
	itemIDs []string
}

type accountChange struct {
	userID, workspaceID string
	data                []store.AccountData
}

type sessionWorkChange struct{ workspaceID, sessionID string }

func (c *liveChanges) account(userID, workspaceID string, data store.AccountData) {
	for i := range c.accounts {
		if change := &c.accounts[i]; change.userID == userID && change.workspaceID == workspaceID {
			if !slices.Contains(change.data, data) {
				change.data = append(change.data, data)
			}
			return
		}
	}
	c.accounts = append(c.accounts, accountChange{userID: userID, workspaceID: workspaceID, data: []store.AccountData{data}})
}

func (c *liveChanges) session(change sessionWorkChange) {
	if !slices.Contains(c.sessions, change) {
		c.sessions = append(c.sessions, change)
	}
}

// tell tells observer what was written; nothing without one. An observer
// that is not told which items changed (store.ItemDataObserver) is told
// their data changed, with the rest of the person's.
func (c *liveChanges) tell(observer store.LiveChangeObserver) {
	if observer == nil {
		return
	}
	items, named := observer.(store.ItemDataObserver)
	if !named {
		for _, change := range c.items {
			c.account(change.userID, "", change.data)
		}
	}
	for _, change := range c.accounts {
		observer.AccountDataChanged(change.userID, change.workspaceID, change.data...)
	}
	for _, seen := range c.seen {
		observer.AssistantItemsSeen(seen.userID, seen.itemIDs...)
	}
	if named {
		for _, change := range c.items {
			items.ItemDataChanged(change.userID, change.data, change.inPlace, change.itemIDs...)
		}
	}
	for _, change := range c.sessions {
		observer.SessionWorkChanged(change.workspaceID, change.sessionID)
	}
}

// onCommit records what a write changed for the observer: inside a
// transaction it is told after the commit (never after a rollback), outside
// one at once.
func (s *Store) onCommit(record func(*liveChanges)) {
	if s.live == nil {
		return
	}
	if s.committed != nil {
		record(s.committed)
		return
	}
	changes := &liveChanges{}
	record(changes)
	changes.tell(s.live)
}

// accountDataChanged tells the observer, once the write commits, that the
// person's data changed in workspaceID ("" for none).
func (s *Store) accountDataChanged(userID, workspaceID string, data store.AccountData) {
	if userID == "" {
		return
	}
	s.onCommit(func(changes *liveChanges) { changes.account(userID, workspaceID, data) })
}

// itemDataChanged is accountDataChanged for a change of these items' data
// (assistantItems, assistantOperations) in no workspace; inPlace: it moved
// none of them in, out of or within a list (store.ItemDataObserver). With no
// item named it is accountDataChanged.
func (s *Store) itemDataChanged(userID string, data store.AccountData, inPlace bool, itemIDs ...string) {
	ids := slices.DeleteFunc(slices.Clone(itemIDs), func(id string) bool { return id == "" })
	if len(ids) == 0 {
		s.accountDataChanged(userID, "", data)
		return
	}
	if userID == "" {
		return
	}
	s.onCommit(func(changes *liveChanges) {
		changes.items = append(changes.items, itemDataChange{userID: userID, data: data, inPlace: inPlace, itemIDs: ids})
	})
}

// itemsSeen tells the observer, once the write commits, that the person
// saw the answers of these items.
func (s *Store) itemsSeen(userID string, itemIDs ...string) {
	if userID == "" || len(itemIDs) == 0 {
		return
	}
	s.onCommit(func(changes *liveChanges) {
		changes.seen = append(changes.seen, itemsSeen{userID: userID, itemIDs: itemIDs})
	})
}

// sessionWorkChanged tells the observer, once the write commits, that the
// work the sessions list changed, each in its own workspace.
func (s *Store) sessionWorkChanged(ctx context.Context, sessionIDs ...string) error {
	if s.live == nil {
		return nil
	}
	ids := slices.DeleteFunc(slices.Clone(sessionIDs), func(id string) bool { return id == "" })
	slices.Sort(ids)
	ids = slices.Compact(ids)
	if len(ids) == 0 {
		return nil
	}
	args := make([]any, len(ids))
	for i, id := range ids {
		args[i] = id
	}
	var changed []sessionWorkChange
	err := scanRows(ctx, s.conn(), `SELECT workspace_id, id FROM agent_sessions WHERE id IN (`+strings.TrimSuffix(strings.Repeat("?,", len(ids)), ",")+`) ORDER BY id`, func(rows *sql.Rows) error {
		var change sessionWorkChange
		if err := rows.Scan(&change.workspaceID, &change.sessionID); err != nil {
			return err
		}
		changed = append(changed, change)
		return nil
	}, args...)
	if err != nil {
		return fmt.Errorf("read the workspaces of changed session work: %w", err)
	}
	s.onCommit(func(changes *liveChanges) {
		for _, change := range changed {
			changes.session(change)
		}
	})
	return nil
}

// deviceWorkChanged tells the observer, once the write commits, that the
// lists of the sessions showing the device's work changed
// (SessionsShowingDeviceWork).
func (s *Store) deviceWorkChanged(ctx context.Context, deviceID string) error {
	if s.live == nil {
		return nil
	}
	sessions, err := sessionsShowingDeviceWork(ctx, s.conn(), deviceID)
	if err != nil {
		return fmt.Errorf("read the sessions showing the device's work: %w", err)
	}
	s.onCommit(func(changes *liveChanges) {
		for _, session := range sessions {
			changes.session(sessionWorkChange{workspaceID: session.WorkspaceID, sessionID: session.ID})
		}
	})
	return nil
}

// workListedBy names the sessions whose work list shows the stored row id
// (sessionWorkThreadSQL): its thread, its session and the sessions it is
// linked to. None when it is not stored, or no one observes.
func (s *Store) workListedBy(ctx context.Context, id string) ([]string, error) {
	if s.live == nil {
		return nil, nil
	}
	var thread, session, raw string
	err := s.conn().QueryRowContext(ctx, `SELECT thread_id, session_id, payload_json FROM session_work WHERE id = ?`, id).Scan(&thread, &session, &raw)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("read the sessions listing work: %w", err)
	}
	var stored struct {
		RelatedSessionIDs []string `json:"relatedSessionIds"`
	}
	if err := json.Unmarshal([]byte(raw), &stored); err != nil {
		return nil, err
	}
	return append([]string{thread, session}, stored.RelatedSessionIDs...), nil
}
