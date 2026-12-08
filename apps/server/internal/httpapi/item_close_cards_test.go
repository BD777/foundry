package httpapi

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/connectors"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

type closeCardsFixture struct {
	assistantFixture
	agent store.PersonalAgent
}

func (f closeCardsFixture) addItem(t *testing.T, text string) store.PersonalAgentListItem {
	t.Helper()
	item, err := f.server.store.AddPersonalAgentItem(context.Background(), store.PersonalAgentActorAssistant, store.PersonalAgentListItem{
		UserID: f.aliceID, AssistantID: f.agent.ID, Text: text, HomeWorkspaceID: "ws_alice",
		Plan: &store.PersonalAgentItemPlan{Mode: "execute", Progress: "ready"},
	})
	if err != nil {
		t.Fatal(err)
	}
	return item
}

func (f closeCardsFixture) hold(t *testing.T, item store.PersonalAgentListItem) store.AgentSession {
	t.Helper()
	session := f.startSession(t, "ws_alice", "", "work on "+item.Text)
	if _, _, err := f.server.store.ClaimPersonalAgentItem(context.Background(), store.PersonalAgentActorFoundry, f.agent.ID, item.ID, session.ID); err != nil {
		t.Fatal(err)
	}
	return session
}

func (f closeCardsFixture) help(t *testing.T, item store.PersonalAgentListItem, session store.AgentSession) {
	t.Helper()
	if _, err := f.server.store.CreatePersonalAgentTask(context.Background(), store.PersonalAgentActorAssistant, store.PersonalAgentTask{
		UserID: f.aliceID, AssistantID: f.agent.ID, ConversationSessionID: f.conversation.ID, SessionID: session.ID,
		WorkspaceID: "ws_alice", Title: "help with " + item.Text, ItemID: item.ID,
	}); err != nil {
		t.Fatal(err)
	}
}

// card records an open card of the session for the person.
func (f closeCardsFixture) card(t *testing.T, session store.AgentSession, source, key string) store.PendingItem {
	t.Helper()
	card, _, err := f.server.store.RecordPendingItem(context.Background(), store.PendingItem{
		UserID: f.aliceID, AssistantID: f.agent.ID, WorkspaceID: "ws_alice", SessionID: session.ID,
		Source: source, Key: key, EventID: key, Title: key, Handler: store.PendingHandlerPerson,
	})
	if err != nil {
		t.Fatal(err)
	}
	return card
}

func (f closeCardsFixture) write(t *testing.T, session store.AgentSession) (store.PersonalAgentProposal, store.PendingItem) {
	t.Helper()
	spec, err := json.Marshal(connectors.ConnectorConfirmationSpec{
		AccountID: "xacc_feishu", AccountName: "Alice", Connector: "feishu",
		Method: "DELETE", Path: "/open-apis/drive/v1/files/file_1", Risk: "delete", Replay: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	proposal, err := f.server.store.CreatePersonalAgentProposal(context.Background(), store.PersonalAgentProposal{
		UserID: f.aliceID, AssistantID: f.agent.ID, SessionID: session.ID, Kind: store.PersonalAgentProposalConnectorWrite,
		WorkspaceID: "ws_alice", Spec: spec, Summary: "Delete a file",
		ExpiresAt: time.Now().Add(time.Hour).UTC().Format(time.RFC3339Nano),
	})
	if err != nil {
		t.Fatal(err)
	}
	f.server.connectorProposalCreated(proposal)
	items, err := f.server.store.ListPendingItems(context.Background(), f.aliceID, []string{store.PendingOpen}, "", -1)
	if err != nil {
		t.Fatal(err)
	}
	for _, item := range items {
		if item.Key == connectorWritePendingKey(proposal.ID) {
			return proposal, item
		}
	}
	t.Fatalf("proposal %s has no card", proposal.ID)
	return proposal, store.PendingItem{}
}

func (f closeCardsFixture) close(t *testing.T, item store.PersonalAgentListItem, status string) {
	t.Helper()
	current, err := f.server.store.GetPersonalAgentItem(context.Background(), f.agent.ID, item.ID)
	if err != nil {
		t.Fatal(err)
	}
	current.Status, current.StatusReason = status, "no longer needed"
	if _, err := f.server.store.SavePersonalAgentItem(context.Background(), store.PersonalAgentActorPerson, current); err != nil {
		t.Fatal(err)
	}
}

func (f closeCardsFixture) state(t *testing.T, card store.PendingItem) store.PendingItem {
	t.Helper()
	got, err := f.server.store.GetPendingItem(context.Background(), f.aliceID, card.ID)
	if err != nil {
		t.Fatal(err)
	}
	return got
}

func (f closeCardsFixture) wantSettled(t *testing.T, what string, card store.PendingItem) {
	t.Helper()
	got := f.state(t, card)
	if got.State != store.PendingSuperseded || got.Outcome != store.PendingOutcomeItemClosed {
		t.Fatalf("%s = state %s outcome %s, want superseded by item_closed", what, got.State, got.Outcome)
	}
}

func (f closeCardsFixture) wantOpen(t *testing.T, what string, card store.PendingItem) {
	t.Helper()
	if got := f.state(t, card); got.State != store.PendingOpen {
		t.Fatalf("%s = state %s outcome %s, want it still open", what, got.State, got.Outcome)
	}
}

func (f closeCardsFixture) wantProposal(t *testing.T, proposal store.PersonalAgentProposal, status string) {
	t.Helper()
	got, err := f.server.store.GetPersonalAgentProposal(context.Background(), f.agent.ID, proposal.ID)
	if err != nil || got.Status != status {
		t.Fatalf("proposal %s = %+v (%v), want %s", proposal.ID, got, err, status)
	}
}

func (f closeCardsFixture) await(t *testing.T, what string, done func() bool) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for !done() {
		if time.Now().After(deadline) {
			t.Fatalf("%s did not happen", what)
		}
		time.Sleep(50 * time.Millisecond)
	}
}

// Closing an item (done or dropped, by whoever) settles every card that exists
// only because of it (DEV-396): the cards of its holder conversation, handed
// to the person or not, those of its helpers, its own wait, and the connector
// writes its helpers proposed, which are declined and never sent. A session
// that also serves another open item, or none, keeps its cards. The same rule
// settles, at start, the cards of closed items left open before it; a card
// raised after the close is not the item's, and stays.
func TestClosingAnItemSettlesTheCardsThatExistOnlyForIt(t *testing.T) {
	t.Parallel()
	f := closeCardsFixture{assistantFixture: newAssistantFixture(t)}
	f.agent = defaultAssistantOf(t, f.server, f.aliceID)
	ctx := context.Background()
	replays := 0
	f.server.assistant.ConnectorReplay = func(context.Context, store.PersonalAgentProposal) (string, error) {
		replays++
		return "sent", nil
	}

	dropped, done, open := f.addItem(t, "Rerun the batch"), f.addItem(t, "Send the report"), f.addItem(t, "Keep going")
	holder := f.hold(t, dropped)
	helper := f.startSession(t, "ws_alice", f.conversation.ID, "rerun")
	f.help(t, dropped, helper)
	doneHolder := f.hold(t, done)
	// shared holds a closing item and helps one that stays open.
	closingToo := f.addItem(t, "Closing too")
	shared := f.hold(t, closingToo)
	f.help(t, open, shared)
	unrelated := f.startSession(t, "ws_alice", "", "something else")

	inbox := f.card(t, holder, store.PendingSourceAssistantInbox, "inbox:holder")
	proposal, write := f.write(t, helper)
	sharedCard := f.card(t, shared, store.PendingSourceAssistantInbox, "inbox:shared")
	unrelatedCard := f.card(t, unrelated, store.PendingSourceAssistantInbox, "inbox:unrelated")
	doneCard := f.card(t, doneHolder, store.PendingSourceAssistantInbox, "inbox:done-holder")
	putLegacyWait(t, f.assistantFixture, f.agent.ID, dropped.ID, waitingPlan("Batch A or B?"))
	f.server.reconcileItemWaits(ctx, f.aliceID)
	waits := itemWaitEntries(t, f.assistantFixture, store.PendingOpen)
	if len(waits) != 1 {
		t.Fatalf("item waits = %+v, want one", waits)
	}

	f.close(t, dropped, store.PersonalAgentItemDropped)
	f.close(t, done, store.PersonalAgentItemDone)
	f.close(t, closingToo, store.PersonalAgentItemDone)
	f.await(t, "the closed items' cards settling", func() bool {
		return f.state(t, inbox).State != store.PendingOpen && f.state(t, doneCard).State != store.PendingOpen
	})
	f.wantSettled(t, "the holder's failed-delivery card", inbox)
	f.wantSettled(t, "the helper's connector write card", write)
	f.wantSettled(t, "the item's own wait", waits[0])
	f.wantSettled(t, "the card of a done item's holder", doneCard)
	f.wantProposal(t, proposal, store.PersonalAgentProposalDeclined)
	f.wantOpen(t, "a card of a session that also helps an open item", sharedCard)
	f.wantOpen(t, "a card of a session with no item", unrelatedCard)
	if replays != 0 {
		t.Fatalf("the closed item's write was sent %d times", replays)
	}

	// Sessions outlive their items: a card raised after the close is not the
	// item's. It stays open across the start-up pass, whether it is the
	// holder's own card or a write a helper proposed (linked to the item by its
	// task) and handed to the person.
	lateInbox := f.card(t, holder, store.PendingSourceAssistantInbox, "inbox:holder:late")
	lateProposal, lateWrite := f.write(t, helper)
	f.server.settleAllClosedItemCards(ctx)
	f.wantOpen(t, "a card the holder raised after the close", lateInbox)
	f.wantOpen(t, "a connector write raised after the close", lateWrite)
	f.wantProposal(t, lateProposal, store.PersonalAgentProposalPending)

	// Cards left open from before the rule, with the item closed while nothing
	// was watching: the start-up pass settles them by the same rule, and still
	// spares the shared and the unrelated session and the cards raised later.
	f.server.store.(store.PersonalAgentItemChangeSource).ObservePersonalAgentItemChanges(func(store.PersonalAgentItemChange) {})
	stale := f.addItem(t, "Closed while unwatched")
	staleHolder := f.hold(t, stale)
	staleHelper := f.startSession(t, "ws_alice", f.conversation.ID, "stale helper")
	f.help(t, stale, staleHelper)
	staleInbox := f.card(t, staleHolder, store.PendingSourceAssistantInbox, "inbox:stale")
	staleProposal, staleWrite := f.write(t, staleHelper)
	f.close(t, stale, store.PersonalAgentItemDropped)
	f.server.settleAllClosedItemCards(ctx)
	f.wantSettled(t, "a stale card of a closed item's holder", staleInbox)
	f.wantSettled(t, "a stale connector write of a closed item's helper", staleWrite)
	f.wantProposal(t, staleProposal, store.PersonalAgentProposalDeclined)
	f.wantOpen(t, "the shared session's card after the start-up pass", sharedCard)
	f.wantOpen(t, "the unrelated session's card after the start-up pass", unrelatedCard)
	f.wantOpen(t, "a late holder card after the second start-up pass", lateInbox)
	f.wantOpen(t, "a late connector write after the second start-up pass", lateWrite)
	f.wantProposal(t, lateProposal, store.PersonalAgentProposalPending)
	if replays != 0 {
		t.Fatalf("a closed item's write was sent %d times", replays)
	}
}
