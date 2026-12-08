package sqlitestore

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"log"
	"path"
	"sort"
	"strings"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// recordWorkspaceDeletion remembers that the person deleted the workspace
// from its device, in the deleting transaction. A worker that still serves
// the folder (it missed the forget, or it reports the folder it was
// installed with on every start) would otherwise bring the workspace back.
func recordWorkspaceDeletion(ctx context.Context, exec dbExecutor, workspace store.WorkspaceProjection, at time.Time) error {
	if workspace.DeviceID == "" {
		return nil
	}
	_, err := exec.ExecContext(ctx, `INSERT INTO deleted_workspaces (workspace_id, device_id, local_path, deleted_at)
		VALUES (?, ?, ?, ?)
		ON CONFLICT(workspace_id, device_id) DO UPDATE SET
			local_path = excluded.local_path,
			deleted_at = excluded.deleted_at`,
		workspace.ID, workspace.DeviceID, workspace.LocalPath, formatTime(at))
	if err != nil {
		return fmt.Errorf("record workspace deletion: %w", err)
	}
	return nil
}

// WorkspaceDeletedFromDevice reports whether the person deleted the
// workspace from the device and has not added its folder there again.
func (s *Store) WorkspaceDeletedFromDevice(ctx context.Context, workspaceID, deviceID string) (bool, error) {
	if workspaceID == "" || deviceID == "" {
		return false, nil
	}
	var found int
	err := s.conn().QueryRowContext(ctx,
		`SELECT 1 FROM deleted_workspaces WHERE workspace_id = ? AND device_id = ?`, workspaceID, deviceID).Scan(&found)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, fmt.Errorf("read workspace deletion: %w", err)
	}
	return true, nil
}

// ClearWorkspaceDeletion takes back the deletion of the device's workspace
// at folder: the person is adding that folder again. The folder is compared
// as the worker records it (an absolute path, cleaned).
func (s *Store) ClearWorkspaceDeletion(ctx context.Context, deviceID, folder string) error {
	folder = strings.TrimSpace(folder)
	if deviceID == "" || folder == "" {
		return nil
	}
	if _, err := s.conn().ExecContext(ctx, `DELETE FROM deleted_workspaces WHERE device_id = ? AND local_path = ?`,
		deviceID, path.Clean(folder)); err != nil {
		return fmt.Errorf("clear workspace deletion: %w", err)
	}
	return nil
}

// ownerKind is what a row belongs to; the row goes when its owner goes.
type ownerKind int

const (
	ownerWorkspace ownerKind = iota
	ownerIssue
	ownerSession
	ownerThread
	ownerWork
	// ownerItem is a pending item: the workspace, session or Issue it
	// belongs to decides when it goes.
	ownerItem
)

// ofWorkspace is the SQL set of the owner ids that belong to the workspace
// bound to ?1.
func (kind ownerKind) ofWorkspace() string {
	switch kind {
	case ownerIssue:
		return `SELECT id FROM issues WHERE workspace_id = ?1 UNION ALL SELECT short_id FROM issues WHERE workspace_id = ?1`
	case ownerSession:
		return `SELECT id FROM agent_sessions WHERE workspace_id = ?1`
	case ownerThread:
		return `SELECT id FROM agent_sessions WHERE workspace_id = ?1`
	case ownerWork:
		return `SELECT id FROM session_work WHERE session_id IN (SELECT id FROM agent_sessions WHERE workspace_id = ?1)`
	case ownerItem:
		return `SELECT id FROM pending_items WHERE workspace_id = ?1
			OR session_id IN (SELECT id FROM agent_sessions WHERE workspace_id = ?1)
			OR issue_id IN (SELECT id FROM issues WHERE workspace_id = ?1 UNION ALL SELECT short_id FROM issues WHERE workspace_id = ?1)`
	default:
		return `SELECT ?1`
	}
}

// ofDevice is the SQL set of the owner ids that belong to the device bound
// to ?1: those of its workspaces, and the sessions and work it ran in any
// workspace (PurgeRemovedDevice).
func (kind ownerKind) ofDevice() string {
	const issues = `SELECT id FROM issues WHERE workspace_id IN (` + deviceWorkspaces + `)`
	switch kind {
	case ownerIssue:
		return issues + ` UNION ALL SELECT short_id FROM issues WHERE workspace_id IN (` + deviceWorkspaces + `)`
	case ownerSession:
		return deviceSessions
	case ownerThread:
		return deviceSessions + `
			UNION SELECT thread_id FROM session_work WHERE thread_id <> '' AND device_id = ?1`
	case ownerWork:
		return `SELECT id FROM session_work WHERE device_id = ?1 OR session_id IN (` + deviceSessions + `)`
	case ownerItem:
		return `SELECT id FROM pending_items WHERE workspace_id IN (` + deviceWorkspaces + `)
			OR session_id IN (` + deviceSessions + `)
			OR issue_id IN (` + issues + ` UNION ALL SELECT short_id FROM issues WHERE workspace_id IN (` + deviceWorkspaces + `))`
	default:
		return deviceWorkspaces
	}
}

// existing is the SQL set of the owner ids that exist.
func (kind ownerKind) existing() string {
	switch kind {
	case ownerIssue:
		return `SELECT id FROM issues UNION ALL SELECT short_id FROM issues`
	case ownerSession:
		return `SELECT id FROM agent_sessions`
	case ownerThread:
		return `SELECT id FROM agent_sessions`
	case ownerWork:
		return `SELECT id FROM session_work`
	case ownerItem:
		return `SELECT id FROM pending_items`
	default:
		return `SELECT id FROM workspaces`
	}
}

// ownedRows is one table's rows of an owner kind. key is the SQL expression
// for a row's owner id: NULL or empty when the row has no owner of that kind.
type ownedRows struct {
	table string
	key   string
	owner ownerKind
}

// Owners named inside a column: idempotency records of issue and session
// requests (evidenceRequest, beginIdempotentRequest) by their scope, and a
// workspace's bundle selections by theirs.
const (
	issueRequestOwner    = `CASE WHEN scope GLOB 'iss_[0-9]*/*' OR scope GLOB 'ISS-[0-9]*/*' THEN substr(scope, 1, instr(scope, '/') - 1) END`
	sessionRequestOwner  = `CASE WHEN scope GLOB 'agent-sessions/messages:*' THEN substr(scope, length('agent-sessions/messages:') + 1) END`
	workspaceBundleOwner = `CASE WHEN scope IN ('workspace', 'workspace-off') THEN owner_id END`
	itemSignalOwner      = `NULLIF(sender_session_id, '` + store.PersonalAgentItemSignalSystemSender + `')`
)

// workspaceOwnedRows is everything a workspace owns, directly or through its
// issues and agent sessions, each child before the owner it names.
// DeleteWorkspace deletes in this order; pruneOrphanedRows walks it
// backwards, so an owner it finds orphaned takes its children along. A new
// table keyed by any of these owners belongs here. deleted_workspaces does
// not: it outlives the workspace on purpose.
var workspaceOwnedRows = []ownedRows{
	{"agent_defaults", "workspace_id", ownerWorkspace},
	{"execution_defaults", "workspace_id", ownerWorkspace},
	{"service_tunnels", "workspace_id", ownerWorkspace},
	{"pa_context_patches", "workspace_id", ownerWorkspace},
	{"pa_maintenance", "workspace_id", ownerWorkspace},
	// Runs follow their work item; controls and barriers follow the native or
	// Foundry thread, whose id need not be an agent_sessions primary key.
	// Device-wide discovery coverage survives deleting any one workspace.
	{"session_work_runs", "work_id", ownerWork},
	{"session_work", "session_id", ownerSession},
	{"session_connector_grants", "session_id", ownerSession},
	{"account_unusable_observations", "session_id", ownerSession},
	{"session_work_operations", "thread_id", ownerThread},
	{"session_work_scopes", "thread_id", ownerThread},
	{"agent_session_events", "session_id", ownerSession},
	{"session_model_inputs", "session_id", ownerSession},
	{"agent_session_native_ids", "session_id", ownerSession},
	{"native_archive_targets", "session_id", ownerSession},
	{"agent_session_event_compactions", "session_id", ownerSession},
	{"session_input_senders", "session_id", ownerSession},
	{"workspace_chat_reads", "session_id", ownerSession},
	{"workspace_chat_reviewed", "session_id", ownerSession},
	{"workspace_chat_reads", "workspace_id", ownerWorkspace},
	{"session_inbox", "session_id", ownerSession},
	{"session_alerts", "child_session_id", ownerSession},
	{"session_alerts", "recipient_session_id", ownerSession},
	{"session_retries", "session_id", ownerSession},
	{"session_member_switches", "session_id", ownerSession},
	{"session_report_optouts", "session_id", ownerSession},
	// A person's notice about an item goes with the item, before the item
	// (and so before its owner) goes.
	{"person_notices", "item_id", ownerItem},
	{"pending_items", "session_id", ownerSession},
	{"native_account_dispatches", "session_id", ownerSession},
	{"session_tokens", "session_id", ownerSession},
	{"feishu_gateway_grants", "session_id", ownerSession},
	{"message_channel_sessions", "session_id", ownerSession},
	{"resource_waits", "session_id", ownerSession},
	{"resource_operations", "session_id", ownerSession},
	{"evidence_requests", sessionRequestOwner, ownerSession},
	// The assistant's tasks follow up their session; its proposals answer
	// to the conversation that made them.
	{"pa_tasks", "session_id", ownerSession},
	{"pa_proposals", "session_id", ownerSession},
	// A conversation break is the record of the session it ended (DEV-336):
	// it goes with that session.
	{"pa_conversation_breaks", "session_id", ownerSession},
	// Helper signals follow the sending session. Foundry's signals are
	// owned by their item and keep the idle delivery record across starts.
	{"pa_item_helpers", "session_id", ownerSession},
	{"pa_item_signals", itemSignalOwner, ownerSession},
	{"pending_items", "issue_id", ownerIssue},
	{"evidence_records", "issue_id", ownerIssue},
	{"feishu_chat_threads", "issue_id", ownerIssue},
	{"evidence_requests", issueRequestOwner, ownerIssue},
	{"pending_items", "workspace_id", ownerWorkspace},
	{"issues", "workspace_id", ownerWorkspace},
	{"agent_sessions", "workspace_id", ownerWorkspace},
	{"evidence_records", "workspace_id", ownerWorkspace},
	{"feishu_chat_threads", "workspace_id", ownerWorkspace},
	{"feishu_bot_routes", "workspace_id", ownerWorkspace},
	{"chat_queue_items", "workspace_id", ownerWorkspace},
	{"chat_queue_revisions", "workspace_id", ownerWorkspace},
	{"chats", "workspace_id", ownerWorkspace},
	{"chat_titles", "workspace_id", ownerWorkspace},
	{"chat_layouts", "workspace_id", ownerWorkspace},
	{"chat_deletions", "workspace_id", ownerWorkspace},
	{"chat_archives", "workspace_id", ownerWorkspace},
	{"chat_archive_events", "workspace_id", ownerWorkspace},
	{"native_archive_targets", "workspace_id", ownerWorkspace},
	{"workspace_display_names", "workspace_id", ownerWorkspace},
	{"workspace_members", "workspace_id", ownerWorkspace},
	{"workspace_skill_bindings", "workspace_id", ownerWorkspace},
	{"workspace_draft_settings", "workspace_id", ownerWorkspace},
	{"workspace_skill_checkouts", "workspace_id", ownerWorkspace},
	{"workspace_draft_skills", "workspace_id", ownerWorkspace},
	{"workspace_draft_revisions", "workspace_id", ownerWorkspace},
	{"workspace_skill_exclusions", "workspace_id", ownerWorkspace},
	{"skill_bundle_selections", workspaceBundleOwner, ownerWorkspace},
	{"agents", "workspace_id", ownerWorkspace},
	{"workspace_files", "workspace_id", ownerWorkspace},
	{"workspace_terms", "workspace_id", ownerWorkspace},
	{"workspace_term_sources", "workspace_id", ownerWorkspace},
	{"workspace_file_revisions", "workspace_id", ownerWorkspace},
	{"assets", "workspace_id", ownerWorkspace},
	{"external_account_bindings", "workspace_id", ownerWorkspace},
	{"workspace_migrations", "workspace_id", ownerWorkspace},
	{"device_connector_bindings", "workspace_id", ownerWorkspace},
	{"feishu_gateway_grants", "workspace_id", ownerWorkspace},
	// Work the assistant follows up in the workspace, and what it proposed
	// to do to it: neither can go on without it.
	{"pa_tasks", "workspace_id", ownerWorkspace},
	{"pa_proposals", "workspace_id", ownerWorkspace},
}

// deleteWorkspaceRows deletes every row the workspace owns, but not the
// workspace row itself.
func deleteWorkspaceRows(ctx context.Context, exec dbExecutor, workspaceID string) error {
	for _, rows := range workspaceOwnedRows {
		if _, err := exec.ExecContext(ctx, `DELETE FROM `+rows.table+
			` WHERE `+rows.key+` IN (`+rows.owner.ofWorkspace()+`)`, workspaceID); err != nil {
			return fmt.Errorf("delete workspace %s: %w", rows.table, err)
		}
	}
	return nil
}

// pruneOrphanedRows deletes owned rows whose owner no longer exists: a
// workspace deletion before it cascaded left them behind. Idempotent. It runs
// beside requests (RunMaintenance): each table's orphans are found on the
// read pool and deleted in batches of orphanPruneBatch rows, each its own
// short write that checks the owner is still gone, so the writer is never
// held for the whole scan.
// orphanPruneBatch bounds the rows one pruning write deletes.
const orphanPruneBatch = 500

func (s *Store) pruneOrphanedRows(ctx context.Context) error {
	removed := map[string]int64{}
	for index := len(workspaceOwnedRows) - 1; index >= 0; index-- {
		rows := workspaceOwnedRows[index]
		orphaned := rows.key + ` <> '' AND ` + rows.key + ` NOT IN (` + rows.owner.existing() + `)`
		var rowIDs []any
		if err := scanRows(ctx, s.reader(), `SELECT rowid FROM `+rows.table+` WHERE `+orphaned, func(scanned *sql.Rows) error {
			var rowID int64
			if err := scanned.Scan(&rowID); err != nil {
				return err
			}
			rowIDs = append(rowIDs, rowID)
			return nil
		}); err != nil {
			return fmt.Errorf("find orphaned %s: %w", rows.table, err)
		}
		for len(rowIDs) > 0 {
			batch := rowIDs[:min(len(rowIDs), orphanPruneBatch)]
			rowIDs = rowIDs[len(batch):]
			result, err := s.conn().ExecContext(ctx, `DELETE FROM `+rows.table+
				` WHERE rowid IN (?`+strings.Repeat(`, ?`, len(batch)-1)+`) AND `+orphaned, batch...)
			if err != nil {
				return fmt.Errorf("prune orphaned %s: %w", rows.table, err)
			}
			if count, _ := result.RowsAffected(); count > 0 {
				removed[rows.table] += count
			}
		}
	}
	if len(removed) == 0 {
		return nil
	}
	tables := make([]string, 0, len(removed))
	for table := range removed {
		tables = append(tables, table)
	}
	sort.Strings(tables)
	counts := make([]string, len(tables))
	for index, table := range tables {
		counts[index] = fmt.Sprintf("%s=%d", table, removed[table])
	}
	log.Printf("removed rows of deleted workspaces, issues and sessions: %s", strings.Join(counts, " "))
	return nil
}
