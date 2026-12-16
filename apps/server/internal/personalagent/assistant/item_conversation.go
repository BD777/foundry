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

	"github.com/foundry-dev/foundry/apps/server/internal/dispatchtiming"
	"github.com/foundry-dev/foundry/apps/server/internal/personalagent"
	"github.com/foundry-dev/foundry/apps/server/internal/personalagent/flow"
	"github.com/foundry-dev/foundry/apps/server/internal/personalagent/run"
	"github.com/foundry-dev/foundry/apps/server/internal/sessions"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
	"github.com/google/uuid"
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
	if session.WorkspaceID != agent.WorkspaceID {
		return "", nil
	}
	if session.WorkspaceAccess == store.SessionWorkspaceAccessRead {
		id, err := s.store.PersonalAgentConversationItem(ctx, agent.ID, session.ID, session.Input.ID)
		if err == nil && id != "" {
			return id, nil
		}
		if err != nil && !errors.Is(err, store.ErrNotFound) {
			return "", err
		}
	}
	// A conversation break continuation of an item conversation inherits its
	// item binding even before a new inbox row names the continuation.
	current := session.ID
	for range maxBreakChain {
		if current == "" {
			break
		}
		b, err := s.store.ConversationBreakBefore(ctx, current)
		if err != nil || b.SessionID == "" || b.SessionID == current {
			break
		}
		current = b.SessionID
		id, err := s.store.PersonalAgentConversationItem(ctx, agent.ID, current, "")
		if err == nil && id != "" {
			return id, nil
		}
		if err != nil && !errors.Is(err, store.ErrNotFound) {
			return "", err
		}
	}
	return "", nil
}

// isHomeConversation reports whether session is part of the assistant's home
// conversation rather than an item's conversation, a channel conversation, or
// a regular project workspace chat (DEV-357).
func (s *Service) isHomeConversation(ctx context.Context, agent store.PersonalAgent, session store.AgentSession) bool {
	if agent.WorkspaceID == "" || session.WorkspaceID != agent.WorkspaceID {
		return false
	}
	if session.ChannelOrigin != nil || session.Input.ChannelOrigin != nil {
		return false
	}
	if session.Role != "" && session.Role != store.AgentSessionRolePersonalAgent {
		return false
	}
	if session.ParentSessionID != "" || session.IssueID != "" {
		return false
	}
	if session.Source != "" && session.Source != store.SessionSourceChat {
		return false
	}
	itemID, err := s.conversationItemID(ctx, agent, session)
	return err == nil && itemID == ""
}

func (s *Service) canRunItemConversation(deviceID string) bool {
	connection := s.devices.Connection(deviceID)
	return connection != nil && connection.HasCapability(store.DaemonCapabilityReadOnlyAssistantItemSessions)
}

// ItemConversationsUnsupported reports whether the assistant's home computer
// is connected with a Worker that cannot run an item's own conversation (no
// read-only sandbox: bubblewrap missing or user namespaces disabled on Linux,
// or a Worker too old). Waiting does not help such a computer; one that is
// offline may still run it once it is back.
func (s *Service) ItemConversationsUnsupported(ctx context.Context, assistantID string) bool {
	agent, err := s.store.GetAssistant(ctx, assistantID)
	if err != nil {
		return false
	}
	return s.devices.Connected(agent.HomeDeviceID) && !s.canRunItemConversation(agent.HomeDeviceID)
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

// HomeConversationSessions names the sessions the assistant's home
// conversation may hold, oldest first (PA-31): the top-level sessions of
// its project and of those it lived in before, less those an item's
// conversation or a message channel holds. Which of them are the person's
// conversation the caller decides as it presents them (roles, channel
// origins).
func (s *Service) HomeConversationSessions(ctx context.Context, agent store.PersonalAgent) ([]store.AgentSession, error) {
	if agent.WorkspaceID == "" {
		return []store.AgentSession{}, nil
	}
	refs, err := s.store.AgentSessionRefs(ctx, store.AgentSessionRefQuery{TopLevelIn: append([]string{agent.WorkspaceID}, agent.FormerWorkspaceIDs...)})
	if err != nil {
		return nil, err
	}
	others, err := s.store.PersonalAgentItemConversationSessions(ctx, agent.ID, agent.UserID, "")
	if err != nil {
		return nil, err
	}
	if s.messageChannels != nil {
		channelSessions, err := s.messageChannels.MessageChannelSessions(ctx, agent.ID, "")
		if err != nil {
			return nil, err
		}
		for _, id := range channelSessions {
			others[id] = true
		}
	}
	return slices.DeleteFunc(refs, func(session store.AgentSession) bool { return others[session.ID] }), nil
}

// itemFacts is the item's view (ItemViews) as Foundry states it in the turn
// context: structured fields, the person's words it rests on, where its file
// is when the item has a home, and what is happening on it now.
func (s *Service) itemFacts(ctx context.Context, agent store.PersonalAgent, itemID string) (string, error) {
	listItem, err := s.conversationItem(ctx, agent, itemID)
	if err != nil {
		return "", err
	}
	helpers, err := s.store.ListPersonalAgentItemHelpers(ctx, agent.ID, itemID)
	if err != nil {
		return "", err
	}
	views, err := s.ItemViews(ctx, agent.UserID, []store.PersonalAgentListItem{listItem}, map[string][]store.PersonalAgentTask{itemID: helpers}, nil)
	if err != nil {
		return "", err
	}
	facts, err := itemFactsText(views[0])
	if err != nil {
		return "", err
	}
	record, err := s.itemRecordFacts(ctx, agent, listItem)
	if err != nil {
		return "", err
	}
	return facts + record, nil
}

// itemFactsText is an item's view as the turn context states it.
func itemFactsText(item store.PersonalAgentItem) (string, error) {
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
	if item.Activity != nil {
		activity, err := json.Marshal(item.Activity)
		if err != nil {
			return "", fmt.Errorf("encode item activity: %w", err)
		}
		fmt.Fprintf(&out, "Activity (what is happening on it now, derived by Foundry): %s\n", activity)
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
	// The assistant's home conversation also never receives item handover
	// notices (DEV-357).
	oldPart := s.CurrentPart(ctx, replaced)
	if !s.liveItemFollower(ctx, agent.ID, oldPart, sessionID) {
		return nil
	}
	text := fmt.Sprintf("事项『%s』改由另一段对话跟进。", item.Text)
	_, err = s.store.AdmitSessionInboxItem(ctx, store.SessionInboxItem{
		SessionID: oldPart, InputID: uuid.NewString(), SenderSessionID: sessionID,
		Prompt:            personalagent.Notice(text),
		RequestedDelivery: store.DeliveryTurnEnd,
		InputSource:       &store.AgentSessionInputSource{Kind: "foundry_notice", NoticeKind: store.NoticeKindItemHandover, Notices: []store.AgentSessionNotice{{Kind: "item_handover", ItemID: itemID, Title: item.Text}}},
	}, store.SessionInboxRules{Now: time.Now().UTC()})
	if err != nil {
		// The claim stands: the item's holder is right even when the old one
		// does not hear about it.
		log.Printf("item %s: tell previous holder %s it moved: %v", itemID, oldPart, err)
	}
	return nil
}

// StartItemSignalSession bootstraps a fresh read-only conversation for an open
// item when a waiting signal has no live non-home holder (DEV-357). It uses
// the assistant's current coordinator model and never touches the assistant's
// home conversation. Returns ("", false, nil) when the assistant is paused,
// its home device is offline, its worker lacks read-only item session support,
// or no coordinator runtime is available; the signal stays queued on the item.
func (s *Service) StartItemSignalSession(ctx context.Context, target SignalTarget, signal store.PersonalAgentItemSignal, prompt string, handoff *store.PersonalAgentItemSignalHandoff) (string, bool, error) {
	if !target.NeedsItemConversation || target.AssistantID == "" || target.ItemID == "" {
		return "", false, nil
	}
	agent, err := s.store.GetAssistant(ctx, target.AssistantID)
	if err != nil || agent.State != store.PersonalAgentActive {
		return "", false, nil
	}
	if !s.devices.Connected(agent.HomeDeviceID) || !s.canRunItemConversation(agent.HomeDeviceID) {
		return "", false, nil
	}
	if err := s.checkItemOfMessage(ctx, agent, target.ItemID); err != nil {
		return "", false, nil
	}
	inboxID := flow.Key("inbox", agent.UserID, agent.ID, HomeInboxChannel, target.ItemID, "signal:"+signal.ID)
	inputID := flow.InputID(inboxID)
	// Reconcile if a previous attempt already started this signal's session.
	if existingID, err := s.store.WorkRunInputSession(ctx, inputID); err == nil && existingID != "" {
		_, _ = s.store.MarkPersonalAgentItemSignalSent(ctx, signal.ID, existingID, time.Now().UTC(), handoff)
		return existingID, true, nil
	}
	snapshot, err := s.runs.Pin(ctx, agent, inboxID, "coordinator", agent.WorkspaceID)
	if err == nil {
		err = s.runs.CheckPinned(ctx, snapshot)
	}
	if err != nil {
		return "", false, nil
	}
	entry, err := s.store.CapturePersonalAgentInbox(ctx, store.PersonalAgentInboxEntry{
		ID:          inboxID,
		UserID:      agent.UserID,
		AssistantID: agent.ID,
		Channel:     HomeInboxChannel,
		MessageID:   "signal:" + signal.ID,
		Text:        prompt,
		InputID:     inputID,
		ItemID:      target.ItemID,
		Timezone:    s.PersonLocation(ctx, agent).String(),
	})
	if err != nil {
		return "", false, err
	}
	s.timing.Record(agent.UserID, dispatchtiming.Link{InboxID: entry.ID, InputID: inputID, SourceInputID: signal.ID, ItemID: target.ItemID, SignalID: signal.ID}, dispatchtiming.Mark("signal.coordinator_inbox"), true)
	// Claim the inbox row as dispatching so DrainInbox does not race to start
	// a duplicate turn for this signal.
	entry.Status, entry.LeaseUntil = "dispatching", time.Now().Add(time.Minute).UTC().Format(time.RFC3339Nano)
	if claimed, err := s.store.SavePersonalAgentInbox(ctx, entry); err == nil {
		entry = claimed
	}
	input := run.SessionInput(snapshot, prompt, inputID)
	input.WorkspaceAccess = store.SessionWorkspaceAccessRead
	input.InputSource = signal.Source
	if err := s.sessions.ResolveDevice(ctx, &input); err != nil {
		return "", false, nil
	}
	now := time.Now().UTC()
	beforeDispatch := func(ctx context.Context, created store.AgentSession) error {
		if _, err := s.store.MarkPersonalAgentItemSignalSent(ctx, signal.ID, created.ID, now, handoff); err != nil {
			return err
		}
		if handoff == nil {
			return s.claimItem(ctx, agent, target.ItemID, created.ID, "")
		}
		return nil
	}
	created, err := s.sessions.CreateAndDispatch(ctx, input, sessions.StartOptions{Reconcile: true, BeforeDispatch: beforeDispatch})
	if err != nil || created.ID == "" {
		return "", false, err
	}
	entry.Status, entry.WaitingReason, entry.SessionID, entry.LeaseUntil = "delivered", "", created.ID, ""
	if _, err := s.store.SavePersonalAgentInbox(ctx, entry); err != nil {
		log.Printf("item %s: save signal inbox binding %s: %v", target.ItemID, entry.ID, err)
	}
	_ = s.store.BindPersonalAgentRunSnapshot(ctx, agent.ID, flow.Key("parun", agent.UserID, inboxID), created.ID)
	return created.ID, true, nil
}
