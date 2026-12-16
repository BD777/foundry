package assistant

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"log"
	"reflect"
	"strconv"
	"strings"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/dispatchtiming"
	"github.com/foundry-dev/foundry/apps/server/internal/modeladmission"
	"github.com/foundry-dev/foundry/apps/server/internal/permission"
	"github.com/foundry-dev/foundry/apps/server/internal/personalagent/flow"
	"github.com/foundry-dev/foundry/apps/server/internal/personalagent/run"
	"github.com/foundry-dev/foundry/apps/server/internal/sessions"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
	"github.com/foundry-dev/foundry/apps/server/internal/textcut"
)

// DispatchItem is dispatch_item: one durable step of an item's work,
// captured once per item, intent revision and stepKey, which
const (
	dispatchClaimTimeout       = 30 * time.Second
	dispatchPreparationTimeout = 60 * time.Second
	// Cover claim bookkeeping, preparation, and both committed send attempts.
	dispatchLease = 4 * time.Minute
)

// drainOperations hands to a session. It is the item-tied path; a helper
// that needs no item starts through the generic create_session. control
// resolves a session the caller names, refusing one it may not control.
func (s *Service) DispatchItem(ctx context.Context, scope Scope, args map[string]json.RawMessage, control func(sessionID string) (store.AgentSession, error), choose func(store.CreateAgentSessionInput) (*store.ModelLaunchBinding, error)) (store.PersonalAgentOperation, error) {
	received := time.Now()
	var spec struct {
		ReplaceOwner      bool   `json:"replaceOwner"`
		ItemID            string `json:"itemId"`
		IntentRevision    int64  `json:"intentRevision"`
		StepKey           string `json:"stepKey"`
		WorkspaceID       string `json:"workspaceId"`
		SessionID         string `json:"sessionId"`
		ExecutionChoice   string `json:"executionChoice"`
		Provider          string `json:"provider,omitempty"`
		ProfileID         string `json:"profileId,omitempty"`
		Model             string `json:"model,omitempty"`
		Effort            string `json:"effort,omitempty"`
		TaskType          string `json:"taskType,omitempty"`
		ModelChoiceReason string `json:"modelChoiceReason,omitempty"`
		Prompt            string `json:"prompt"`
	}
	if err := DecodeArgs(args, &spec); err != nil {
		return store.PersonalAgentOperation{}, err
	}
	taskType, err := store.NormalizeModelTaskType(spec.TaskType)
	if err != nil {
		return store.PersonalAgentOperation{}, invalid("%s", err)
	}
	spec.TaskType = taskType
	if err := checkConversationItemScope(scope, spec.ItemID); err != nil {
		return store.PersonalAgentOperation{}, err
	}
	if strings.TrimSpace(spec.StepKey) == "" || len(spec.StepKey) > 100 || strings.TrimSpace(spec.Prompt) == "" || len(spec.Prompt) > 128*1024 {
		return store.PersonalAgentOperation{}, invalid("a stable stepKey and bounded prompt are required")
	}
	spec.ExecutionChoice = strings.TrimSpace(spec.ExecutionChoice)
	if spec.ExecutionChoice == "" {
		spec.ExecutionChoice = "default"
	}
	if err := scope.StartRefusal(spec.WorkspaceID); err != nil {
		return store.PersonalAgentOperation{}, err
	}
	var continued *store.ModelLaunchBinding
	// Explicit continuation must reference a session the caller may control.
	if spec.ReplaceOwner && spec.SessionID == "" {
		return store.PersonalAgentOperation{}, invalid("replaceOwner requires the previous owner sessionId")
	}
	hash, err := flow.Fingerprint(spec)
	if err != nil {
		return store.PersonalAgentOperation{}, err
	}
	id := flow.Key("paop", scope.Agent.UserID, spec.ItemID, strconv.FormatInt(spec.IntentRevision, 10), spec.StepKey)
	if existing, err := s.store.GetPersonalAgentOperation(ctx, scope.Agent.ID, id); err == nil {
		if existing.RequestHash != hash {
			return store.PersonalAgentOperation{}, store.ErrIdempotencyConflict
		}
		return existing, nil
	} else if !errors.Is(err, store.ErrNotFound) {
		return store.PersonalAgentOperation{}, err
	}
	if spec.ExecutionChoice != "default" {
		return store.PersonalAgentOperation{}, invalid("executionChoice was retired; pass profileId and model from model_options")
	}
	item, err := s.store.GetPersonalAgentItem(ctx, scope.Agent.ID, spec.ItemID)
	if err != nil {
		return store.PersonalAgentOperation{}, err
	}
	targetID := spec.SessionID
	if targetID == "" {
		targetID = executingSession(item, spec.WorkspaceID)
	}
	// A running executor of the item refuses the step now rather than
	// leaving it queued behind that session; an ended one hands over.
	if owners, err := s.resolveOwner(ctx, item, spec.WorkspaceID, targetID); err != nil {
		return store.PersonalAgentOperation{}, err
	} else if owners.Conflict != "" {
		return store.PersonalAgentOperation{}, ownerConflict(owners.Conflict, spec.WorkspaceID)
	}
	if targetID != "" {
		target, err := control(targetID)
		if err != nil {
			return store.PersonalAgentOperation{}, err
		}
		if target.WorkspaceID != spec.WorkspaceID {
			return store.PersonalAgentOperation{}, invalid("session belongs to a different workspace")
		}
		if !spec.ReplaceOwner {
			if (spec.Provider != "" && spec.Provider != target.Provider) ||
				(spec.ProfileID != "" && spec.ProfileID != target.ProfileID) ||
				(spec.Model != "" && spec.Model != target.Model) ||
				(spec.Effort != "" && spec.Effort != target.Effort()) {
				return store.PersonalAgentOperation{}, invalid("send_message switches the model of an existing session before continuing it")
			}
			continued = &store.ModelLaunchBinding{DeviceID: target.DeviceID, AgentID: target.AgentID,
				ProfileID: target.ProfileID, ProfileFingerprint: target.ProfileFingerprint, Runtime: target.Provider, Model: target.Model, Effort: target.Effort(),
				Reason: cmp.Or(spec.ModelChoiceReason, run.ReasonContinuedSession)}
		}
	}
	binding := continued
	if binding == nil {
		input := store.CreateAgentSessionInput{CreatedByUserID: scope.Agent.UserID, ParentSessionID: scope.SessionID,
			WorkspaceID: spec.WorkspaceID, Provider: spec.Provider, ProfileID: spec.ProfileID,
			Model: spec.Model, TaskType: spec.TaskType, ModelChoiceReason: spec.ModelChoiceReason}
		if spec.Effort != "" {
			input.ClaudeEffort, input.CodexReasoningEffort, input.AntigravityEffort = spec.Effort, spec.Effort, spec.Effort
		}
		binding, err = choose(input)
		if err != nil {
			return store.PersonalAgentOperation{}, err
		}
	}
	op, err := s.store.CapturePersonalAgentOperation(ctx, store.PersonalAgentOperation{ID: id, UserID: scope.Agent.UserID, AssistantID: scope.Agent.ID, ItemID: spec.ItemID, IntentRevision: spec.IntentRevision, StepKey: spec.StepKey, WorkspaceID: spec.WorkspaceID, SourceSessionID: scope.SessionID, SourceInputID: scope.Turn.ID, TargetSessionID: targetID, Binding: binding, TaskType: spec.TaskType, ReplaceOwner: spec.ReplaceOwner, InputID: flow.InputID(id), Prompt: spec.Prompt, RequestHash: hash})
	if err == nil {
		s.timeOperation(op, dispatchtiming.Elapsed("operation.receipt", received), true)
	}
	return op, err
}

// drainOperations performs no inference. Each dispatch has a
// durable instruction and lease; it must not delay receipt processing on
// another device.
func (s *Service) drainOperations(ctx context.Context) {
	ops, err := s.store.DuePersonalAgentOperations(ctx, time.Now().UTC().Format(time.RFC3339Nano), 20)
	if err != nil {
		return
	}
	for _, op := range ops {
		if ctx.Err() != nil {
			return
		}
		s.DeliverOperation(ctx, op)
	}
}

// DeliverOperation moves one dispatched operation on: reconciles its
// receipt, or hands it to its session (a new one, or the owner it names)
// through the same start/send path any assistant helper uses. The durable
// operation stays the outbox: its lease, intent revision and input id are
// what make a retry idempotent.
func (s *Service) DeliverOperation(ctx context.Context, op store.PersonalAgentOperation) {
	started := time.Now()
	s.timeOperation(op, dispatchtiming.Mark("operation.drain"), true)
	defer func() { s.timeOperation(op, dispatchtiming.Elapsed("operation.drain_end", started), false) }()
	save := func(status, reason, session string) {
		now := time.Now()
		op.Status, op.Reason, op.SessionID = status, reason, session
		op.LeaseUntil = ""
		if !ownerReason(reason) {
			op.ConflictSessionID = ""
		}
		notify := false
		switch {
		case status == "waiting" && reason != "dispatch_retry":
			// The wait counts from the step's first wait: switching between
			// reasons never restarts the bound.
			if op.WaitingSince == "" {
				op.WaitingSince = formatPATime(now)
			}
			op.Attempts++
			since, _ := parsePATime(op.WaitingSince)
			waited := now.Sub(since)
			if ownerWait(reason) && waited >= s.ownerWaitLimit() {
				// A step never waits on a session forever: it fails, and its
				// conversation is told, after the bounded wait.
				op.Status = "failed"
				log.Printf("personal agent operation %s: %s on %s for %s after %d attempts: failed", op.ID, reason, op.ConflictSessionID, waited.Round(time.Second), op.Attempts)
				break
			}
			op.LeaseUntil = now.Add(waitLease(reason, op.Attempts)).UTC().Format(time.RFC3339Nano)
			if ownerWait(reason) {
				log.Printf("personal agent operation %s: %s on %s (attempt %d, waiting %s)", op.ID, reason, op.ConflictSessionID, op.Attempts, waited.Round(time.Second))
			}
			if stallNoticed(reason) && waited >= s.stallNoticeAfter() && op.NoticedReason != "stalled:"+reason {
				op.NoticedReason, notify = "stalled:"+reason, true
			}
		case status == "delivered":
			op.LeaseUntil = now.Add(10 * time.Second).UTC().Format(time.RFC3339Nano)
		}
		// A step that failed or was cancelled before any session took it has
		// no helper to report it: its conversation is told once. A step of
		// an assistant-owned item is that item's attention, which the item
		// watch tells.
		if (op.Status == "failed" || op.Status == "cancelled") && session == "" && !s.itemEscalates(ctx, op.AssistantID, op.ItemID) &&
			op.NoticedReason != op.Status+":"+op.Reason {
			op.NoticedReason, notify = op.Status+":"+op.Reason, true
		}
		receiptCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
		defer cancel()
		if saved, e := s.store.SavePersonalAgentOperation(receiptCtx, op); e == nil {
			op = saved
			s.timeOperation(op, timedReason("operation."+op.Status, reason), false)
			if op.ItemID != "" {
				s.watch.ItemsChanged(store.PersonalAgentItemRef{AssistantID: op.AssistantID, ItemID: op.ItemID})
			}
			if session != "" {
				s.linkOperation(receiptCtx, saved, session)
			}
			if notify {
				noticeCtx, done := context.WithTimeout(context.WithoutCancel(ctx), 15*time.Second)
				defer done()
				s.noticeOperation(noticeCtx, saved)
			}
		} else if !errors.Is(e, store.ErrPersonalAgentRevision) {
			log.Printf("personal agent operation %s: save receipt: %v", op.ID, e)
		}
	}
	claimCtx, finishClaim := context.WithTimeout(ctx, dispatchClaimTimeout)
	defer finishClaim()
	if receipt, err := s.store.WorkRunInputSession(claimCtx, op.InputID); err == nil {
		session, err := s.store.GetAgentSessionSummary(claimCtx, receipt)
		if err != nil || session.CreatedByUserID != op.UserID || session.WorkspaceID != op.WorkspaceID {
			return
		}
		if session.Input.ID != op.InputID {
			if op.Status != "delivered" {
				save("delivered", "owner_input_changed_requires_evidence", receipt)
			}
			save("review", "owner_input_changed_requires_evidence", receipt)
			return
		}
		if agent, e := s.store.GetAssistant(claimCtx, op.AssistantID); e == nil {
			s.RecordTask(claimCtx, agent, op.SourceSessionID, session, "")
		}
		if op.Status == "delivered" && session.Input.ID == op.InputID {
			switch session.Status {
			case "completed":
				save("review", "execution_completed_requires_evidence", receipt)
			case "failed":
				save("failed", "execution_failed", receipt)
			case "canceled":
				save("cancelled", "execution_cancelled", receipt)
			default:
				save("delivered", "", receipt)
			}
		} else {
			save("delivered", "", receipt)
		}
		return
	} else if !errors.Is(err, store.ErrNotFound) {
		return
	}
	if op.Status == "unknown" || op.Status == "delivered" {
		return
	}
	op.Status, op.LeaseUntil = "dispatching", time.Now().Add(dispatchLease).UTC().Format(time.RFC3339Nano)
	claimed, err := s.store.SavePersonalAgentOperation(claimCtx, op)
	finishClaim()
	if err != nil {
		// Recheck intent inside the transactional claim. No stale plan executes.
		if errors.Is(err, store.ErrPersonalAgentRevision) || errors.Is(err, store.ErrNotFound) || strings.Contains(err.Error(), "does not authorize") {
			save("cancelled", "intent_changed", "")
		}
		if strings.Contains(err.Error(), "dependency_pending") {
			save("waiting", "dependency_pending", "")
		}
		return
	}
	op = claimed
	ctx = sessions.ObservePreparation(ctx, func(phase string, started time.Time) {
		s.timeOperation(claimed, dispatchtiming.Elapsed(phase, started), false)
	})
	ctx, cancel := context.WithTimeout(sessions.WithCommittedDispatch(context.WithoutCancel(ctx)), dispatchPreparationTimeout)
	defer cancel()
	retry := func(err error) {
		log.Printf("personal agent operation %s: prepare dispatch: %v", op.ID, err)
		if op.Reason == "dispatch_retry" {
			save("failed", "dispatch_unavailable", "")
			return
		}
		save("waiting", "dispatch_retry", "")
	}
	agent, err := s.store.GetAssistant(ctx, op.AssistantID)
	if err != nil {
		retry(err)
		return
	}
	if agent.State == store.PersonalAgentStopped {
		save("waiting", "assistant_paused", "")
		return
	}
	// The package may have changed since the step was captured.
	if pkg, err := s.store.GetPermissionPackage(ctx, agent.UserID, agent.PermissionPackageID); err != nil {
		retry(err)
		return
	} else if !(permission.Access{Applicable: true, Agent: agent, Package: pkg}).WorkspaceAllowed(op.WorkspaceID) {
		save("waiting", "workspace_not_permitted", "")
		return
	}
	// Reuse the session already executing this item.
	item, err := s.store.GetPersonalAgentItem(ctx, op.AssistantID, op.ItemID)
	if err != nil {
		retry(err)
		return
	}
	targetID := op.TargetSessionID
	if targetID == "" && op.Binding == nil {
		// A legacy step without a captured launch continues the executor.
		targetID = executingSession(item, op.WorkspaceID)
	}
	owners, err := s.resolveOwner(ctx, item, op.WorkspaceID, targetID)
	if err != nil {
		retry(err)
		return
	}
	if owners.Conflict != "" {
		op.ConflictSessionID = owners.Conflict
		save("waiting", "existing_owner_conflict", "")
		return
	}
	var target store.AgentSession
	if targetID != "" {
		target, err = s.store.GetAgentSessionSummary(ctx, targetID)
		if err != nil && !errors.Is(err, store.ErrNotFound) {
			retry(err)
			return
		}
		if err != nil || target.CreatedByUserID != op.UserID || target.WorkspaceID != op.WorkspaceID {
			// Nothing changes this by waiting: the step fails at once.
			op.ConflictSessionID = targetID
			save("failed", "owner_permission_required", "")
			return
		}
		if store.IsActiveSessionStatus(target.Status) {
			op.ConflictSessionID = targetID
			save("waiting", "existing_owner_busy", "")
			return
		}
	}
	// Continue on the captured session binding, or launch the captured choice.
	var snapshot store.PersonalAgentRunSnapshot
	endDefaults := sessions.StartPreparation(ctx, "prep.execution_defaults")
	if targetID != "" && !op.ReplaceOwner {
		if op.Binding != nil && (op.Binding.ProfileID != target.ProfileID || op.Binding.Runtime != target.Provider ||
			op.Binding.Model != target.Model || op.Binding.Effort != target.Effort() ||
			op.Binding.ProfileFingerprint != target.ProfileFingerprint) {
			save("failed", "continued_model_changed", "")
			return
		}
		snapshot, err = s.runs.PinSession(ctx, agent, op.ID, "executor", target)
	} else {
		if op.Binding != nil {
			snapshot, err = s.runs.PinLaunch(ctx, agent, op.ID, op.WorkspaceID, *op.Binding)
		} else {
			snapshot, err = s.runs.PinExecutor(ctx, agent, op.ID, "executor", op.WorkspaceID, op.ExecutionChoice)
		}
		if err == nil {
			err = s.runs.CheckPinned(ctx, snapshot)
		}
	}
	endDefaults()
	if err != nil {
		if ctx.Err() != nil {
			retry(err)
			return
		}
		status := "waiting"
		if op.Binding != nil {
			status = "failed"
		}
		save(status, "execution_configuration_unavailable", "")
		return
	}
	op.SnapshotID = snapshot.ID
	pinned, err := s.store.SavePersonalAgentOperation(ctx, op)
	if err != nil {
		if !errors.Is(err, store.ErrPersonalAgentRevision) {
			retry(err)
		}
		return
	}
	op = pinned
	if !s.devices.Connected(snapshot.DeviceID) {
		save("waiting", "device_offline", "")
		return
	}
	// The assistant's own prompt is the brief. Foundry adds no item,
	// approval or goal preamble of its own.
	prompt := op.Prompt
	s.timeOperation(op, dispatchtiming.Mark("operation.target_start"), false)
	reason := snapshot.SelectionReason
	if op.Binding != nil {
		reason = cmp.Or(op.Binding.Reason, reason)
	}
	var session store.AgentSession
	if targetID != "" && !op.ReplaceOwner {
		if _, _, err = s.AdmitSession(ctx, store.CreateAgentSessionInput{CreatedByUserID: op.UserID, WorkspaceID: op.WorkspaceID, ParentSessionID: op.SourceSessionID, Source: store.SessionSourceAgent}); err != nil {
			save("waiting", "execution_policy_limit", "")
			return
		}
		if target, e := s.store.GetAgentSessionSummary(ctx, targetID); e == nil {
			s.RecordTask(ctx, agent, op.SourceSessionID, target, "")
		}
		session, err = s.sessions.Send(ctx, targetID, store.SendAgentSessionInput{ExecutionBudget: run.ExecutionBudget(snapshot), Prompt: prompt, InputID: op.InputID, SentBySessionID: op.SourceSessionID, RequireIdle: true, TaskType: op.TaskType, ModelChoiceReason: reason, PersonalAgentOperationID: op.ID, PersonalAgentOperationRevision: op.Revision}, nil)
	} else {
		// A new helper starts exactly as create_session starts one: the
		// generic admission and scope with the operation's binding
		// pinned for idempotent delivery.
		input := store.CreateAgentSessionInput{
			CreatedByUserID: op.UserID, WorkspaceID: op.WorkspaceID,
			Prompt: prompt, InputID: op.InputID, Title: textcut.Prefix(item.Text, 160),
			Source: store.SessionSourceAgent, ParentSessionID: op.SourceSessionID,
			PersonalAgentOperationID: op.ID, PersonalAgentOperationRevision: op.Revision,
			ExecutionBudget: run.ExecutionBudget(snapshot), TaskType: op.TaskType, ModelChoiceReason: reason,
		}
		endHelper := sessions.StartPreparation(ctx, "prep.helper_defaults")
		_, err = s.ApplyHelperDefaults(ctx, &input, &snapshot)
		endHelper()
		if err == nil {
			err = s.sessions.ResolveDevice(ctx, &input)
		}
		if err == nil {
			session, err = s.sessions.CreateAndDispatch(ctx, input, sessions.StartOptions{Reconcile: true, BeforeDispatch: func(_ context.Context, created store.AgentSession) error {
				observed := op
				observed.SessionID = created.ID
				s.timeOperation(observed, dispatchtiming.Mark("operation.target_created"), false)
				return nil
			}})
		}
	}
	var admission *modeladmission.Refusal
	if errors.As(err, &admission) {
		fact := store.ModelAdmissionRefusal(*admission)
		op.AdmissionRefusal = &fact
		save("failed", admission.Code, session.ID)
		return
	}
	if session.ID != "" {
		if session.Status == "failed" {
			save("failed", "execution_failed", session.ID)
			return
		}
		save("delivered", "", session.ID)
	} else if err != nil {
		if !errors.Is(err, store.ErrPersonalAgentRevision) {
			retry(err)
		}
	}
}

func (s *Service) linkOperation(ctx context.Context, op store.PersonalAgentOperation, sessionID string) {
	item, err := s.store.GetPersonalAgentItem(ctx, op.AssistantID, op.ItemID)
	if err != nil || item.IntentRevision != op.IntentRevision || item.Plan == nil {
		return
	}
	linked := false
	for _, ref := range item.Plan.WorkRefs {
		if ref.Kind == "session" && ref.ID == sessionID {
			linked = true
		}
	}
	if tasks, e := s.store.ListPersonalAgentTasks(ctx, op.AssistantID, nil); e != nil {
		log.Printf("personal agent %s: list tasks for item %s: %v", op.AssistantID, item.ID, e)
	} else {
		for _, task := range tasks {
			if task.SessionID == sessionID {
				if e := s.setTaskItem(ctx, task, item.ID); e != nil {
					log.Printf("personal agent %s: tie task %s to item %s: %v", op.AssistantID, task.ID, item.ID, e)
				}
				break
			}
		}
	}
	// The tie above saved the item again: edit its current copy.
	item, err = s.store.GetPersonalAgentItem(ctx, op.AssistantID, op.ItemID)
	if err != nil || item.IntentRevision != op.IntentRevision || item.Plan == nil {
		return
	}
	previous := *item.Plan
	previous.WorkRefs = append([]store.PersonalAgentWorkReference(nil), item.Plan.WorkRefs...)
	if op.ReplaceOwner {
		for i, ref := range item.Plan.WorkRefs {
			if ref.Kind == "session" && ref.ID == op.TargetSessionID && ref.Relation == "executing" {
				item.Plan.WorkRefs[i].Relation = "observing"
			}
		}
	}
	// The session that took the step executes the item from now on, even when
	// it was only observed before; executors that ended step back.
	if !linked || op.Status == "delivered" || op.Status == "review" {
		item.Plan.WorkRefs = withSessionRelation(item.Plan.WorkRefs, sessionID, op.WorkspaceID, "executing")
		for i, ref := range item.Plan.WorkRefs {
			if ref.Kind != "session" || ref.Relation != "executing" || ref.ID == sessionID || ref.WorkspaceID != op.WorkspaceID {
				continue
			}
			if running, err := s.sessionRuns(ctx, ref.ID); err == nil && !running {
				item.Plan.WorkRefs[i].Relation = "observing"
			}
		}
	}
	switch op.Status {
	case "review":
		item.Plan.Progress = "review"
	case "failed", "cancelled":
		item.Plan.Progress = "waiting"
	default:
		item.Plan.Progress = "working"
	}
	if reflect.DeepEqual(previous, *item.Plan) {
		return
	}
	_, _ = s.store.SavePersonalAgentItem(ctx, store.PersonalAgentActorAssistant, item) // next reconciliation retries a concurrent edit
}

// withSessionRelation sets the relation of a session's reference on an item's
// plan, adding the reference when the item has none for it.
func withSessionRelation(refs []store.PersonalAgentWorkReference, sessionID, workspaceID, relation string) []store.PersonalAgentWorkReference {
	for i, ref := range refs {
		if ref.Kind == "session" && ref.ID == sessionID {
			refs[i].Relation = relation
			return refs
		}
	}
	return append(refs, store.PersonalAgentWorkReference{Kind: "session", ID: sessionID, WorkspaceID: workspaceID, Relation: relation})
}
