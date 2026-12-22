package httpapi

import (
	"context"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/personalagent"
	"github.com/foundry-dev/foundry/apps/server/internal/personalagent/assistant"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// An item's completion opens no Needs-you notice (PA-36): the item's last
// report tells the person. A notice an older build opened still closes with
// its item when the item reopens or is deleted.
func TestItemDoneOpensNoNoticeAndLegacyNoticeStillResolves(t *testing.T) {
	t.Parallel()
	f := newAssistantFixture(t)
	ctx := context.Background()
	agent := defaultAssistantOf(t, f.server, f.aliceID)

	item := addItem(t, f, agent, "Verify Limen token mode", store.PersonalAgentItemOwnerAssistant)
	holder := f.startSession(t, "ws_alice", "", "follow limen token verification")
	helper := f.startSession(t, "ws_alice", holder.ID, "inspect limen auth")
	if _, err := f.server.store.StartAgentSession(ctx, helper.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := f.server.store.CompleteAgentSession(ctx, helper.ID, "Verified setup-token only.", "native-helper"); err != nil {
		t.Fatal(err)
	}
	item.HomeWorkspaceID, item.Revision = "ws_alice", 0
	if _, err := f.server.store.SavePersonalAgentItem(ctx, store.PersonalAgentActorPerson, item); err != nil {
		t.Fatal(err)
	}
	if _, _, err := f.server.store.ClaimPersonalAgentItem(ctx, store.PersonalAgentActorSession, agent.ID, item.ID, holder.ID); err != nil {
		t.Fatal(err)
	}
	itemDoneCards := func(itemID string) []store.PendingItem {
		t.Helper()
		open, err := f.server.store.ListPendingItems(ctx, f.aliceID, []string{store.PendingOpen}, "", -1)
		if err != nil {
			t.Fatal(err)
		}
		var cards []store.PendingItem
		for _, card := range open {
			if card.Source == store.PendingSourceItemDone && card.WaitItemID == itemID {
				cards = append(cards, card)
			}
		}
		return cards
	}
	current, err := f.server.store.GetPersonalAgentItem(ctx, agent.ID, item.ID)
	if err != nil {
		t.Fatal(err)
	}
	conclusion := "Limen only accepts setup-token; no separate 1-year license code is needed."
	if _, answer, failed := f.updateItem(t, f.mint(t, holder.ID), "update", map[string]any{
		"id": item.ID, "revision": current.Revision, "status": store.PersonalAgentItemDone, "summary": conclusion, "note": conclusion,
		"plan": map[string]any{"mode": "execute", "progress": "review",
			"evidence": []map[string]any{{"kind": "session", "ref": helper.ID, "summary": conclusion, "observedAt": time.Now().UTC().Format(time.RFC3339)}}},
	}); failed {
		t.Fatalf("assistant close item failed: %s", answer)
	}
	if cards := itemDoneCards(item.ID); len(cards) != 0 {
		t.Fatalf("closing opened item_done cards: %+v", cards)
	}

	legacy, _, err := f.server.store.RecordPendingItem(ctx, store.PendingItem{
		UserID: f.aliceID, AssistantID: agent.ID, WorkspaceID: agent.WorkspaceID, Source: store.PendingSourceItemDone,
		Key: store.ItemDonePendingKey(item.ID), Title: item.Text, Note: conclusion, WaitItemID: item.ID,
		Handler: store.PendingHandlerPerson, HandedReason: store.PendingHandedByAssistant,
	})
	if err != nil {
		t.Fatal(err)
	}
	links, err := f.server.assistant.ReadPendingLinks(ctx, f.aliceID, []store.PendingItem{legacy})
	if err != nil {
		t.Fatal(err)
	}
	if link, _ := links.Resolve(legacy); link.ItemID != item.ID || link.Text != item.Text {
		t.Fatalf("resolved legacy item_done link = %+v, want %s", link, item.ID)
	}
	current, err = f.server.store.GetPersonalAgentItem(ctx, agent.ID, item.ID)
	if err != nil {
		t.Fatal(err)
	}
	if _, answer, failed := f.updateItem(t, f.mint(t, holder.ID), "update", map[string]any{
		"id": item.ID, "revision": current.Revision, "status": store.PersonalAgentItemOpen, "reason": "Need to check token copy workflow too",
	}); failed {
		t.Fatalf("reopen item failed: %s", answer)
	}
	if reopened, err := f.server.store.GetPendingItem(ctx, f.aliceID, legacy.ID); err != nil || reopened.State != store.PendingSuperseded {
		t.Fatalf("legacy item_done after reopen = %+v (%v), want superseded", reopened, err)
	}

	second, _, err := f.server.store.RecordPendingItem(ctx, store.PendingItem{
		UserID: f.aliceID, AssistantID: agent.ID, WorkspaceID: agent.WorkspaceID, Source: store.PendingSourceItemDone,
		Key: store.ItemDonePendingKey(item.ID), EventID: "again", Title: item.Text, Note: conclusion, WaitItemID: item.ID,
		Handler: store.PendingHandlerPerson, HandedReason: store.PendingHandedByAssistant,
	})
	if err != nil {
		t.Fatal(err)
	}
	expectStatus(t, doAuthCall(t, f.handler, f.as(f.alice, http.MethodDelete, "/api/personal-agent/items/"+item.ID, "")), http.StatusNoContent, "delete item")
	if deleted, err := f.server.store.GetPendingItem(ctx, f.aliceID, second.ID); err != nil || deleted.State != store.PendingSuperseded {
		t.Fatalf("legacy item_done after delete = %+v (%v), want superseded", deleted, err)
	}
}

func TestStaleItemIdleInboxSettledWhenItemClosedOrHelperActive(t *testing.T) {
	t.Parallel()
	f := newAssistantFixture(t)
	ctx := context.Background()
	agent := defaultAssistantOf(t, f.server, f.aliceID)

	// 1. Item closed while item_idle sits held in the follower's inbox:
	// assistant.StaleItemNotice marks it consumed ("item_closed") instead of starting a turn.
	item := addItem(t, f, agent, "Check Limen auth", store.PersonalAgentItemOwnerAssistant)
	follower := f.startSession(t, "ws_alice", "", "follow limen auth")
	if _, err := f.server.store.StartAgentSession(ctx, follower.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := f.server.store.CompleteAgentSession(ctx, follower.ID, "Closed the item.", "native-follower"); err != nil {
		t.Fatal(err)
	}
	idleMsg := store.SessionInboxItem{
		SessionID:         follower.ID,
		InputID:           "in_stale_idle_closed",
		SenderSessionID:   store.PersonalAgentItemSignalSystemSender,
		Prompt:            personalagent.Notice("Open assistant-owned item " + item.ID),
		RequestedDelivery: store.DeliveryTurnEnd,
		InputSource: &store.AgentSessionInputSource{
			Kind:       "foundry_notice",
			NoticeKind: assistant.ItemIdleNoticeKind,
			Notices:    []store.AgentSessionNotice{{Kind: "item_idle", ItemID: item.ID, Title: item.Text}},
		},
	}
	if _, err := f.server.store.AdmitSessionInboxItem(ctx, idleMsg, store.SessionInboxRules{Now: time.Now().UTC()}); err != nil {
		t.Fatal(err)
	}
	item.Status = store.PersonalAgentItemDone
	item.Plan = &store.PersonalAgentItemPlan{
		Evidence: []store.PersonalAgentCompletionEvidence{{Kind: "session", Ref: follower.ID, Summary: "Verified"}},
	}
	if _, err := f.server.store.SavePersonalAgentItem(ctx, store.PersonalAgentActorAssistant, item); err != nil {
		t.Fatal(err)
	}

	// Run inbox delivery: the stale item_idle must be settled without starting a turn.
	f.server.sessionService.PumpInbox(ctx)
	got, found, err := f.server.store.SessionInboxItem(ctx, follower.ID, idleMsg.InputID)
	if err != nil || !found {
		t.Fatalf("read settled inbox item: found=%v err=%v", found, err)
	}
	if got.State != store.InboxConsumed || got.Reason != "item_closed" {
		t.Fatalf("stale item_idle inbox item = state %s reason %q, want consumed/item_closed", got.State, got.Reason)
	}
	sessionAfter, err := f.server.store.GetAgentSession(ctx, follower.ID)
	if err != nil {
		t.Fatal(err)
	}
	if sessionAfter.Status != "completed" || strings.Contains(sessionAfter.Input.Prompt, item.ID) {
		t.Fatalf("closed item's stale idle notice woke follower: status=%s prompt=%q", sessionAfter.Status, sessionAfter.Input.Prompt)
	}

	// 2. Waiting item_idle signal in pa_item_signals is discarded when the item is already closed.
	created, err := f.server.store.QueuePersonalAgentItemSignal(ctx, store.PersonalAgentItemSignal{
		ID:              "sig_stale_closed",
		AssistantID:     agent.ID,
		ItemID:          item.ID,
		SenderSessionID: store.PersonalAgentItemSignalSystemSender,
		Prompt:          personalagent.Notice("Open assistant-owned item " + item.ID),
		Delivery:        store.DeliveryTurnEnd,
		Source: &store.AgentSessionInputSource{
			Kind:       "foundry_notice",
			NoticeKind: assistant.ItemIdleNoticeKind,
			Notices:    []store.AgentSessionNotice{{Kind: "item_idle", ItemID: item.ID, Title: item.Text}},
		},
	})
	if err != nil || !created {
		t.Fatalf("queue waiting idle signal: created=%v err=%v", created, err)
	}
	target := f.server.assistant.ItemSignalTarget(ctx, store.PersonalAgentItemRef{AssistantID: agent.ID, ItemID: item.ID})
	target.SessionID = follower.ID
	f.server.assistant.SendWaitingItemSignals(ctx, target)
	waiting, err := f.server.store.WaitingPersonalAgentItemSignals(ctx, agent.ID, item.ID)
	if err != nil || len(waiting) != 0 {
		t.Fatalf("waiting signals after closed discard = %+v (err=%v), want empty", waiting, err)
	}
	if _, delivered, _ := f.server.store.SessionInboxItem(ctx, follower.ID, "sig_stale_closed"); delivered {
		t.Fatal("closed item's waiting idle signal should not be delivered to inbox")
	}

	// 3. Open item with a newly active helper settles its held item_idle as "item_running".
	activeItem := addItem(t, f, agent, "Continue rollout", store.PersonalAgentItemOwnerAssistant)
	activeFollower := f.startSession(t, "ws_alice", "", "follow rollout")
	if _, err := f.server.store.StartAgentSession(ctx, activeFollower.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := f.server.store.CompleteAgentSession(ctx, activeFollower.ID, "Started next helper.", "native-rollout"); err != nil {
		t.Fatal(err)
	}
	activeHelper, _ := itemHelper(t, f, agent, activeItem.ID, "deploy helper", false)
	if _, err := f.server.store.StartAgentSession(ctx, activeHelper.ID); err != nil {
		t.Fatal(err)
	}
	activeIdle := store.SessionInboxItem{
		SessionID:         activeFollower.ID,
		InputID:           "in_stale_idle_active",
		SenderSessionID:   store.PersonalAgentItemSignalSystemSender,
		Prompt:            personalagent.Notice("Open assistant-owned item " + activeItem.ID),
		RequestedDelivery: store.DeliveryTurnEnd,
		InputSource: &store.AgentSessionInputSource{
			Kind:       "foundry_notice",
			NoticeKind: assistant.ItemIdleNoticeKind,
			Notices:    []store.AgentSessionNotice{{Kind: "item_idle", ItemID: activeItem.ID, Title: activeItem.Text}},
		},
	}
	if _, err := f.server.store.AdmitSessionInboxItem(ctx, activeIdle, store.SessionInboxRules{Now: time.Now().UTC()}); err != nil {
		t.Fatal(err)
	}
	f.server.sessionService.PumpInbox(ctx)
	gotActive, found, err := f.server.store.SessionInboxItem(ctx, activeFollower.ID, activeIdle.InputID)
	if err != nil || !found {
		t.Fatalf("read active-helper settled inbox item: found=%v err=%v", found, err)
	}
	if gotActive.State != store.InboxConsumed || gotActive.Reason != "item_running" {
		t.Fatalf("active helper stale item_idle = state %s reason %q, want consumed/item_running", gotActive.State, gotActive.Reason)
	}

	// 4. Open item where the follower subsequently opened a Needs you question
	// settles its earlier held item_idle as "item_you".
	questionItem := addItem(t, f, agent, "Clarify rollout target", store.PersonalAgentItemOwnerAssistant)
	questionFollower := f.startSession(t, "ws_alice", "", "follow question item")
	if _, err := f.server.store.StartAgentSession(ctx, questionFollower.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := f.server.store.CompleteAgentSession(ctx, questionFollower.ID, "Asked the person.", "native-question"); err != nil {
		t.Fatal(err)
	}
	questionIdle := store.SessionInboxItem{
		SessionID:         questionFollower.ID,
		InputID:           "in_stale_idle_question",
		SenderSessionID:   store.PersonalAgentItemSignalSystemSender,
		Prompt:            personalagent.Notice("Open assistant-owned item " + questionItem.ID),
		RequestedDelivery: store.DeliveryTurnEnd,
		InputSource: &store.AgentSessionInputSource{
			Kind:       "foundry_notice",
			NoticeKind: assistant.ItemIdleNoticeKind,
			Notices:    []store.AgentSessionNotice{{Kind: "item_idle", ItemID: questionItem.ID, Title: questionItem.Text}},
		},
	}
	if _, err := f.server.store.AdmitSessionInboxItem(ctx, questionIdle, store.SessionInboxRules{Now: time.Now().UTC()}); err != nil {
		t.Fatal(err)
	}
	time.Sleep(2 * time.Millisecond)
	if _, _, err := f.server.store.RecordPendingItem(ctx, store.PendingItem{
		UserID:      f.aliceID,
		AssistantID: agent.ID,
		WorkspaceID: "ws_alice",
		SessionID:   questionFollower.ID,
		WaitItemID:  questionItem.ID,
		Source:      store.PendingSourceAssistantQuestion,
		Key:         "assistant_question:" + questionItem.ID,
		EventID:     "evt_q_" + questionItem.ID,
		Title:       "Which region should we deploy first?",
		Excerpt:     "Which region should we deploy first?",
		Handler:     store.PendingHandlerPerson,
	}); err != nil {
		t.Fatal(err)
	}
	f.server.sessionService.PumpInbox(ctx)
	gotQuestion, found, err := f.server.store.SessionInboxItem(ctx, questionFollower.ID, questionIdle.InputID)
	if err != nil || !found {
		t.Fatalf("read question-settled inbox item: found=%v err=%v", found, err)
	}
	if gotQuestion.State != store.InboxConsumed || gotQuestion.Reason != "item_you" {
		t.Fatalf("post-question stale item_idle = state %s reason %q, want consumed/item_you", gotQuestion.State, gotQuestion.Reason)
	}
}
