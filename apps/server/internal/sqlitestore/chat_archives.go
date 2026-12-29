package sqlitestore

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/foundry-dev/foundry/apps/server/internal/runtimes"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

const archivedSessionSQL = `EXISTS (SELECT 1 FROM chat_archives a WHERE a.workspace_id=agent_sessions.workspace_id AND a.archive_key IN ('id:'||agent_sessions.id,'native:'||agent_sessions.provider||':'||json_extract(agent_sessions.payload_json,'$.nativeSessionId')))`
const archivedChatSQL = `EXISTS (SELECT 1 FROM chat_archives a WHERE a.workspace_id=chats.workspace_id AND a.archive_key IN ('id:'||chats.id,'native:'||chats.provider||':'||chats.native_session_id))`

func archiveFilter(expr, mode string) string {
	switch mode {
	case "include":
		return "1"
	case "only":
		return expr
	default:
		return "NOT " + expr
	}
}

// nativeArchiveTargetsSQL is a session's archive targets: those naming it,
// and those of its native thread. Two indexed lookups; one OR across them
// scans the table for every session read (DEV-395).
const nativeArchiveTargetsSQL = `SELECT payload_json FROM native_archive_targets WHERE rowid IN (
	SELECT rowid FROM native_archive_targets WHERE workspace_id=?1 AND session_id=?2
	UNION SELECT rowid FROM native_archive_targets WHERE provider=?3 AND native_id=?4 AND workspace_id=?1)
	ORDER BY provider,native_id,device_id`

func (s *Store) archiveInfo(ctx context.Context, ws, id, provider, native string) (store.ChatArchive, error) {
	var a store.ChatArchive
	err := s.reader().QueryRowContext(ctx, `SELECT archived_at,archived_by_user,archived_by_session,batch_id FROM chat_archives WHERE workspace_id=? AND archive_key IN (?,?) ORDER BY archived_at LIMIT 1`, ws, "id:"+id, "native:"+provider+":"+native).Scan(&a.ArchivedAt, &a.ArchivedByUser, &a.ArchivedBySession, &a.ArchiveBatchID)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return a, err
	}
	a.NativeArchive, err = listJSON[store.NativeArchiveTarget](ctx, s.reader(), nativeArchiveTargetsSQL, ws, id, provider, native)

	if err != nil {
		return a, err
	}
	if a.ArchivedByUser != "" {
		// From the read pool, like the rest of a session read: the
		// writer's queue must not delay it (DEV-395).
		_ = s.reader().QueryRowContext(ctx, `SELECT COALESCE(NULLIF(display_name,''),username) FROM users WHERE id=?`, a.ArchivedByUser).Scan(&a.ArchivedByLabel)
	}
	if a.ArchivedBySession != "" {
		_ = s.reader().QueryRowContext(ctx, `SELECT COALESCE(NULLIF((SELECT title FROM chat_titles WHERE workspace_id=?1 AND chat_id=?2),''),json_extract(payload_json,'$.title'),'') FROM agent_sessions WHERE workspace_id=?1 AND id=?2`, ws, a.ArchivedBySession).Scan(&a.ArchivedByLabel)
	}
	for i := range a.NativeArchive {
		_ = s.reader().QueryRowContext(ctx, `SELECT COALESCE((SELECT name FROM device_display_names WHERE device_id=devices.id),json_extract(payload_json,'$.label'),'') FROM devices WHERE id=?`, a.NativeArchive[i].DeviceID).Scan(&a.NativeArchive[i].DeviceLabel)
	}
	return a, nil
}

// archiveInfoBatch answers archiveInfo for every row of a list from one read
// of each workspace's archive markers and native targets, and looks each
// archiving user, session and device up once. Per-row lookups cost several
// queries per chat on every archive-list poll (DEV-060).
type archiveInfoBatch struct {
	s        *Store
	archives map[string]map[string]store.ChatArchive
	targets  map[string]archiveTargetIndex
	users    map[string]string
	sessions map[string]string
	devices  map[string]string
}

type archiveTargetRow struct {
	sessionID, provider, nativeID string
	target                        store.NativeArchiveTarget
}

// archiveTargetIndex finds a workspace's native archive targets by the
// session they name or by their native thread, so a list of n rows costs n
// lookups instead of n scans of every target.
type archiveTargetIndex struct {
	rows     []archiveTargetRow
	bySource map[string][]int
	byNative map[string][]int
}

func newArchiveTargetIndex(rows []archiveTargetRow) archiveTargetIndex {
	index := archiveTargetIndex{rows: rows, bySource: map[string][]int{}, byNative: map[string][]int{}}
	for i, row := range rows {
		index.bySource[row.sessionID] = append(index.bySource[row.sessionID], i)
		key := row.provider + "\x00" + row.nativeID
		index.byNative[key] = append(index.byNative[key], i)
	}
	return index
}

// matching returns the targets naming the session or its native thread, in
// the order they were read.
func (x archiveTargetIndex) matching(id, provider, native string) []store.NativeArchiveTarget {
	found := slices.Clone(x.bySource[id])
	for _, i := range x.byNative[provider+"\x00"+native] {
		if !slices.Contains(found, i) {
			found = append(found, i)
		}
	}
	slices.Sort(found)
	targets := make([]store.NativeArchiveTarget, len(found))
	for i, at := range found {
		targets[i] = x.rows[at].target
	}
	return targets
}

func (s *Store) newArchiveInfoBatch() *archiveInfoBatch {
	return &archiveInfoBatch{s: s, archives: map[string]map[string]store.ChatArchive{}, targets: map[string]archiveTargetIndex{}, users: map[string]string{}, sessions: map[string]string{}, devices: map[string]string{}}
}

func (b *archiveInfoBatch) load(ctx context.Context, ws string) error {
	if _, ok := b.archives[ws]; ok {
		return nil
	}
	archives := map[string]store.ChatArchive{}
	err := scanRows(ctx, b.s.reader(), `SELECT archive_key,archived_at,archived_by_user,archived_by_session,batch_id FROM chat_archives WHERE workspace_id=?`, func(rows *sql.Rows) error {
		var key string
		var a store.ChatArchive
		if err := rows.Scan(&key, &a.ArchivedAt, &a.ArchivedByUser, &a.ArchivedBySession, &a.ArchiveBatchID); err != nil {
			return err
		}
		archives[key] = a
		return nil
	}, ws)
	if err != nil {
		return err
	}
	targets := []archiveTargetRow{}
	err = scanRows(ctx, b.s.reader(), `SELECT session_id,provider,native_id,payload_json FROM native_archive_targets WHERE workspace_id=? ORDER BY provider,native_id,device_id`, func(rows *sql.Rows) error {
		var row archiveTargetRow
		var raw string
		if err := rows.Scan(&row.sessionID, &row.provider, &row.nativeID, &raw); err != nil {
			return err
		}
		if err := json.Unmarshal([]byte(raw), &row.target); err != nil {
			return err
		}
		targets = append(targets, row)
		return nil
	}, ws)
	if err != nil {
		return err
	}
	b.archives[ws], b.targets[ws] = archives, newArchiveTargetIndex(targets)
	return nil
}

// preload reads what info needs of ws for these sessions only: their
// archive markers and the native targets naming them or their native
// threads, rather than every one the workspace has (load).
func (b *archiveInfoBatch) preload(ctx context.Context, ws string, sessions []store.AgentSession) error {
	if _, ok := b.archives[ws]; ok {
		return nil
	}
	keys := make([]string, 0, 2*len(sessions))
	ids := make([]string, 0, len(sessions))
	natives := make([]string, 0, len(sessions))
	for _, session := range sessions {
		keys = append(keys, "id:"+session.ID, "native:"+session.Provider+":"+session.NativeSessionID)
		ids = append(ids, session.ID)
		natives = append(natives, session.Provider+":"+session.NativeSessionID)
	}
	keysJSON, err := json.Marshal(keys)
	if err != nil {
		return err
	}
	idsJSON, err := json.Marshal(ids)
	if err != nil {
		return err
	}
	nativesJSON, err := json.Marshal(natives)
	if err != nil {
		return err
	}
	archives := map[string]store.ChatArchive{}
	err = scanRows(ctx, b.s.reader(), `SELECT archive_key,archived_at,archived_by_user,archived_by_session,batch_id FROM chat_archives WHERE workspace_id=? AND archive_key IN (SELECT value FROM json_each(?))`, func(rows *sql.Rows) error {
		var key string
		var a store.ChatArchive
		if err := rows.Scan(&key, &a.ArchivedAt, &a.ArchivedByUser, &a.ArchivedBySession, &a.ArchiveBatchID); err != nil {
			return err
		}
		archives[key] = a
		return nil
	}, ws, string(keysJSON))
	if err != nil {
		return err
	}
	targets := []archiveTargetRow{}
	err = scanRows(ctx, b.s.reader(), `SELECT session_id,provider,native_id,payload_json FROM native_archive_targets WHERE rowid IN (
	SELECT rowid FROM native_archive_targets WHERE workspace_id=?1 AND session_id IN (SELECT value FROM json_each(?2))
	UNION SELECT rowid FROM native_archive_targets WHERE workspace_id=?1 AND provider||':'||native_id IN (SELECT value FROM json_each(?3)))
	ORDER BY provider,native_id,device_id`, func(rows *sql.Rows) error {
		var row archiveTargetRow
		var raw string
		if err := rows.Scan(&row.sessionID, &row.provider, &row.nativeID, &raw); err != nil {
			return err
		}
		if err := json.Unmarshal([]byte(raw), &row.target); err != nil {
			return err
		}
		targets = append(targets, row)
		return nil
	}, ws, string(idsJSON), string(nativesJSON))
	if err != nil {
		return err
	}
	b.archives[ws], b.targets[ws] = archives, newArchiveTargetIndex(targets)
	return nil
}

// info matches archiveInfo: the earliest marker of the item's id or native
// alias, and its native targets with their labels.
func (b *archiveInfoBatch) info(ctx context.Context, ws, id, provider, native string) (store.ChatArchive, error) {
	if err := b.load(ctx, ws); err != nil {
		return store.ChatArchive{}, err
	}
	var a store.ChatArchive
	for _, key := range []string{"id:" + id, "native:" + provider + ":" + native} {
		if found, ok := b.archives[ws][key]; ok && (a.ArchivedAt == "" || found.ArchivedAt < a.ArchivedAt) {
			a = found
		}
	}
	a.NativeArchive = b.targets[ws].matching(id, provider, native)
	if a.ArchivedByUser != "" {
		label, ok := b.users[a.ArchivedByUser]
		if !ok {
			if user, e := b.s.GetUser(ctx, a.ArchivedByUser); e == nil {
				label = user.DisplayName
				if label == "" {
					label = user.Username
				}
			}
			b.users[a.ArchivedByUser] = label
		}
		a.ArchivedByLabel = label
	}
	if a.ArchivedBySession != "" {
		key := ws + "\x00" + a.ArchivedBySession
		label, ok := b.sessions[key]
		if !ok {
			_ = b.s.reader().QueryRowContext(ctx, `SELECT COALESCE(NULLIF((SELECT title FROM chat_titles WHERE workspace_id=?1 AND chat_id=?2),''),json_extract(payload_json,'$.title'),'') FROM agent_sessions WHERE workspace_id=?1 AND id=?2`, ws, a.ArchivedBySession).Scan(&label)
			b.sessions[key] = label
		}
		a.ArchivedByLabel = label
	}
	for i := range a.NativeArchive {
		device := a.NativeArchive[i].DeviceID
		label, ok := b.devices[device]
		if !ok {
			_ = b.s.reader().QueryRowContext(ctx, `SELECT COALESCE((SELECT name FROM device_display_names WHERE device_id=devices.id),json_extract(payload_json,'$.label'),'') FROM devices WHERE id=?`, device).Scan(&label)
			b.devices[device] = label
		}
		a.NativeArchive[i].DeviceLabel = label
	}
	return a, nil
}

func (s *Store) attachArchiveSession(ctx context.Context, v *store.AgentSession) error {
	a, e := s.archiveInfo(ctx, v.WorkspaceID, v.ID, v.Provider, v.NativeSessionID)
	v.SetArchive(a)
	return e
}
func (s *Store) attachArchiveChat(ctx context.Context, v *store.ChatThread) error {
	a, e := s.archiveInfo(ctx, v.WorkspaceID, v.ID, v.Provider, v.NativeSessionID)
	v.SetArchive(a)
	v.Archived = a.ArchivedAt != ""
	return e
}
func (s *Store) requireActiveChat(ctx context.Context, ws, id string) error {
	var archived bool
	err := s.conn().QueryRowContext(ctx, `SELECT EXISTS (SELECT 1 FROM chat_archives WHERE workspace_id=?1 AND (archive_key='id:'||?2 OR archive_key IN (
 SELECT 'native:'||provider||':'||native_session_id FROM chats WHERE id=?2 AND workspace_id=?1
 UNION SELECT 'native:'||provider||':'||native_id FROM agent_session_native_ids WHERE session_id=?2)))`, ws, id).Scan(&archived)
	if err != nil {
		return err
	}
	if archived {
		return store.ErrSessionArchived
	}
	return nil
}

// archivedChatWhere is what the archive lists as chats: the workspace's own
// and unassigned native chats no session has taken over.
func archivedChatWhere(ws, mode string) (string, []any) {
	where := visibleChatSQL + ` AND NOT ` + nativeClaimedSQL + ` AND ` + archiveFilter(archivedChatSQL, mode)
	if ws == "" {
		return where, nil
	}
	return where + ` AND workspace_id IN (?, '')`, []any{ws}
}

// archivedSessionWhere is what the archive lists as sessions: the ones the
// chat list shows, plus any still working.
func archivedSessionWhere(ws, mode string) (string, []any) {
	where := visibleAgentSessionSQL + ` AND (COALESCE(json_extract(payload_json,'$.source'),'') NOT IN ` + store.PromptOnlySessionSourcesSQL + ` OR status IN ` + store.ActiveSessionStatusesSQL + `) AND ` + archiveFilter(archivedSessionSQL, mode)
	if ws == "" {
		return where, nil
	}
	return where + ` AND workspace_id=?`, []any{ws}
}

// CountArchived counts the rows ListArchivedChats and ListArchivedSessions
// return for mode "only": a session that is also listed as a chat counts
// once, as the archive view shows it once.
func (s *Store) CountArchived(ctx context.Context, ws string) (int, error) {
	chatWhere, chatArgs := archivedChatWhere(ws, "only")
	sessionWhere, sessionArgs := archivedSessionWhere(ws, "only")
	var count int
	err := s.reader().QueryRowContext(ctx,
		`SELECT (SELECT COUNT(*) FROM chats WHERE `+chatWhere+`) + (SELECT COUNT(*) FROM agent_sessions WHERE `+sessionWhere+
			` AND NOT EXISTS (SELECT 1 FROM chats WHERE chats.id=agent_sessions.id AND `+chatWhere+`))`,
		slices.Concat(chatArgs, sessionArgs, chatArgs)...).Scan(&count)
	return count, err
}

func (s *Store) ListArchivedChats(ctx context.Context, ws, mode string) ([]store.ChatThread, error) {
	where, args := archivedChatWhere(ws, mode)
	q := `SELECT json_remove(payload_json,'$.handoffContext','$.recentMessages','$.transcript') FROM chats WHERE ` + where
	values, err := listJSON[store.ChatThread](ctx, s.reader(), q+` ORDER BY activity_at DESC,id`, args...)
	if err != nil {
		return nil, err
	}
	batch := s.newArchiveInfoBatch()
	for i := range values {
		v := &values[i]
		a, err := batch.info(ctx, v.WorkspaceID, v.ID, v.Provider, v.NativeSessionID)
		if err != nil {
			return nil, err
		}
		v.SetArchive(a)
		v.Archived = a.ArchivedAt != ""
	}
	return values, nil
}
func (s *Store) ListArchivedSessions(ctx context.Context, ws, mode string) ([]store.AgentSession, error) {
	where, args := archivedSessionWhere(ws, mode)
	q := `SELECT ` + agentSessionSlimSQL + ` FROM agent_sessions WHERE ` + where
	q += ` ORDER BY activity_at DESC,id DESC`
	if mode == "exclude" || mode == "" {
		q += ` LIMIT 80`
	}
	values, err := listJSON[store.AgentSession](ctx, s.reader(), q, args...)
	if err != nil {
		return nil, err
	}
	batch := s.newArchiveInfoBatch()
	for i := range values {
		v := &values[i]
		a, err := batch.info(ctx, v.WorkspaceID, v.ID, v.Provider, v.NativeSessionID)
		if err != nil {
			return nil, err
		}
		v.SetArchive(a)
	}
	return values, nil
}

// chatArchiveState reports which of ids still exist as a session or a chat and
// which already carry an archive marker, by id or native alias: the same keys
// archiveInfo and the chat list use. A position left behind by a move or a
// deleted chat is neither, so a folder neither counts nor re-archives it.
func (s *Store) chatArchiveState(ctx context.Context, ws string, ids []string) (exists, archived map[string]bool, err error) {
	exists, archived = map[string]bool{}, map[string]bool{}
	if len(ids) == 0 {
		return exists, archived, nil
	}
	want := map[string]bool{}
	for _, id := range ids {
		want[id] = true
	}
	keys := map[string]bool{}
	err = scanRows(ctx, s.reader(), `SELECT archive_key FROM chat_archives WHERE workspace_id=?`, func(rows *sql.Rows) error {
		var key string
		if err := rows.Scan(&key); err != nil {
			return err
		}
		keys[key] = true
		return nil
	}, ws)
	if err != nil {
		return nil, nil, err
	}
	found := func(id, provider, native string) {
		if !want[id] {
			return
		}
		exists[id] = true
		if keys["id:"+id] || (provider != "" && native != "" && keys["native:"+provider+":"+native]) {
			archived[id] = true
		}
	}
	for _, query := range []string{
		`SELECT agent_sessions.id, agent_sessions.provider, COALESCE(json_extract(agent_sessions.payload_json, '$.nativeSessionId'), '') FROM agent_sessions WHERE agent_sessions.workspace_id=? AND ` + visibleAgentSessionSQL,
		`SELECT chats.id, chats.provider, COALESCE(chats.native_session_id, '') FROM chats WHERE chats.workspace_id IN (?, '') AND ` + visibleChatSQL,
	} {
		err = scanRows(ctx, s.reader(), query, func(rows *sql.Rows) error {
			var id, provider, native string
			if err := rows.Scan(&id, &provider, &native); err != nil {
				return err
			}
			found(id, provider, native)
			return nil
		}, ws)
		if err != nil {
			return nil, nil, err
		}
	}
	return exists, archived, nil
}

// chatTitleOverrides reads the person's renamed titles for ids; the payload
// title names the chat otherwise.
func (s *Store) chatTitleOverrides(ctx context.Context, ws string, ids []string) (map[string]string, error) {
	titles := map[string]string{}
	if len(ids) == 0 {
		return titles, nil
	}
	want := map[string]bool{}
	for _, id := range ids {
		want[id] = true
	}
	err := scanRows(ctx, s.reader(), `SELECT chat_id, title FROM chat_titles WHERE workspace_id=?`, func(rows *sql.Rows) error {
		var id, title string
		if err := rows.Scan(&id, &title); err != nil {
			return err
		}
		if want[id] && strings.TrimSpace(title) != "" {
			titles[id] = title
		}
		return nil
	}, ws)
	return titles, err
}

// Resolving IDs in the store and rechecking in the write transaction prevents a
// client-side filtered list from making a partial folder archive.
func (s *Store) ArchiveChatIDs(ctx context.Context, input store.ArchiveChatsInput, restore bool) ([]string, error) {
	if input.WorkspaceID == "" {
		return nil, store.ErrInvalidArchive
	}
	n := 0
	if len(input.ChatIDs) > 0 {
		n++
	}
	if input.GroupID != "" {
		n++
	}
	if input.BatchID != "" {
		n++
	}
	if n != 1 {
		return nil, store.ErrInvalidArchive
	}
	if _, err := s.GetWorkspace(ctx, input.WorkspaceID); err != nil {
		return nil, err
	}
	ids := slices.Clone(input.ChatIDs)
	inFolder := input.GroupID != ""
	if inFolder {
		layout, err := s.GetChatLayout(ctx, input.WorkspaceID)
		if err != nil {
			return nil, err
		}
		found := false
		for _, g := range layout.Groups {
			if g.ID == input.GroupID {
				found = true
			}
		}
		if !found {
			return nil, store.ErrNotFound
		}
		for _, p := range layout.Positions {
			if p.GroupID == input.GroupID {
				ids = append(ids, p.ChatID)
			}
		}
		// A private chat is never archived (its person's Done deletes it):
		// a group's archive leaves it out, and ArchiveChats moves it out of
		// the group.
		private, err := s.privateChatIDs(ctx, input.WorkspaceID, ids)
		if err != nil {
			return nil, err
		}
		ids = slices.DeleteFunc(ids, func(id string) bool { return private[id] })
	}
	// Archiving acts on the chats the folder still holds: an archived member
	// stays archived, and a position whose chat is gone is not a chat. A
	// restore does take members that are archived; that is its point.
	if !restore {
		exists, archived, err := s.chatArchiveState(ctx, input.WorkspaceID, ids)
		if err != nil {
			return nil, err
		}
		ids = slices.DeleteFunc(ids, func(id string) bool {
			return archived[id] || (inFolder && !exists[id])
		})
	}
	if input.BatchID != "" {
		var err error
		ids, err = listStrings(ctx, s.conn(), `SELECT substr(archive_key,4) FROM chat_archives WHERE workspace_id=? AND batch_id=? AND archive_key LIKE 'id:%' ORDER BY archive_key`, input.WorkspaceID, input.BatchID)
		if err != nil {
			return nil, err
		}
	}
	result := []string{}
	for _, id := range ids {
		if id = strings.TrimSpace(id); id != "" && !slices.Contains(result, id) {
			result = append(result, id)
		}
	}
	if len(result) > 1000 {
		return nil, store.ErrInvalidArchive
	}
	return result, nil
}

type archiveSubject struct {
	id      string
	session *store.AgentSession
	chat    *store.ChatThread
	keys    []string
}

func (s *Store) archiveSubject(ctx context.Context, ws, id string) (archiveSubject, error) {
	v := archiveSubject{id: id, keys: []string{"id:" + id}}
	session, err := s.GetAgentSessionRecord(ctx, id)
	if err == nil {
		if session.WorkspaceID != ws {
			return v, store.ErrNotFound
		}
		v.session = &session
		keys, e := s.nativeDeletionKeys(ctx, []string{id})
		if e != nil {
			return v, e
		}
		v.keys = append(v.keys, keys...)
		if session.NativeSessionID != "" {
			v.keys = append(v.keys, "native:"+session.Provider+":"+session.NativeSessionID)
		}
		return v, nil
	}
	if !errors.Is(err, store.ErrNotFound) && !errors.Is(err, sql.ErrNoRows) {
		return v, err
	}
	chat, err := s.GetChat(ctx, id)
	if err != nil {
		return v, err
	}
	if chat.WorkspaceID != ws {
		return v, store.ErrNotFound
	}
	v.chat = &chat
	if chat.NativeSessionID != "" {
		v.keys = append(v.keys, "native:"+chat.Provider+":"+chat.NativeSessionID)
	}
	return v, nil
}
func archiveWorkBlocker(sessionID string, w store.SessionWork, code, reason string) store.ArchiveBlocker {
	b := store.ArchiveBlocker{ID: sessionID, Reason: reason, Code: code, WorkTitle: w.Title, WorkID: w.ID, WorkSessionID: w.SessionID, WorkRevision: w.Revision, WorkReferenceRevision: w.ReferenceRevision}
	if slices.Contains(w.AllowedActions, "stop") {
		b.Action = "stop_work"
	} else if slices.Contains(w.AllowedActions, "unlink") && slices.Contains(w.RelatedSessionIDs, sessionID) {
		b.Action = "unlink_work"
	}
	return b
}

// withArchiveReadTx runs a dry run's checks against one snapshot of the
// read pool, so the confirmation dialog neither takes nor waits for the
// write lock. A write reached by mistake fails there: the pool is query_only.
func (s *Store) withArchiveReadTx(ctx context.Context, fn func(tx *Store) error) error {
	if s.exec != nil || s.read == nil {
		return s.withTx(ctx, fn)
	}
	tx, err := s.read.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("begin read transaction: %w", err)
	}
	defer tx.Rollback()
	return fn(&Store{db: s.db, read: s.read, exec: tx, kek: s.kek})
}

func (s *Store) ArchiveChats(ctx context.Context, input store.ArchiveChatsInput, restore bool) (store.ArchiveChatsResult, error) {
	result := store.ArchiveChatsResult{Archived: []string{}, ArchivedTitles: map[string]string{}, Blockers: []store.ArchiveBlocker{}, PausedWork: []store.ArchivePausedWork{}}
	run := s.withTx
	if input.DryRun {
		run = s.withArchiveReadTx
	}
	err := run(ctx, func(tx *Store) error {
		ids, err := tx.ArchiveChatIDs(ctx, input, restore)
		if err != nil {
			return err
		}
		if input.ExpectedChatIDs != nil && !slices.Equal(input.ExpectedChatIDs, ids) {
			return store.ErrChatLayoutConflict
		}
		subjects := []archiveSubject{}
		seenWork := map[string]bool{}
		for _, id := range ids {
			subject, e := tx.archiveSubject(ctx, input.WorkspaceID, id)
			// A folder's stale positions were left out when its ids resolved;
			// an explicit id that names nothing is an error below.
			if e != nil && !errors.Is(e, store.ErrNotFound) && !errors.Is(e, sql.ErrNoRows) {
				return e
			}
			if e != nil && input.GroupID == "" && input.BatchID == "" {
				return store.ErrNotFound
			}
			if subject.session != nil && !restore {
				v := subject.session
				reason, code := "", ""
				switch {
				case store.IsActiveSessionStatus(v.Status):
					reason, code = "Stop it first", "running"
				case v.Role == store.AgentSessionRolePersonalAgent:
					reason, code = "Personal Agent home conversation cannot be archived", "personal_agent"
				case v.IssueID != "" || v.Role != "":
					reason, code = "managed by Issue "+v.IssueID, "issue_owned"
				}
				if reason != "" {
					blocker := store.ArchiveBlocker{ID: id, Reason: reason, Code: code, IssueID: v.IssueID}
					if code == "running" {
						blocker.Action = "stop_session"
					} else if input.GroupID != "" {
						blocker.Action = "remove_from_folder"
					}
					result.Blockers = append(result.Blockers, blocker)
				}
				work, e := tx.listSessionWork(ctx, id, "", false)
				if e != nil {
					return e
				}
				for _, w := range work.Items {
					// Native subagents and unified-exec terminals belong to this
					// session runtime. Stale observations cannot outlive an idle
					// owner and must never be paused, stopped, or block archive.
					if w.Management == "observed" && runtimes.IsKnown(w.Source) && v.Status != "running" && v.Status != "queued" {
						continue
					}
					// Foundry child sessions remain independent of their parent.
					if w.Kind != "process" && w.Kind != "schedule" {
						continue
					}
					if w.DesiredState != "enabled" || !store.StandaloneSessionWork(w) || confirmedWorkEnded(w) || seenWork[w.ID] {
						continue
					}

					// A host inventory scan can be attributed to this
					// conversation without ownership of the system schedule.
					// Archive never adopts or stops unrelated observed work.
					if w.Management != "managed" && w.Native == nil {
						continue
					}
					seenWork[w.ID] = true
					if w.Management != "managed" || !slices.Contains(w.AllowedActions, "pause") {
						result.Blockers = append(result.Blockers, archiveWorkBlocker(id, w, "work_unpausable", "Stop work first: "+w.Title))
						continue
					}
					// Shared services cannot be paused as a side effect of one chat.
					if len(w.RelatedSessionIDs) > 0 {
						result.Blockers = append(result.Blockers, archiveWorkBlocker(id, w, "work_shared", "Stop or unlink shared work first: "+w.Title))
						continue
					}
					result.PausedWork = append(result.PausedWork, store.ArchivePausedWork{ID: w.ID, Title: w.Title, SessionID: id})
				}
			}
			if subject.chat != nil && !restore && store.IsActiveSessionStatus(subject.chat.Status) {
				result.Blockers = append(result.Blockers, store.ArchiveBlocker{ID: id, Reason: "Stop it first", Code: "running", Action: "stop_session"})
			}
			subjects = append(subjects, subject)
			result.Archived = append(result.Archived, id)
		}
		// Name each chat as the list would, the renamed title winning: the
		// confirmation lists chats the sidebar's window does not draw.
		renamed, err := tx.chatTitleOverrides(ctx, input.WorkspaceID, ids)
		if err != nil {
			return err
		}
		for _, subject := range subjects {
			title := ""
			switch {
			case subject.session != nil:
				title = subject.session.Title
			case subject.chat != nil:
				title = subject.chat.Title
			}
			if override := renamed[subject.id]; override != "" {
				title = override
			}
			if title != "" {
				result.ArchivedTitles[subject.id] = title
			}
		}
		if input.DryRun {
			return nil
		}
		if len(result.Blockers) > 0 {
			return store.ErrArchiveBlocked
		}
		now := formatTime(time.Now().UTC())
		batch := input.BatchID
		if batch == "" {
			batch = "arch_" + uuid.Must(uuid.NewV7()).String()
		}
		result.BatchID = batch
		audit, err := json.Marshal(result)
		if err != nil {
			return err
		}
		if _, err = tx.conn().ExecContext(ctx, `INSERT INTO chat_archive_events(id,workspace_id,at,actor_user,actor_session,restored,payload_json) VALUES(?,?,?,?,?,?,?)`, "archive_evt_"+uuid.Must(uuid.NewV7()).String(), input.WorkspaceID, now, input.ArchivedByUser, input.ArchivedBySession, restore, string(audit)); err != nil {
			return err
		}

		for _, v := range subjects {
			if restore {
				// Remove every alias of the same item, but never restore other items
				// that merely shared an archive batch.
				keys := slices.Clone(v.keys)
				if v.session != nil {
					keys = append(keys, "id:"+v.session.ID)
				}
				for _, key := range keys {
					if _, err = tx.conn().ExecContext(ctx, `DELETE FROM chat_archives WHERE workspace_id=? AND archive_key=?`, input.WorkspaceID, key); err != nil {
						return err
					}
				}
			} else {
				for _, key := range v.keys {
					if _, err = tx.conn().ExecContext(ctx, `INSERT INTO chat_archives(workspace_id,archive_key,archived_at,archived_by_user,archived_by_session,batch_id) VALUES(?,?,?,?,?,?) ON CONFLICT(workspace_id,archive_key) DO NOTHING`, input.WorkspaceID, key, now, input.ArchivedByUser, input.ArchivedBySession, batch); err != nil {
						return err
					}
				}
			}
			if err = tx.archiveNativeSubject(ctx, input.WorkspaceID, v, restore); err != nil {
				return err
			}
		}
		if !restore {
			var busy bool
			if err = tx.conn().QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM agent_sessions WHERE workspace_id=? AND status IN `+store.ActiveSessionStatusesSQL+` AND `+archivedSessionSQL+`)`, input.WorkspaceID).Scan(&busy); err != nil {
				return err
			}
			if busy {
				return store.ErrArchiveBlocked
			}
		}
		for _, w := range result.PausedWork {
			listed, e := tx.listSessionWork(ctx, w.SessionID, "", false)
			if e != nil {
				return e
			}
			for _, item := range listed.Items {
				if item.ID == w.ID {
					_, e = tx.ControlSessionWork(ctx, w.SessionID, w.SessionID, store.WorkControlInput{ID: w.ID, Action: "pause", ExpectedRevision: item.Revision, ExpectedReferenceRevision: item.ReferenceRevision, IdempotencyKey: batch + ":" + item.ID})
					if e != nil {
						return e
					}
				}
			}
		}
		layout, e := tx.GetChatLayout(ctx, input.WorkspaceID)
		if e != nil {
			return e
		}
		changed := false
		if !restore && input.GroupID != "" {
			members := []string{}
			for _, p := range layout.Positions {
				if p.GroupID == input.GroupID {
					members = append(members, p.ChatID)
				}
			}
			private, e := tx.privateChatIDs(ctx, input.WorkspaceID, members)
			if e != nil {
				return e
			}
			for i, p := range layout.Positions {
				if p.GroupID == input.GroupID && private[p.ChatID] {
					layout.Positions[i].GroupID = ""
					changed = true
				}
			}
		}
		for i, g := range layout.Groups {
			if !restore && g.ID == input.GroupID {
				layout.Groups[i].ArchivedAt = now
				layout.Groups[i].ArchiveBatchID = batch
				changed = true
			}
			if restore && (g.ID == input.GroupID || (input.BatchID != "" && g.ArchiveBatchID == input.BatchID)) {
				layout.Groups[i].ArchivedAt = ""
				layout.Groups[i].ArchiveBatchID = ""
				changed = true
			}
			if restore && g.ArchivedAt != "" {
				for _, p := range layout.Positions {
					if p.GroupID == g.ID && slices.Contains(ids, p.ChatID) {
						layout.Groups[i].ArchivedAt = ""
						layout.Groups[i].ArchiveBatchID = ""
						changed = true
						break
					}
				}
			}
		}
		if changed {
			_, err = tx.SaveChatLayout(ctx, store.SaveChatLayoutInput{WorkspaceID: input.WorkspaceID, ExpectedRevision: &layout.Revision, Layout: layout})
			if err != nil {
				return err
			}
		}
		return nil
	})
	return result, err
}

// Scanner state mirrors native-only chats; a pending command wins over a stale
// scan. Owned sessions are filtered by claimNativeChat before this is called.
func (s *Store) recordNativeChatArchiveObservation(ctx context.Context, v store.ChatThread) (bool, error) {
	if v.NativeSessionID == "" {
		return false, nil
	}
	target, err := listJSON[store.NativeArchiveTarget](ctx, s.conn(), `SELECT payload_json FROM native_archive_targets WHERE workspace_id=? AND provider=? AND native_id=?`, v.WorkspaceID, v.Provider, v.NativeSessionID)
	if err != nil {
		return false, err
	}
	for _, t := range target {
		if t.State == "pending" || t.State == "failed" || t.State == "unsupported" {
			return false, nil
		}
	}
	key := "native:" + v.Provider + ":" + v.NativeSessionID
	var result sql.Result
	if v.Archived {
		result, err = s.conn().ExecContext(ctx, `INSERT OR IGNORE INTO chat_archives(workspace_id,archive_key,archived_at,batch_id) VALUES(?,?,?,?)`, v.WorkspaceID, key, formatTime(time.Now().UTC()), "native:"+v.ID)
	} else {
		result, err = s.conn().ExecContext(ctx, `DELETE FROM chat_archives WHERE workspace_id=? AND archive_key IN (?,?)`, v.WorkspaceID, key, "id:"+v.ID)
	}
	changed, err := rowsChanged(v.WorkspaceID)(result, err)
	return changed != "", err
}

var _ store.ChatArchiveStore = (*Store)(nil)
