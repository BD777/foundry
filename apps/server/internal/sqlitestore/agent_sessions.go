package sqlitestore

import (
	"cmp"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/google/uuid"

	"github.com/foundry-dev/foundry/apps/server/internal/personalagent/flow"
	"slices"
	"strings"
	"sync/atomic"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// agentSessionSummarySQL reads a session without its events;
// agentSessionSlimSQL also leaves out its answer and the context handed to
// its first input, which lists and session reads never show.
const (
	agentSessionSummarySQL = `json_set(json_remove(payload_json, '$.events'), '$.lastActivityAt', updated_at, '$.createdAt', created_at)`
	agentSessionSlimSQL    = `json_set(json_remove(payload_json, '$.events', '$.response', '$.input.importedContext', '$.input.profileTransitionNote'), '$.lastActivityAt', updated_at, '$.createdAt', created_at)`
)

func (s *Store) ListAgentSessions(ctx context.Context, workspaceID string) ([]store.AgentSession, error) {
	sessions, err := s.listAgentSessions(ctx, workspaceID)
	if err != nil {
		return nil, err
	}
	for index := range sessions {
		if err := s.attachAgentSessionEvents(ctx, &sessions[index]); err != nil {
			return nil, err
		}
	}
	return sessions, nil
}

func (s *Store) ListAgentSessionSummaries(ctx context.Context, workspaceID string) ([]store.AgentSession, error) {
	sessions, err := s.ListArchivedSessions(ctx, workspaceID, "exclude")
	if err != nil {
		return nil, err
	}
	for index := range sessions {
		sessions[index].Input.ImportedContext = ""
		sessions[index].Input.ProfileTransitionNote = ""
		sessions[index].Response = ""
		sessions[index].Error = ""
		sessions[index].Events = nil
	}
	return sessions, nil
}

// RecentAccountSessions keeps the same window as ListAgentSessionSummaries.
// Account selection needs dates and profile IDs, without decoding transcripts
// or loading archive metadata for every recent session.
func (s *Store) RecentAccountSessions(ctx context.Context, workspaceID string) ([]store.AgentSession, error) {
	return listJSON[store.AgentSession](ctx, s.reader(), `
		SELECT json_object('status', json_extract(payload_json,'$.status'),
			'source', json_extract(payload_json,'$.source'),
			'profileId', json_extract(payload_json,'$.profileId'),
			'createdByUserId', json_extract(payload_json,'$.createdByUserId'),
			'activityAt', json_extract(payload_json,'$.activityAt'),
			'completedAt', json_extract(payload_json,'$.completedAt'),
			'startedAt', json_extract(payload_json,'$.startedAt'))
		FROM agent_sessions WHERE workspace_id = ? AND `+visibleAgentSessionSQL+`
			AND (COALESCE(json_extract(payload_json,'$.source'),'') NOT IN `+store.PromptOnlySessionSourcesSQL+`
				OR status IN `+store.ActiveSessionStatusesSQL+`)
			AND NOT `+archivedSessionSQL+` ORDER BY activity_at DESC,id DESC LIMIT 80`, workspaceID)
}

// ListAgentSessionThread returns one complete, ordered transcript snapshot.
// The id may identify either the thread itself or any session within it.
func (s *Store) ListAgentSessionThread(ctx context.Context, workspaceID string, id string) ([]store.AgentSession, error) {
	sessions, resolvedWorkspaceID, resolvedThreadID, err := s.listAgentSessionThreadRecords(ctx, workspaceID, id)
	if err != nil {
		return nil, err
	}
	if err := s.attachAgentSessionThreadEvents(ctx, sessions, resolvedWorkspaceID, resolvedThreadID); err != nil {
		return nil, err
	}
	return sessions, nil
}

// ListAgentSessionThreadRecords is ListAgentSessionThread without events:
// a windowed read attaches each session's own (AgentSessionEventWindow).
func (s *Store) ListAgentSessionThreadRecords(ctx context.Context, workspaceID string, id string) ([]store.AgentSession, error) {
	sessions, _, _, err := s.listAgentSessionThreadRecords(ctx, workspaceID, id)
	return sessions, err
}

func (s *Store) listAgentSessionThreadRecords(ctx context.Context, workspaceID string, id string) ([]store.AgentSession, string, string, error) {
	id = strings.TrimSpace(id)
	workspaceID = strings.TrimSpace(workspaceID)
	if id == "" {
		return nil, "", "", errors.New("agent session thread id is required")
	}

	query := `SELECT workspace_id, id FROM agent_sessions WHERE id = ? AND ` + visibleAgentSessionSQL
	args := []any{id}
	if workspaceID != "" {
		query += ` AND workspace_id = ?`
		args = append(args, workspaceID)
	}

	var resolvedWorkspaceID string
	var resolvedThreadID string
	if err := s.reader().QueryRowContext(ctx, query, args...).Scan(&resolvedWorkspaceID, &resolvedThreadID); err != nil {
		return nil, "", "", err
	}

	sessions, err := listJSON[store.AgentSession](ctx, s.reader(), `SELECT `+agentSessionSummarySQL+`
		FROM agent_sessions
		WHERE workspace_id = ? AND id = ?`, resolvedWorkspaceID, resolvedThreadID)
	if err != nil {
		return nil, "", "", err
	}
	for i := range sessions {
		if err = s.attachArchiveSession(ctx, &sessions[i]); err != nil {
			return nil, "", "", err
		}
	}
	return sessions, resolvedWorkspaceID, resolvedThreadID, nil
}

// ListIssueExecutionRecords returns the Issue's latest limit executions
// (its issue_execution sessions) without events, oldest first.
func (s *Store) ListIssueExecutionRecords(ctx context.Context, workspaceID string, issueID string, limit int) ([]store.AgentSession, error) {
	sessions, err := listJSON[store.AgentSession](ctx, s.reader(), `SELECT `+agentSessionSummarySQL+`
		FROM agent_sessions
		WHERE workspace_id = ? AND json_extract(payload_json, '$.issueId') = ?
		AND json_extract(payload_json, '$.role') = ?
		ORDER BY created_at DESC, id DESC LIMIT ?`, workspaceID, issueID, store.AgentSessionRoleIssueExecution, limit)
	if err != nil {
		return nil, err
	}
	slices.Reverse(sessions)
	return sessions, nil
}

func (s *Store) attachAgentSessionThreadEvents(ctx context.Context, sessions []store.AgentSession, workspaceID string, threadID string) error {
	events, err := listSessionEventsChronologically(ctx, s.reader(), `SELECT event.id, event.session_id, event.level, event.created_at, event.payload_json
		FROM agent_session_events AS event
		JOIN agent_sessions AS session ON session.id = event.session_id
		WHERE session.workspace_id = ? AND session.id = ?`, workspaceID, threadID)
	if err != nil {
		return err
	}
	sessionIndexes := make(map[string]int, len(sessions))
	for index := range sessions {
		sessions[index].Events = []store.AgentSessionEvent{}
		sessionIndexes[sessions[index].ID] = index
	}
	for _, event := range events {
		index, ok := sessionIndexes[event.SessionID]
		if !ok {
			continue
		}
		sessions[index].Events = append(sessions[index].Events, event)
	}
	return nil
}

func (s *Store) listAgentSessions(ctx context.Context, workspaceID string) ([]store.AgentSession, error) {
	var sessions []store.AgentSession
	var err error
	if workspaceID != "" {
		sessions, err = listJSON[store.AgentSession](ctx, s.reader(), `SELECT `+agentSessionSummarySQL+` FROM agent_sessions WHERE workspace_id = ? AND (COALESCE(json_extract(payload_json, '$.source'), '') NOT IN `+store.PromptOnlySessionSourcesSQL+` OR status IN `+store.ActiveSessionStatusesSQL+`) AND `+visibleAgentSessionSQL+` AND NOT `+archivedSessionSQL+` ORDER BY activity_at DESC, id DESC LIMIT 80`, workspaceID)
	} else {
		sessions, err = listJSON[store.AgentSession](ctx, s.reader(), `SELECT `+agentSessionSummarySQL+` FROM agent_sessions WHERE (COALESCE(json_extract(payload_json, '$.source'), '') NOT IN `+store.PromptOnlySessionSourcesSQL+` OR status IN `+store.ActiveSessionStatusesSQL+`) AND `+visibleAgentSessionSQL+` AND NOT `+archivedSessionSQL+` ORDER BY activity_at DESC, id DESC LIMIT 80`)
	}
	if err != nil {
		return nil, err
	}
	for i := range sessions {
		if e := s.attachArchiveSession(ctx, &sessions[i]); e != nil {
			return nil, e
		}
	}
	return sessions, nil
}

// UnsettledAgentSessionsOnDevice returns summaries of the device's queued,
// running and blocked sessions in every workspace, oldest first.
func (s *Store) UnsettledAgentSessionsOnDevice(ctx context.Context, deviceID string) ([]store.AgentSession, error) {
	sessions, err := listJSON[store.AgentSession](ctx, s.reader(), `SELECT `+agentSessionSummarySQL+` FROM agent_sessions WHERE device_id = ? AND status IN `+store.ActiveSessionStatusesSQL+` AND `+visibleAgentSessionSQL+` ORDER BY created_at`, deviceID)
	if err != nil {
		return nil, err
	}
	for index := range sessions {
		sessions[index].Input.ImportedContext = ""
		sessions[index].Response = ""
		sessions[index].Events = nil
	}
	return sessions, nil
}

// QueuedAgentSessions returns summaries of every queued session, oldest
// first, read through idx_agent_sessions_queued.
func (s *Store) QueuedAgentSessions(ctx context.Context) ([]store.AgentSession, error) {
	sessions, err := listJSON[store.AgentSession](ctx, s.reader(), `SELECT `+agentSessionSummarySQL+` FROM agent_sessions WHERE status = 'queued' AND `+visibleAgentSessionSQL+` ORDER BY created_at`)
	if err != nil {
		return nil, err
	}
	for index := range sessions {
		sessions[index].Input.ImportedContext = ""
		sessions[index].Response = ""
		sessions[index].Events = nil
	}
	return sessions, nil
}

// AddQueuedSessionNotice stores a notice the server writes on a waiting
// session (not a device's event) once, and only while the session still
// waits on that input: an event with its id already stored stays.
func (s *Store) AddQueuedSessionNotice(ctx context.Context, event store.AgentSessionEvent, inputID string) (bool, error) {
	now := time.Now().UTC()
	if at, err := time.Parse(time.RFC3339Nano, event.At); err == nil {
		now = at.UTC()
	}
	event.At = formatTime(now)
	payload, err := encodeSessionEvent(event, event.At)
	if err != nil {
		return false, err
	}
	result, err := s.conn().ExecContext(ctx, `INSERT INTO agent_session_events
		(id, session_id, level, payload_json, created_at, state_key)
		SELECT ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM agent_sessions WHERE id = ? AND status = 'queued'
			AND COALESCE(json_extract(payload_json, '$.input.id'), '') = ?)
		ON CONFLICT(id) DO NOTHING`,
		event.ID, event.SessionID, event.Level, payload, formatTime(now), store.SessionStateKey(event), event.SessionID, strings.TrimSpace(inputID))
	if err != nil {
		return false, fmt.Errorf("add agent session notice: %w", err)
	}
	added, err := result.RowsAffected()
	if err != nil {
		return false, fmt.Errorf("check agent session notice: %w", err)
	}
	return added > 0, nil
}

// ActiveAgentSessions returns summaries of every running or blocked session,
// oldest first, read through idx_agent_sessions_active.
func (s *Store) ActiveAgentSessions(ctx context.Context) ([]store.AgentSession, error) {
	sessions, err := listJSON[store.AgentSession](ctx, s.reader(), `SELECT `+agentSessionSummarySQL+` FROM agent_sessions WHERE status IN ('running','blocked') AND `+visibleAgentSessionSQL+` ORDER BY created_at`)
	if err != nil {
		return nil, err
	}
	for index := range sessions {
		sessions[index].Input.ImportedContext = ""
		sessions[index].Response = ""
		sessions[index].Events = nil
	}
	return sessions, nil
}

func (s *Store) GetAgentSession(ctx context.Context, id string) (store.AgentSession, error) {
	session, err := s.GetAgentSessionRecord(ctx, id)
	if err != nil {
		return store.AgentSession{}, err
	}
	if err := s.attachAgentSessionEvents(ctx, &session); err != nil {
		return store.AgentSession{}, err
	}
	return session, nil
}

// GetAgentSessionRecord loads the session row alone. A long chat has
// thousands of events; transitions and replies never need them.
func (s *Store) GetAgentSessionRecord(ctx context.Context, id string) (store.AgentSession, error) {
	value, err := getJSON[store.AgentSession](ctx, s.conn(), `SELECT `+agentSessionSummarySQL+` FROM agent_sessions WHERE id = ? AND `+visibleAgentSessionSQL, id)
	if err == nil {
		err = s.attachArchiveSession(ctx, &value)
	}
	return value, err
}

// Routing a daemon request needs identity and status, not the entire transcript.
func (s *Store) GetAgentSessionSummary(ctx context.Context, id string) (store.AgentSession, error) {
	value, err := getJSON[store.AgentSession](ctx, s.reader(), `SELECT `+agentSessionSlimSQL+` FROM agent_sessions WHERE id = ? AND `+visibleAgentSessionSQL, id)
	if err == nil {
		err = s.attachArchiveSession(ctx, &value)
	}
	return value, err
}

// GetAgentSessionSummaries answers GetAgentSessionSummary for each id at
// once, by id; a session that is not there or was deleted is left out. It
// costs one read of the sessions and, per workspace they are in, one of
// their archive markers and one of their native targets, however many ids a
// list names: a read per row filled the read pool (pending items).
func (s *Store) GetAgentSessionSummaries(ctx context.Context, ids []string) (map[string]store.AgentSession, error) {
	found := make(map[string]store.AgentSession, len(ids))
	if len(ids) == 0 {
		return found, nil
	}
	listed, err := json.Marshal(ids)
	if err != nil {
		return nil, err
	}
	sessions, err := listJSON[store.AgentSession](ctx, s.reader(), `SELECT `+agentSessionSlimSQL+` FROM agent_sessions WHERE id IN (SELECT value FROM json_each(?)) AND `+visibleAgentSessionSQL, string(listed))
	if err != nil {
		return nil, err
	}
	batch := s.newArchiveInfoBatch()
	byWorkspace := map[string][]store.AgentSession{}
	for _, session := range sessions {
		byWorkspace[session.WorkspaceID] = append(byWorkspace[session.WorkspaceID], session)
	}
	for workspaceID, inWorkspace := range byWorkspace {
		if err := batch.preload(ctx, workspaceID, inWorkspace); err != nil {
			return nil, err
		}
	}
	for _, session := range sessions {
		archive, err := batch.info(ctx, session.WorkspaceID, session.ID, session.Provider, session.NativeSessionID)
		if err != nil {
			return nil, err
		}
		session.SetArchive(archive)
		found[session.ID] = session
	}
	return found, nil
}

// AgentSessionDeviceID is the device a session runs on, read alone: a
// check of who may report on the session needs nothing else of it.
func (s *Store) AgentSessionDeviceID(ctx context.Context, id string) (string, error) {
	var deviceID string
	err := s.reader().QueryRowContext(ctx, `SELECT device_id FROM agent_sessions WHERE id = ? AND `+visibleAgentSessionSQL, id).Scan(&deviceID)
	if errors.Is(err, sql.ErrNoRows) {
		return "", store.ErrNotFound
	}
	return deviceID, err
}

func (s *Store) CreateAgentSession(ctx context.Context, input store.CreateAgentSessionInput) (store.AgentSession, error) {
	session, _, err := s.CreateAgentSessionAdopting(ctx, input)
	return session, err
}

func (s *Store) CreateAgentSessionAdopting(ctx context.Context, input store.CreateAgentSessionInput) (store.AgentSession, string, error) {
	var result store.AgentSession
	var adoptedChatID string
	err := s.withTx(ctx, func(tx *Store) error {
		var err error
		result, adoptedChatID, err = tx.createAgentSession(ctx, input)
		if err == nil && input.TrackNewChat != nil {
			_, err = tx.trackNewChat(ctx, result, *input.TrackNewChat)
		}
		return err
	})
	if err != nil && input.TrackNewChat != nil {
		// The transaction rolled back the session along with the association.
		return store.AgentSession{}, "", err
	}
	return result, adoptedChatID, err
}

func (s *Store) createAgentSession(ctx context.Context, input store.CreateAgentSessionInput) (store.AgentSession, string, error) {
	if err := s.checkPARunInput(ctx, input.CreatedByUserID, input.InputID, input.ExecutionBudget, store.IsFoundryOwnedSource(input.Source)); err != nil {
		return store.AgentSession{}, "", err
	}
	if err := s.checkPAOperationInput(ctx, input.PersonalAgentOperationID, input.PersonalAgentOperationRevision, input.CreatedByUserID, input.WorkspaceID, input.InputID); err != nil {
		return store.AgentSession{}, "", err
	}
	start, err := s.checkSessionStart(ctx, input)
	if err != nil {
		return store.AgentSession{}, "", err
	}
	if err := s.checkPAContextPatchFence(ctx, start.agent.WorkspaceID); err != nil {
		return store.AgentSession{}, "", err
	}
	now := time.Now().UTC()
	inputID, err := s.sessionInputID(ctx, input.InputID)
	if err != nil {
		return store.AgentSession{}, "", err
	}
	session := start.record(newSessionID(now), inputID, now)
	adoptedChatID, err := s.bindNativeSession(ctx, &session, input, now)
	if err != nil {
		return store.AgentSession{}, "", err
	}
	if err := s.saveAgentSession(ctx, session, now, now); err != nil {
		return store.AgentSession{}, "", err
	}
	if err := s.recordSessionInput(ctx, session.ID, session.Input, now); err != nil {
		return store.AgentSession{}, "", err
	}
	// A session working inside an Issue belongs to that Issue and is listed
	// there; it gets no Chats group, which would only ever stay empty.
	if start.parent.ID != "" && start.parent.WorkspaceID == session.WorkspaceID && session.IssueID == "" {
		createdGroupID, created, err := s.placeChildWithParent(ctx, start.parent, session.ID)
		if err != nil {
			return store.AgentSession{}, "", err
		}
		if created {
			session.CreatedGroupID = createdGroupID
			if err := s.saveAgentSession(ctx, session, now, now); err != nil {
				return store.AgentSession{}, "", err
			}
		}
	}
	return session, adoptedChatID, nil
}

// sessionStart is a new session's request once checked: what its record is
// built from.
type sessionStart struct {
	input       store.CreateAgentSessionInput
	prompt      string
	attachments []store.ChatAttachment
	annotations []store.SessionInputAnnotation
	agent       store.AgentProjection
	source      string
	parent      store.AgentSession
	issueID     string
}

// checkSessionStart resolves the agent a new session runs on and checks
// the request against the store: the agent's device, the parent's lineage,
// the chat it continues and the Issue it works in.
func (s *Store) checkSessionStart(ctx context.Context, input store.CreateAgentSessionInput) (sessionStart, error) {
	prompt := strings.TrimSpace(input.Prompt)
	attachments := store.NormalizeChatAttachments(input.Attachments)
	annotations := store.NormalizeSessionInputAnnotations(input.Annotations)
	if prompt == "" && len(attachments) == 0 {
		return sessionStart{}, errors.New("agent session prompt is required")
	}
	agent, err := s.resolveSessionAgent(ctx, input)
	if err != nil {
		return sessionStart{}, err
	}
	// A request's provider must match the identity the server resolved; it is
	// never allowed to route a claude prompt onto a codex profile (or vice
	// versa). Persisted daemon agents already carry their provider the same
	// way, so this is identity confirmation, not client-trusted input.
	if input.Provider != "" && agent.Provider != input.Provider {
		return sessionStart{}, store.ErrNotFound
	}
	if err := s.assertDeviceNotRemoved(ctx, agent.DeviceID); err != nil {
		return sessionStart{}, err
	}
	source := agentSessionSource(input.Source)
	parent, err := s.sessionParent(ctx, agent.WorkspaceID, strings.TrimSpace(input.ParentSessionID), source)
	if err != nil {
		return sessionStart{}, err
	}
	if store.IsPromptOnlySessionSource(source) && (input.NativeSessionID != "" || input.ChatID != "" || input.ForkSessionID != "" || input.ImportedContext != "" || input.ProfileTransitionNote != "" || len(input.Attachments) > 0 || len(input.Annotations) > 0) {
		return sessionStart{}, errors.New("naming and digest sessions must start independent, without inherited context")
	}
	if input.NativeSessionID != "" {
		a, e := s.archiveInfo(ctx, agent.WorkspaceID, "", agent.Provider, strings.TrimSpace(input.NativeSessionID))
		if e != nil {
			return sessionStart{}, e
		}
		if a.ArchivedAt != "" {
			return sessionStart{}, store.ErrSessionArchived
		}
	}
	deleted, err := s.chatDeleted(ctx, agent.WorkspaceID, "", agent.Provider, strings.TrimSpace(input.NativeSessionID))
	if err != nil {
		return sessionStart{}, err
	}
	if deleted {
		return sessionStart{}, store.ErrNotFound
	}
	issueID := strings.TrimSpace(input.IssueID)
	if err := s.checkSessionIssue(ctx, issueID, agent.WorkspaceID); err != nil {
		return sessionStart{}, err
	}
	return sessionStart{
		input:       input,
		prompt:      prompt,
		attachments: attachments,
		annotations: annotations,
		agent:       agent,
		source:      source,
		parent:      parent,
		issueID:     issueID,
	}, nil
}

// agentSessionSource is the source a session records; anything unknown is
// a chat.
func agentSessionSource(requested string) string {
	source := strings.TrimSpace(requested)
	switch source {
	case store.SessionSourceDiagnostic, store.SessionSourceNaming, store.SessionSourceAgent, store.SessionSourceVerification, store.SessionSourceDigest:
		return source
	}
	return store.SessionSourceChat
}

// sessionParent is the parent a new session names, if any, checked for
// lineage depth and fan-out.
//
// Lineage: a parent must be a visible session in the same workspace the
// request resolves to, except that an agent may start a session, a
// verifier included, in another workspace its token reaches (authorized
// before the store is called). The automatic group placement happens in
// this same transaction once the child row exists, and only within one
// workspace's layout.
func (s *Store) sessionParent(ctx context.Context, workspaceID string, parentID string, source string) (store.AgentSession, error) {
	agentStarted := source == store.SessionSourceAgent || source == store.SessionSourceVerification
	parent, err := s.validateParentSession(ctx, workspaceID, parentID, agentStarted)
	if err != nil {
		return store.AgentSession{}, err
	}
	if parent.ID == "" {
		return parent, nil
	}
	depth, err := s.SessionLineageDepth(ctx, parent.ID)
	if err != nil {
		return store.AgentSession{}, err
	}
	if depth >= maxAgentSessionLineageDepth {
		return store.AgentSession{}, store.ErrAgentLineageTooDeep
	}
	activeChildren, err := s.CountActiveAgentChildren(ctx, parent.ID)
	if err != nil {
		return store.AgentSession{}, err
	}
	if activeChildren >= maxActiveAgentChildrenPerParent {
		return store.AgentSession{}, store.ErrAgentFanOutLimit
	}
	return parent, nil
}

// checkSessionIssue: a worktree-backed session requires a live candidate
// environment: the Issue must belong to the same workspace and be past
// contract start.
func (s *Store) checkSessionIssue(ctx context.Context, issueID string, workspaceID string) error {
	if issueID == "" {
		return nil
	}
	issue, err := s.GetIssue(ctx, issueID)
	if err != nil {
		return store.ErrIssueEnvironmentUnavailable
	}
	if issue.WorkspaceID != workspaceID {
		return store.ErrIssueEnvironmentUnavailable
	}
	switch issue.Status {
	case "in_progress", "blocked", "verifying":
		return nil
	default:
		return store.ErrIssueEnvironmentUnavailable
	}
}

// record is the new session's row, queued with its first input.
func (start sessionStart) record(id string, inputID string, now time.Time) store.AgentSession {
	input := start.input
	titleInput := start.prompt
	if title := strings.TrimSpace(input.Title); title != "" {
		titleInput = title
	}
	if titleInput == "" && len(start.attachments) > 0 {
		titleInput = start.attachments[0].Name
		if len(start.attachments) > 1 {
			titleInput = fmt.Sprintf("%s + %d files", titleInput, len(start.attachments)-1)
		}
	}
	createdBy := input.CreatedByUserID
	if createdBy == "" {
		createdBy = start.parent.CreatedByUserID
	}
	session := store.AgentSession{
		CreatedByUserID:           createdBy,
		ID:                        id,
		WorkspaceID:               start.agent.WorkspaceID,
		AgentID:                   start.agent.ID,
		DeviceID:                  start.agent.DeviceID,
		Provider:                  start.agent.Provider,
		ProfileID:                 start.agent.ProfileID,
		ProfileFingerprint:        start.agent.ProfileFingerprint,
		ProfileLabel:              start.agent.ProfileLabel,
		Source:                    start.source,
		ParentSessionID:           start.parent.ID,
		IssueID:                   start.issueID,
		WorkspaceAccess:           input.WorkspaceAccess,
		Private:                   input.Private,
		Model:                     strings.TrimSpace(input.Model),
		WorkerGroupID:             strings.TrimSpace(input.WorkerGroupID),
		DispatchID:                inputID,
		AntigravityEffort:         strings.TrimSpace(input.AntigravityEffort),
		AntigravityPermissionMode: strings.TrimSpace(input.AntigravityPermissionMode),
		ClaudeEffort:              strings.TrimSpace(input.ClaudeEffort),
		ClaudePermissionMode:      strings.TrimSpace(input.ClaudePermissionMode),
		CodexReasoningEffort:      strings.TrimSpace(input.CodexReasoningEffort),
		CodexSandboxMode:          strings.TrimSpace(input.CodexSandboxMode),
		CodexApprovalPolicy:       strings.TrimSpace(input.CodexApprovalPolicy),
		CodexSpeed:                strings.TrimSpace(input.CodexSpeed),
		Status:                    "queued",
		Title:                     titleFromInput(titleInput),
		Prompt:                    start.prompt,
		Input: store.SessionInput{
			TaskType:              input.TaskType,
			ModelChoiceReason:     input.ModelChoiceReason,
			ExecutionBudget:       input.ExecutionBudget,
			ID:                    inputID,
			At:                    formatTime(now),
			Prompt:                start.prompt,
			Attachments:           start.attachments,
			Annotations:           start.annotations,
			ProfileTransitionNote: strings.TrimSpace(input.ProfileTransitionNote),
			ImportedContext:       strings.TrimSpace(input.ImportedContext),
			// The session that started it wrote its first message.
			SentBySessionID: start.parent.ID,
			ChannelOrigin:   input.ChannelOrigin,
			InputSource:     input.FirstInputSource(),
		},
		CreatedAt:    formatTime(now),
		CreatedLabel: "just now",
		UpdatedLabel: "queued",
		Events:       []store.AgentSessionEvent{},
	}
	// A verifier's runtime settings are its role's, never the client's, and
	// the record says what its worker runs (worker: session-roles.ts):
	// Claude dontAsk with the tools its role pre-approves; Codex with full
	// access and no approvals, because Codex's own sandbox cannot nest
	// inside the verifier's. That outer sandbox keeps the workspace
	// read-only for the whole process (worker: verification-session.ts).
	if start.source == store.SessionSourceVerification {
		session.ClaudePermissionMode = "dontAsk"
		session.CodexSandboxMode = "danger-full-access"
		session.CodexApprovalPolicy = "never"
	}
	return session
}

// lastSessionIDNanos is the number in the last session id handed out.
var lastSessionIDNanos atomic.Int64

// newSessionID is sess_<now in Unix nanoseconds>, moved past the last id
// handed out, so sessions created within one clock tick get distinct ids
// that still sort by creation.
func newSessionID(now time.Time) string {
	for {
		last := lastSessionIDNanos.Load()
		next := max(now.UnixNano(), last+1)
		if lastSessionIDNanos.CompareAndSwap(last, next) {
			return fmt.Sprintf("sess_%d", next)
		}
	}
}

// newSessionInputID is a UUIDv7: Claude accepts it as the native user
// message uuid, and ids sort by time, which keeps artifact order.
func newSessionInputID() string { return uuid.Must(uuid.NewV7()).String() }

// sessionInputID is the id a new input gets: the one its sender chose (a
// queued message's), unless a session already recorded that input.
func (s *Store) sessionInputID(ctx context.Context, requested string) (string, error) {
	requested = strings.TrimSpace(requested)
	if requested == "" {
		return newSessionInputID(), nil
	}
	var recorded bool
	if err := s.conn().QueryRowContext(ctx, `SELECT EXISTS (SELECT 1 FROM agent_session_events WHERE id = ?)`, store.SessionInputEventID(requested)).Scan(&recorded); err != nil {
		return "", err
	}
	if recorded {
		return "", store.ErrSessionInputExists
	}
	return requested, nil
}

// recordSessionInput writes the input into the session's transcript.
func (s *Store) recordSessionInput(ctx context.Context, sessionID string, input store.SessionInput, now time.Time) error {
	// Central gate also covers Issue execution and clarification inputs, which
	// do not enter through CreateAgentSession. Their enclosing transaction rolls
	// the session row back together with the refused input.
	var workspaceID string
	if err := s.reader().QueryRowContext(ctx, `SELECT workspace_id FROM agent_sessions WHERE id=?`, sessionID).Scan(&workspaceID); err != nil {
		return err
	}
	if err := s.checkPAContextPatchFence(ctx, workspaceID); err != nil {
		return err
	}

	if budget := input.ExecutionBudget; budget != nil {
		var user string
		if e := s.reader().QueryRowContext(ctx, `SELECT COALESCE(json_extract(payload_json,'$.createdByUserId'),'') FROM agent_sessions WHERE id=?`, sessionID).Scan(&user); e != nil {
			return e
		}
		snap, e := s.RunSnapshotForUser(ctx, user, budget.SnapshotID)
		if e != nil {
			return e
		}
		if e = s.BindPersonalAgentRunSnapshot(ctx, snap.AssistantID, snap.ID, sessionID); e != nil {
			return e
		}
		if _, e = s.EnsurePersonalAgentRunControl(ctx, store.PersonalAgentRunControl{ID: flow.Key("parctl", sessionID, input.ID), UserID: user, AssistantID: snap.AssistantID, SessionID: sessionID, InputID: input.ID, SnapshotID: snap.ID, Role: snap.Role}); e != nil {
			return e
		}
	}
	if input.At == "" {
		input.At = formatTime(now)
	}
	if err := s.recordSessionModelInput(ctx, sessionID, input); err != nil {
		return err
	}
	for index, event := range store.SessionInputEvents(sessionID, input) {
		// Distinct creation times keep the boundary ahead of the message.
		if err := s.saveAgentSessionEvent(ctx, event, now.Add(time.Duration(index)*time.Microsecond)); err != nil {
			return err
		}
	}
	return nil
}

// recordInputAnswer keeps the answer to the current input in the transcript.
// Streaming runtimes already wrote it as events; other paths (custom command
// profiles, CLI fallbacks) only report it on completion, and Response is
// cleared by the next input.
func (s *Store) recordInputAnswer(ctx context.Context, session store.AgentSession, now time.Time) error {
	answer := strings.TrimSpace(session.Response)
	if answer == "" || session.Input.ID == "" {
		return nil
	}
	answered, err := s.inputAnswered(ctx, session.ID, session.Input.ID, answer)
	if err != nil || answered {
		return err
	}
	return s.saveAgentSessionEvent(ctx, store.AgentSessionEvent{
		ID: store.SessionInputAnswerEventID(session.Input.ID), SessionID: session.ID, At: formatTime(now),
		Label: store.EventLabelResponseStream, Detail: answer, Level: "info",
	}, now)
}

// inputAnswered reports whether the session's events since its input hold
// answer, read newest first up to the input. It runs inside the writer's
// transaction, so it reads no further: only rows created at or after the
// input's own (the rows the order puts ahead of it). Only when that row is
// missing, or does not end the walk, are the older events read too.
func (s *Store) inputAnswered(ctx context.Context, sessionID, inputID, answer string) (bool, error) {
	var since string
	err := s.conn().QueryRowContext(ctx, `SELECT created_at FROM agent_session_events WHERE id = ? AND session_id = ?`,
		store.SessionInputEventID(inputID), sessionID).Scan(&since)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return false, fmt.Errorf("find session input event: %w", err)
	}
	decided, answered := false, false
	visit := func(event store.AgentSessionEvent) (bool, error) {
		switch {
		case event.ID == store.SessionInputEventID(inputID):
			decided = true
		case event.Message != nil && event.Message.Kind == "assistant" && strings.TrimSpace(event.Message.Text) == answer,
			event.Label == store.EventLabelResponseStream && (event.Metadata == nil || event.Metadata.TaskID == "") && strings.TrimSpace(event.Detail) == answer:
			decided, answered = true, true
		}
		return !decided, nil
	}
	if err == nil {
		if err := eventsNewestFirst(ctx, s.conn(), sessionID, "", since, visit); err != nil || decided {
			return answered, err
		}
	}
	return answered, eventsNewestFirst(ctx, s.conn(), sessionID, "", "", visit)
}

// Chunk sizes, in events, of eventsNewestFirst's reads.
const (
	firstEventChunk = 512
	maxEventChunk   = 4096
)

// eventsNewestFirst passes visit a session's events created
// at or after since ("" for all), newest first by created_at then id, until
// visit returns false. It reads them in chunks of growing size toward the
// past, each oldest first: a long session costs about the end its caller
// needs, and the disk is read forward, which on a cold cache is several
// times faster than backward. Each chunk ends at a created_at found on the
// covering idx_agent_session_events_session_created, so a chunk holds every
// event of the created_at values it covers. filter narrows the rows (an SQL
// condition; "" for none).
func eventsNewestFirst(ctx context.Context, db dbExecutor, sessionID, filter, since string, visit func(event store.AgentSessionEvent) (bool, error)) error {
	if filter != "" {
		filter = ` AND (` + filter + `)`
	}
	below, bounded := "", false
	for size := firstEventChunk; ; size = min(size*2, maxEventChunk) {
		where := ` WHERE session_id = ? AND created_at >= ?`
		args := []any{sessionID, since}
		if bounded {
			where += ` AND created_at < ?`
			args = append(args, below)
		}
		var from string
		err := db.QueryRowContext(ctx, `SELECT created_at FROM agent_session_events`+where+`
			ORDER BY created_at DESC LIMIT 1 OFFSET ?`, append(args, size-1)...).Scan(&from)
		last := errors.Is(err, sql.ErrNoRows)
		if err != nil && !last {
			return fmt.Errorf("find session event chunk: %w", err)
		}
		if !last {
			where += ` AND created_at >= ?`
			args = append(args, from)
		}
		rows, err := listSessionEventRows(ctx, db, `SELECT `+sessionEventColumns+` FROM agent_session_events`+where+filter+`
			ORDER BY created_at ASC, id ASC`, args...)
		if err != nil {
			return err
		}
		// Decoded as visited: events past where visit stops stay unread.
		for index := len(rows) - 1; index >= 0; index-- {
			event, err := rows[index].decode()
			if err != nil {
				return err
			}
			more, err := visit(event)
			if err != nil || !more {
				return err
			}
		}
		if last {
			return nil
		}
		below, bounded = from, true
	}
}

// SendAgentSessionInput gives an idle session its next input. The session
// returns to queued on its native session for the runtime it now runs on,
// told the turns that ran elsewhere; a runtime it has not run on starts a
// native session told the whole conversation.
func (s *Store) SendAgentSessionInput(ctx context.Context, sessionID string, input store.SendAgentSessionInput) (store.AgentSession, error) {
	var result store.AgentSession
	err := s.withTx(ctx, func(tx *Store) error {
		session, err := tx.GetAgentSessionSummary(ctx, sessionID)
		if err != nil {
			return err
		}
		if session.ArchivedAt != "" {
			return store.ErrSessionArchived
		}
		if err := tx.checkPAContextPatchFence(ctx, session.WorkspaceID); err != nil {
			return err
		}
		if err := tx.checkPARunInput(ctx, session.CreatedByUserID, input.InputID, input.ExecutionBudget, false); err != nil {
			return err
		}
		if err := tx.checkPAOperationInput(ctx, input.PersonalAgentOperationID, input.PersonalAgentOperationRevision, session.CreatedByUserID, session.WorkspaceID, input.InputID); err != nil {
			return err
		}
		if store.IsActiveSessionStatus(session.Status) {
			return store.ErrAgentSessionActive
		}
		if store.IsUtilitySessionSource(session.Source) {
			return errors.New("utility sessions take no further input")
		}
		if session.Role != "" && !session.AcceptsWorkspaceReview(input.SentBySessionID, input.InputSource) {
			return store.ErrSessionControlledByIssue
		}
		prompt := strings.TrimSpace(input.Prompt)
		attachments := store.NormalizeChatAttachments(input.Attachments)
		annotations := store.NormalizeSessionInputAnnotations(input.Annotations)
		if prompt == "" && len(attachments) == 0 {
			return errors.New("agent session prompt is required")
		}
		// Backfill the previous binding on the first post-migration input.
		if session.Input.ID != "" {
			if err := tx.recordSessionModelInput(ctx, sessionID, session.Input); err != nil {
				return err
			}
		}
		if input.AgentID != "" || input.Provider != "" || input.ProfileID != "" {
			agent, err := tx.resolveSessionAgent(ctx, store.CreateAgentSessionInput{
				WorkspaceID: session.WorkspaceID, AgentID: input.AgentID, Provider: input.Provider, ProfileID: input.ProfileID,
			})
			if err != nil {
				return err
			}
			if input.Provider != "" && agent.Provider != input.Provider {
				return store.ErrNotFound
			}
			if err := tx.assertDeviceNotRemoved(ctx, agent.DeviceID); err != nil {
				return err
			}
			next := session
			next.AgentID, next.DeviceID, next.Provider = agent.ID, agent.DeviceID, agent.Provider
			next.ProfileID, next.ProfileFingerprint, next.ProfileLabel = agent.ProfileID, agent.ProfileFingerprint, agent.ProfileLabel
			if !compatibleAgentSessionProfile(session, next) {
				// A model or setting chosen for the previous agent or account
				// may not exist for the new one; it starts from its defaults.
				next.Model = ""
				if next.Provider != session.Provider {
					next.AntigravityEffort, next.AntigravityPermissionMode = "", ""
					next.ClaudeEffort, next.ClaudePermissionMode = "", ""
					next.CodexReasoningEffort, next.CodexSandboxMode, next.CodexApprovalPolicy, next.CodexSpeed = "", "", "", ""
				}
			}
			session = next
		}
		tx.takeSessionChoices(ctx, &session, input.Choices())
		now := time.Now().UTC()
		inputID, err := tx.sessionInputID(ctx, input.InputID)
		if err != nil {
			return err
		}
		previousInputID := session.Input.ID
		session.Input = store.SessionInput{
			TaskType:              cmp.Or(input.TaskType, session.Input.TaskType),
			ModelChoiceReason:     input.ModelChoiceReason,
			ExecutionBudget:       input.ExecutionBudget,
			ID:                    inputID,
			At:                    formatTime(now),
			Prompt:                prompt,
			Attachments:           attachments,
			Annotations:           annotations,
			ProfileTransitionNote: strings.TrimSpace(input.ProfileTransitionNote),
			TimerFire:             input.TimerFire,
			SentBySessionID:       strings.TrimSpace(input.SentBySessionID),
			ChannelOrigin:         input.ChannelOrigin,
			InputSource:           input.InputSourceOf(),
		}
		session.DispatchID = inputID
		// What the native session missed is the server's to tell, never the
		// client's: it alone knows which turns each native session ran.
		missed, err := tx.resumeNativeSession(ctx, &session, previousInputID, session.Input.ID)
		if err != nil {
			return err
		}
		session.Input.ImportedContext = missed
		session.Status = "queued"
		// The previous input's answer is not this one's: a reader of the
		// session must never take it for the current answer.
		session.Response, session.Error, session.BlockedReason, session.AnswerRevision = "", "", "", ""
		session.StartedAt, session.CompletedAt = "", ""
		session.UpdatedLabel = "queued"
		if err := tx.saveAgentSession(ctx, session, time.Time{}, now); err != nil {
			return err
		}
		if err := tx.recordSessionInput(ctx, session.ID, session.Input, now); err != nil {
			return err
		}
		result = session
		return nil
	})
	return result, err
}

// takeSessionChoices makes choices the session's own. A model its worker
// group does not hold takes the session out of the group.
func (s *Store) takeSessionChoices(ctx context.Context, session *store.AgentSession, choices store.SessionChoices) {
	if model := strings.TrimSpace(choices.Model); model != "" {
		session.Model = model
		if !s.workerGroupHoldsMember(ctx, session.WorkerGroupID, session.Provider, session.ProfileID, model) {
			session.WorkerGroupID = ""
		}
	}
	for target, value := range map[*string]string{
		&session.AntigravityEffort:         choices.AntigravityEffort,
		&session.AntigravityPermissionMode: choices.AntigravityPermissionMode,
		&session.ClaudeEffort:              choices.ClaudeEffort, &session.ClaudePermissionMode: choices.ClaudePermissionMode,
		&session.CodexReasoningEffort: choices.CodexReasoningEffort, &session.CodexSandboxMode: choices.CodexSandboxMode,
		&session.CodexApprovalPolicy: choices.CodexApprovalPolicy, &session.CodexSpeed: choices.CodexSpeed,
	} {
		if value = strings.TrimSpace(value); value != "" && session.Source != store.SessionSourceVerification {
			*target = value
		}
	}
}

func (s *Store) SaveSessionChoices(ctx context.Context, sessionID string, choices store.SessionChoices) (store.AgentSession, bool, error) {
	var result store.AgentSession
	changed := false
	err := s.withTx(ctx, func(tx *Store) error {
		session, err := tx.GetAgentSessionRecord(ctx, sessionID)
		if err != nil {
			return err
		}
		result = session
		choices := choices.ChangedFrom(session)
		if choices == (store.SessionChoices{}) {
			return nil
		}
		tx.takeSessionChoices(ctx, &session, choices)
		if err := tx.saveAgentSession(ctx, session, time.Time{}, time.Now().UTC()); err != nil {
			return err
		}
		result, changed = session, true
		return nil
	})
	return result, changed, err
}

func (s *Store) SetSessionBackgroundWait(ctx context.Context, sessionID, since string) (store.AgentSession, bool, error) {
	// Asked at every model request: one that changes nothing takes no write.
	var recorded string
	err := s.reader().QueryRowContext(ctx, `SELECT COALESCE(json_extract(payload_json, '$.backgroundWaitSince'), '') FROM agent_sessions WHERE id = ?`, sessionID).Scan(&recorded)
	if err != nil {
		return store.AgentSession{}, false, fmt.Errorf("read a session's background wait: %w", err)
	}
	if since == "" && recorded == "" {
		return store.AgentSession{}, false, nil
	}
	var session store.AgentSession
	changed := false
	err = s.withTx(ctx, func(tx *Store) error {
		var err error
		if session, err = tx.GetAgentSessionRecord(ctx, sessionID); err != nil {
			return err
		}
		if session.Status != "running" || (session.BackgroundWaitSince == "") == (since == "") {
			return nil
		}
		session.BackgroundWaitSince = since
		if since != "" {
			session.AnswerRevision = session.ID + ":" + since
		}
		changed = true
		return tx.saveAgentSession(ctx, session, time.Time{}, time.Now().UTC())
	})
	return session, changed && err == nil, err
}

// backgroundWaitEventWindow is how many of a session's newest events tell
// whether it waits: only its subagents' reports follow the wait.
const backgroundWaitEventWindow = 400

func (s *Store) UnrecordedBackgroundWaits(ctx context.Context) (map[string]string, error) {
	rows, err := s.reader().QueryContext(ctx, `SELECT session_id, label, created_at FROM (
			SELECT events.session_id, json_extract(events.payload_json, '$.label') AS label, events.created_at,
				ROW_NUMBER() OVER (PARTITION BY events.session_id ORDER BY events.created_at DESC, events.id DESC) AS position
			FROM agent_sessions AS sessions JOIN agent_session_events AS events ON events.session_id = sessions.id
			WHERE sessions.status = 'running' AND sessions.provider = 'claude'
				AND COALESCE(json_extract(sessions.payload_json, '$.backgroundWaitSince'), '') = ''
				AND events.created_at >= COALESCE(json_extract(sessions.payload_json, '$.startedAt'), ''))
		WHERE position <= ? ORDER BY session_id, position`, backgroundWaitEventWindow)
	if err != nil {
		return nil, fmt.Errorf("list sessions waiting for background work: %w", err)
	}
	defer rows.Close()
	waits, decided := map[string]string{}, map[string]bool{}
	for rows.Next() {
		var sessionID, label, at string
		if err := rows.Scan(&sessionID, &label, &at); err != nil {
			return nil, fmt.Errorf("read a session waiting for background work: %w", err)
		}
		if decided[sessionID] {
			continue
		}
		if waiting := label == store.ProcessLabelWaitingBackgroundTasks; waiting || store.ContinuesTurnLabels[label] {
			decided[sessionID] = true
			if waiting {
				waits[sessionID] = at
			}
		}
	}
	return waits, rows.Err()
}

func isTerminalAgentSession(status string) bool {
	return status == "completed" || status == "failed" || status == "canceled"
}

func compatibleAgentSessionProfile(left store.AgentSession, right store.AgentSession) bool {
	if left.Provider != right.Provider {
		return false
	}
	if left.ProfileID != "" && right.ProfileID != "" && left.ProfileID == right.ProfileID {
		return true
	}
	if left.ProfileFingerprint != "" &&
		right.ProfileFingerprint != "" &&
		left.ProfileFingerprint == right.ProfileFingerprint {
		return true
	}
	return false
}

func (s *Store) StartAgentSession(ctx context.Context, id string) (store.AgentSession, error) {
	// Gate and transition in one serialized transaction: if a concurrent
	// RemoveDevice commits first, the queued session must not flip to
	// running on a device that is already disconnected for good.
	var session store.AgentSession
	err := s.withTx(ctx, func(tx *Store) error {
		existing, err := tx.GetAgentSessionRecord(ctx, id)
		if err != nil {
			return err
		}
		if err := tx.assertDeviceNotRemoved(ctx, existing.DeviceID); err != nil {
			return err
		}
		if isTerminalAgentSession(existing.Status) {
			session = existing
			return nil
		}
		if existing.Status == "running" && existing.StartedAt != "" {
			session = existing
			return nil
		}
		now := time.Now().UTC()
		if existing.Status == "queued" {
			// Its input starts now: whatever answer the row still holds
			// belongs to an earlier input.
			existing.Response, existing.Error, existing.AnswerRevision = "", "", ""
		}
		existing.Status = "running"
		existing.BlockedReason = ""
		existing.StartedAt = formatTime(now)
		existing.CompletedAt = ""
		existing.UpdatedLabel = "running"
		if err := tx.saveAgentSession(ctx, existing, time.Time{}, now); err != nil {
			return err
		}
		session = existing
		return nil
	})
	if err != nil {
		return store.AgentSession{}, err
	}
	return session, nil
}

// AppendAgentSessionEvent stores an event at the time it carries, or now
// when it carries none, and moves the session's updated_at (its
// lastActivityAt) to that time: a caller that streams the event before or
// after storing it shows the same time a later read returns.
func (s *Store) AppendAgentSessionEvent(ctx context.Context, event store.AgentSessionEvent) error {
	_, err := s.RecordAgentSessionEvent(ctx, event)
	return err
}

// RecordAgentSessionEvent is AppendAgentSessionEvent reporting whether the
// event changed anything. One the session already holds unchanged, which a
// device sends again when its acknowledgement was late or lost, changes
// nothing: it keeps the time it was first stored, and the session its
// activity; nor does one that would replace a person's input (see
// holdsAgentSessionEvent). An event sent again with new content (a growing
// response keeps its id) is stored as before.
func (s *Store) RecordAgentSessionEvent(ctx context.Context, event store.AgentSessionEvent) (bool, error) {
	now := time.Now().UTC()
	if at, err := time.Parse(time.RFC3339Nano, event.At); err == nil {
		now = at.UTC()
	}
	event.At = formatTime(now)
	stored := false
	err := s.withTx(ctx, func(tx *Store) error {
		held, err := tx.holdsAgentSessionEvent(ctx, event)
		if err != nil || held {
			return err
		}
		stored = true
		result, err := tx.conn().ExecContext(ctx, `UPDATE agent_sessions
			SET payload_json = CASE
					WHEN status IN ('queued', 'running')
					THEN json_set(payload_json, '$.updatedLabel', 'running')
					ELSE payload_json
				END,
				updated_at = ?
			WHERE id = ?`, formatTime(now), event.SessionID)
		if err != nil {
			return fmt.Errorf("touch agent session: %w", err)
		}
		rowsAffected, err := result.RowsAffected()
		if err != nil {
			return fmt.Errorf("check agent session update: %w", err)
		}
		if rowsAffected == 0 {
			return store.ErrNotFound
		}
		if err := tx.saveSessionSchedule(ctx, event); err != nil {
			return err
		}
		return tx.saveAgentSessionEvent(ctx, event, now)
	})
	if err != nil {
		return false, err
	}
	return stored, nil
}

// saveSessionSchedule keeps the session's schedule (AgentSession.Scheduled)
// from a timer snapshot event: the timers its agent holds now.
func (s *Store) saveSessionSchedule(ctx context.Context, event store.AgentSessionEvent) error {
	if event.Metadata == nil || event.Metadata.TimerSnapshot == nil {
		return nil
	}
	previous, err := s.sessionSchedule(ctx, event.SessionID)
	if err != nil {
		return err
	}
	schedule := store.SessionScheduleFromSnapshot(previous, *event.Metadata.TimerSnapshot, event.At)
	if schedule == nil {
		if _, err := s.conn().ExecContext(ctx, `UPDATE agent_sessions SET payload_json = json_remove(payload_json, '$.scheduled') WHERE id = ?`, event.SessionID); err != nil {
			return fmt.Errorf("clear session schedule: %w", err)
		}
		return nil
	}
	encoded, err := encode(schedule)
	if err != nil {
		return err
	}
	if _, err := s.conn().ExecContext(ctx, `UPDATE agent_sessions SET payload_json = json_set(payload_json, '$.scheduled', json(?)) WHERE id = ?`, encoded, event.SessionID); err != nil {
		return fmt.Errorf("save session schedule: %w", err)
	}
	return nil
}

// holdsAgentSessionEvent reports whether what is stored under the event's
// id stays as it is: the same event (whatever time each copy carries), or
// one no device event may replace: a person's input (a late steer named
// after a message the person then sent as an input of its own) or another
// session's event.
func (s *Store) holdsAgentSessionEvent(ctx context.Context, event store.AgentSessionEvent) (bool, error) {
	held, err := getSessionEvent(ctx, s.conn(), `SELECT `+sessionEventColumns+` FROM agent_session_events WHERE id = ?`, event.ID)
	if errors.Is(err, store.ErrNotFound) {
		return false, nil
	}
	if err != nil {
		return false, fmt.Errorf("read agent session event: %w", err)
	}
	if held.SessionID != event.SessionID || held.Label == store.EventLabelUserMessage {
		return true, nil
	}
	// The incoming event, at the stored time, is the same event when
	// nothing else changed.
	event.At = held.At
	incoming, err := encode(event)
	if err != nil {
		return false, err
	}
	stored, err := encode(held)
	if err != nil {
		return false, err
	}
	return incoming == stored, nil
}

// SetAgentSessionNativeSessionID records the native session the worker runs
// the session's current input on.
func (s *Store) SetAgentSessionNativeSessionID(ctx context.Context, sessionID string, nativeSessionID string) (store.AgentSession, error) {
	var result store.AgentSession
	err := s.withTx(ctx, func(tx *Store) error {
		session, err := tx.GetAgentSessionRecord(ctx, sessionID)
		if err != nil {
			return err
		}
		result = session
		nativeSessionID = strings.TrimSpace(nativeSessionID)
		if nativeSessionID == "" {
			return nil
		}
		// Claim and bind the native session without advancing last_input_id yet:
		// if this in-flight turn is canceled or fails before completing, the
		// next turn must still carry its prompt in ImportedContext rather than
		// assuming the native transcript persisted it.
		if err := tx.attachNativeSession(ctx, &session, nativeSessionID, ""); err != nil {
			return err
		}
		if session.NativeSessionID == result.NativeSessionID {
			return nil
		}
		if result.NativeSessionID != "" {
			// Another native session holds none of the old one's timers.
			session.Scheduled = nil
		}
		if err := tx.saveAgentSession(ctx, session, time.Time{}, time.Now().UTC()); err != nil {
			return err
		}
		result = session
		return nil
	})
	return result, err
}

func (s *Store) CompleteAgentSession(ctx context.Context, id string, response string, nativeSessionID string) (store.AgentSession, error) {
	var session store.AgentSession
	err := s.withTx(ctx, func(tx *Store) error {
		var err error
		session, err = tx.completeAgentSession(ctx, id, response, nativeSessionID)
		return err
	})
	return session, err
}

func (s *Store) completeAgentSession(ctx context.Context, id string, response string, nativeSessionID string) (store.AgentSession, error) {
	session, err := s.GetAgentSessionRecord(ctx, id)
	if err != nil {
		return store.AgentSession{}, err
	}
	if isTerminalAgentSession(session.Status) {
		return session, nil
	}
	session.Status = "completed"
	session.Response = strings.TrimSpace(response)
	session.Error = ""
	effectiveNativeID := strings.TrimSpace(nativeSessionID)
	if effectiveNativeID == "" {
		effectiveNativeID = strings.TrimSpace(session.NativeSessionID)
	}
	if err := s.attachNativeSession(ctx, &session, effectiveNativeID, session.Input.ID); err != nil {
		return store.AgentSession{}, err
	}
	settleNativeFork(&session)
	now := time.Now().UTC()
	if session.StartedAt == "" {
		session.StartedAt = formatTime(now)
	}
	session.CompletedAt = formatTime(now)
	session.UpdatedLabel = "completed"
	// A turn that only waited for background work ends with the answer its
	// readers already had.
	if session.Response != "" && (session.BackgroundWaitSince == "" || session.AnswerRevision == "") {
		session.AnswerRevision = session.ID + ":" + session.CompletedAt
	}
	if session.Source == store.SessionSourceNaming && strings.TrimSpace(session.GroupNameTarget) == "" {
		if err := s.completeChatTitleJob(ctx, session); err != nil {
			session.Status = "failed"
			session.Error = err.Error()
			session.UpdatedLabel = "failed"
		}
	}
	if err := s.saveAgentSession(ctx, session, time.Time{}, now); err != nil {
		return store.AgentSession{}, err
	}
	if err := s.recordInputAnswer(ctx, session, now); err != nil {
		return store.AgentSession{}, err
	}
	return session, nil
}

func (s *Store) FailAgentSession(ctx context.Context, id string, message string) (store.AgentSession, error) {
	session, err := s.GetAgentSessionRecord(ctx, id)
	if err != nil {
		return store.AgentSession{}, err
	}
	if isTerminalAgentSession(session.Status) {
		return session, nil
	}
	session.Status = "failed"
	session.Error = strings.TrimSpace(message)
	now := time.Now().UTC()
	if session.StartedAt == "" {
		session.StartedAt = formatTime(now)
	}
	session.CompletedAt = formatTime(now)
	session.UpdatedLabel = "failed"
	if err := s.saveAgentSession(ctx, session, time.Time{}, now); err != nil {
		return store.AgentSession{}, err
	}
	return session, nil
}

func (s *Store) CancelAgentSession(ctx context.Context, id string, message string) (store.AgentSession, error) {
	session, err := s.GetAgentSessionRecord(ctx, id)
	if err != nil {
		return store.AgentSession{}, err
	}
	if isTerminalAgentSession(session.Status) {
		return session, nil
	}
	session.Status = "canceled"
	session.Error = strings.TrimSpace(message)
	now := time.Now().UTC()
	if session.StartedAt == "" {
		session.StartedAt = formatTime(now)
	}
	session.CompletedAt = formatTime(now)
	session.UpdatedLabel = "canceled"
	if err := s.saveAgentSession(ctx, session, time.Time{}, now); err != nil {
		return store.AgentSession{}, err
	}
	return session, nil
}

// BlockAgentSession marks a running session as blocked on a wait condition
// (permission prompt, model rate limit). It stays active: steer/cancel remain
// valid and the daemon still owns the process.
func (s *Store) BlockAgentSession(ctx context.Context, id string, reason string) (store.AgentSession, error) {
	return s.transitionAgentSessionBlocked(ctx, id, strings.TrimSpace(reason), true)
}

// ResumeAgentSession clears the blocked marker back to running.
func (s *Store) ResumeAgentSession(ctx context.Context, id string) (store.AgentSession, error) {
	return s.transitionAgentSessionBlocked(ctx, id, "", false)
}

func (s *Store) transitionAgentSessionBlocked(ctx context.Context, id string, reason string, blocked bool) (store.AgentSession, error) {
	var result store.AgentSession
	err := s.withTx(ctx, func(tx *Store) error {
		session, err := tx.GetAgentSessionRecord(ctx, id)
		if err != nil {
			return err
		}
		if isTerminalAgentSession(session.Status) {
			return store.ErrNotFound
		}
		if blocked {
			if session.Status != "running" && session.Status != "blocked" {
				return store.ErrNotFound
			}
			if reason == "" {
				reason = "waiting"
			}
			session.Status = "blocked"
		} else {
			session.Status = "running"
			reason = ""
		}
		session.BlockedReason = reason
		session.UpdatedLabel = session.Status
		now := time.Now().UTC()
		if err := tx.saveAgentSession(ctx, session, time.Time{}, now); err != nil {
			return err
		}
		result = session
		return nil
	})
	return result, err
}

// workerGroupHoldsMember reports whether the group still holds the session's
// runtime, account and model as one of its members: a switch to another member
// keeps the session in its group, any other model leaves the group.
func (s *Store) workerGroupHoldsMember(ctx context.Context, groupID, runtime, profileID, model string) bool {
	if groupID == "" {
		return false
	}
	group, err := s.GetWorkerGroup(ctx, groupID)
	if err != nil {
		return false
	}
	for _, member := range group.Members {
		if string(member.Runtime) == runtime && member.ProviderID == profileID && member.Model == model {
			return true
		}
	}
	return false
}
