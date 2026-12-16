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

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// The Personal Agent's tables (docs/personal-agent.md §2–§9): a person's
// assistants (assistants.go), each one's memory about the person, the
// actions waiting for the person's yes, the work it handed off, its audit
// trail and its routing decisions. Every row belongs to one assistant
// (assistant_id) of one person (user_id).

var _ store.PersonalAgentStore = (*Store)(nil)

// personalAgentActionRetention is how long pa_actions keeps a row (§5).
const personalAgentActionRetention = 90 * 24 * time.Hour

func (s *Store) setupPersonalAgents(ctx context.Context) error {
	statements := []string{
		`CREATE TABLE IF NOT EXISTS pa_memory (
			id TEXT PRIMARY KEY,
			user_id TEXT NOT NULL,
			assistant_id TEXT NOT NULL DEFAULT '',
			content TEXT NOT NULL,
			origin TEXT NOT NULL,
			status TEXT NOT NULL,
			source_session_id TEXT NOT NULL DEFAULT '',
			source_input_id TEXT NOT NULL DEFAULT '',
			supersedes TEXT NOT NULL DEFAULT '',
			created_at TEXT NOT NULL,
			updated_at TEXT NOT NULL,
			verified_at TEXT NOT NULL DEFAULT ''
		)`,
		`CREATE INDEX IF NOT EXISTS idx_pa_memory_user ON pa_memory (user_id, created_at DESC)`,
		`CREATE TABLE IF NOT EXISTS pa_proposals (
			id TEXT PRIMARY KEY,
			user_id TEXT NOT NULL,
			assistant_id TEXT NOT NULL DEFAULT '',
			session_id TEXT NOT NULL,
			kind TEXT NOT NULL,
			workspace_id TEXT NOT NULL DEFAULT '',
			spec_json TEXT NOT NULL,
			summary TEXT NOT NULL,
			status TEXT NOT NULL,
			created_at TEXT NOT NULL,
			expires_at TEXT NOT NULL,
			decided_at TEXT NOT NULL DEFAULT '',
			decided_via TEXT NOT NULL DEFAULT '',
			error TEXT NOT NULL DEFAULT ''
		)`,
		`CREATE INDEX IF NOT EXISTS idx_pa_proposals_user ON pa_proposals (user_id, status, created_at DESC)`,
		`CREATE TABLE IF NOT EXISTS pa_tasks (
			id TEXT PRIMARY KEY,
			user_id TEXT NOT NULL,
			assistant_id TEXT NOT NULL DEFAULT '',
			conversation_session_id TEXT NOT NULL,
			session_id TEXT NOT NULL DEFAULT '',
			workspace_id TEXT NOT NULL,
			title TEXT NOT NULL,
			status TEXT NOT NULL,
			read_only INTEGER NOT NULL DEFAULT 0,
			created_at TEXT NOT NULL,
			updated_at TEXT NOT NULL,
			last_event_at TEXT NOT NULL DEFAULT '',
			ended_at TEXT NOT NULL DEFAULT '',
			stuck_since TEXT NOT NULL DEFAULT ''
		)`,
		`CREATE INDEX IF NOT EXISTS idx_pa_tasks_user ON pa_tasks (user_id, created_at DESC)`,
		`CREATE INDEX IF NOT EXISTS idx_pa_tasks_session ON pa_tasks (session_id)`,
		`CREATE TABLE IF NOT EXISTS pa_actions (
			id TEXT PRIMARY KEY,
			user_id TEXT NOT NULL,
			assistant_id TEXT NOT NULL DEFAULT '',
			session_id TEXT NOT NULL DEFAULT '',
			tool TEXT NOT NULL,
			args_summary TEXT NOT NULL,
			args_json TEXT NOT NULL DEFAULT '{}',
			workspace_id TEXT NOT NULL DEFAULT '',
			decision TEXT NOT NULL DEFAULT '',
			outcome TEXT NOT NULL,
			refusal TEXT NOT NULL DEFAULT '',
			proposal_id TEXT NOT NULL DEFAULT '',
			confirmed_via TEXT NOT NULL DEFAULT '',
			error TEXT NOT NULL DEFAULT '',
			created_at TEXT NOT NULL
		)`,
		`CREATE INDEX IF NOT EXISTS idx_pa_actions_user ON pa_actions (user_id, created_at DESC)`,
		`CREATE TABLE IF NOT EXISTS pa_routing_decisions (
			id TEXT PRIMARY KEY,
			user_id TEXT NOT NULL,
			assistant_id TEXT NOT NULL DEFAULT '',
			session_id TEXT NOT NULL,
			input_id TEXT NOT NULL DEFAULT '',
			request TEXT NOT NULL,
			request_class TEXT NOT NULL,
			target TEXT NOT NULL,
			workspace_id TEXT NOT NULL DEFAULT '',
			confidence TEXT NOT NULL,
			candidates_json TEXT NOT NULL DEFAULT '[]',
			corrected INTEGER NOT NULL DEFAULT 0,
			corrected_workspace_id TEXT NOT NULL DEFAULT '',
			created_at TEXT NOT NULL
		)`,
		`CREATE INDEX IF NOT EXISTS idx_pa_routing_decisions_user ON pa_routing_decisions (user_id, created_at DESC)`,
		// The person's Feishu direct chats (one per app) told once that the
		// assistant took them over (§14).
		`CREATE TABLE IF NOT EXISTS pa_direct_chats (
			assistant_id TEXT NOT NULL,
			user_id TEXT NOT NULL,
			app_id TEXT NOT NULL,
			introduced_at TEXT NOT NULL,
			PRIMARY KEY (assistant_id, app_id)
		)`,
	}
	for _, statement := range statements {
		if _, err := s.conn().ExecContext(ctx, statement); err != nil {
			return fmt.Errorf("migrate sqlite personal agents: %w", err)
		}
	}
	return s.setupAssistants(ctx)
}

func paNow() string { return formatTime(time.Now()) }

func paID(prefix string) string { return prefix + "_" + strings.ReplaceAll(uuid.NewString(), "-", "") }

// inStatuses is " AND column IN (?, …)" for a non-empty list, and its args.
func inStatuses(column string, statuses []string) (string, []any) {
	if len(statuses) == 0 {
		return "", nil
	}
	args := make([]any, len(statuses))
	for index, status := range statuses {
		args[index] = status
	}
	return " AND " + column + " IN (" + strings.TrimSuffix(strings.Repeat("?, ", len(statuses)), ", ") + ")", args
}

func (s *Store) SavePersonalAgentSettings(ctx context.Context, assistantID string, settings store.PersonalAgentSettings) (store.PersonalAgent, error) {
	var saved store.PersonalAgent
	err := s.withTx(ctx, func(tx *Store) error {
		previous, err := tx.GetAssistant(ctx, assistantID)
		if err != nil {
			return err
		}
		settings.FeishuAppID = strings.TrimSpace(settings.FeishuAppID)
		if err := tx.checkPersonalAgentFeishuApp(ctx, previous.UserID, assistantID, settings.FeishuAppID); err != nil {
			return err
		}
		if err := tx.validatePersonalAgentDeviceReferences(ctx, previous.Settings, settings); err != nil {
			return err
		}
		settings.Devices, err = tx.currentPersonalAgentGrants(ctx, settings.Devices)
		if err != nil {
			return err
		}
		settings.Revision = previous.Settings.Revision + 1
		raw, err := json.Marshal(settings)
		if err != nil {
			return err
		}
		if err := tx.updatePersonalAgent(ctx, assistantID, `settings_json = ?, updated_at = ?`, string(raw), paNow()); err != nil {
			return err
		}
		saved, err = tx.GetAssistant(ctx, assistantID)
		return err
	})
	return saved, err
}

func (s *Store) checkPersonalAgentFeishuApp(ctx context.Context, ownerUserID, assistantID, appID string) error {
	if appID == "" {
		return nil
	}
	other, err := s.AssistantForFeishuApp(ctx, ownerUserID, appID)
	if err == nil && other.ID != assistantID {
		return &store.PersonalAgentFeishuAppInUse{AppID: appID, AssistantID: other.ID, AssistantName: other.Name}
	}
	if errors.Is(err, store.ErrNotFound) {
		return nil
	}
	if err != nil {
		return err
	}
	return nil
}

func (s *Store) SetPersonalAgentConnectorLevels(ctx context.Context, assistantID string, levels []store.ConnectorAccountPermission) (store.PersonalAgent, error) {
	var saved store.PersonalAgent
	err := s.withTx(ctx, func(tx *Store) error {
		agent, err := tx.GetAssistant(ctx, assistantID)
		if err != nil {
			return err
		}
		pkg, err := tx.GetPermissionPackage(ctx, agent.UserID, agent.PermissionPackageID)
		if err != nil {
			return err
		}
		pkg.ConnectorAccounts = levels
		if _, err := tx.SavePermissionPackage(ctx, pkg); err != nil {
			return err
		}
		if err := tx.updatePersonalAgent(ctx, assistantID, `updated_at = ?`, paNow()); err != nil {
			return err
		}
		saved, err = tx.GetAssistant(ctx, assistantID)
		return err
	})
	return saved, err
}

func (s *Store) FillPersonalAgentTimezone(ctx context.Context, assistantID, timezone string) (store.PersonalAgent, error) {
	if _, err := s.conn().ExecContext(ctx, `UPDATE assistants
		SET settings_json = json_set(settings_json, '$.timezone', ?), updated_at = ?
		WHERE id = ? AND coalesce(json_extract(settings_json, '$.timezone'), '') = ''`,
		timezone, paNow(), assistantID); err != nil {
		return store.PersonalAgent{}, fmt.Errorf("fill personal agent time zone: %w", err)
	}
	return s.GetAssistant(ctx, assistantID)
}

func (s *Store) SetPersonalAgentState(ctx context.Context, assistantID, state string) (store.PersonalAgent, error) {
	if state != store.PersonalAgentActive && state != store.PersonalAgentStopped {
		return store.PersonalAgent{}, fmt.Errorf("invalid assistant state %q", state)
	}
	now, stoppedAt := paNow(), ""
	if state == store.PersonalAgentStopped {
		stoppedAt = now
	}
	if err := s.withTx(ctx, func(tx *Store) error {
		if e := tx.updatePersonalAgent(ctx, assistantID, `state = ?, stopped_at = ?, updated_at = ?`, state, stoppedAt, now); e != nil {
			return e
		}
		if state == store.PersonalAgentStopped {
			if _, e := tx.conn().ExecContext(ctx, `UPDATE pa_run_controls SET state='stop_requested',revision=revision+1,payload_json=json_set(payload_json,'$.state','stop_requested','$.stopReason','assistant_stopped','$.revision',revision+1,'$.updatedAt',?) WHERE assistant_id=? AND state='monitoring'`, now, assistantID); e != nil {
				return e
			}
			if e := tx.CancelUndispatchedPersonalAgentOperations(ctx, assistantID); e != nil {
				return e
			}
		}
		return nil
	}); err != nil {
		return store.PersonalAgent{}, err
	}
	return s.GetAssistant(ctx, assistantID)
}

// MovePersonalAgentHome makes workspaceID on deviceID the assistant's
// workspace and home (§2); the workspace it leaves joins its former ones,
// and one it comes back to leaves them.
func (s *Store) MovePersonalAgentHome(ctx context.Context, assistantID, workspaceID, deviceID string) (store.PersonalAgent, error) {
	var moved store.PersonalAgent
	err := s.withTx(ctx, func(tx *Store) error {
		if err := tx.assertDeviceNotRemoved(ctx, deviceID); err != nil {
			return err
		}
		agent, err := tx.GetAssistant(ctx, assistantID)
		if err != nil {
			return err
		}
		former := []string{}
		for _, id := range append(agent.FormerWorkspaceIDs, agent.WorkspaceID) {
			if id != workspaceID && !slices.Contains(former, id) {
				former = append(former, id)
			}
		}
		encoded, err := json.Marshal(former)
		if err != nil {
			return err
		}
		if err := tx.updatePersonalAgent(ctx, assistantID, `home_workspace_id = ?, home_device_id = ?, former_workspace_ids = ?, updated_at = ?`,
			workspaceID, deviceID, string(encoded), paNow()); err != nil {
			return err
		}
		if agent.WorkspaceID != workspaceID {
			// Which items are at home, and which chats are the person's own
			// (not the assistant's), follow its home.
			tx.accountDataChanged(agent.UserID, "", store.AccountDataAssistantItems)
			tx.accountDataChanged(agent.UserID, "", store.AccountDataChatReadState)
		}
		moved, err = tx.GetAssistant(ctx, assistantID)
		return err
	})
	return moved, err
}

// PersonalAgentChatIntroduced reports whether the assistant's direct chat on
// app appID was told it took the chat over.
func (s *Store) PersonalAgentChatIntroduced(ctx context.Context, assistantID, appID string) (bool, error) {
	var found int
	err := s.conn().QueryRowContext(ctx, `SELECT 1 FROM pa_direct_chats WHERE assistant_id = ? AND app_id = ?`, assistantID, appID).Scan(&found)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, fmt.Errorf("read direct chat introduction: %w", err)
	}
	return true, nil
}

// ClaimPersonalAgentChatIntroduction records that the chat is being told;
// false when it was already.
func (s *Store) ClaimPersonalAgentChatIntroduction(ctx context.Context, assistantID, userID, appID string) (bool, error) {
	result, err := s.conn().ExecContext(ctx, `INSERT INTO pa_direct_chats (user_id, assistant_id, app_id, introduced_at)
		VALUES (?, ?, ?, ?)
		ON CONFLICT (assistant_id, app_id) DO NOTHING`, userID, assistantID, appID, paNow())
	if err != nil {
		return false, fmt.Errorf("record direct chat introduction: %w", err)
	}
	count, _ := result.RowsAffected()
	return count > 0, nil
}

const memoryColumns = `id, user_id, assistant_id, content, origin, status, source_session_id, source_input_id, supersedes, created_at, updated_at, verified_at`

func scanMemory(row interface{ Scan(...any) error }) (store.PersonalAgentMemoryItem, error) {
	var item store.PersonalAgentMemoryItem
	err := row.Scan(&item.ID, &item.UserID, &item.AssistantID, &item.Content, &item.Origin, &item.Status, &item.SourceSessionID,
		&item.SourceInputID, &item.Supersedes, &item.CreatedAt, &item.UpdatedAt, &item.VerifiedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return item, store.ErrNotFound
	}
	return item, err
}

func (s *Store) ListPersonalAgentMemory(ctx context.Context, userID string) ([]store.PersonalAgentMemoryItem, error) {
	rows, err := s.reader().QueryContext(ctx, `SELECT `+memoryColumns+` FROM pa_memory WHERE user_id = ? ORDER BY created_at DESC, rowid DESC`, userID)
	if err != nil {
		return nil, fmt.Errorf("list personal agent memory: %w", err)
	}
	defer rows.Close()
	items := []store.PersonalAgentMemoryItem{}
	for rows.Next() {
		item, err := scanMemory(rows)
		if err != nil {
			return nil, err
		}
		items = append(items, item)
	}
	return items, rows.Err()
}

func (s *Store) GetPersonalAgentMemory(ctx context.Context, userID, id string) (store.PersonalAgentMemoryItem, error) {
	return scanMemory(s.conn().QueryRowContext(ctx, `SELECT `+memoryColumns+` FROM pa_memory WHERE user_id = ? AND id = ?`, userID, id))
}

func (s *Store) AddPersonalAgentMemory(ctx context.Context, item store.PersonalAgentMemoryItem) (store.PersonalAgentMemoryItem, error) {
	if item.UserID == "" {
		return item, errors.New("a memory item needs a person")
	}
	now := paNow()
	item.ID, item.CreatedAt, item.UpdatedAt = paID("mem"), now, now
	if item.Origin == store.PersonalAgentMemoryStated || item.Origin == store.PersonalAgentMemoryEdited {
		item.VerifiedAt = now
	}
	_, err := s.conn().ExecContext(ctx, `INSERT INTO pa_memory (`+memoryColumns+`) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		item.ID, item.UserID, item.AssistantID, item.Content, item.Origin, item.Status, item.SourceSessionID, item.SourceInputID,
		item.Supersedes, item.CreatedAt, item.UpdatedAt, item.VerifiedAt)
	if err != nil {
		return item, fmt.Errorf("add personal agent memory: %w", err)
	}
	return item, nil
}

func (s *Store) SupersedePersonalAgentMemory(ctx context.Context, userID, oldID string, next store.PersonalAgentMemoryItem) (store.PersonalAgentMemoryItem, error) {
	var saved store.PersonalAgentMemoryItem
	err := s.withTx(ctx, func(tx *Store) error {
		result, err := tx.conn().ExecContext(ctx, `UPDATE pa_memory SET status = ?, updated_at = ?
			WHERE user_id = ? AND id = ? AND status IN (?, ?)`,
			store.PersonalAgentMemorySuperseded, paNow(), userID, oldID, store.PersonalAgentMemoryActive, store.PersonalAgentMemoryPending)
		if err != nil {
			return fmt.Errorf("supersede personal agent memory: %w", err)
		}
		if count, _ := result.RowsAffected(); count == 0 {
			return store.ErrNotFound
		}
		next.UserID, next.Supersedes = userID, oldID
		saved, err = tx.AddPersonalAgentMemory(ctx, next)
		return err
	})
	return saved, err
}

func (s *Store) ConfirmPersonalAgentMemory(ctx context.Context, userID, id string) (store.PersonalAgentMemoryItem, error) {
	now := paNow()
	result, err := s.conn().ExecContext(ctx, `UPDATE pa_memory SET status = ?, origin = ?, verified_at = ?, updated_at = ?
		WHERE user_id = ? AND id = ? AND status IN (?, ?)`,
		store.PersonalAgentMemoryActive, store.PersonalAgentMemoryEdited, now, now, userID, id,
		store.PersonalAgentMemoryActive, store.PersonalAgentMemoryPending)
	if err != nil {
		return store.PersonalAgentMemoryItem{}, fmt.Errorf("confirm personal agent memory: %w", err)
	}
	if count, _ := result.RowsAffected(); count == 0 {
		return store.PersonalAgentMemoryItem{}, store.ErrNotFound
	}
	return s.GetPersonalAgentMemory(ctx, userID, id)
}

// ForgetPersonalAgentMemory erases the item and the chain it replaced:
// forgetting is real deletion of the content (§2).
func (s *Store) ForgetPersonalAgentMemory(ctx context.Context, userID, id string) error {
	return s.withTx(ctx, func(tx *Store) error {
		if err := tx.forgetLegacyTransfer(ctx, userID, id); err != nil {
			return err
		}
		return tx.eraseLegacyMemoryChain(ctx, userID, id)
	})
}
func (tx *Store) eraseLegacyMemoryChain(ctx context.Context, userID, id string) error {
	item, err := tx.GetPersonalAgentMemory(ctx, userID, id)
	if err != nil {
		return err
	}
	now := paNow()
	for visited := map[string]bool{}; item.ID != "" && !visited[item.ID]; {
		visited[item.ID] = true
		if _, err := tx.conn().ExecContext(ctx, `UPDATE pa_memory SET content = '', status = ?, updated_at = ? WHERE user_id = ? AND id = ?`,
			store.PersonalAgentMemoryForgotten, now, userID, item.ID); err != nil {
			return fmt.Errorf("forget personal agent memory: %w", err)
		}
		if item.Supersedes == "" {
			break
		}
		if item, err = tx.GetPersonalAgentMemory(ctx, userID, item.Supersedes); errors.Is(err, store.ErrNotFound) {
			break
		} else if err != nil {
			return err
		}
	}
	return nil
}

func (s *Store) ForgetAllPersonalAgentMemory(ctx context.Context, userID string) (int, error) {
	count := 0
	err := s.withTx(ctx, func(tx *Store) error {
		rows, e := tx.reader().QueryContext(ctx, `SELECT id FROM pa_memory WHERE user_id=? AND status<>?`, userID, store.PersonalAgentMemoryForgotten)
		if e != nil {
			return e
		}
		ids := []string{}
		for rows.Next() {
			var id string
			if e = rows.Scan(&id); e != nil {
				rows.Close()
				return e
			}
			ids = append(ids, id)
		}
		e = rows.Err()
		rows.Close()
		if e != nil {
			return e
		}
		for _, id := range ids {
			if e = tx.ForgetPersonalAgentMemory(ctx, userID, id); e != nil {
				return e
			}
			count++
		}
		return nil
	})
	return count, err
}

const proposalColumns = `id, user_id, assistant_id, session_id, kind, workspace_id, spec_json, summary, status, created_at, expires_at, decided_at, decided_via, error`

func scanProposal(row interface{ Scan(...any) error }) (store.PersonalAgentProposal, error) {
	var proposal store.PersonalAgentProposal
	var spec string
	err := row.Scan(&proposal.ID, &proposal.UserID, &proposal.AssistantID, &proposal.SessionID, &proposal.Kind, &proposal.WorkspaceID, &spec,
		&proposal.Summary, &proposal.Status, &proposal.CreatedAt, &proposal.ExpiresAt, &proposal.DecidedAt,
		&proposal.DecidedVia, &proposal.Error)
	if errors.Is(err, sql.ErrNoRows) {
		return proposal, store.ErrNotFound
	}
	proposal.Spec = json.RawMessage(spec)
	return proposal, err
}

func (s *Store) CreatePersonalAgentProposal(ctx context.Context, proposal store.PersonalAgentProposal) (store.PersonalAgentProposal, error) {
	if proposal.UserID == "" || proposal.AssistantID == "" || proposal.Kind == "" || proposal.ExpiresAt == "" {
		return proposal, errors.New("a proposal needs a person, a kind and an expiry")
	}
	if len(proposal.Spec) == 0 {
		proposal.Spec = json.RawMessage(`{}`)
	}
	proposal.ID, proposal.CreatedAt = paID("pap"), paNow()
	proposal.Status = store.PersonalAgentProposalPending
	_, err := s.conn().ExecContext(ctx, `INSERT INTO pa_proposals (`+proposalColumns+`) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', '', '')`,
		proposal.ID, proposal.UserID, proposal.AssistantID, proposal.SessionID, proposal.Kind, proposal.WorkspaceID, string(proposal.Spec),
		proposal.Summary, proposal.Status, proposal.CreatedAt, proposal.ExpiresAt)
	if err != nil {
		return proposal, fmt.Errorf("create personal agent proposal: %w", err)
	}
	return proposal, nil
}

func (s *Store) GetPersonalAgentProposal(ctx context.Context, assistantID, id string) (store.PersonalAgentProposal, error) {
	return scanProposal(s.conn().QueryRowContext(ctx, `SELECT `+proposalColumns+` FROM pa_proposals WHERE assistant_id = ? AND id = ?`, assistantID, id))
}

func (s *Store) ListPersonalAgentProposals(ctx context.Context, assistantID string, statuses []string) ([]store.PersonalAgentProposal, error) {
	filter, args := inStatuses("status", statuses)
	rows, err := s.reader().QueryContext(ctx, `SELECT `+proposalColumns+` FROM pa_proposals WHERE assistant_id = ?`+filter+`
		ORDER BY created_at DESC, rowid DESC`, append([]any{assistantID}, args...)...)
	if err != nil {
		return nil, fmt.Errorf("list personal agent proposals: %w", err)
	}
	defer rows.Close()
	proposals := []store.PersonalAgentProposal{}
	for rows.Next() {
		proposal, err := scanProposal(rows)
		if err != nil {
			return nil, err
		}
		proposals = append(proposals, proposal)
	}
	return proposals, rows.Err()
}

func (s *Store) SetPersonalAgentProposalStatus(ctx context.Context, assistantID, id string, from []string, status, via, errText string) (store.PersonalAgentProposal, error) {
	filter, args := inStatuses("status", from)
	if filter == "" {
		return store.PersonalAgentProposal{}, errors.New("a proposal moves from a known status")
	}
	set, setArgs := `status = ?, error = ?`, []any{status, errText}
	if via != "" {
		set += `, decided_at = ?, decided_via = ?`
		setArgs = append(setArgs, paNow(), via)
	}
	query := `UPDATE pa_proposals SET ` + set + ` WHERE assistant_id = ? AND id = ?` + filter
	result, err := s.conn().ExecContext(ctx, query, append(append(setArgs, assistantID, id), args...)...)
	if err != nil {
		return store.PersonalAgentProposal{}, fmt.Errorf("answer personal agent proposal: %w", err)
	}
	proposal, err := s.GetPersonalAgentProposal(ctx, assistantID, id)
	if err != nil {
		return proposal, err
	}
	if count, _ := result.RowsAffected(); count == 0 {
		return proposal, store.ErrPersonalAgentProposalSettled
	}
	return proposal, nil
}

func (s *Store) ExpirePersonalAgentProposals(ctx context.Context, assistantID, now string) (int, error) {
	query, args := `UPDATE pa_proposals SET status = ? WHERE assistant_id = ? AND status = ?`,
		[]any{store.PersonalAgentProposalExpired, assistantID, store.PersonalAgentProposalPending}
	if now != "" {
		query += ` AND expires_at <= ?`
		args = append(args, now)
	}
	result, err := s.conn().ExecContext(ctx, query, args...)
	if err != nil {
		return 0, fmt.Errorf("expire personal agent proposals: %w", err)
	}
	count, _ := result.RowsAffected()
	return int(count), nil
}

const taskColumns = `id, user_id, assistant_id, conversation_session_id, session_id, workspace_id, title, status, read_only, created_at, updated_at, last_event_at, ended_at, stuck_since, item_id`

func scanTask(row interface{ Scan(...any) error }) (store.PersonalAgentTask, error) {
	var task store.PersonalAgentTask
	err := row.Scan(&task.ID, &task.UserID, &task.AssistantID, &task.ConversationSessionID, &task.SessionID, &task.WorkspaceID, &task.Title,
		&task.Status, &task.ReadOnly, &task.CreatedAt, &task.UpdatedAt, &task.LastEventAt, &task.EndedAt, &task.StuckSince, &task.ItemID)
	if errors.Is(err, sql.ErrNoRows) {
		return task, store.ErrNotFound
	}
	return task, err
}

func (s *Store) CreatePersonalAgentTask(ctx context.Context, actor string, task store.PersonalAgentTask) (store.PersonalAgentTask, error) {
	if err := checkActor(actor); err != nil {
		return store.PersonalAgentTask{}, err
	}
	var out store.PersonalAgentTask
	err := s.withTx(ctx, func(tx *Store) error {
		if task.SessionID != "" {
			old, e := latestTaskForSession(ctx, tx.reader(), task.AssistantID, task.SessionID)
			if e == nil {
				if old.WorkspaceID != task.WorkspaceID {
					return store.ErrIdempotencyConflict
				}
				changed := false
				if task.ConversationSessionID != "" && task.ConversationSessionID != old.ConversationSessionID {
					old.ConversationSessionID, changed = task.ConversationSessionID, true
				}
				if task.ItemID != "" && task.ItemID != old.ItemID {
					old.ItemID, changed = task.ItemID, true
				}
				if changed {
					if e = tx.UpdatePersonalAgentTask(ctx, actor, old); e != nil {
						return e
					}
				}
				out = old
				return nil
			}
			if !errors.Is(e, store.ErrNotFound) {
				return e
			}
		}
		var e error
		out, e = tx.insertPersonalAgentTask(ctx, task)
		if e != nil {
			return e
		}
		return tx.recordHelperEvents(ctx, actor, out.CreatedAt, store.PersonalAgentTask{AssistantID: out.AssistantID}, out)
	})
	return out, err
}

func (tx *Store) insertPersonalAgentTask(ctx context.Context, task store.PersonalAgentTask) (store.PersonalAgentTask, error) {
	if task.UserID == "" || task.AssistantID == "" || task.WorkspaceID == "" {
		return task, errors.New("a task needs a person and a workspace")
	}
	now := paNow()
	task.ID, task.CreatedAt, task.UpdatedAt = paID("pat"), now, now
	if task.Status == "" {
		task.Status = store.PersonalAgentTaskRunning
	}
	_, err := tx.conn().ExecContext(ctx, `INSERT INTO pa_tasks (`+taskColumns+`) VALUES (`+sqlPlaceholders(15)+`)`,
		task.ID, task.UserID, task.AssistantID, task.ConversationSessionID, task.SessionID, task.WorkspaceID, task.Title, task.Status,
		task.ReadOnly, task.CreatedAt, task.UpdatedAt, task.LastEventAt, task.EndedAt, task.StuckSince, task.ItemID)
	if err != nil {
		return task, fmt.Errorf("create personal agent task: %w", err)
	}
	return task, nil
}

func (s *Store) ListPersonalAgentTasks(ctx context.Context, assistantID string, statuses []string) ([]store.PersonalAgentTask, error) {
	filter, args := inStatuses("status", statuses)
	rows, err := s.reader().QueryContext(ctx, `SELECT `+taskColumns+` FROM pa_tasks WHERE assistant_id = ?`+filter+`
		ORDER BY created_at DESC, rowid DESC`, append([]any{assistantID}, args...)...)
	if err != nil {
		return nil, fmt.Errorf("list personal agent tasks: %w", err)
	}
	defer rows.Close()
	tasks := []store.PersonalAgentTask{}
	for rows.Next() {
		task, err := scanTask(rows)
		if err != nil {
			return nil, err
		}
		tasks = append(tasks, task)
	}
	return tasks, rows.Err()
}

func (s *Store) UpdatePersonalAgentTask(ctx context.Context, actor string, task store.PersonalAgentTask) error {
	if err := checkActor(actor); err != nil {
		return err
	}
	return s.withTx(ctx, func(tx *Store) error {
		previous, err := scanTask(tx.conn().QueryRowContext(ctx, `SELECT `+taskColumns+` FROM pa_tasks WHERE assistant_id = ? AND id = ?`, task.AssistantID, task.ID))
		if err != nil {
			return err
		}
		next := previous
		next.ConversationSessionID, next.SessionID, next.Title, next.Status = task.ConversationSessionID, task.SessionID, task.Title, task.Status
		next.LastEventAt, next.EndedAt, next.StuckSince, next.ItemID = task.LastEventAt, task.EndedAt, task.StuckSince, task.ItemID
		now := paNow()
		if _, err := tx.conn().ExecContext(ctx, `UPDATE pa_tasks SET conversation_session_id = ?, session_id = ?, title = ?, status = ?, updated_at = ?,
			last_event_at = ?, ended_at = ?, stuck_since = ?, item_id = ? WHERE assistant_id = ? AND id = ?`,
			next.ConversationSessionID, next.SessionID, next.Title, next.Status, now, next.LastEventAt, next.EndedAt, next.StuckSince, next.ItemID, next.AssistantID, next.ID); err != nil {
			return fmt.Errorf("update personal agent task: %w", err)
		}
		// Items list their helpers as they are, and stop listing one that
		// left them; recordHelperEvents records only starts and ends.
		if next != previous && (previous.ItemID != "" || next.ItemID != "") {
			tx.itemDataChanged(previous.UserID, store.AccountDataAssistantItems, false, previous.ItemID, next.ItemID)
		}
		return tx.recordHelperEvents(ctx, actor, now, previous, next)
	})
}

const actionColumns = `id, user_id, assistant_id, session_id, tool, args_summary, workspace_id, decision, outcome, refusal, proposal_id, confirmed_via, error, created_at`

func (s *Store) RecordPersonalAgentAction(ctx context.Context, record store.PersonalAgentActionRecord, args json.RawMessage) (store.PersonalAgentActionRecord, error) {
	if record.UserID == "" || record.AssistantID == "" || record.Tool == "" || record.Outcome == "" {
		return record, errors.New("an action record needs a person, a tool and an outcome")
	}
	if len(args) == 0 || !json.Valid(args) {
		args = json.RawMessage(`{}`)
	}
	now := time.Now()
	record.ID, record.CreatedAt = paID("paa"), formatTime(now)
	err := s.withTx(ctx, func(tx *Store) error {
		if _, err := tx.conn().ExecContext(ctx, `INSERT INTO pa_actions (`+actionColumns+`, args_json)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			record.ID, record.UserID, record.AssistantID, record.SessionID, record.Tool, record.ArgsSummary, record.WorkspaceID, record.Decision,
			record.Outcome, record.Refusal, record.ProposalID, record.ConfirmedVia, record.Error, record.CreatedAt, string(args)); err != nil {
			return fmt.Errorf("record personal agent action: %w", err)
		}
		_, err := tx.conn().ExecContext(ctx, `DELETE FROM pa_actions WHERE assistant_id = ? AND created_at < ?`,
			record.AssistantID, formatTime(now.Add(-personalAgentActionRetention)))
		return err
	})
	return record, err
}

func (s *Store) ListPersonalAgentActions(ctx context.Context, assistantID string, limit int) ([]store.PersonalAgentActionRecord, error) {
	if limit <= 0 {
		limit = 200
	}
	rows, err := s.reader().QueryContext(ctx, `SELECT `+actionColumns+` FROM pa_actions WHERE assistant_id = ?
		ORDER BY created_at DESC, rowid DESC LIMIT ?`, assistantID, limit)
	if err != nil {
		return nil, fmt.Errorf("list personal agent actions: %w", err)
	}
	defer rows.Close()
	records := []store.PersonalAgentActionRecord{}
	for rows.Next() {
		var record store.PersonalAgentActionRecord
		if err := rows.Scan(&record.ID, &record.UserID, &record.AssistantID, &record.SessionID, &record.Tool, &record.ArgsSummary, &record.WorkspaceID,
			&record.Decision, &record.Outcome, &record.Refusal, &record.ProposalID, &record.ConfirmedVia, &record.Error, &record.CreatedAt); err != nil {
			return nil, err
		}
		records = append(records, record)
	}
	return records, rows.Err()
}

func (s *Store) GetPersonalAgentAction(ctx context.Context, assistantID, actionID string) (store.PersonalAgentActionRecord, json.RawMessage, error) {
	var record store.PersonalAgentActionRecord
	var args string
	err := s.reader().QueryRowContext(ctx, `SELECT `+actionColumns+`, args_json FROM pa_actions WHERE assistant_id = ? AND id = ?`,
		assistantID, actionID).Scan(&record.ID, &record.UserID, &record.AssistantID, &record.SessionID, &record.Tool, &record.ArgsSummary, &record.WorkspaceID,
		&record.Decision, &record.Outcome, &record.Refusal, &record.ProposalID, &record.ConfirmedVia, &record.Error, &record.CreatedAt, &args)
	if errors.Is(err, sql.ErrNoRows) {
		return record, nil, store.ErrNotFound
	}
	if err != nil {
		return record, nil, fmt.Errorf("get personal agent action: %w", err)
	}
	return record, json.RawMessage(args), nil
}

// PersonalAgentCreatedWorkspaces reads, in one query on the read pool, what
// callers asked one workspace at a time on the writer: listing a person's
// workspaces asked it for every workspace and assistant (DEV-399).
func (s *Store) PersonalAgentCreatedWorkspaces(ctx context.Context, assistantID string) (map[string]bool, error) {
	created := map[string]bool{}
	err := scanRows(ctx, s.reader(), `SELECT DISTINCT workspace_id FROM pa_actions WHERE assistant_id = ?
		AND tool IN (?, ?) AND outcome = ?`, func(rows *sql.Rows) error {
		var workspaceID string
		if err := rows.Scan(&workspaceID); err != nil {
			return err
		}
		created[workspaceID] = true
		return nil
	}, assistantID, store.PersonalAgentActionCreateWorkspace, store.PersonalAgentActionRegisterFolder, store.PersonalAgentOutcomeApplied)
	return created, err
}

func (s *Store) PersonalAgentConnectorBoundBefore(ctx context.Context, assistantID, workspaceID, accountID string) (bool, error) {
	var bound bool
	err := s.conn().QueryRowContext(ctx, `SELECT EXISTS (SELECT 1 FROM pa_actions, json_each(pa_actions.args_json, '$.connectors.add') AS added
		WHERE pa_actions.assistant_id = ? AND pa_actions.workspace_id = ? AND pa_actions.outcome = ? AND added.value = ?)`,
		assistantID, workspaceID, store.PersonalAgentOutcomeApplied, accountID).Scan(&bound)
	return bound, err
}

func (s *Store) RecordPersonalAgentRoutingDecision(ctx context.Context, decision store.PersonalAgentRoutingDecision) (store.PersonalAgentRoutingDecision, error) {
	if decision.UserID == "" || decision.AssistantID == "" {
		return decision, errors.New("a routing decision needs a person")
	}
	candidates, err := json.Marshal(nonNilStrings(decision.Candidates))
	if err != nil {
		return decision, err
	}
	decision.ID, decision.CreatedAt = paID("prd"), paNow()
	_, err = s.conn().ExecContext(ctx, `INSERT INTO pa_routing_decisions (id, user_id, assistant_id, session_id, input_id, request, request_class,
		target, workspace_id, confidence, candidates_json, corrected, corrected_workspace_id, created_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		decision.ID, decision.UserID, decision.AssistantID, decision.SessionID, decision.InputID, decision.Request, decision.RequestClass, decision.Target,
		decision.WorkspaceID, decision.Confidence, string(candidates), decision.Corrected, decision.CorrectedWorkspaceID, decision.CreatedAt)
	if err != nil {
		return decision, fmt.Errorf("record personal agent routing decision: %w", err)
	}
	return decision, nil
}

func (s *Store) ListPersonalAgentRoutingDecisions(ctx context.Context, assistantID string, limit int) ([]store.PersonalAgentRoutingDecision, error) {
	if limit <= 0 {
		limit = 200
	}
	rows, err := s.reader().QueryContext(ctx, `SELECT id, user_id, assistant_id, session_id, input_id, request, request_class, target, workspace_id,
		confidence, candidates_json, corrected, corrected_workspace_id, created_at FROM pa_routing_decisions WHERE assistant_id = ?
		ORDER BY created_at DESC, rowid DESC LIMIT ?`, assistantID, limit)
	if err != nil {
		return nil, fmt.Errorf("list personal agent routing decisions: %w", err)
	}
	defer rows.Close()
	decisions := []store.PersonalAgentRoutingDecision{}
	for rows.Next() {
		var decision store.PersonalAgentRoutingDecision
		var candidates string
		if err := rows.Scan(&decision.ID, &decision.UserID, &decision.AssistantID, &decision.SessionID, &decision.InputID, &decision.Request,
			&decision.RequestClass, &decision.Target, &decision.WorkspaceID, &decision.Confidence, &candidates,
			&decision.Corrected, &decision.CorrectedWorkspaceID, &decision.CreatedAt); err != nil {
			return nil, err
		}
		if err := json.Unmarshal([]byte(candidates), &decision.Candidates); err != nil {
			return nil, fmt.Errorf("routing decision candidates: %w", err)
		}
		decisions = append(decisions, decision)
	}
	return decisions, rows.Err()
}

// assistantSessions selects the assistant's own conversations: sessions
// in its workspace no session started (its tasks' are in pa_tasks).
var assistantSessions = `SELECT id FROM agent_sessions WHERE workspace_id = ? AND parent_session_id = ''
	AND COALESCE(json_extract(payload_json, '$.source'), '') NOT IN ` + store.SQLStringList(store.SessionSourceDigest, store.SessionSourceVerification)

// personalAgentActiveSessionsSQL starts from the few active sessions (the
// partial status indexes) and keeps the assistant's: starting from its
// workspace's top-level sessions read every one of them, every 5 s for each
// assistant (drainRunControls, DEV-395).
var personalAgentActiveSessionsSQL = `SELECT id FROM agent_sessions WHERE (status IN ('running','blocked') OR status = 'queued')
		AND ((workspace_id = ?1 AND +parent_session_id = ''
			AND COALESCE(json_extract(payload_json, '$.source'), '') NOT IN ` + store.SQLStringList(store.SessionSourceDigest, store.SessionSourceVerification) + `)
		OR id IN (SELECT session_id FROM pa_tasks WHERE assistant_id = ?2 AND session_id != ''))
		ORDER BY created_at`

func (s *Store) PersonalAgentActiveSessions(ctx context.Context, agent store.PersonalAgent) ([]string, error) {
	rows, err := s.reader().QueryContext(ctx, personalAgentActiveSessionsSQL, agent.WorkspaceID, agent.ID)
	if err != nil {
		return nil, fmt.Errorf("list the assistant's active sessions: %w", err)
	}
	defer rows.Close()
	ids := []string{}
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		ids = append(ids, id)
	}
	return ids, rows.Err()
}

// latestTaskForSession is the newest task of the assistant's session.
func latestTaskForSession(ctx context.Context, db dbExecutor, assistantID, sessionID string) (store.PersonalAgentTask, error) {
	rowID, found, err := timeEdgeRowID(ctx, db, "pa_tasks", "created_at", "assistant_id = ? AND session_id = ?", []any{assistantID, sessionID}, true)
	if err != nil {
		return store.PersonalAgentTask{}, err
	}
	if !found {
		return store.PersonalAgentTask{}, store.ErrNotFound
	}
	return scanTask(db.QueryRowContext(ctx, `SELECT `+taskColumns+` FROM pa_tasks WHERE rowid = ?`, rowID))
}
