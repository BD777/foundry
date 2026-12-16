package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"reflect"
	"strings"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/personalagent"
	"github.com/foundry-dev/foundry/apps/server/internal/personalagent/assistant"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// The web's /api/personal-agent routes (docs/personal-agent.md §8, §11):
// the person's own assistant, its settings, memory, proposals, tasks,
// activity and the stop switch. Every route is personOnly: only the
// signed-in person, never a session token or a device credential, reads or
// changes them.

func (s *Server) personFrom(r *http.Request) *store.User {
	return actorFromContext(r.Context()).Account
}

// personalAgentOf is the assistant the route names: /api/assistants/{assistant}/…
// names it by id, and /api/personal-agent/… (the alias kept for the web
// until it moves to assistant ids, DEV-191) means the person's default one.
// 404 before setup, and for another person's assistant.
func (s *Server) personalAgentOf(w http.ResponseWriter, r *http.Request) (store.PersonalAgent, bool) {
	agent, err := s.requestAssistant(r)
	if err != nil {
		writeResult(w, nil, err)
		return agent, false
	}
	return agent, true
}

func (s *Server) requestAssistant(r *http.Request) (store.PersonalAgent, error) {
	person := s.personFrom(r)
	if person == nil {
		return store.PersonalAgent{}, assistant.ErrNoAssistant
	}
	var agent store.PersonalAgent
	var err error
	if id := r.PathValue("assistant"); id != "" {
		agent, err = s.store.GetAssistant(r.Context(), id)
		if err == nil && agent.UserID != person.ID {
			err = store.ErrNotFound
		}
	} else {
		agent, err = s.store.DefaultAssistant(r.Context(), person.ID)
	}
	if errors.Is(err, store.ErrNotFound) {
		err = assistant.ErrNoAssistant
	}
	return agent, err
}

func (s *Server) handlePersonalAgentOverview(w http.ResponseWriter, r *http.Request) {
	person := s.personFrom(r)
	// The card's count includes unprocessed messages (DEV-254): bring their
	// items up to what the inboxes hold before the overview reads them.
	s.reconcileInboxPending(r.Context(), person.ID, s.openInboxPendingKeys(r.Context(), person.ID))
	// Connector writes waiting for the person count here too (DEV-265).
	s.reconcileConnectorWritePending(r.Context(), person.ID, s.openConnectorWritePendingKeys(r.Context(), person.ID))
	if r.PathValue("assistant") == "" {
		overview, err := s.assistant.Overview(r.Context(), person.ID)
		writeResult(w, overview, err)
		return
	}
	agent, ok := s.personalAgentOf(w, r)
	if !ok {
		return
	}
	overview, err := s.assistant.OverviewOf(r.Context(), agent)
	writeResult(w, overview, err)
}

func (s *Server) handleSetupPersonalAgent(w http.ResponseWriter, r *http.Request) {
	var input store.PersonalAgentSetupInput
	if !decodeJSONRequest(w, r, &input) {
		return
	}
	agent, err := s.assistant.Setup(r.Context(), s.personFrom(r), strings.TrimSpace(input.DeviceID), requestLanguage(r), input.Timezone)
	writeResultWithStatus(w, http.StatusCreated, agent, err)
}

// handleFillPersonalAgentTimezone is the web giving the browser's time zone
// to an assistant that has none; one already set stays.
func (s *Server) handleFillPersonalAgentTimezone(w http.ResponseWriter, r *http.Request) {
	agent, ok := s.personalAgentOf(w, r)
	if !ok {
		return
	}
	var input store.PersonalAgentTimezoneInput
	if !decodeJSONRequest(w, r, &input) {
		return
	}
	zone := personalagent.ValidTimezone(input.Timezone)
	if zone == "" {
		writeError(w, http.StatusBadRequest, "timezone must be an IANA time zone such as Asia/Shanghai")
		return
	}
	if agent.Settings.Timezone != "" {
		writeResult(w, agent, nil)
		return
	}
	agent, err := s.store.FillPersonalAgentTimezone(r.Context(), agent.ID, zone)
	writeResult(w, agent, err)
}

func (s *Server) handleSavePersonalAgentSettings(w http.ResponseWriter, r *http.Request) {
	agent, ok := s.personalAgentOf(w, r)
	if !ok {
		return
	}
	var settings store.PersonalAgentSettings
	if !decodeJSONRequest(w, r, &settings) {
		return
	}
	agent, err := s.saveAssistantSettings(r.Context(), agent, settings)
	writeResult(w, agent, err)
}

// saveAssistantSettings is the one save of an assistant's settings: the
// notice setting is checked against its connector (a changed sink only), then
// the settings are saved. PUT /api/personal-agent/settings and the assistant's
// assistant_settings tool both save through it.
func (s *Server) saveAssistantSettings(ctx context.Context, agent store.PersonalAgent, settings store.PersonalAgentSettings) (store.PersonalAgent, error) {
	previous, hasPrevious := agent.Settings.RoleOverrides["executor"]
	incoming, hasIncoming := settings.RoleOverrides["executor"]
	if !reflect.DeepEqual(settings.ExecutionModels, agent.Settings.ExecutionModels) ||
		settings.DelegateModel != agent.Settings.DelegateModel ||
		hasIncoming && (!hasPrevious || !reflect.DeepEqual(incoming, previous)) {
		return agent, retiredModelSelection()
	}
	if hasPrevious && !hasIncoming {
		roles := make(map[string]store.PersonalAgentRunPreference, len(settings.RoleOverrides)+1)
		for name, configured := range settings.RoleOverrides {
			roles[name] = configured
		}
		roles["executor"] = previous
		settings.RoleOverrides = roles
	}
	notify, err := normalizePersonalAgentNotify(settings.Notify)
	if err != nil {
		return agent, &personalagent.Refusal{Status: http.StatusBadRequest, Err: err}
	}
	settings.Notify = notify
	if err := s.checkPersonalAgentNotify(ctx, agent, agent.Settings.Notify, notify); err != nil {
		var failure notifyError
		if errors.As(err, &failure) {
			return agent, &personalagent.Refusal{Status: http.StatusBadRequest, Err: err}
		}
		return agent, &personalagent.Refusal{Status: http.StatusBadGateway, Err: err}
	}
	saved, err := s.assistant.SaveSettings(ctx, agent, settings)
	if errors.Is(err, store.ErrNotFound) {
		err = assistant.ErrNoAssistant
	}
	// Requests opened while no sink could carry them get their notice now.
	if err == nil && !reflect.DeepEqual(agent.Settings.Notify, saved.Settings.Notify) {
		s.noticeOpenItems(ctx, saved.UserID, s.cachedNoticeBot())
	}
	return saved, err
}

// personalAgentSwitch answers the stop switch and resuming with the fixed
// reply the channels also send.
type personalAgentSwitch struct {
	Agent   store.PersonalAgent       `json:"agent"`
	Stopped int                       `json:"stopped,omitempty"`
	Tasks   []store.PersonalAgentTask `json:"tasks,omitempty"`
	Reply   string                    `json:"reply"`
}

func (s *Server) handleStopPersonalAgent(w http.ResponseWriter, r *http.Request) {
	agent, ok := s.personalAgentOf(w, r)
	if !ok {
		return
	}
	stopped, err := s.assistant.Stop(r.Context(), agent)
	if err != nil {
		writeResult(w, nil, err)
		return
	}
	agent, err = s.store.GetAssistant(r.Context(), agent.ID)
	language := personalagent.LanguageOf(agent.Settings, s.personFrom(r).Locale)
	writeResult(w, personalAgentSwitch{Agent: agent, Stopped: stopped, Reply: personalagent.StopReply(language, stopped)}, err)
}

func (s *Server) handleResumePersonalAgent(w http.ResponseWriter, r *http.Request) {
	agent, ok := s.personalAgentOf(w, r)
	if !ok {
		return
	}
	tasks, err := s.assistant.Resume(r.Context(), agent)
	if err != nil {
		writeResult(w, nil, err)
		return
	}
	s.resumedAssistant(r.Context(), agent)
	agent, err = s.store.GetAssistant(r.Context(), agent.ID)
	language := personalagent.LanguageOf(agent.Settings, s.personFrom(r).Locale)
	stopped := make([]string, 0, len(tasks))
	for _, task := range tasks {
		stopped = append(stopped, task.Title)
	}
	writeResult(w, personalAgentSwitch{Agent: agent, Tasks: tasks, Reply: personalagent.ResumeReply(language, stopped)}, err)
}

func (s *Server) handleListPersonalAgentMemory(w http.ResponseWriter, r *http.Request) {
	if _, ok := s.personalAgentOf(w, r); !ok {
		return
	}
	items, err := s.store.ListPersonalAgentMemory(r.Context(), s.personFrom(r).ID)
	writeResult(w, items, err)
}

// handleAddPersonalAgentMemory and handleEditPersonalAgentMemory refuse:
// legacy memory is read-only since the layers (DEV-191 P2); the person adds
// facts to a layer (handleAddMemoryLayerEntry).
func (s *Server) handleAddPersonalAgentMemory(w http.ResponseWriter, r *http.Request) {
	if _, ok := s.personalAgentOf(w, r); !ok {
		return
	}
	writeResult(w, nil, errLegacyMemoryReadOnly)
}

func (s *Server) handleEditPersonalAgentMemory(w http.ResponseWriter, r *http.Request) {
	if _, ok := s.personalAgentOf(w, r); !ok {
		return
	}
	writeResult(w, nil, errLegacyMemoryReadOnly)
}

// handleConfirmPersonalAgentMemory makes a pending suggestion or a guess
// the person's; the confirmed fact is then copied to their layer
// (knowledge drainLegacyMemory).
func (s *Server) handleConfirmPersonalAgentMemory(w http.ResponseWriter, r *http.Request) {
	agent, ok := s.personalAgentOf(w, r)
	if !ok {
		return
	}
	item, err := s.store.ConfirmPersonalAgentMemory(r.Context(), agent.UserID, r.PathValue("id"))
	writeResult(w, item, err)
}

func (s *Server) handleForgetPersonalAgentMemory(w http.ResponseWriter, r *http.Request) {
	agent, ok := s.personalAgentOf(w, r)
	if !ok {
		return
	}
	if err := s.store.ForgetPersonalAgentMemory(r.Context(), agent.UserID, r.PathValue("id")); err != nil {
		writeResult(w, nil, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) handleForgetAllPersonalAgentMemory(w http.ResponseWriter, r *http.Request) {
	agent, ok := s.personalAgentOf(w, r)
	if !ok {
		return
	}
	forgotten, err := s.store.ForgetAllPersonalAgentMemory(r.Context(), agent.UserID)
	writeResult(w, map[string]int{"forgotten": forgotten}, err)
}

func (s *Server) handleListPersonalAgentProposals(w http.ResponseWriter, r *http.Request) {
	agent, ok := s.personalAgentOf(w, r)
	if !ok {
		return
	}
	if err := s.assistant.ExpireProposals(r.Context(), agent, time.Now()); err != nil {
		writeResult(w, nil, err)
		return
	}
	proposals, err := s.store.ListPersonalAgentProposals(r.Context(), agent.ID, r.URL.Query()["status"])
	writeResult(w, proposals, err)
}

func (s *Server) handleAcceptPersonalAgentProposal(w http.ResponseWriter, r *http.Request) {
	s.answerPersonalAgentProposal(w, r, true)
}

func (s *Server) handleDeclinePersonalAgentProposal(w http.ResponseWriter, r *http.Request) {
	s.answerPersonalAgentProposal(w, r, false)
}

func (s *Server) answerPersonalAgentProposal(w http.ResponseWriter, r *http.Request, accept bool) {
	agent, ok := s.personalAgentOf(w, r)
	if !ok {
		return
	}
	proposal, err := s.assistant.DecideProposal(r.Context(), agent, r.PathValue("id"), accept, store.PersonalAgentViaWeb)
	writeResult(w, proposal, err)
}

func (s *Server) handleListPersonalAgentTasks(w http.ResponseWriter, r *http.Request) {
	agent, ok := s.personalAgentOf(w, r)
	if !ok {
		return
	}
	s.assistant.RefreshTasks(r.Context(), agent)
	tasks, err := s.store.ListPersonalAgentTasks(r.Context(), agent.ID, r.URL.Query()["status"])
	writeResult(w, s.assistant.WithTaskWaits(r.Context(), tasks), err)
}

// handleStopPersonalAgentTask stops one piece of work the assistant
// handed off ("正在做的事", each stoppable on its own).
func (s *Server) handleStopPersonalAgentTask(w http.ResponseWriter, r *http.Request) {
	agent, ok := s.personalAgentOf(w, r)
	if !ok {
		return
	}
	tasks, err := s.store.ListPersonalAgentTasks(r.Context(), agent.ID, nil)
	if err != nil {
		writeResult(w, nil, err)
		return
	}
	for _, task := range tasks {
		if task.ID != r.PathValue("id") {
			continue
		}
		if task.SessionID == "" || !s.assistant.StopSession(r.Context(), task.SessionID) {
			writeError(w, http.StatusConflict, "this work is not running")
			return
		}
		s.assistant.RefreshTasks(r.Context(), agent)
		w.WriteHeader(http.StatusNoContent)
		return
	}
	writeError(w, http.StatusNotFound, "task not found")
}

func (s *Server) handleListPersonalAgentActions(w http.ResponseWriter, r *http.Request) {
	agent, ok := s.personalAgentOf(w, r)
	if !ok {
		return
	}
	actions, err := s.store.ListPersonalAgentActions(r.Context(), agent.ID, 0)
	writeResult(w, actions, err)
}

func (s *Server) handleMovePersonalAgentHome(w http.ResponseWriter, r *http.Request) {
	agent, ok := s.personalAgentOf(w, r)
	if !ok {
		return
	}
	var input store.PersonalAgentSetupInput
	if !decodeJSONRequest(w, r, &input) {
		return
	}
	agent, err := s.assistant.MoveHome(r.Context(), s.personFrom(r), agent, strings.TrimSpace(input.DeviceID))
	writeResult(w, agent, err)
}

func (s *Server) handlePersonalAgentRunPreview(w http.ResponseWriter, r *http.Request) {
	agent, ok := s.personalAgentOf(w, r)
	if !ok {
		return
	}
	var input store.PersonalAgentRunPreview
	if !decodeJSONRequest(w, r, &input) {
		return
	}
	snapshot, err := s.runs.Resolve(r.Context(), agent, strings.TrimSpace(input.Role), strings.TrimSpace(input.WorkspaceID))
	writeResult(w, snapshot, err)
}

func (s *Server) handlePersonalAgentRunSnapshots(w http.ResponseWriter, r *http.Request) {
	agent, ok := s.personalAgentOf(w, r)
	if !ok {
		return
	}
	items, err := s.store.ListPersonalAgentRunSnapshots(r.Context(), agent.ID, 100)
	writeResult(w, items, err)
}

func (s *Server) handleCapturePersonalAgentInbox(w http.ResponseWriter, r *http.Request) {
	agent, ok := s.personalAgentOf(w, r)
	if !ok {
		return
	}
	var input store.PersonalAgentInboxCapture
	if !decodeJSONRequest(w, r, &input) {
		return
	}
	if input.WorkspaceRef != "" {
		if input.ItemID != "" {
			writeError(w, http.StatusBadRequest, "A workspace selection belongs to the Assistant home composer.")
			return
		}
		if err := s.assistantComposerWorkspace(r.Context(), agent, input.WorkspaceRef); err != nil {
			writeResult(w, nil, err)
			return
		}
	}
	entry, err := s.assistant.CaptureInbox(r.Context(), agent, assistant.HomeInboxChannel, input)
	writeResultWithStatus(w, http.StatusAccepted, entry, err)
}

func (s *Server) handleListPersonalAgentInbox(w http.ResponseWriter, r *http.Request) {
	agent, ok := s.personalAgentOf(w, r)
	if !ok {
		return
	}
	items, err := s.assistant.ListConversationInbox(r.Context(), agent, r.URL.Query().Get("itemId"))
	if err != nil {
		writeResult(w, items, err)
		return
	}
	views := make([]personalAgentInboxView, len(items))
	for index, entry := range items {
		views[index] = inboxViewOf(entry)
	}
	writeJSON(w, http.StatusOK, views)
}

func (s *Server) handleItemConversationSessions(w http.ResponseWriter, r *http.Request) {
	agent, ok := s.personalAgentOf(w, r)
	if !ok {
		return
	}
	ids, err := s.assistant.ItemConversationSessions(r.Context(), agent, r.URL.Query().Get("itemId"))
	writeResult(w, ids, err)
}

// personalAgentInboxView is an inbox entry as the assistant's home reads
// it: a failed attempt's error classified the way a failed turn's
// needs-you item is, so the home says why in one plain line.
type personalAgentInboxView struct {
	store.PersonalAgentInboxEntry
	ResultFailure *inboxFailureView `json:"resultFailure,omitempty"`
}

type inboxFailureView struct {
	// Category is a store.PendingFailure* value.
	Category string `json:"category"`
	// ResetAt is when the provider said it takes requests again.
	ResetAt string `json:"resetAt,omitempty"`
}

func inboxViewOf(entry store.PersonalAgentInboxEntry) personalAgentInboxView {
	view := personalAgentInboxView{PersonalAgentInboxEntry: entry}
	if strings.TrimSpace(entry.ResultError) == "" {
		return view
	}
	// A duration ("in 12h34m") counts from when the attempt ended.
	at, err := time.Parse(time.RFC3339Nano, entry.UpdatedAt)
	if err != nil {
		at = time.Now()
	}
	failure := classifyTurnFailure("", entry.ResultError, at.UTC())
	view.ResultFailure = &inboxFailureView{Category: failure.category}
	if !failure.resetAt.IsZero() {
		view.ResultFailure.ResetAt = formatPendingTime(failure.resetAt)
	}
	return view
}

func (s *Server) handlePersonalAgentInboxAction(w http.ResponseWriter, r *http.Request) {
	agent, ok := s.personalAgentOf(w, r)
	if !ok {
		return
	}
	var input store.PersonalAgentInboxAction
	if !decodeJSONRequest(w, r, &input) {
		return
	}
	var entry store.PersonalAgentInboxEntry
	var err error
	if input.Action == "dismiss" {
		entry, err = s.assistant.DismissInbox(r.Context(), agent, r.PathValue("id"), input)
	} else {
		entry, err = s.assistant.RetryInbox(r.Context(), agent, r.PathValue("id"), input)
	}
	writeResultWithStatus(w, http.StatusAccepted, entry, err)
}

func (s *Server) handlePersonalAgentOperations(w http.ResponseWriter, r *http.Request) {
	agent, ok := s.personalAgentOf(w, r)
	if !ok {
		return
	}
	ops, err := s.store.ListPersonalAgentOperations(r.Context(), agent.ID)
	if err != nil || r.URL.Query().Get("view") != sessionViewList {
		writeResult(w, ops, err)
		return
	}
	body, err := json.Marshal(operationListView(ops))
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeCacheableJSON(w, r, body)
}

// operationListItem is an operation as the list view carries it: without its
// prompt and binding, which only the dispatch reads. The shallower fields
// hide the embedded ones of the same JSON name, and omit when nil.
type operationListItem struct {
	store.PersonalAgentOperation
	Prompt  *struct{} `json:"prompt,omitempty"`
	Binding *struct{} `json:"binding,omitempty"`
}

func operationListView(ops []store.PersonalAgentOperation) []operationListItem {
	items := make([]operationListItem, len(ops))
	for index, op := range ops {
		items[index] = operationListItem{PersonalAgentOperation: op}
	}
	return items
}

func (s *Server) handleCancelPendingDispatch(w http.ResponseWriter, r *http.Request) {
	agent, ok := s.personalAgentOf(w, r)
	if !ok {
		return
	}
	var input struct {
		Revision int64 `json:"revision"`
	}
	if !decodeJSONRequest(w, r, &input) {
		return
	}
	op, e := s.store.CancelPendingPersonalAgentOperation(r.Context(), agent.ID, r.PathValue("operation"), input.Revision)
	if e != nil {
		e = &statusError{http.StatusConflict, e}
	}
	writeResult(w, op, e)
}

// handleRetryFailedDispatch captures a failed step again as a new step of the
// same intent (assistant.RetryOperation).
func (s *Server) handleRetryFailedDispatch(w http.ResponseWriter, r *http.Request) {
	agent, ok := s.personalAgentOf(w, r)
	if !ok {
		return
	}
	var input struct {
		Revision int64 `json:"revision"`
	}
	if !decodeJSONRequest(w, r, &input) {
		return
	}
	op, err := s.assistant.RetryOperation(r.Context(), agent, r.PathValue("operation"), input.Revision)
	writeResultWithStatus(w, http.StatusAccepted, operationListItem{PersonalAgentOperation: op}, err)
}

func (s *Server) handleMaintenanceList(w http.ResponseWriter, r *http.Request) {
	agent, ok := s.personalAgentOf(w, r)
	if !ok {
		return
	}
	// Only this assistant's own memory layer: project upkeep belongs to its
	// workspace and is read there (DEV-256).
	jobs, err := s.store.ListAssistantMemoryMaintenance(r.Context(), agent.ID)
	writeResult(w, jobs, err)
}

func (s *Server) handleMaintenanceAction(w http.ResponseWriter, r *http.Request) {
	agent, ok := s.personalAgentOf(w, r)
	if !ok {
		return
	}
	job, err := s.store.GetPersonalAgentMaintenance(r.Context(), agent.ID, r.PathValue("job"))
	if err == nil && job.Role != "memory" {
		err = store.ErrNotFound
	}
	if err != nil {
		writeResult(w, nil, err)
		return
	}
	var input struct {
		Action   string `json:"action"`
		Revision int64  `json:"revision"`
	}
	if !decodeJSONRequest(w, r, &input) {
		return
	}
	saved, err := s.assistant.MaintenanceAction(r.Context(), job, input.Action, input.Revision)
	writeResult(w, saved, err)
}

func (s *Server) handleAssistantRunControls(w http.ResponseWriter, r *http.Request) {
	agent, ok := s.personalAgentOf(w, r)
	if !ok {
		return
	}
	rows, err := s.store.ListPersonalAgentRunControls(r.Context(), agent.ID)
	writeResult(w, rows, err)
}

func (s *Server) handleStopAssistantRun(w http.ResponseWriter, r *http.Request) {
	agent, ok := s.personalAgentOf(w, r)
	if !ok {
		return
	}
	row, err := s.store.RequestPersonalAgentRunStop(r.Context(), agent.ID, r.PathValue("control"), "person_requested")
	writeResultWithStatus(w, http.StatusAccepted, row, err)
}
