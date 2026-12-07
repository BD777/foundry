package httpapi

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/sessions"
	"github.com/foundry-dev/foundry/apps/server/internal/sqlitestore"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

func idleFacts(t *testing.T, server *Server, sessionID string) []store.SessionInboxItem {
	t.Helper()
	inbox, err := server.store.SessionInboxItems(context.Background(), sessionID, time.Now().Add(-time.Hour), 100)
	if err != nil {
		t.Fatal(err)
	}
	var facts []store.SessionInboxItem
	for _, item := range inbox {
		if item.InputSource != nil && item.InputSource.Kind == "foundry_notice" && item.InputSource.NoticeKind == itemIdleNoticeKind {
			facts = append(facts, item)
		}
	}
	return facts
}

func completeIdleItemHelper(t *testing.T, server *Server, helper store.AgentSession) store.AgentSession {
	t.Helper()
	ctx := context.Background()
	if _, err := server.store.StartAgentSession(ctx, helper.ID); err != nil {
		t.Fatal(err)
	}
	ended, err := server.store.CompleteAgentSession(ctx, helper.ID, "The fixture check passed.", "native-"+helper.ID)
	if err != nil {
		t.Fatal(err)
	}
	server.sessions.Changed(ctx, sessions.Completed, ended)
	return ended
}

func TestItemIdleSignalFollowsLastHelperReportOnce(t *testing.T) {
	t.Parallel()
	f := newAssistantFixture(t)
	ctx := context.Background()
	agent := defaultAssistantOf(t, f.server, f.aliceID)
	item := addItem(t, f, agent, "Check the fixture", store.PersonalAgentItemOwnerAssistant)
	holder := f.startSession(t, "ws_alice", "", "follow the fixture")
	if _, _, err := f.server.store.ClaimPersonalAgentItem(ctx, store.PersonalAgentActorSession, agent.ID, item.ID, holder.ID); err != nil {
		t.Fatal(err)
	}
	first, _ := itemHelper(t, f, agent, item.ID, "assistant-task helper", false)
	last := f.startSession(t, "ws_alice", holder.ID, "workspace-linked helper")
	if err := f.server.store.LinkPersonalAgentItemHelper(ctx, store.PersonalAgentActorSession, agent.ID, item.ID, last.ID); err != nil {
		t.Fatal(err)
	}

	completeIdleItemHelper(t, f.server, first)
	if facts := idleFacts(t, f.server, holder.ID); len(facts) != 0 {
		t.Fatalf("another helper is still live, got %v", facts)
	}
	if _, _, err := f.server.store.RecordPendingItem(ctx, store.PendingItem{
		UserID: f.aliceID, WorkspaceID: "ws_alice", SessionID: holder.ID,
		Source: store.PendingSourceQuestion, EventID: "evt_fixture", Key: "fixture-question",
		Handler: store.PendingHandlerPerson, Title: "Which fixture?",
	}); err != nil {
		t.Fatal(err)
	}

	ended := completeIdleItemHelper(t, f.server, last)
	childReportReactions{f.server}.SessionChanged(ctx, sessions.Completed, ended)
	f.server.sweepIdleItems(ctx, time.Now().Add(48*time.Hour))
	f.server.pumpItemSignals(ctx)
	facts := idleFacts(t, f.server, holder.ID)
	reports := reportsFrom(t, f.server, holder.ID, last.ID)
	if len(reports) != 1 || len(facts) != 1 || facts[0].CreatedAt.Before(reports[0].CreatedAt) ||
		facts[0].RequestedDelivery != store.DeliveryTurnEnd {
		t.Fatalf("last helper report or fact missing, repeated or out of order: reports=%v facts=%v", reports, facts)
	}
	for _, field := range []string{item.ID, item.Text, "No helper running.", "Unanswered person requests: 1.", "Last recorded progress:", "completion evidence", "\nFollowing: this session."} {
		if !strings.Contains(facts[0].Prompt, field) {
			t.Errorf("fact lacks %q: %s", field, facts[0].Prompt)
		}
	}
	claims := eventsOfKind(t, f, agent.ID, item.ID, store.PersonalAgentItemEventClaimed)
	if len(claims) != 1 || claims[0].Detail.SessionID != holder.ID {
		t.Fatalf("delivery changed the live holder: %+v", claims)
	}
}

func TestItemIdleSignalSweepAndRestart(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	path := t.TempDir() + "/foundry.db"
	open := func() *Server {
		t.Helper()
		db, err := sqlitestore.Open(path)
		if err != nil {
			t.Fatal(err)
		}
		server := NewServerWithOptions(db, ServerOptions{AllowedOrigin: accountsTestOrigin})
		t.Cleanup(func() { _ = db.Close() })
		shutDownAtCleanup(t, server)
		return server
	}
	server := open()
	f := newAssistantFixtureOn(t, newIsolationFixtureOn(t, server, server.Routes()))
	agent := defaultAssistantOf(t, server, f.aliceID)
	archived := f.startSession(t, "ws_alice", "", "follow the old fixture")
	item := addItem(t, f, agent, "Old fixture", store.PersonalAgentItemOwnerAssistant)
	item.HomeWorkspaceID, item.Revision = "ws_alice", 0
	if _, err := server.store.SavePersonalAgentItem(ctx, store.PersonalAgentActorPerson, item); err != nil {
		t.Fatal(err)
	}
	if _, _, err := server.store.ClaimPersonalAgentItem(ctx, store.PersonalAgentActorSession, agent.ID, item.ID, archived.ID); err != nil {
		t.Fatal(err)
	}
	archiveSession(t, server, archived)
	waitingItem := addItem(t, f, agent, "Wait for the week", store.PersonalAgentItemOwnerAssistant)
	ask := askArgs("Which week?", "This week", "Next week")
	ask["itemId"] = waitingItem.ID
	if answer, failed := f.tool(t, f.token, "needs_you", ask); failed {
		t.Fatalf("ask which week: %s", answer)
	}
	item, err := server.store.GetPersonalAgentItem(ctx, agent.ID, item.ID)
	if err != nil {
		t.Fatal(err)
	}
	updated, err := time.Parse(time.RFC3339Nano, item.UpdatedAt)
	if err != nil {
		t.Fatal(err)
	}
	server.sweepIdleItems(ctx, updated.Add(itemIdleAfter-time.Nanosecond))
	if waiting, err := server.store.WaitingPersonalAgentItemSignals(ctx, agent.ID, item.ID); err != nil || len(waiting) != 0 {
		t.Fatalf("sweep queued before 24 hours: %v (%v)", waiting, err)
	}
	server.sweepIdleItems(ctx, updated.Add(itemIdleAfter))
	server.sweepIdleItems(ctx, updated.Add(48*time.Hour))
	if signals, err := server.store.WaitingPersonalAgentItemSignals(ctx, agent.ID, waitingItem.ID); err != nil || len(signals) != 0 {
		t.Fatalf("sweep should skip an item with an unanswered decision: %v (%v)", signals, err)
	}
	// Archived holder never falls back to Assistant Home (DEV-357); without a
	// connected worker to start an item conversation, the idle fact waits on
	// the item once and delivers when a non-home holder claims it.
	if facts := idleFacts(t, server, f.conversation.ID); len(facts) != 0 {
		t.Fatalf("assistant home received an item idle fact: %v", facts)
	}
	if facts := idleFacts(t, server, archived.ID); len(facts) != 0 {
		t.Fatalf("archived holder got a fact: %v", facts)
	}
	waiting, err := server.store.WaitingPersonalAgentItemSignals(ctx, agent.ID, item.ID)
	if err != nil || len(waiting) != 1 || !strings.Contains(waiting[0].Prompt, item.ID) ||
		!strings.Contains(waiting[0].Prompt, "Unanswered person requests: 0.") {
		t.Fatalf("waiting idle facts = %v (%v), want one queued on the item", waiting, err)
	}
	nextHolder := f.startSession(t, "ws_alice", "", "take over the fixture")
	if _, answer, failed := f.updateItem(t, f.mint(t, nextHolder.ID), "claim", map[string]any{"id": item.ID}); failed {
		t.Fatal(answer)
	}
	facts := idleFacts(t, server, nextHolder.ID)
	if len(facts) != 1 || !strings.Contains(facts[0].Prompt, item.ID) || !strings.Contains(facts[0].Prompt, "\nFollowing: this session.") {
		t.Fatalf("next holder idle facts = %v, want one", facts)
	}
	if err := server.Shutdown(ctx); err != nil {
		t.Fatal(err)
	}
	if err := server.store.(*sqlitestore.Store).Close(); err != nil {
		t.Fatal(err)
	}

	restarted := open()
	if err := restarted.store.(*sqlitestore.Store).RunMaintenance(ctx); err != nil {
		t.Fatal(err)
	}
	restarted.sweepIdleItems(ctx, updated.Add(72*time.Hour))
	if facts := idleFacts(t, restarted, nextHolder.ID); len(facts) != 1 {
		t.Fatalf("restart repeated the fact: %v", facts)
	}
	item, err = restarted.store.GetPersonalAgentItem(ctx, agent.ID, item.ID)
	if err != nil {
		t.Fatal(err)
	}
	item.Summary = "The fixture is ready for review"
	if _, err := restarted.store.SavePersonalAgentItem(ctx, store.PersonalAgentActorPerson, item); err != nil {
		t.Fatal(err)
	}
	restarted.sweepIdleItems(ctx, updated.Add(72*time.Hour))
	if facts := idleFacts(t, restarted, nextHolder.ID); len(facts) != 2 {
		t.Fatalf("no new fact for a changed item: %v", facts)
	}
}

func TestItemIdleSignalWaitsForTheNextHolder(t *testing.T) {
	t.Parallel()
	f := newAssistantFixture(t)
	ctx := context.Background()
	agent := defaultAssistantOf(t, f.server, f.aliceID)
	item := addItem(t, f, agent, "Fixture without a holder", store.PersonalAgentItemOwnerAssistant)
	item.HomeWorkspaceID, item.Revision = "ws_alice", 0
	if _, err := f.server.store.SavePersonalAgentItem(ctx, store.PersonalAgentActorPerson, item); err != nil {
		t.Fatal(err)
	}
	helper, _ := itemHelper(t, f, agent, item.ID, "check the fixture", false)
	archiveSession(t, f.server, f.conversation)
	completeIdleItemHelper(t, f.server, helper)
	waiting, err := f.server.store.WaitingPersonalAgentItemSignals(ctx, agent.ID, item.ID)
	if err != nil || len(waiting) != 2 || waiting[1].Source == nil || waiting[1].Source.NoticeKind != itemIdleNoticeKind {
		t.Fatalf("report and idle fact should wait on the item: %v %v", waiting, err)
	}
	holder := f.startSession(t, "ws_alice", "", "take over the fixture")
	if _, answer, failed := f.updateItem(t, f.mint(t, holder.ID), "claim", map[string]any{"id": item.ID}); failed {
		t.Fatal(answer)
	}
	if facts := idleFacts(t, f.server, holder.ID); len(facts) != 1 {
		t.Fatalf("new holder got %d idle facts, want one", len(facts))
	}
}
