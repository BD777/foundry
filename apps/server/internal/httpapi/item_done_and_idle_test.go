package httpapi

import (
	"context"
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/personalagent"
	"github.com/foundry-dev/foundry/apps/server/internal/personalagent/assistant"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

func TestItemDoneRecordsNeedsYouNoticeForAssistantNotPerson(t *testing.T) {
	t.Parallel()
	f := newAssistantFixture(t)
	ctx := context.Background()
	agent := defaultAssistantOf(t, f.server, f.aliceID)

	// Assistant marks an open item done: a Needs you completion card is created
	// with the item's summary and survives settleClosedItemCards (DEV-396).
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
	current, err := f.server.store.GetPersonalAgentItem(ctx, agent.ID, item.ID)
	if err != nil {
		t.Fatal(err)
	}
	conclusion := "Limen only accepts setup-token; no separate 1-year license code is needed."
	if _, answer, failed := f.updateItem(t, f.mint(t, holder.ID), "update", map[string]any{
		"id":       item.ID,
		"revision": current.Revision,
		"status":   store.PersonalAgentItemDone,
		"summary":  conclusion,
		"plan": map[string]any{
			"mode":     "execute",
			"progress": "review",
			"evidence": []map[string]any{{"kind": "session", "ref": helper.ID, "summary": conclusion, "observedAt": time.Now().UTC().Format(time.RFC3339)}},
		},
	}); failed {
		t.Fatalf("assistant close item failed: %s", answer)
	}

	// DEV-396 closed-card settlement must keep the completion notice open.
	f.server.settleClosedItemCards(ctx, agent.ID, []string{item.ID})

	openCards, err := f.server.store.ListPendingItems(ctx, f.aliceID, []string{store.PendingOpen}, "", -1)
	if err != nil {
		t.Fatal(err)
	}
	var doneCard store.PendingItem
	for _, card := range openCards {
		if card.Source == store.PendingSourceItemDone && card.WaitItemID == item.ID {
			doneCard = card
		}
	}
	if doneCard.ID == "" {
		t.Fatalf("expected open item_done pending card for %s, got %+v", item.ID, openCards)
	}
	if doneCard.Title != item.Text || doneCard.Note != conclusion || doneCard.Handler != store.PendingHandlerPerson {
		t.Fatalf("unexpected item_done card: %+v", doneCard)
	}

	// item_done is counted in Needs you (waitsOnPerson) but is not a blocking
	// open-item request in needsYouByItem.
	if !assistant.WaitsOnPerson(doneCard) {
		t.Fatal("item_done card should count in Needs you")
	}
	byItem, err := f.server.needsYouByItem(ctx, f.aliceID)
	if err != nil {
		t.Fatal(err)
	}
	if len(byItem[item.ID]) != 0 {
		t.Fatalf("item_done card should not block needsYouByItem: %+v", byItem[item.ID])
	}

	// Pending API resolves itemId / itemText from WaitItemID even when closed.
	links, err := f.server.assistant.ReadPendingLinks(ctx, f.aliceID, []store.PendingItem{doneCard})
	if err != nil {
		t.Fatal(err)
	}
	link, _ := links.Resolve(doneCard)
	if link.ItemID != item.ID || link.Text != item.Text {
		t.Fatalf("resolved item_done link = %+v, want %s", link, item.ID)
	}

	// Reopening the item supersedes the completion card.
	current, err = f.server.store.GetPersonalAgentItem(ctx, agent.ID, item.ID)
	if err != nil {
		t.Fatal(err)
	}
	if _, answer, failed := f.updateItem(t, f.mint(t, holder.ID), "update", map[string]any{
		"id":       item.ID,
		"revision": current.Revision,
		"status":   store.PersonalAgentItemOpen,
		"reason":   "Need to check token copy workflow too",
	}); failed {
		t.Fatalf("reopen item failed: %s", answer)
	}
	reopenedCard, err := f.server.store.GetPendingItem(ctx, f.aliceID, doneCard.ID)
	if err != nil {
		t.Fatal(err)
	}
	if reopenedCard.State != store.PendingSuperseded {
		t.Fatalf("item_done state after reopen = %s, want superseded", reopenedCard.State)
	}

	// Closing again opens a fresh completion card (distinct ClosedAt -> EventID).
	time.Sleep(2 * time.Millisecond)
	current, err = f.server.store.GetPersonalAgentItem(ctx, agent.ID, item.ID)
	if err != nil {
		t.Fatal(err)
	}
	secondConclusion := "Verified copy steps as well."
	if _, answer, failed := f.updateItem(t, f.mint(t, holder.ID), "update", map[string]any{
		"id":       item.ID,
		"revision": current.Revision,
		"status":   store.PersonalAgentItemDone,
		"summary":  secondConclusion,
		"plan": map[string]any{
			"mode":     "execute",
			"progress": "review",
			"evidence": []map[string]any{{"kind": "session", "ref": helper.ID, "summary": secondConclusion, "observedAt": time.Now().UTC().Format(time.RFC3339)}},
		},
	}); failed {
		t.Fatalf("second close item failed: %s", answer)
	}
	openCards, err = f.server.store.ListPendingItems(ctx, f.aliceID, []string{store.PendingOpen}, "", -1)
	if err != nil {
		t.Fatal(err)
	}
	var secondDoneCard store.PendingItem
	for _, card := range openCards {
		if card.Source == store.PendingSourceItemDone && card.WaitItemID == item.ID {
			secondDoneCard = card
		}
	}
	if secondDoneCard.ID == "" || secondDoneCard.ID == doneCard.ID || secondDoneCard.Note != secondConclusion {
		t.Fatalf("expected fresh item_done card after second close, got %+v", secondDoneCard)
	}

	// Deleting the item supersedes its open completion card.
	expectStatus(t, doAuthCall(t, f.handler, f.as(f.alice, http.MethodDelete, "/api/personal-agent/items/"+item.ID, "")), http.StatusNoContent, "delete item")
	afterDelete, err := f.server.store.GetPendingItem(ctx, f.aliceID, secondDoneCard.ID)
	if err != nil {
		t.Fatal(err)
	}
	if afterDelete.State != store.PendingSuperseded {
		t.Fatalf("item_done state after delete = %s, want superseded", afterDelete.State)
	}

	// Dropping a done item or rejecting its deliverable also supersedes item_done.
	dropItem := addItem(t, f, agent, "Evaluate Blinklet OCR", store.PersonalAgentItemOwnerAssistant)
	dropItem.HomeWorkspaceID, dropItem.Revision = "ws_alice", 0
	if _, err := f.server.store.SavePersonalAgentItem(ctx, store.PersonalAgentActorPerson, dropItem); err != nil {
		t.Fatal(err)
	}
	if _, _, err := f.server.store.ClaimPersonalAgentItem(ctx, store.PersonalAgentActorSession, agent.ID, dropItem.ID, holder.ID); err != nil {
		t.Fatal(err)
	}
	dropCurrent, err := f.server.store.GetPersonalAgentItem(ctx, agent.ID, dropItem.ID)
	if err != nil {
		t.Fatal(err)
	}
	if _, answer, failed := f.updateItem(t, f.mint(t, holder.ID), "update", map[string]any{
		"id":       dropItem.ID,
		"revision": dropCurrent.Revision,
		"status":   store.PersonalAgentItemDone,
		"summary":  "OCR benchmark finished.",
		"plan": map[string]any{
			"mode":     "execute",
			"progress": "review",
			"deliverables": []map[string]any{{
				"id":         "d1",
				"text":       "OCR benchmark report",
				"doneWhen":   "4 tiers compared",
				"state":      "delivered",
				"conclusion": "Tier 2 wins on latency/accuracy.",
			}},
			"evidence": []map[string]any{{"kind": "session", "ref": helper.ID, "summary": "OCR benchmark finished.", "observedAt": time.Now().UTC().Format(time.RFC3339)}},
		},
	}); failed {
		t.Fatalf("close dropItem failed: %s", answer)
	}
	openCards, err = f.server.store.ListPendingItems(ctx, f.aliceID, []string{store.PendingOpen}, "", -1)
	if err != nil {
		t.Fatal(err)
	}
	var dropDoneCard store.PendingItem
	for _, card := range openCards {
		if card.Source == store.PendingSourceItemDone && card.WaitItemID == dropItem.ID {
			dropDoneCard = card
		}
	}
	if dropDoneCard.ID == "" {
		t.Fatalf("expected item_done card for dropItem, got %+v", openCards)
	}
	dropCurrent, err = f.server.store.GetPersonalAgentItem(ctx, agent.ID, dropItem.ID)
	if err != nil {
		t.Fatal(err)
	}
	expectStatus(t, doAuthCall(t, f.handler, f.as(f.alice, http.MethodPost, "/api/personal-agent/items/"+dropItem.ID+"/deliverables/reject",
		fmt.Sprintf(`{"deliverableId":"d1","revision":%d,"text":"Need real receipt samples too"}`, dropCurrent.Revision))), http.StatusOK, "reject deliverable")
	afterReject, err := f.server.store.GetPendingItem(ctx, f.aliceID, dropDoneCard.ID)
	if err != nil {
		t.Fatal(err)
	}
	if afterReject.State != store.PendingSuperseded || afterReject.ResolutionDetail != "deliverable_rejected" {
		t.Fatalf("item_done after deliverable reject = %+v, want superseded/deliverable_rejected", afterReject)
	}

	time.Sleep(2 * time.Millisecond)
	dropCurrent, err = f.server.store.GetPersonalAgentItem(ctx, agent.ID, dropItem.ID)
	if err != nil {
		t.Fatal(err)
	}
	// Re-deliver and mark done, then mark dropped -> item_done superseded as item_dropped.
	if _, answer, failed := f.updateItem(t, f.mint(t, holder.ID), "update", map[string]any{
		"id":       dropItem.ID,
		"revision": dropCurrent.Revision,
		"status":   store.PersonalAgentItemOpen,
		"reason":   "Reopen to re-deliver",
	}); failed {
		t.Fatalf("reopen dropItem: %s", answer)
	}
	dropCurrent, _ = f.server.store.GetPersonalAgentItem(ctx, agent.ID, dropItem.ID)
	if _, answer, failed := f.updateItem(t, f.mint(t, holder.ID), "update", map[string]any{
		"id":       dropItem.ID,
		"revision": dropCurrent.Revision,
		"status":   store.PersonalAgentItemDone,
		"summary":  "OCR benchmark re-delivered.",
		"plan": map[string]any{
			"mode":     "execute",
			"progress": "review",
			"deliverables": []map[string]any{{
				"id":           "d1",
				"text":         "OCR benchmark report",
				"doneWhen":     "4 tiers compared",
				"state":        "delivered",
				"conclusion":   "Included real receipt samples.",
				"changeReason": "Added receipt samples",
			}},
			"evidence": []map[string]any{{"kind": "session", "ref": helper.ID, "summary": "OCR benchmark re-delivered.", "observedAt": time.Now().UTC().Format(time.RFC3339)}},
		},
	}); failed {
		t.Fatalf("second close dropItem: %s", answer)
	}
	expectStatus(t, doAuthCall(t, f.handler, f.as(f.alice, http.MethodPut, "/api/personal-agent/items/"+dropItem.ID, `{"status":"dropped","reason":"No longer needed"}`)), http.StatusOK, "drop done item")
	openCards, err = f.server.store.ListPendingItems(ctx, f.aliceID, []string{store.PendingOpen}, "", -1)
	if err != nil {
		t.Fatal(err)
	}
	for _, card := range openCards {
		if card.Source == store.PendingSourceItemDone && card.WaitItemID == dropItem.ID {
			t.Fatalf("dropped item kept open item_done card: %+v", card)
		}
	}

	// Person ticking an item done via HTTP does NOT create a completion card.
	personItem := addItem(t, f, agent, "Buy milk", store.PersonalAgentItemOwnerPerson)
	expectStatus(t, doAuthCall(t, f.handler, f.as(f.alice, http.MethodPut, "/api/personal-agent/items/"+personItem.ID, `{"status":"done"}`)), http.StatusOK, "person close item")
	openCards, err = f.server.store.ListPendingItems(ctx, f.aliceID, []string{store.PendingOpen}, "", -1)
	if err != nil {
		t.Fatal(err)
	}
	for _, card := range openCards {
		if card.Source == store.PendingSourceItemDone && card.WaitItemID == personItem.ID {
			t.Fatalf("person-closed item should not create item_done card: %+v", card)
		}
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
