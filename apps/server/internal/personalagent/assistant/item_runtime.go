package assistant

import (
	"cmp"
	"context"
	"fmt"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/personalagent/item"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// ItemRuntime is what Foundry derives for an item when it is read: what is
// happening on it, its holder as it stands, what waits on the person and its
// conversation's unread marker. The items page and read_list both show it.
type ItemRuntime struct {
	Activity store.PersonalAgentItemActivity
	Holder   *store.PersonalAgentItemHolder
	NeedsYou []store.PersonalAgentItemNeedsYou
	Answer   store.PersonalAgentItemAnswer
	// facts are what Activity was derived from (the escalator's rechecks).
	facts item.Facts
}

// ItemRuntimes loads the facts of a page of one person's items at once (their
// holders' and helpers' sessions, latest steps, requests and answer markers)
// and derives each item's runtime, by item id.
func (s *Service) ItemRuntimes(ctx context.Context, userID string, items []store.PersonalAgentListItem, helpers map[string][]store.PersonalAgentTask, now time.Time) (map[string]ItemRuntime, error) {
	if len(items) == 0 {
		return map[string]ItemRuntime{}, nil
	}
	var sessionIDs []string
	for _, listItem := range items {
		if listItem.HolderSessionID != "" {
			sessionIDs = append(sessionIDs, listItem.HolderSessionID)
		}
		for _, helper := range helpers[listItem.ID] {
			if helper.SessionID != "" {
				sessionIDs = append(sessionIDs, helper.SessionID)
			}
		}
	}
	sessions, err := s.store.HelperSessionStates(ctx, sessionIDs)
	if err != nil {
		return nil, err
	}
	return s.itemRuntimes(ctx, userID, items, helpers, sessions, now)
}

// itemRuntimes is ItemRuntimes over the sessions of the items' holders and
// helpers, already read.
func (s *Service) itemRuntimes(ctx context.Context, userID string, items []store.PersonalAgentListItem, helpers map[string][]store.PersonalAgentTask, sessions map[string]store.HelperSessionState, now time.Time) (map[string]ItemRuntime, error) {
	runtimes := make(map[string]ItemRuntime, len(items))
	if len(items) == 0 {
		return runtimes, nil
	}
	ids := make([]string, 0, len(items))
	for _, listItem := range items {
		ids = append(ids, listItem.ID)
	}
	operations, err := s.store.LatestPersonalAgentOperations(ctx, userID, ids)
	if err != nil {
		return nil, err
	}
	requests, err := s.ItemRequests(ctx, userID)
	if err != nil {
		return nil, err
	}
	answers, err := s.store.PersonalAgentItemAnswers(ctx, "", ids)
	if err != nil {
		return nil, fmt.Errorf("read item answers: %w", err)
	}
	online := map[string]bool{}
	connected := func(deviceID string) bool {
		if deviceID == "" || s.devices == nil {
			return false
		}
		known, read := online[deviceID]
		if !read {
			known = s.devices.Connected(deviceID)
			online[deviceID] = known
		}
		return known
	}
	for _, listItem := range items {
		request := requests[listItem.ID]
		answer := answers[listItem.ID]
		facts := item.Facts{Item: listItem, PendingForPerson: request.ForPerson, RequestSince: request.ForPersonSince,
			PendingForAssistant: request.ForAssistant, AnswerUnread: answer.Unread, AnswerAt: answer.AnswerAt}
		runtime := ItemRuntime{NeedsYou: request.NeedsYou, Answer: answer}
		if state, found := sessions[listItem.HolderSessionID]; found && listItem.HolderSessionID != "" {
			facts.Holder = &item.Holder{SessionID: listItem.HolderSessionID, Status: state.Status, Archived: state.ArchivedAt != "",
				LastTurnFailed: state.Status == "failed", StartedAt: state.StartedAt, EndedAt: state.CompletedAt,
				DeviceID: state.DeviceID, DeviceOnline: connected(state.DeviceID)}
			runtime.Holder = &store.PersonalAgentItemHolder{SessionID: listItem.HolderSessionID, Status: state.Status, Model: state.Model, Effort: state.Effort,
				LastTurnFailed: facts.Holder.LastTurnFailed}
		}
		for _, task := range helpers[listItem.ID] {
			if task.SessionID != "" {
				state, found := sessions[task.SessionID]
				facts.Helpers = append(facts.Helpers, helperFact(task, state, found, connected))
			}
		}
		if op, found := operations[listItem.ID]; found {
			facts.Operation = &item.Operation{Status: op.Status, Reason: op.Reason, UpdatedAt: op.UpdatedAt, SessionID: op.SessionID}
		}
		runtime.Activity, runtime.facts = item.DeriveActivity(facts, now), facts
		runtimes[listItem.ID] = runtime
	}
	return runtimes, nil
}

// helperFact is a helper as DeriveActivity reads it: its session's own
// status while the session is known, asking while its task waits on a
// question, else its task's status in the session's words.
func helperFact(task store.PersonalAgentTask, state store.HelperSessionState, found bool, connected func(string) bool) item.Helper {
	helper := item.Helper{SessionID: task.SessionID, Status: sessionStatusOfTask(task.Status), StartedAt: task.CreatedAt,
		EndedAt: task.EndedAt, StuckSince: task.StuckSince}
	if found {
		if task.Status != store.PersonalAgentTaskAsking && state.Status != "" {
			helper.Status = state.Status
		}
		helper.StartedAt = cmp.Or(state.StartedAt, helper.StartedAt)
		if !store.IsActiveSessionStatus(helper.Status) {
			helper.EndedAt = cmp.Or(helper.EndedAt, state.CompletedAt)
		}
		helper.DeviceID, helper.DeviceOnline = state.DeviceID, connected(state.DeviceID)
	}
	return helper
}

// sessionStatusOfTask names a task status as its session's.
func sessionStatusOfTask(status string) string {
	switch status {
	case store.PersonalAgentTaskDone:
		return "completed"
	case store.PersonalAgentTaskCancelled:
		return "canceled"
	}
	return status
}
