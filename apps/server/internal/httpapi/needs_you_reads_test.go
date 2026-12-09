package httpapi

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/personalagent"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// needsYouReads counts the writes and the per-entry link reads behind the
// items page's Needs you. It does not pass item changes on, so no reconcile
// runs but the ones a test asks for.
type needsYouReads struct {
	Backend
	writes, links atomic.Int32
}

func (s *needsYouReads) RecordPendingItem(ctx context.Context, item store.PendingItem) (store.PendingItem, bool, error) {
	s.writes.Add(1)
	return s.Backend.RecordPendingItem(ctx, item)
}

func (s *needsYouReads) ResolvePendingItems(ctx context.Context, resolution store.PendingResolution) (int, error) {
	s.writes.Add(1)
	return s.Backend.ResolvePendingItems(ctx, resolution)
}

func (s *needsYouReads) ResolvePendingItem(ctx context.Context, userID, id, state, outcome string, answer store.PendingAnswer) (store.PendingItem, error) {
	s.writes.Add(1)
	return s.Backend.ResolvePendingItem(ctx, userID, id, state, outcome, answer)
}

func (s *needsYouReads) SetPendingItemState(ctx context.Context, userID, id, state string) (store.PendingItem, error) {
	s.writes.Add(1)
	return s.Backend.SetPendingItemState(ctx, userID, id, state)
}

func (s *needsYouReads) RecordPersonalAgentItemNeedsYouEvent(ctx context.Context, actor, assistantID, itemID, kind string, detail store.PersonalAgentItemEventDetail) error {
	s.writes.Add(1)
	return s.Backend.RecordPersonalAgentItemNeedsYouEvent(ctx, actor, assistantID, itemID, kind, detail)
}

func (s *needsYouReads) GetPersonalAgentItemOfUser(ctx context.Context, userID, id string) (store.PersonalAgentListItem, error) {
	s.links.Add(1)
	return s.Backend.GetPersonalAgentItemOfUser(ctx, userID, id)
}

func (s *needsYouReads) GetPersonalAgentItem(ctx context.Context, assistantID, id string) (store.PersonalAgentListItem, error) {
	s.links.Add(1)
	return s.Backend.GetPersonalAgentItem(ctx, assistantID, id)
}

func (s *needsYouReads) GetPersonalAgentInbox(ctx context.Context, assistantID, id string) (store.PersonalAgentInboxEntry, error) {
	s.links.Add(1)
	return s.Backend.GetPersonalAgentInbox(ctx, assistantID, id)
}

const needsYouReadsUser = "user_needs_you_reads"

func newNeedsYouReadsServer(t *testing.T) (*Server, *needsYouReads, store.PersonalAgent) {
	t.Helper()
	backing := newEmptyTestStore(t)
	registerQueueDevice(t, backing, "claude")
	agent, err := backing.CreatePersonalAgent(context.Background(), store.PersonalAgent{
		UserID: needsYouReadsUser, WorkspaceID: "ws_queue", HomeDeviceID: "dev_queue", Settings: personalagent.DefaultSettings(),
	})
	if err != nil {
		t.Fatal(err)
	}
	counter := &needsYouReads{Backend: backing}
	return NewServer(counter), counter, agent
}

// setItemPlan saves an item's plan as Foundry, without the MCP write rules.
func setItemPlan(t *testing.T, backing Backend, assistantID, id string, plan store.PersonalAgentItemPlan) {
	t.Helper()
	ctx := context.Background()
	item, err := backing.GetPersonalAgentItem(ctx, assistantID, id)
	if err != nil {
		t.Fatal(err)
	}
	item.Plan = &plan
	if _, err := backing.SavePersonalAgentItem(ctx, store.PersonalAgentActorFoundry, item); err != nil {
		t.Fatal(err)
	}
}

func waitsOnPersonPlan(what string) store.PersonalAgentItemPlan {
	return store.PersonalAgentItemPlan{Mode: "record", Progress: "waiting", WaitingOn: store.ItemWaitingOnPerson, WaitingFor: what}
}

func addWaitingItem(t *testing.T, backing Backend, agent store.PersonalAgent, text string) store.PersonalAgentListItem {
	t.Helper()
	item, err := backing.AddPersonalAgentItem(context.Background(), store.PersonalAgentActorAssistant, store.PersonalAgentListItem{
		AssistantID: agent.ID, UserID: agent.UserID, Text: text, Quote: text, Owner: store.PersonalAgentItemOwnerPerson, Status: store.PersonalAgentItemOpen,
	})
	if err != nil {
		t.Fatal(err)
	}
	setItemPlan(t, backing, agent.ID, item.ID, waitsOnPersonPlan("Which one for "+text+"?"))
	return item
}

// itemPageNeedsYou answers the items page the way GET
// /api/personal-agent/items does and returns each item's Needs you.
func itemPageNeedsYou(t *testing.T, server *Server, userID string) map[string][]store.PersonalAgentItemNeedsYou {
	t.Helper()
	recorder := httptest.NewRecorder()
	server.writePersonalAgentItemPage(recorder, httptest.NewRequest(http.MethodGet, "/api/personal-agent/items", nil), store.PersonalAgent{},
		store.PersonalAgentItemFilter{UserID: userID, View: store.PersonalAgentItemViewOpen, Limit: personalAgentItemDefaultLimit})
	expectStatus(t, recorder, http.StatusOK, "items page")
	var list store.PersonalAgentItemList
	if err := json.Unmarshal(recorder.Body.Bytes(), &list); err != nil {
		t.Fatal(err)
	}
	byItem := map[string][]store.PersonalAgentItemNeedsYou{}
	for _, item := range list.Items {
		if len(item.NeedsYou) > 0 {
			byItem[item.ID] = item.NeedsYou
		}
	}
	return byItem
}

// A read of the items page writes nothing and finds what its Needs you
// cards are stuck on in a fixed number of reads, however many cards there
// are (DEV-399, CHAT-11: needsYouByItem reconciled item waits on every read
// and then read each card's item one by one, 0.5–3.2 s per item switch).
func TestItemPageNeedsYouOnlyReads(t *testing.T) {
	t.Parallel()
	server, counter, agent := newNeedsYouReadsServer(t)
	ctx := context.Background()
	var waiting []store.PersonalAgentListItem
	addCards := func(count int) {
		for range count {
			waiting = append(waiting, addWaitingItem(t, counter.Backend, agent, fmt.Sprintf("venue %d", len(waiting))))
		}
		server.reconcileItemWaits(ctx, agent.UserID)
	}
	read := func() (map[string][]store.PersonalAgentItemNeedsYou, int32, int32) {
		counter.writes.Store(0)
		counter.links.Store(0)
		cards := itemPageNeedsYou(t, server, agent.UserID)
		return cards, counter.writes.Load(), counter.links.Load()
	}

	addCards(3)
	// An item whose change was never reconciled: the read must not do it.
	unreconciled := addWaitingItem(t, counter.Backend, agent, "unreconciled")
	cards, writes, firstLinks := read()
	if writes != 0 {
		t.Errorf("a read of the items page made %d writes; want none", writes)
	}
	for _, item := range waiting {
		if len(cards[item.ID]) != 1 {
			t.Errorf("item %s shows %d cards, want 1", item.Text, len(cards[item.ID]))
		}
	}
	if len(cards[unreconciled.ID]) != 0 {
		t.Errorf("the read reconciled an item's wait: %+v", cards[unreconciled.ID])
	}

	addCards(6)
	cards, writes, links := read()
	if writes != 0 {
		t.Errorf("a read of the items page made %d writes; want none", writes)
	}
	if len(cards) < len(waiting) {
		t.Errorf("%d items show cards, want %d", len(cards), len(waiting))
	}
	if links != firstLinks {
		t.Errorf("one item or inbox read per card: %d reads for %d cards, %d for %d", firstLinks, 3, links, len(cards))
	}
}

// The background sweep reconciles a change whose own reconcile was lost: a
// wait no change reported opens, and closes once its item stops waiting.
func TestItemWaitSweepRepairsALostReconcile(t *testing.T) {
	t.Parallel()
	server, counter, agent := newNeedsYouReadsServer(t)
	ctx := context.Background()
	item := addWaitingItem(t, counter.Backend, agent, "the venue")
	if cards := itemPageNeedsYou(t, server, agent.UserID); len(cards) != 0 {
		t.Fatalf("cards before any reconcile = %+v", cards)
	}
	server.sweepItemWaits(ctx)
	cards := itemPageNeedsYou(t, server, agent.UserID)
	if len(cards[item.ID]) != 1 || cards[item.ID][0].Source != store.PendingSourceItemWait {
		t.Fatalf("cards after the sweep = %+v, want the item's wait", cards)
	}
	opened := cards[item.ID][0].ID
	setItemPlan(t, counter.Backend, agent.ID, item.ID, store.PersonalAgentItemPlan{Mode: "record", Progress: "working"})
	server.sweepItemWaits(ctx)
	if cards := itemPageNeedsYou(t, server, agent.UserID); len(cards) != 0 {
		t.Fatalf("cards after the item stopped waiting = %+v", cards)
	}
	if closed, err := counter.GetPendingItem(ctx, agent.UserID, opened); err != nil || closed.State != store.PendingSuperseded {
		t.Fatalf("the withdrawn wait = %+v (%v), want superseded", closed, err)
	}
}

// waitForItemWaits waits for the item change's own reconcile (itemWaitDelay
// after it) to leave want open item_wait entries, reading only the entries.
func waitForItemWaits(t *testing.T, f assistantFixture, want int) []store.PendingItem {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for {
		open := itemWaitEntries(t, f, store.PendingOpen)
		if len(open) == want {
			return open
		}
		if time.Now().After(deadline) {
			t.Fatalf("open item waits = %+v, want %d", open, want)
		}
		time.Sleep(50 * time.Millisecond)
	}
}

// An item's wait on the person opens and closes as the item changes, with no
// read in between, including an item with no home of its own (an inbox
// item); the items page and the Needs you page then show it on the item.
func TestItemWaitCardsFollowItemChanges(t *testing.T) {
	t.Parallel()
	f := newAssistantFixture(t)
	agent := defaultAssistantOf(t, f.server, f.aliceID)
	item := addItem(t, f, agent, "Pick the venue", store.PersonalAgentItemOwnerPerson)
	if item.HomeWorkspaceID != "" {
		t.Fatalf("item home = %q, want an inbox item", item.HomeWorkspaceID)
	}
	putLegacyWait(t, f, agent.ID, item.ID, waitingPlan("Venue A or B?"))
	open := waitForItemWaits(t, f, 1)
	if open[0].WaitItemID != item.ID {
		t.Fatalf("open wait = %+v, want the item's", open[0])
	}

	recorder := doAuthCall(t, f.handler, f.as(f.alice, http.MethodGet, "/api/personal-agent/items", ""))
	expectStatus(t, recorder, http.StatusOK, "items")
	var list store.PersonalAgentItemList
	if err := json.Unmarshal(recorder.Body.Bytes(), &list); err != nil {
		t.Fatal(err)
	}
	shown := false
	for _, listed := range list.Items {
		if listed.ID == item.ID {
			shown = len(listed.NeedsYou) == 1 && listed.NeedsYou[0].ID == open[0].ID
		}
	}
	if !shown {
		t.Fatalf("items page = %s, want the wait on the item", recorder.Body)
	}
	recorder = doAuthCall(t, f.handler, f.as(f.alice, http.MethodGet, "/api/pending-items", ""))
	expectStatus(t, recorder, http.StatusOK, "pending items")
	var pending pendingItemList
	if err := json.Unmarshal(recorder.Body.Bytes(), &pending); err != nil {
		t.Fatal(err)
	}
	linked := false
	for _, entry := range pending.Items {
		if entry.ID == open[0].ID {
			linked = entry.ItemID == item.ID && entry.ItemWaitText == "Venue A or B?"
		}
	}
	if !linked {
		t.Fatalf("pending items = %s, want the wait linked to the item", recorder.Body)
	}

	putLegacyWait(t, f, agent.ID, item.ID, map[string]any{"mode": "record", "progress": "working"})
	waitForItemWaits(t, f, 0)
	if closed, err := f.server.store.GetPendingItem(context.Background(), f.aliceID, open[0].ID); err != nil || closed.State != store.PendingSuperseded {
		t.Fatalf("the withdrawn wait = %+v (%v), want superseded", closed, err)
	}
	recorder = doAuthCall(t, f.handler, f.as(f.alice, http.MethodGet, "/api/personal-agent/items", ""))
	expectStatus(t, recorder, http.StatusOK, "items")
	list = store.PersonalAgentItemList{}
	if err := json.Unmarshal(recorder.Body.Bytes(), &list); err != nil {
		t.Fatal(err)
	}
	for _, listed := range list.Items {
		if len(listed.NeedsYou) > 0 {
			t.Fatalf("item %s still shows %+v", listed.ID, listed.NeedsYou)
		}
	}
}
