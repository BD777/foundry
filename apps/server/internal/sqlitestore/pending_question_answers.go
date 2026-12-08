package sqlitestore

import (
	"context"
	"database/sql"
	"errors"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

func (s *Store) QueuePendingQuestionAnswer(ctx context.Context, item store.PendingItem, message store.SessionInboxItem, signal *store.PersonalAgentItemSignal, answer string) (store.PendingItem, error) {
	var result store.PendingItem
	now := time.Now().UTC()
	err := s.withTx(ctx, func(tx *Store) error {
		current, err := scanPendingItem(tx.conn().QueryRowContext(ctx, `SELECT `+pendingItemColumns+` FROM pending_items WHERE id = ? AND user_id = ?`, item.ID, item.UserID))
		if errors.Is(err, sql.ErrNoRows) {
			return store.ErrNotFound
		}
		if err != nil {
			return err
		}
		if current.Source != store.PendingSourceAssistantQuestion || current.State != store.PendingOpen || current.UpdatedAt != item.UpdatedAt {
			return store.ErrPendingQuestionNotOpen
		}
		if signal != nil {
			_, err = tx.QueuePersonalAgentItemSignal(ctx, *signal)
		} else {
			_, err = tx.AdmitSessionInboxItem(ctx, message, store.SessionInboxRules{Now: now})
		}
		if err != nil {
			return err
		}
		current.State, current.Outcome = store.PendingDone, store.PendingOutcomePersonAnswered
		current.ResolutionReason, current.ResolutionDetail = store.PendingResolutionAnswerQueued, message.InputID
		current.UpdatedAt, current.ResolvedAt = formatTime(now), formatTime(now)
		setPendingAnswer(&current, store.PendingAnswer{Text: answer, By: store.PendingAnsweredByPerson})
		result = current
		return tx.savePendingItem(ctx, current)
	})
	if err == nil {
		logPendingOutcome(result)
	}
	return result, err
}

// The first signal can start a new item conversation directly. Give it the
// same receipt as answers sent through an existing session's inbox.
func (s *Store) trackBootstrappedQuestionAnswer(ctx context.Context, signalID, recipientID string, at time.Time) error {
	var sender string
	err := s.conn().QueryRowContext(ctx, `SELECT sender_session_id FROM pa_item_signals WHERE id = ?
		AND json_extract(NULLIF(source_json, ''), '$.noticeKind') = ?
		AND COALESCE(NULLIF(json_extract(source_json, '$.pendingItemId'), ''), json_extract(source_json, '$.notices[0].pendingItemId'), '') <> ''`, signalID, store.NoticeKindQuestionAnswer).Scan(&sender)
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	session, err := s.GetAgentSessionRecord(ctx, recipientID)
	if err != nil {
		return err
	}
	message := store.SessionInboxItem{
		SessionID: recipientID, InputID: signalID, SenderSessionID: sender,
		Prompt: session.Input.Prompt, InputSource: session.Input.InputSource, RequestedDelivery: store.DeliveryBoundary,
	}
	if _, err := s.AdmitSessionInboxItem(ctx, message, store.SessionInboxRules{Now: at}); err != nil {
		return err
	}
	_, _, err = s.ChangeSessionInboxItem(ctx, recipientID, signalID, store.SessionInboxChange{
		From: []string{store.InboxHeld}, State: store.InboxDelivered,
		DeliveredAs: "turn", DeliveredInputID: session.Input.ID, At: at,
	})
	return err
}

// An inbox failure and the corresponding question reopening commit together.
// The answer ID fences older attempts and leaves previously relayed answers alone.
func (s *Store) reopenUndeliveredQuestionAnswer(ctx context.Context, message store.SessionInboxItem) error {
	source := message.InputSource
	if source == nil || source.Kind != "foundry_notice" || source.NoticeKind != store.NoticeKindQuestionAnswer {
		return nil
	}
	pendingItemID := source.PendingItemID
	if pendingItemID == "" && len(source.Notices) == 1 {
		pendingItemID = source.Notices[0].PendingItemID
	}
	if pendingItemID == "" {
		return nil
	}
	item, err := scanPendingItem(s.conn().QueryRowContext(ctx, `SELECT `+pendingItemColumns+` FROM pending_items WHERE id = ?`, pendingItemID))
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	if item.Source != store.PendingSourceAssistantQuestion || item.State != store.PendingDone || item.Outcome != store.PendingOutcomePersonAnswered ||
		item.ResolutionReason != store.PendingResolutionAnswerQueued || item.ResolutionDetail != message.InputID {
		return nil
	}
	item.State, item.Outcome, item.ResolvedAt = store.PendingOpen, "", ""
	item.AcknowledgedAt, item.NotifiedAt, item.DeadlineAt = "", "", ""
	item.UpdatedAt = formatTime(message.UpdatedAt)
	item.ResolutionReason, item.ResolutionDetail = store.PendingResolutionAnswerFailed, cutPendingText(message.Reason)
	if err := s.savePendingItem(ctx, item); err != nil {
		return err
	}
	_, _, err = s.RecordSessionAlert(ctx, store.SessionAlertInput{
		RecipientSessionID: item.SessionID, ChildSessionID: item.SessionID, SourceInputID: message.InputID,
		Code: store.SessionAlertAnswerDeliveryFailed, DedupeKey: message.InputID,
		Detail:     "A Needs you answer could not be delivered. The question is open again. " + item.ResolutionDetail,
		ObservedAt: message.UpdatedAt, NotifyAfter: message.UpdatedAt,
	})
	return err
}
