package assistant

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/foundry-dev/foundry/apps/server/internal/personalagent"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// An item's conversation (DEV-340): the person talks to an item directly. Its
// messages are inbox entries keyed by the item; its session is read-only in
// the assistant's workspace, so it runs beside the home and other items.

// conversationItem resolves the item on this assistant's list. Archived
// conversations remain readable.
func (s *Service) conversationItem(ctx context.Context, agent store.PersonalAgent, itemID string) (store.PersonalAgentListItem, error) {
	item, err := s.store.GetPersonalAgentItem(ctx, agent.ID, itemID)
	if errors.Is(err, store.ErrNotFound) || (err == nil && (item.Text == "" || item.UserID != agent.UserID)) {
		err = &personalagent.Refusal{Status: http.StatusNotFound, Err: errors.New("item not found")}
	}
	return item, err
}

func (s *Service) checkItemOfMessage(ctx context.Context, agent store.PersonalAgent, itemID string) error {
	if itemID == "" {
		return nil
	}
	item, err := s.conversationItem(ctx, agent, itemID)
	if err == nil && item.ArchivedAt != "" {
		return &personalagent.Refusal{Status: http.StatusConflict, Err: errors.New("item is archived")}
	}
	return err
}

func (s *Service) conversationItemID(ctx context.Context, agent store.PersonalAgent, session store.AgentSession) (string, error) {
	if session.WorkspaceAccess != store.SessionWorkspaceAccessRead || session.WorkspaceID != agent.WorkspaceID {
		return "", nil
	}
	id, err := s.store.PersonalAgentConversationItem(ctx, agent.ID, session.ID, session.Input.ID)
	if errors.Is(err, store.ErrNotFound) {
		return "", nil
	}
	return id, err
}

func (s *Service) canRunItemConversation(deviceID string) bool {
	connection := s.devices.Connection(deviceID)
	return connection != nil && connection.HasCapability(store.DaemonCapabilityReadOnlyAssistantItemSessions)
}

func checkConversationItemScope(scope Scope, itemID string) error {
	if scope.ItemID != "" && scope.ItemID != itemID {
		return refuse(store.PersonalAgentRefusalNotAllowed, http.StatusForbidden, "this conversation follows only item %q", scope.ItemID)
	}
	return nil
}

func (s *Service) ListConversationInbox(ctx context.Context, agent store.PersonalAgent, itemID string) ([]store.PersonalAgentInboxEntry, error) {
	if itemID != "" {
		if _, err := s.conversationItem(ctx, agent, itemID); err != nil {
			return nil, err
		}
	}
	return s.store.ListPersonalAgentConversationInbox(ctx, agent.ID, itemID, 200)
}

func (s *Service) ItemConversationSessions(ctx context.Context, agent store.PersonalAgent, itemID string) ([]string, error) {
	if itemID != "" {
		if _, err := s.conversationItem(ctx, agent, itemID); err != nil {
			return nil, err
		}
	}
	sessions, err := s.store.PersonalAgentItemConversationSessions(ctx, agent.ID, agent.UserID, itemID)
	if err != nil {
		return nil, err
	}
	ids := make([]string, 0, len(sessions))
	for id := range sessions {
		ids = append(ids, id)
	}
	slices.Sort(ids)
	return ids, nil
}

// itemFacts is the item as Foundry states it in the turn context: structured fields, the person's words it rests on,
// and where its file is when the item has a home.
func (s *Service) itemFacts(ctx context.Context, agent store.PersonalAgent, itemID string) (string, error) {
	item, err := s.conversationItem(ctx, agent, itemID)
	if err != nil {
		return "", err
	}
	var out strings.Builder
	fmt.Fprintf(&out, "Item: %s\nText: %s\n", item.ID, item.Text)
	if item.When != "" {
		fmt.Fprintf(&out, "When: %s\n", item.When)
	}
	if item.At != "" {
		fmt.Fprintf(&out, "At: %s\n", item.At)
	}
	fmt.Fprintf(&out, "Status: %s\nOwner: %s\n", item.Status, item.Owner)
	if item.Quote != "" {
		fmt.Fprintf(&out, "Quote (the person's words it rests on): %s\n", item.Quote)
	}
	if item.Summary != "" {
		fmt.Fprintf(&out, "Summary (the assistant's running context, Markdown):\n%s\n", item.Summary)
	}
	if item.Plan != nil {
		plan, err := json.Marshal(item.Plan)
		if err != nil {
			return "", fmt.Errorf("encode item plan: %w", err)
		}
		fmt.Fprintf(&out, "Plan: %s\n", plan)
	}
	if item.HomeWorkspaceID != "" {
		fmt.Fprintf(&out, "Home: workspace %s; file %s/%s.md\n", item.HomeWorkspaceID, ItemFilesDir, item.ID)
	} else {
		out.WriteString("Home: the assistant's own (no workspace file)\n")
	}
	if item.HolderSessionID != "" {
		fmt.Fprintf(&out, "Holder: %s\n", item.HolderSessionID)
	} else {
		out.WriteString("Holder: none\n")
	}
	return out.String(), nil
}

// claimItem makes sessionID the item's holder: the session that answers the
// item's conversation follows the item now. The session it replaces is told
// as a fact while it is still live (DEV-340).
func (s *Service) claimItem(ctx context.Context, agent store.PersonalAgent, itemID, sessionID, previousID string) error {
	item, replaced, err := s.store.ClaimPersonalAgentItemConversation(ctx, agent.ID, itemID, sessionID, previousID)
	if err != nil {
		return fmt.Errorf("claim item %s for %s: %w", itemID, sessionID, err)
	}
	// A part the same conversation went on from is no other holder: it
	// hears nothing (a break, DEV-336, makes sessionID its current part).
	oldPart := s.CurrentPart(ctx, replaced)
	if !s.liveFollower(ctx, oldPart, sessionID) {
		return nil
	}
	text := fmt.Sprintf("事项『%s』改由另一段对话跟进。", item.Text)
	_, err = s.store.AdmitSessionInboxItem(ctx, store.SessionInboxItem{
		SessionID: oldPart, InputID: uuid.NewString(), SenderSessionID: sessionID,
		Prompt:            personalagent.Notice(text),
		RequestedDelivery: store.DeliveryTurnEnd,
		InputSource:       &store.AgentSessionInputSource{Kind: "foundry_notice", NoticeKind: store.NoticeKindItemHandover},
	}, store.SessionInboxRules{Now: time.Now().UTC()})
	if err != nil {
		// The claim stands: the item's holder is right even when the old one
		// does not hear about it.
		log.Printf("item %s: tell previous holder %s it moved: %v", itemID, oldPart, err)
	}
	return nil
}
