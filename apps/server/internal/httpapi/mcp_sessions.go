package httpapi

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"

	"github.com/foundry-dev/foundry/apps/server/internal/sessions"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
	"github.com/foundry-dev/foundry/apps/server/internal/textcut"
)

// Sessions as the Foundry tools name and list them: a tool that acts on a
// session finds it like inspection does (an id, a link, or a native chat a
// session took over), and lists show each session in one line.

// sessionTarget is the Foundry session a tool names. A session the caller
// cannot read answers not found, like a missing one, so reach is not
// disclosed; a device's native chat can only be read.
func (s *Server) sessionTarget(ctx context.Context, actor Actor, raw, verb string) (store.AgentSession, error) {
	target, err := s.resolveInspectTarget(ctx, actor, raw, false)
	if err != nil {
		return store.AgentSession{}, err
	}
	if target.session == nil {
		return store.AgentSession{}, &statusError{http.StatusBadRequest, errors.New(target.chat.ID + " is a native chat on its device, not a Foundry session: read it with read_context; Foundry cannot " + verb + " it")}
	}
	return *target.session, nil
}

// controlledSession is a session the caller may also steer, cancel and
// rename. One it reads but may not control says why.
func (s *Server) controlledSession(ctx context.Context, actor Actor, raw, verb string) (store.AgentSession, error) {
	session, err := s.sessionTarget(ctx, actor, raw, verb)
	if err != nil {
		return store.AgentSession{}, err
	}
	if !s.canControlSession(ctx, actor, session) {
		return store.AgentSession{}, &statusError{http.StatusForbidden, fmt.Errorf("cannot %s %s: %s", verb, session.ID, s.controlRefusal(ctx, actor, session))}
	}
	return session, nil
}

// controlRefusal explains why canControlSession refused a readable session.
func (s *Server) controlRefusal(ctx context.Context, actor Actor, target store.AgentSession) string {
	scope, err := s.contextScope(ctx, actor)
	switch {
	case err != nil:
		return "its access could not be resolved"
	case actor.Agent() && scope.issueID != "" && target.IssueID != scope.issueID:
		return "a session working in an Issue controls only that Issue's sessions"
	case !scope.can(target.WorkspaceID, store.WorkspaceRoleMember):
		return "you reach its workspace as " + roleLabel(scope.role(target.WorkspaceID)) + ", and controlling a session needs Member"
	case actor.Agent():
		return "an agent controls only the sessions its person started, and those their agents started"
	default:
		return "a Member controls the sessions they started; a Maintainer controls any"
	}
}

// mcpSessionItem is one session in a list: what tells sessions apart and
// where they run. read_context reads the rest.
type mcpSessionItem struct {
	ArchivedAt      string `json:"archivedAt,omitempty"`
	Archived        bool   `json:"archived,omitempty"`
	ID              string `json:"id"`
	Kind            string `json:"kind,omitempty"`
	Title           string `json:"title"`
	Status          string `json:"status"`
	Runtime         string `json:"runtime,omitempty"`
	Profile         string `json:"profile,omitempty"`
	ProfileID       string `json:"profileId,omitempty"`
	Device          string `json:"device,omitempty"`
	DeviceID        string `json:"deviceId,omitempty"`
	WorkspaceID     string `json:"workspaceId"`
	ParentSessionID string `json:"parentSessionId,omitempty"`
	IssueID         string `json:"issueId,omitempty"`
	Role            string `json:"role,omitempty"`
	Source          string `json:"source,omitempty"`
	ActivityAt      string `json:"activityAt,omitempty"`
	// Progress is the cheap glance for a running session: its last event and
	// deterministic flags. get_session adds the plan step, question, tasks
	// and budget.
	Progress   *listSessionProgress     `json:"progress,omitempty"`
	ActiveTurn *store.SessionActiveTurn `json:"activeTurn,omitempty"`
}

const (
	defaultMCPSessionListLimit = 20
	activeMCPSessionListLimit  = 8
	activeFilePathBudget       = 640
)

func (s *Server) deviceLabels(ctx context.Context) map[string]string {
	labels := map[string]string{}
	if devices, err := s.store.ListDevices(ctx); err == nil {
		for _, device := range devices {
			labels[device.ID] = device.Label
		}
	}
	return labels
}

func sessionListItem(item store.SessionListItem, devices map[string]string) mcpSessionItem {
	source := item.Source
	if source == store.SessionSourceChat {
		source = ""
	}
	return mcpSessionItem{
		ID: item.ID, Title: item.Title, Status: item.Status, ArchivedAt: item.ArchivedAt, Archived: item.ArchivedAt != "",
		Runtime: item.Provider, Profile: item.ProfileLabel, ProfileID: item.ProfileID,
		Device: devices[item.DeviceID], DeviceID: item.DeviceID, WorkspaceID: item.WorkspaceID,
		ParentSessionID: item.ParentSessionID, IssueID: item.IssueID, Role: item.Role, Source: source,
		ActivityAt: item.ActivityAt,
	}
}

func (s *Server) listSessionsForMCP(call mcpCall) (string, error) {
	activeOnly := mcpArgBool(call.args, "activeOnly")
	if usesWorkspaceChatFacts(call.args) {
		if activeOnly {
			return "", invalid("activeOnly lists workspace sessions and cannot be combined with Assistant chat filters")
		}
		return s.listWorkspaceChatFactsForMCP(call)
	}
	ctx, actor, args := call.r.Context(), call.actor, call.args
	query := store.SessionListQuery{
		Archived:    mcpArgString(args, "archived"),
		WorkspaceID: call.workspace,
		Cursor:      mcpArgString(args, "cursor"),
		Limit:       mcpArgNumber(args, "limit", defaultMCPSessionListLimit),
	}
	if activeOnly {
		query.ActiveOnly = true
		scope, err := s.contextScope(ctx, actor)
		if err != nil {
			return "", err
		}
		query.ItemUserID = cmp.Or(actor.AccountID(), scope.agentFor)
		query.Limit = min(query.Limit, activeMCPSessionListLimit)
		if query.Limit <= 0 {
			query.Limit = activeMCPSessionListLimit
		}
	}
	if query.Archived != "" && query.Archived != "exclude" && query.Archived != "include" && query.Archived != "only" {
		return "", invalid("archived must be exclude, only or include")
	}
	if mcpArgBool(args, "parentOnly") {
		if !actor.Agent() {
			return "", &statusError{http.StatusBadRequest, errors.New("parentOnly lists the sessions the calling session created: it needs a session token")}
		}
		query.ParentSessionID = actor.Identity.SessionID
	}
	if raw := mcpArgString(args, "parentSessionId"); raw != "" {
		// A session's children are listed in its own workspace unless the
		// caller names another (a child started elsewhere lives there).
		parent, err := s.sessionTarget(ctx, actor, raw, "list the sessions of")
		if err != nil {
			return "", err
		}
		query.ParentSessionID = parent.ID
		if mcpArgString(args, "workspaceId") == "" {
			query.WorkspaceID = parent.WorkspaceID
		}
	}
	query.PrivateViewer = privateViewer(actor)
	page, err := s.store.ListSessionPage(ctx, query)
	if errors.Is(err, store.ErrSessionListCursor) {
		return "", &statusError{http.StatusBadRequest, errors.New("unknown cursor: pass the nextCursor a previous list_sessions call returned")}
	}
	if err != nil {
		return "", err
	}
	items := make([]mcpSessionItem, len(page.Sessions))
	if activeOnly {
		for index, item := range page.Sessions {
			turn := item.ActiveTurn
			if turn != nil {
				left := activeFilePathBudget
				paths := turn.FilesWritten[:0]
				for _, path := range turn.FilesWritten {
					quoted, _ := json.Marshal(path)
					left -= len(quoted) + 1
					if left < 0 {
						turn.MoreFiles = true
						break
					}
					paths = append(paths, path)
				}
				turn.FilesWritten = paths
			}
			items[index] = mcpSessionItem{ID: item.ID, Title: textcut.Excerpt(item.Title, 160), Status: item.Status, WorkspaceID: item.WorkspaceID, ActiveTurn: turn}
		}
	} else {
		devices := s.deviceLabels(ctx)
		for index, item := range page.Sessions {
			items[index] = sessionListItem(item, devices)
		}
		s.attachListProgress(ctx, items)
	}
	fields := []string{`"sessions": ` + encodeLines(items)}
	if page.NextCursor != "" {
		cursor, _ := json.Marshal(page.NextCursor)
		fields = append(fields, `"nextCursor": `+string(cursor))
	}
	return "{\n  " + strings.Join(fields, ",\n  ") + "\n}", nil
}

// listGroupSessionsForMCP lists a group's chats in list order: sessions in
// the list form, a device's native chats beside them.
func (s *Server) listGroupSessionsForMCP(call mcpCall) (string, error) {
	ctx, workspace, groupID := call.r.Context(), call.workspace, mcpArgString(call.args, "groupId")
	if groupID == "" {
		return "", &statusError{http.StatusBadRequest, errors.New("groupId is required: read_context's summary names a session's group")}
	}
	layout, err := s.store.GetChatLayout(ctx, workspace)
	if err != nil {
		return "", err
	}
	var group *store.ChatLayoutGroup
	for index := range layout.Groups {
		if layout.Groups[index].ID == groupID {
			group = &layout.Groups[index]
		}
	}
	if group == nil {
		return "", &statusError{http.StatusNotFound, errors.New("no group " + groupID + " in workspace " + workspace + ": name the group's workspace with workspaceId")}
	}
	ids, sessionIDs := []string{}, []string{}
	for _, position := range layout.Positions {
		if position.GroupID != groupID {
			continue
		}
		ids = append(ids, position.ChatID)
		if !strings.HasPrefix(position.ChatID, "native_") {
			sessionIDs = append(sessionIDs, position.ChatID)
		}
	}
	page, err := s.store.ListSessionPage(ctx, store.SessionListQuery{WorkspaceID: workspace, IDs: sessionIDs, Archived: "include", PrivateViewer: privateViewer(call.actor)})
	if err != nil {
		return "", err
	}
	devices := s.deviceLabels(ctx)
	sessions := map[string]mcpSessionItem{}
	for _, item := range page.Sessions {
		sessions[item.ID] = sessionListItem(item, devices)
	}
	items := []mcpSessionItem{}
	for _, id := range ids {
		if item, ok := sessions[id]; ok {
			items = append(items, item)
			continue
		}
		chat, err := s.store.GetChat(ctx, id)
		if err != nil || chat.WorkspaceID != workspace {
			continue
		}
		items = append(items, mcpSessionItem{
			ArchivedAt: chat.ArchivedAt, Archived: chat.ArchivedAt != "", ID: chat.ID, Kind: "native_chat", Title: chat.Title, Status: chat.Status,
			Runtime: chat.Provider, Profile: chat.ProfileLabel, WorkspaceID: chat.WorkspaceID, ActivityAt: chat.UpdatedAt,
		})
	}
	head, _ := json.Marshal(group)
	return "{\n  \"group\": " + string(head) + ",\n  \"sessions\": " + encodeLines(items) + "\n}", nil
}

// createSessionForMCP starts a session (create_session) as REST does
// (resolveNewSession), running like its parent unless it names an account.
// The files it hands over (mcpAttachments) are published only once the
// store took the session; the ones it delivered come back with it.
func (s *Server) createSessionForMCP(call mcpCall) (string, error) {
	ctx, actor, args := call.r.Context(), call.actor, call.args
	// It once passed an undocumented nativeSessionId through, which could
	// adopt a person's native chat or fork a session the caller cannot
	// read. No caller sent it; forkSessionId and send_message cover both.
	if mcpArgString(args, "nativeSessionId") != "" {
		return "", &statusError{http.StatusBadRequest, errors.New("nativeSessionId is not accepted: continue a Foundry session with send_message, start from a copy of its transcript with forkSessionId, or read a native chat with read_context")}
	}
	input := store.CreateAgentSessionInput{
		TaskType:                  mcpArgString(args, "taskType"),
		ModelChoiceReason:         mcpArgString(args, "modelChoiceReason"),
		WorkspaceID:               call.workspace,
		Provider:                  mcpArgString(args, "provider"),
		ProfileID:                 mcpArgString(args, "profileId"),
		Model:                     mcpArgString(args, "model"),
		WorkerGroupID:             cmp.Or(mcpArgString(args, "workerGroupId"), mcpArgString(args, "modelPoolId")),
		AntigravityEffort:         mcpArgString(args, "antigravityEffort"),
		AntigravityPermissionMode: mcpArgString(args, "antigravityPermissionMode"),
		ClaudeEffort:              mcpArgString(args, "claudeEffort"),
		ClaudePermissionMode:      mcpArgString(args, "claudePermissionMode"),
		CodexReasoningEffort:      mcpArgString(args, "codexReasoningEffort"),
		CodexSandboxMode:          mcpArgString(args, "codexSandboxMode"),
		CodexApprovalPolicy:       mcpArgString(args, "codexApprovalPolicy"),
		CodexSpeed:                mcpArgString(args, "codexSpeed"),
		ImportedContext:           mcpArgString(args, "importedContext"),
		Prompt:                    mcpArgString(args, "prompt"),
		Title:                     mcpArgString(args, "title"),
		IssueID:                   mcpArgString(args, "issueId"),
		ForkSessionID:             mcpSessionID(args, "forkSessionId"),
		Verification:              mcpArgBool(args, "verification"),
		Source:                    store.SessionSourceChat,
	}
	if !actor.Agent() && input.WorkspaceID == "" && input.ForkSessionID == "" {
		return "", &statusError{http.StatusBadRequest, errors.New("workspaceId is required")}
	}
	fact, err := s.relayPersonQuoteFact(ctx, actor, args)
	if err != nil {
		return "", err
	}
	input.Prompt = withPersonQuoteFact(input.Prompt, fact)
	if itemID := mcpArgString(args, "itemId"); itemID != "" {
		scope, err := s.itemScope(ctx, actor)
		if err != nil {
			return "", err
		}
		item, err := s.assistant.HelperItem(ctx, scope, itemID)
		if err != nil {
			return "", err
		}
		input.AssistantItemID, input.ItemAssistantID = item.ID, item.AssistantID
	}
	if _, given := args["reportBack"]; given {
		reportBack := mcpArgBool(args, "reportBack")
		input.ReportBack = &reportBack
	}
	start, err := s.resolveNewSession(ctx, actor, &input, true)
	if err != nil {
		return "", err
	}
	handed, err := s.mcpAttachments(ctx, actor, input.WorkspaceID, mcpArgList(args, "attachments"))
	if err != nil {
		return "", err
	}
	defer s.discardHandedOver(ctx, handed)
	input.Attachments = handed.list()
	session, err := s.sessionService.DispatchNew(ctx, input, sessions.StartOptions{BeforeDispatch: s.publishHandedOver(handed)})
	if err != nil {
		return "", err
	}
	s.noteMemberRouting(ctx, session, start.note)
	answer := s.mcpSessionAnswer(ctx, session, handed.list())
	answer.RunsOn = start.runsOn
	return encodeJSON(answer)
}

// messageTarget is the session send_message may write to: one the caller
// controls, or always its own parent — the report-back path — whatever
// workspace the parent runs in. Admission is otherwise the generic one: the
// caller controls the session, and agentScope (access.go) holds an
// assistant's session to its permission package, so it reaches only
// workspaces within its scope — plus the one it runs in.
func (s *Server) messageTarget(ctx context.Context, actor Actor, raw string) (store.AgentSession, error) {
	if actor.Agent() {
		caller, err := s.store.GetAgentSessionRecord(ctx, actor.Identity.SessionID)
		if err == nil && caller.ParentSessionID != "" && inspectedID(raw) == caller.ParentSessionID {
			parent, err := s.store.GetAgentSessionRecord(ctx, caller.ParentSessionID)
			if errors.Is(err, store.ErrNotFound) || (err == nil && privateHiddenFrom(actor, parent)) {
				return store.AgentSession{}, inspectNotFound(caller.ParentSessionID)
			}
			if err != nil {
				return store.AgentSession{}, err
			}
			return parent, nil
		}
		if err == nil {
			if target, ok := s.otherAssistantConversation(ctx, caller, raw); ok {
				return target, nil
			}
		}
	}
	return s.controlledSession(ctx, actor, raw, "message")
}

// otherAssistantConversation is the target when an assistant's home
// conversation messages a home conversation of another of the same person's
// assistants (D1): handing something over between them is a message, outside
// either one's workspace scope. It grants nothing else; a message channel's
// sessions neither send nor receive this way.
func (s *Server) otherAssistantConversation(ctx context.Context, caller store.AgentSession, raw string) (store.AgentSession, bool) {
	from, ok := s.assistant.Conversation(ctx, caller)
	if !ok || caller.WorkspaceID != from.WorkspaceID {
		return store.AgentSession{}, false
	}
	target, err := s.store.GetAgentSessionRecord(ctx, inspectedID(raw))
	if err != nil {
		return store.AgentSession{}, false
	}
	to, ok := s.assistant.Conversation(ctx, target)
	if !ok || to.ID == from.ID || to.UserID != from.UserID || target.WorkspaceID != to.WorkspaceID {
		return store.AgentSession{}, false
	}
	return target, true
}

func (s *Server) sendMessageForMCP(call mcpCall) (string, error) {
	ctx, args := call.r.Context(), call.args
	// All delivery modes go through this admission.
	target, err := s.messageTarget(ctx, call.actor, mcpArgString(args, "sessionId"))
	if err != nil {
		return "", err
	}
	if target.ArchivedAt != "" {
		return "", store.ErrSessionArchived
	}
	if call.actor.Agent() {
		if caller, err := s.store.GetAgentSessionRecord(ctx, call.actor.Identity.SessionID); err == nil {
			if err := s.assistant.CheckItemConversationTarget(ctx, caller, target); err != nil {
				return "", err
			}
		}
	}
	fact, err := s.relayPersonQuoteFact(ctx, call.actor, args)
	if err != nil {
		return "", err
	}
	if message, waiting := s.waitingQuestion(ctx, target); fact != "" && waiting && len(message.Questions) > 0 && message.Questions[0].Approval {
		return "", invalid("%s waits on an approval: a message to it answers it, Approve approving and any other text denying, so personQuote cannot go with it", target.ID)
	}
	if itemID := mcpArgString(args, "itemId"); itemID != "" {
		scope, err := s.itemScope(ctx, call.actor)
		if err != nil {
			return "", err
		}
		if err := s.assistant.MoveHelper(ctx, scope, target.ID, itemID); err != nil {
			return "", err
		}
	}
	attachments, err := s.mcpAttachments(ctx, call.actor, target.WorkspaceID, mcpArgList(args, "attachments"))
	if err != nil {
		return "", err
	}
	defer s.discardHandedOver(ctx, attachments)
	// A parent's message to a child waiting on its question answers it.
	if prompt := mcpArgString(args, "prompt"); prompt != "" {
		sender := messageSender(call.actor)
		if sender != "" && !strings.Contains(prompt, agentQuestionReplyOpen) &&
			(sender == target.ParentSessionID || sender == s.assistant.SignalTarget(ctx, target, target.ParentSessionID, true).SessionID) {
			if question, waiting := s.waitingQuestion(ctx, target); waiting && len(question.Questions) > 1 {
				return "", &statusError{http.StatusBadRequest, fmt.Errorf("this helper is waiting on a question set; use needs_you answer with all answers in order, or hand_over")}
			}
		}
		if answer := s.answerWaitingQuestion(ctx, sender, target, withPersonQuoteFact(prompt, fact)); answer != prompt {
			if raw, err := json.Marshal(answer); err == nil {
				args["prompt"] = raw
			}
		}
	}
	// Before the message starts it: the task's news goes to this
	// conversation from its first event on.
	if call.actor.Agent() {
		s.assistant.AdoptTask(ctx, call.actor.Identity.SessionID, target)
	}
	profileID, provider, model := mcpArgString(args, "profileId"),
		mcpArgString(args, "provider"), mcpArgString(args, "model")
	claudeEffort, codexEffort, antigravityEffort := mcpArgString(args, "claudeEffort"),
		mcpArgString(args, "codexReasoningEffort"), mcpArgString(args, "antigravityEffort")
	switchBinding := profileID != "" || provider != "" || model != "" || claudeEffort != "" || codexEffort != "" || antigravityEffort != ""
	if sender := messageSender(call.actor); sender != "" && !switchBinding {
		return s.sendInboxMessageForMCP(call, target, sender, attachments)
	}
	reason := mcpArgString(args, "modelChoiceReason")
	if err := validateModelChoiceReason(reason); err != nil {
		return "", err
	}
	input := store.SendAgentSessionInput{
		Prompt: mcpArgString(args, "prompt"), Attachments: attachments.list(),
		ProfileID: profileID, Provider: provider, Model: model, ModelChoiceReason: reason,
		InputID: mcpArgString(args, "inputId"), SentBySessionID: messageSender(call.actor),
	}
	if switchBinding {
		if _, err := s.controlledSession(ctx, call.actor, target.ID, "switch model"); err != nil {
			return "", err
		}
		if store.IsActiveSessionStatus(target.Status) {
			return "", &statusError{http.StatusConflict, errors.New("cancel the active turn or let it finish before switching the model")}
		}
		input.RequireIdle = true
		selected := store.CreateAgentSessionInput{
			WorkspaceID: target.WorkspaceID, ParentSessionID: target.ID, CreatedByUserID: target.CreatedByUserID,
			Provider: provider, ProfileID: profileID, Model: model, TaskType: target.Input.TaskType, ModelChoiceReason: reason,
			ClaudeEffort: claudeEffort, CodexReasoningEffort: codexEffort, AntigravityEffort: antigravityEffort,
		}
		if err := s.chooseLaunchedModel(ctx, call.actor, &selected); err != nil {
			return "", err
		}
		input.AgentID, input.ProfileID, input.Provider, input.Model = selected.AgentID, selected.ProfileID, selected.Provider, selected.Model
		input.ModelChoiceReason = selected.ModelChoiceReason
		input.ClaudeEffort, input.CodexReasoningEffort, input.AntigravityEffort = selected.ClaudeEffort, selected.CodexReasoningEffort, selected.AntigravityEffort
	}
	session, err := s.sessionService.Send(ctx, target.ID, input, s.publishHandedOver(attachments))
	if err != nil {
		return "", err
	}
	answer := s.mcpSessionAnswer(ctx, sessions.Slim(session), attachments.list())
	if profileID != "" || model != "" {
		if memberSwitch, ok := s.memberSwitchFor(ctx, session); ok {
			return encodeJSON(withMemberSwitch(answer, memberSwitch))
		}
	}
	return encodeJSON(answer)
}

// sendInboxMessageForMCP sends another session's message through the
// recipient's inbox and answers with the session and the message's receipt.
func (s *Server) sendInboxMessageForMCP(call mcpCall, target store.AgentSession, sender string, attachments *handedOver) (string, error) {
	ctx, args := call.r.Context(), call.args
	delivery := strings.TrimSpace(mcpArgString(args, "delivery"))
	if delivery == "" {
		delivery = store.DeliveryBoundary
	}
	if !store.ValidDelivery(delivery) {
		return "", invalid("delivery must be interrupt, boundary or turn_end")
	}
	inputID := strings.TrimSpace(mcpArgString(args, "inputId"))
	if inputID != "" && !store.ValidSessionInputID(inputID) {
		return "", invalid("inputId must be a lowercase UUID, such as one uuidgen prints")
	}
	session, receipt, err := s.sessionService.SendInboxMessage(ctx, target, inputID, sender, delivery, mcpArgString(args, "prompt"), attachments.list(), s.publishHandedOver(attachments))
	if err != nil {
		return "", err
	}
	answer, err := withInboxReceipt(s.mcpSessionAnswer(ctx, sessions.Slim(session), attachments.list()), receipt)
	if err != nil {
		return "", err
	}
	return encodeJSON(answer)
}

func (s *Server) cancelSessionForMCP(call mcpCall) (string, error) {
	target, err := s.controlledSession(call.r.Context(), call.actor, mcpArgString(call.args, "sessionId"), "cancel")
	if err != nil {
		return "", err
	}
	session, err := s.sessionService.Cancel(call.r.Context(), target.ID, messageSender(call.actor))
	if err != nil {
		return "", err
	}
	return encodeJSON(s.mcpSessionAnswer(call.r.Context(), session, nil))
}

func (s *Server) renameSessionForMCP(call mcpCall) (string, error) {
	target, err := s.controlledSession(call.r.Context(), call.actor, mcpArgString(call.args, "sessionId"), "rename")
	if err != nil {
		return "", err
	}
	updated, err := s.store.RenameChat(call.r.Context(), target.ID, store.RenameChatInput{
		WorkspaceID: target.WorkspaceID,
		Title:       mcpArgString(call.args, "title"),
	})
	if err != nil {
		return "", err
	}
	s.chats.announceTitles(target.WorkspaceID, updated.ChatID)
	return encodeJSON(updated)
}

// mcpSessionResult adds the final response to a settled session, which the
// summary omits, so waiting on a child returns what it answered. Events stay
// out; read_context serves the transcript.
func (s *Server) mcpSessionResult(ctx context.Context, summary store.AgentSession) (store.AgentSession, error) {
	switch summary.Status {
	case "completed", "failed", "canceled":
	default:
		return summary, nil
	}
	full, err := s.store.GetAgentSessionRecord(ctx, summary.ID)
	if err != nil {
		return summary, nil
	}
	summary.Response = full.Response
	summary.Error = full.Error
	return summary, nil
}

// encodeLines writes a list one item per line: valid JSON that stays cheap
// to read.
func encodeLines[T any](items []T) string {
	if len(items) == 0 {
		return "[]"
	}
	lines := make([]string, len(items))
	for index, item := range items {
		raw, _ := json.Marshal(item)
		lines[index] = "    " + string(raw)
	}
	return "[\n" + strings.Join(lines, ",\n") + "\n  ]"
}

// withInboxReceipt adds the message's receipt to a send_message answer.
func withInboxReceipt(answer any, receipt sessions.Receipt) (any, error) {
	encoded, err := json.Marshal(answer)
	if err != nil {
		return nil, err
	}
	var fields map[string]any
	if err := json.Unmarshal(encoded, &fields); err != nil {
		return nil, err
	}
	fields["message"] = receipt
	return fields, nil
}
