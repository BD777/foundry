package sqlitestore

import (
	"context"
	"errors"

	"github.com/foundry-dev/foundry/apps/server/internal/personalagent"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

func (s *Store) trackNewChat(ctx context.Context, session store.AgentSession, item store.PersonalAgentListItem) (store.PersonalAgentListItem, error) {
	signal := personalagent.TrackedChatSignal(session, "The person linked this existing chat to the item for follow-up.", "tracked_chat_linked")
	return s.TrackPersonalAgentSession(ctx, session.ID, item, signal)
}

func (s *Store) PersonalAgentSessionTracking(ctx context.Context, sessionID string) (store.PersonalAgentItemRef, error) {
	helper, err := s.linkedHelper(ctx, sessionID)
	if err != nil {
		return store.PersonalAgentItemRef{}, err
	}
	if !helper.PersonTracked {
		return store.PersonalAgentItemRef{}, store.ErrNotFound
	}
	return store.PersonalAgentItemRef{AssistantID: helper.AssistantID, ItemID: helper.ItemID}, nil
}

func (s *Store) TrackPersonalAgentSession(ctx context.Context, sessionID string, item store.PersonalAgentListItem, signal store.PersonalAgentItemSignal) (store.PersonalAgentListItem, error) {
	var result store.PersonalAgentListItem
	err := s.withTx(ctx, func(tx *Store) error {
		session, err := tx.GetAgentSessionRecord(ctx, sessionID)
		if err != nil {
			return err
		}
		if session.CreatedByUserID != item.UserID || session.ArchivedAt != "" {
			return store.ErrNotFound
		}
		var managed bool
		if err := tx.reader().QueryRowContext(ctx, "SELECT EXISTS(SELECT 1 FROM pa_tasks WHERE session_id = ?)", sessionID).Scan(&managed); err != nil {
			return err
		}
		if managed {
			return store.ErrIdempotencyConflict
		}
		link, err := tx.linkedHelper(ctx, sessionID)
		if err == nil {
			if !link.PersonTracked || link.AssistantID != item.AssistantID || (item.ID != "" && item.ID != link.ItemID) {
				return store.ErrIdempotencyConflict
			}
			result, err = tx.GetPersonalAgentItem(ctx, link.AssistantID, link.ItemID)
			if err == nil && item.ID == "" && (result.CaptureKey != item.CaptureKey || result.CaptureHash != item.CaptureHash) {
				return store.ErrIdempotencyConflict
			}
			return err
		}
		if !errors.Is(err, store.ErrNotFound) {
			return err
		}
		if item.ID == "" {
			result, err = tx.AddPersonalAgentItem(ctx, store.PersonalAgentActorPerson, item)
		} else {
			result, err = tx.GetPersonalAgentItem(ctx, item.AssistantID, item.ID)
		}
		if err != nil {
			return err
		}
		if result.UserID != item.UserID || result.Text == "" || result.ArchivedAt != "" || result.Status != store.PersonalAgentItemOpen {
			return store.ErrIdempotencyConflict
		}

		now := paNow()
		status := store.PersonalAgentTaskStatusOf(session.Status)
		endedAt := ""
		if helperFinished(status) {
			endedAt = session.CompletedAt
		}
		if _, err := tx.conn().ExecContext(ctx, `INSERT INTO pa_item_helpers
			(session_id, assistant_id, item_id, created_at, status, ended_at, person_tracked)
			VALUES (?, ?, ?, ?, ?, ?, 1)`, sessionID, result.AssistantID, result.ID, now, status, endedAt); err != nil {
			return err
		}
		if err := tx.recordItemEvent(ctx, result, now, store.PersonalAgentActorPerson, "session_tracked", store.PersonalAgentItemEventDetail{}); err != nil {
			return err
		}
		signal.AssistantID, signal.ItemID = result.AssistantID, result.ID
		_, err = tx.QueuePersonalAgentItemSignal(ctx, signal)
		return err
	})
	return result, err
}

func (s *Store) UntrackPersonalAgentSession(ctx context.Context, userID, sessionID, itemID string) error {
	return s.withTx(ctx, func(tx *Store) error {
		ref, err := tx.PersonalAgentSessionTracking(ctx, sessionID)
		if errors.Is(err, store.ErrNotFound) {
			return nil
		}
		if err != nil {
			return err
		}
		if itemID != ref.ItemID {
			return store.ErrIdempotencyConflict
		}
		item, err := tx.GetPersonalAgentItemOfUser(ctx, userID, itemID)
		if err != nil {
			return err
		}
		if _, err := tx.conn().ExecContext(ctx, `DELETE FROM pa_item_helpers WHERE session_id = ? AND person_tracked = 1`, sessionID); err != nil {
			return err
		}
		if _, err := tx.conn().ExecContext(ctx, `DELETE FROM pa_item_signals WHERE assistant_id = ? AND item_id = ?
			AND json_extract(NULLIF(source_json, ''), '$.noticeKind') = ? AND json_extract(NULLIF(source_json, ''), '$.sessionId') = ?
			AND sent_at = ''`, ref.AssistantID, ref.ItemID, "tracked_chat", sessionID); err != nil {
			return err
		}
		return tx.recordItemEvent(ctx, item, paNow(), store.PersonalAgentActorPerson, "session_untracked", store.PersonalAgentItemEventDetail{})
	})
}
