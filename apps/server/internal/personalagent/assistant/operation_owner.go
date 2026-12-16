package assistant

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"log"
	"net/http"
	"strconv"
	"time"
	"unicode/utf8"

	"github.com/foundry-dev/foundry/apps/server/internal/personalagent"
	"github.com/foundry-dev/foundry/apps/server/internal/personalagent/flow"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// Who holds an item's work when a step is dispatched (DEV-420). An item's
// plan names its executing sessions per workspace. One that still runs
// (queued, running, blocked) holds the item: another step waits for it, a
// bounded time. One that ended (completed, failed, canceled, archived or
// deleted) holds nothing: a step to another session takes the item over.
const (
	defaultOwnerWaitLimit           = 15 * time.Minute
	defaultDispatchStallNoticeAfter = 2 * time.Minute
	firstWaitLease                  = 10 * time.Second
	maxOwnerWaitLease               = 60 * time.Second
)

// ownerCheck is how a step stands with its item's other executing sessions
// in the step's workspace.
type ownerCheck struct {
	// Conflict is one that still runs: the step waits for it.
	Conflict string
	// Stale are those that ended: the step takes the item over from them.
	Stale []string
}

// resolveOwner checks the item's executing sessions in workspaceID other
// than targetID, the session the step continues ("" for a new one).
func (s *Service) resolveOwner(ctx context.Context, item store.PersonalAgentListItem, workspaceID, targetID string) (ownerCheck, error) {
	var check ownerCheck
	if item.Plan == nil {
		return check, nil
	}
	for _, ref := range item.Plan.WorkRefs {
		if ref.Kind != "session" || ref.Relation != "executing" || ref.WorkspaceID != workspaceID || ref.ID == targetID {
			continue
		}
		running, err := s.sessionRuns(ctx, ref.ID)
		if err != nil {
			return check, err
		}
		if !running {
			check.Stale = append(check.Stale, ref.ID)
		} else if check.Conflict == "" {
			check.Conflict = ref.ID
		}
	}
	return check, nil
}

// sessionRuns reports whether a session still holds work: it exists, is not
// archived and its status is active.
func (s *Service) sessionRuns(ctx context.Context, sessionID string) (bool, error) {
	session, err := s.store.GetAgentSessionSummary(ctx, sessionID)
	if errors.Is(err, store.ErrNotFound) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return session.ArchivedAt == "" && store.IsActiveSessionStatus(session.Status), nil
}

// executingSession is the item's first executing session in workspaceID.
func executingSession(item store.PersonalAgentListItem, workspaceID string) string {
	if item.Plan == nil {
		return ""
	}
	for _, ref := range item.Plan.WorkRefs {
		if ref.Kind == "session" && ref.Relation == "executing" && ref.WorkspaceID == workspaceID {
			return ref.ID
		}
	}
	return ""
}

func ownerConflict(sessionID, workspaceID string) error {
	return refuse(store.PersonalAgentRefusalNotAllowed, http.StatusConflict,
		"existing_owner_conflict: session %s still runs this item in workspace %s (conflictSessionId %s); wait for it to end, or continue that session with send_message", sessionID, workspaceID, sessionID)
}

// ownerReason: the step stands on a session that holds its item.
func ownerReason(reason string) bool {
	return ownerWait(reason) || reason == "owner_permission_required"
}

// ownerWait: the step waits for a session that holds its item.
func ownerWait(reason string) bool {
	return reason == "existing_owner_conflict" || reason == "existing_owner_busy"
}

// stallNoticed: a wait the item's conversation hears of once it lasts. A
// paused assistant or an unfinished dependency is a wait someone chose.
func stallNoticed(reason string) bool {
	return reason != "assistant_paused" && reason != "dependency_pending" && reason != "dispatch_retry"
}

// waitLease is when a waiting step is tried again: a wait on a session backs
// off 10s, 20s, 40s, then every 60s; any other wait every 10s.
func waitLease(reason string, attempts int) time.Duration {
	if !ownerWait(reason) || attempts <= 1 {
		return firstWaitLease
	}
	lease := firstWaitLease << min(attempts-1, 3)
	return min(lease, maxOwnerWaitLease)
}

func (s *Service) ownerWaitLimit() time.Duration {
	return cmp.Or(s.OwnerWaitLimit, defaultOwnerWaitLimit)
}

func (s *Service) stallNoticeAfter() time.Duration {
	return cmp.Or(s.DispatchStallNoticeAfter, defaultDispatchStallNoticeAfter)
}

// noticeOperation tells the conversation that dispatched the step, while it
// follows the item, else whoever follows the item (ItemSignalTarget), that
// the step stalls, failed or was cancelled before a session took it; with no
// one following, the notice waits on the item for the next one.
func (s *Service) noticeOperation(ctx context.Context, op store.PersonalAgentOperation) {
	agent, err := s.store.GetAssistant(ctx, op.AssistantID)
	if err != nil {
		log.Printf("personal agent operation %s: notice: read assistant: %v", op.ID, err)
		return
	}
	if agent.State != store.PersonalAgentActive {
		return
	}
	language := personalagent.LanguageOf(agent.Settings, s.AccountLocale(ctx, agent.UserID))
	text := operationNoticeText(language, op, time.Now())
	notice := store.AgentSessionNotice{Kind: store.NoticeKindDispatchStalled, Title: op.StepKey, SessionID: op.ConflictSessionID, WorkspaceID: op.WorkspaceID, ItemID: op.ItemID}
	target := s.CurrentPart(ctx, op.SourceSessionID)
	if !s.liveItemFollower(ctx, op.AssistantID, target, "") {
		target = s.ItemSignalTarget(ctx, store.PersonalAgentItemRef{AssistantID: op.AssistantID, ItemID: op.ItemID}).SessionID
	}
	if target != "" && s.tell(ctx, target, store.NoticeKindDispatchStalled, text, notice) {
		log.Printf("personal agent operation %s: told %s of %s", op.ID, target, op.NoticedReason)
		return
	}
	s.queueNotice(ctx, SignalTarget{AssistantID: op.AssistantID, ItemID: op.ItemID}, op.SourceSessionID, store.NoticeKindDispatchStalled, text, "operation:"+op.ID, notice)
}

// operationNoticeTexts are the dispatch notices' texts, [Chinese, English].
var operationNoticeTexts = map[string][2]string{
	"stalled": {"派发步骤 %q（条目 %s，%s）还没有会话接手：已等待 %d 分钟、尝试 %d 次，原因 %s。%sFoundry 会继续自动重试。",
		"The dispatched step %q (item %s, %s) has no session yet: waiting %d minutes over %d attempts, reason %s. %sFoundry keeps retrying it."},
	"failed": {"派发步骤 %q（条目 %s，%s）失败了，没有会话接手：原因 %s。%s它不会再自动重试；需要时用新的 stepKey 再次 dispatch_item。",
		"The dispatched step %q (item %s, %s) failed before any session took it: reason %s. %sIt is not retried; dispatch_item again with a new stepKey when needed."},
	"cancelled": {"派发步骤 %q（条目 %s，%s）在会话接手前被取消：原因 %s。%s它不会再自动重试；需要时用新的 stepKey 再次 dispatch_item。",
		"The dispatched step %q (item %s, %s) was cancelled before any session took it: reason %s. %sIt is not retried; dispatch_item again with a new stepKey when needed."},
	"intentChanged": {"派发之后，条目的文字、时间、状态、归属工作区或模式变了，这一步按旧意图登记，不再执行。", "The item's text, time, status, home workspace or mode changed after the step was dispatched, so it no longer runs under the old intent. "},
	"conflict":      {"会话 %s 仍在执行这个条目：等它结束，或用 send_message 直接接续它。", "Session %s still runs this item: wait for it to end, or continue it with send_message. "},
	"busy":          {"目标会话 %s 正在运行：等它空闲后才会接手。", "The target session %s is running; it takes the step once idle. "},
	"session":       {"相关会话：%s。", "Session: %s. "},
}

func operationNoticeText(language string, op store.PersonalAgentOperation, now time.Time) string {
	say := func(key string, args ...any) string {
		return fmt.Sprintf(operationNoticeTexts[key][languageIndex(language)], args...)
	}
	advice := ""
	switch {
	case op.Reason == "existing_owner_conflict" && op.ConflictSessionID != "":
		advice = say("conflict", op.ConflictSessionID)
	case op.Reason == "existing_owner_busy" && op.ConflictSessionID != "":
		advice = say("busy", op.ConflictSessionID)
	case op.ConflictSessionID != "":
		advice = say("session", op.ConflictSessionID)
	case op.Reason == "intent_changed":
		advice = say("intentChanged")
	}
	switch op.Status {
	case "failed":
		return say("failed", op.StepKey, op.ItemID, op.ID, op.Reason, advice)
	case "cancelled":
		return say("cancelled", op.StepKey, op.ItemID, op.ID, op.Reason, advice)
	}
	minutes := 0
	if since, ok := parsePATime(op.WaitingSince); ok {
		minutes = int(now.Sub(since) / time.Minute)
	}
	return say("stalled", op.StepKey, op.ItemID, op.ID, minutes, op.Attempts, op.Reason, advice)
}

// RetryOperation is the person's retry of a failed step (POST
// operations/{id}/retry): the same brief, workspace, target and launch,
// captured as a new step of the same intent whose stepKey derives from the
// failed one. Retrying one failed revision twice answers the same step.
func (s *Service) RetryOperation(ctx context.Context, agent store.PersonalAgent, id string, revision int64) (store.PersonalAgentOperation, error) {
	failed, err := s.store.GetPersonalAgentOperation(ctx, agent.ID, id)
	if err != nil {
		return failed, err
	}
	if failed.Revision != revision {
		return store.PersonalAgentOperation{}, store.ErrPersonalAgentRevision
	}
	if failed.Status != "failed" {
		return store.PersonalAgentOperation{}, refuse(store.PersonalAgentRefusalNotAllowed, http.StatusConflict, "only a failed dispatch can be retried; this one is %s", failed.Status)
	}
	item, err := s.store.GetPersonalAgentItem(ctx, agent.ID, failed.ItemID)
	if err != nil {
		return store.PersonalAgentOperation{}, err
	}
	if item.Status != store.PersonalAgentItemOpen || item.ArchivedAt != "" {
		return store.PersonalAgentOperation{}, refuse(store.PersonalAgentRefusalNotAllowed, http.StatusConflict, "the item is no longer open")
	}
	if item.IntentRevision != failed.IntentRevision {
		return store.PersonalAgentOperation{}, fmt.Errorf("the item's intent changed since this dispatch: %w", store.ErrPersonalAgentRevision)
	}
	stepKey := retryStepKey(failed.StepKey, failed.Revision)
	retryID := flow.Key("paop", agent.UserID, item.ID, strconv.FormatInt(failed.IntentRevision, 10), stepKey)
	if existing, err := s.store.GetPersonalAgentOperation(ctx, agent.ID, retryID); err == nil {
		return existing, nil
	} else if !errors.Is(err, store.ErrNotFound) {
		return store.PersonalAgentOperation{}, err
	}
	if owners, err := s.resolveOwner(ctx, item, failed.WorkspaceID, failed.TargetSessionID); err != nil {
		return store.PersonalAgentOperation{}, err
	} else if owners.Conflict != "" {
		return store.PersonalAgentOperation{}, ownerConflict(owners.Conflict, failed.WorkspaceID)
	}
	hash, err := flow.Fingerprint(struct {
		RetryOf  string `json:"retryOf"`
		Revision int64  `json:"revision"`
	}{failed.ID, failed.Revision})
	if err != nil {
		return store.PersonalAgentOperation{}, err
	}
	return s.store.CapturePersonalAgentOperation(ctx, store.PersonalAgentOperation{
		ID: retryID, UserID: agent.UserID, AssistantID: agent.ID, ItemID: item.ID, IntentRevision: failed.IntentRevision,
		StepKey: stepKey, WorkspaceID: failed.WorkspaceID, SourceSessionID: failed.SourceSessionID,
		TargetSessionID: failed.TargetSessionID, ReplaceOwner: failed.ReplaceOwner, Binding: failed.Binding,
		TaskType: failed.TaskType, ExecutionChoice: failed.ExecutionChoice, InputID: flow.InputID(retryID),
		Prompt: failed.Prompt, RequestHash: hash,
	})
}

// retryStepKey derives a retry's stepKey from the failed step's, within
// dispatch_item's 100 characters.
func retryStepKey(stepKey string, revision int64) string {
	suffix := "~r" + strconv.FormatInt(revision, 10)
	if len(stepKey)+len(suffix) > 100 {
		stepKey = stepKey[:100-len(suffix)]
		for !utf8.ValidString(stepKey) {
			stepKey = stepKey[:len(stepKey)-1]
		}
	}
	return stepKey + suffix
}
