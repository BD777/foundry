package assistant

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// An item's view is assembled in one place (DEV-422 PA-32): the items page,
// read_list, the item file in its home and the facts of its conversation's
// turn are formats of the view ItemViews builds.

// ItemViews is a page of one person's items as Foundry shows them: each with
// its helpers, the workspaces it touches, its plan with file references
// placed, and what Foundry derives when it is read (ItemRuntimes). Helpers
// are read once for the page (DEV-399, CHAT-19). reaches is what the reader
// reaches (nil: the person's own workspaces): a helper the person linked in a
// workspace the reader cannot reach is left out of everything the view
// shows.
func (s *Service) ItemViews(ctx context.Context, userID string, items []store.PersonalAgentListItem, helpers map[string][]store.PersonalAgentTask, reaches func(string) bool) ([]store.PersonalAgentItem, error) {
	return s.itemViews(ctx, userID, items, helpers, reaches, true)
}

// itemViews is ItemViews; without runtime it leaves out what is derived when
// read, which only a reader of the moment shows (the item file is not one).
func (s *Service) itemViews(ctx context.Context, userID string, items []store.PersonalAgentListItem, helpers map[string][]store.PersonalAgentTask, reaches func(string) bool, runtime bool) ([]store.PersonalAgentItem, error) {
	visible := make(map[string][]store.PersonalAgentTask, len(items))
	for _, listItem := range items {
		for _, task := range helpers[listItem.ID] {
			if task.PersonTracked {
				if reaches == nil {
					roles, err := s.store.WorkspaceRolesForUser(ctx, userID)
					if err != nil {
						return nil, err
					}
					reaches = func(id string) bool { return roles[id] != "" }
				}
				if !reaches(task.WorkspaceID) {
					continue
				}
			}
			visible[listItem.ID] = append(visible[listItem.ID], task)
		}
	}
	workspaces := map[string]store.WorkspaceProjection{}
	missing := map[string]bool{}
	workspace := func(id string) (store.WorkspaceProjection, bool, error) {
		if known, ok := workspaces[id]; ok || missing[id] {
			return known, ok, nil
		}
		read, err := s.store.GetWorkspace(ctx, id)
		switch {
		case errors.Is(err, store.ErrNotFound):
			missing[id] = true
			return read, false, nil
		case err != nil:
			return read, false, fmt.Errorf("read helper workspace: %w", err)
		}
		workspaces[id] = read
		return read, true, nil
	}
	var sessionIDs []string
	for _, listItem := range items {
		if listItem.HolderSessionID != "" {
			sessionIDs = append(sessionIDs, listItem.HolderSessionID)
		}
		for _, task := range visible[listItem.ID] {
			if _, _, err := workspace(task.WorkspaceID); err != nil {
				return nil, err
			}
			if task.SessionID != "" {
				sessionIDs = append(sessionIDs, task.SessionID)
			}
		}
	}
	sessions := map[string]store.HelperSessionState{}
	if len(sessionIDs) > 0 {
		read, err := s.store.HelperSessionStates(ctx, sessionIDs)
		if err != nil {
			return nil, fmt.Errorf("read helper sessions: %w", err)
		}
		sessions = read
	}
	var runtimes map[string]ItemRuntime
	if runtime {
		var err error
		if runtimes, err = s.itemRuntimes(ctx, userID, items, visible, sessions, time.Now()); err != nil {
			return nil, err
		}
	}
	isAssistantWorkspace := func(id string) bool {
		read, found, err := workspace(id)
		return err == nil && found && read.Kind == store.WorkspaceKindPersonalAgent
	}
	views := make([]store.PersonalAgentItem, 0, len(items))
	for _, listItem := range items {
		view := itemViewOf(listItem, visible[listItem.ID], workspaces, sessions, isAssistantWorkspace)
		if runtime, found := runtimes[listItem.ID]; found {
			activity := runtime.Activity
			view.Activity, view.Holder, view.NeedsYou = &activity, runtime.Holder, runtime.NeedsYou
			view.AnswerAt, view.AnswerUnread = runtime.Answer.AnswerAt, runtime.Answer.Unread
		}
		views = append(views, view)
	}
	return views, nil
}

// itemViewOf is an item with the helpers its reader sees, from what was read
// of their workspaces and sessions.
func itemViewOf(item store.PersonalAgentListItem, tasks []store.PersonalAgentTask, workspaces map[string]store.WorkspaceProjection, sessions map[string]store.HelperSessionState, isAssistantWorkspace func(string) bool) store.PersonalAgentItem {
	helpers := make([]store.PersonalAgentItemHelper, 0, len(tasks))
	for _, task := range tasks {
		helpers = append(helpers, itemHelperView(task, workspaces, sessions))
	}
	return store.PersonalAgentItem{
		ID:              item.ID,
		AssistantID:     item.AssistantID,
		IntentRevision:  int(item.IntentRevision),
		Revision:        int(item.Revision),
		Owner:           item.Owner,
		Text:            item.Text,
		When:            item.When,
		At:              item.At,
		Remind:          item.Remind,
		Status:          item.Status,
		Summary:         item.Summary,
		Quote:           item.Quote,
		Origin:          item.Origin,
		SourceSessionID: item.SourceSessionID,
		SourceInputID:   item.SourceInputID,
		Plan:            store.ItemFileRefWorkspaces(item, tasks, isAssistantWorkspace),
		HomeWorkspaceID: item.HomeWorkspaceID,
		Touches:         store.ItemTouches(item.HomeWorkspaceID, tasks),
		HolderSessionID: item.HolderSessionID,
		ArchivedAt:      item.ArchivedAt,
		Starred:         item.Starred,
		StarredAt:       item.StarredAt,
		RemindedAt:      item.RemindedAt,
		CreatedAt:       item.CreatedAt,
		UpdatedAt:       item.UpdatedAt,
		ClosedAt:        item.ClosedAt,
		Helpers:         helpers,
	}
}

// itemHelperView is one helper of an item: its session, its workspace, and
// whether it is archived.
func itemHelperView(task store.PersonalAgentTask, workspaces map[string]store.WorkspaceProjection, sessions map[string]store.HelperSessionState) store.PersonalAgentItemHelper {
	helper := store.PersonalAgentItemHelper{
		PersonTracked: task.PersonTracked,
		SessionID:     task.SessionID,
		Title:         task.Title,
		WorkspaceID:   task.WorkspaceID,
		Status:        task.Status,
		ReadOnly:      task.ReadOnly,
		StartedAt:     task.CreatedAt,
		EndedAt:       task.EndedAt,
	}
	if workspace, ok := workspaces[task.WorkspaceID]; ok {
		helper.Project = workspace.Name
	}
	if session, ok := sessions[task.SessionID]; ok && task.SessionID != "" {
		helper.Archived = session.ArchivedAt != ""
		helper.Model, helper.Effort = session.Model, session.Effort
		if task.PersonTracked {
			helper.StartedAt = session.StartedAt
		}
	}
	return helper
}

// helpersEndedSince counts the helpers that ended after the deliverable last
// changed (the item's creation when it never did).
func helpersEndedSince(d store.PersonalAgentItemDeliverable, itemCreatedAt string, helpers []store.PersonalAgentItemHelper) int {
	changed, err := time.Parse(time.RFC3339Nano, cmp.Or(d.UpdatedAt, itemCreatedAt))
	if err != nil {
		return 0
	}
	count := 0
	for _, helper := range helpers {
		if ended, err := time.Parse(time.RFC3339Nano, helper.EndedAt); err == nil && ended.After(changed) {
			count++
		}
	}
	return count
}
