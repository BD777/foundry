package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/personalagent"
	"github.com/foundry-dev/foundry/apps/server/internal/personalagent/prompt"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

func addConversationItem(t *testing.T, f digestFixture, agent store.PersonalAgent, userID, text, owner string) store.PersonalAgentListItem {
	t.Helper()
	item, err := f.server.store.AddPersonalAgentItem(context.Background(), store.PersonalAgentActorAssistant, store.PersonalAgentListItem{
		AssistantID: agent.ID, UserID: userID, Text: text, Owner: owner, Status: store.PersonalAgentItemOpen, Quote: text,
	})
	if err != nil {
		t.Fatal(err)
	}
	return item
}

// An item's conversation (DEV-340) starts read-only beside the home, claims
// its item for its session, and waits only for its own session.
func TestItemConversationRunsBesideHomeClaimsItemAndWaitsForItsOwnSession(t *testing.T) {
	t.Parallel()
	f := newDigestFixture(t)
	ctx := context.Background()
	agent := defaultAssistantOf(t, f.server, f.aliceID)
	recruiters := addConversationItem(t, f, agent, f.aliceID, "回复猎头", store.PersonalAgentItemOwnerPerson)
	report := addConversationItem(t, f, agent, f.aliceID, "整理周报", store.PersonalAgentItemOwnerAssistant)
	capture := func(messageID, text, itemID string) store.PersonalAgentInboxEntry {
		t.Helper()
		entry, err := f.server.assistant.CaptureInbox(ctx, agent, "web", store.PersonalAgentInboxCapture{MessageID: messageID, Text: text, ItemID: itemID})
		if err != nil {
			t.Fatalf("capture %s: %v", messageID, err)
		}
		return entry
	}
	home := capture("m-home-1", "今天有什么安排", "")
	first := capture("m-item-1", "我想先回复猎头", recruiters.ID)
	f.server.assistant.DrainInbox(ctx)

	runs := map[string]wsRunSessionPayload{}
	for range 2 {
		run := f.daemon.nextChatRun()
		runs[run.Session.Input.ID] = run
	}
	homeRun, okHome := runs[home.InputID]
	itemRun, okItem := runs[first.InputID]
	if !okHome || !okItem {
		t.Fatalf("home and item both start: runs for %v", runs)
	}
	if itemRun.AssistantConversation != wsAssistantItemConversation || homeRun.AssistantConversation != "" {
		t.Fatalf("run markers: item %q, home %q", itemRun.AssistantConversation, homeRun.AssistantConversation)
	}
	if itemRun.Session.WorkspaceAccess != store.SessionWorkspaceAccessRead {
		t.Fatalf("item conversation access = %q, want read", itemRun.Session.WorkspaceAccess)
	}
	if homeRun.Session.WorkspaceAccess == store.SessionWorkspaceAccessRead {
		t.Fatal("home conversation must keep its workspace writable")
	}
	assertTurn := func(run store.AgentSession, words string) {
		t.Helper()
		preamble, facts, ok := strings.Cut(run.Input.Prompt, prompt.TurnContextStart)
		if !ok || strings.TrimSpace(preamble) != words || !strings.Contains(facts, "Item: "+recruiters.ID) ||
			!strings.Contains(facts, "Holder: "+run.ID) {
			t.Fatalf("native turn does not separate its text and item facts: %q", run.Input.Prompt)
		}
		saved, err := f.db.GetAgentSession(ctx, run.ID)
		if err != nil || saved.Input.Prompt != words {
			t.Fatalf("stored turn input = %q (%v)", saved.Input.Prompt, err)
		}
	}
	assertTurn(itemRun.Session, "我想先回复猎头")
	if strings.Contains(homeRun.Session.Input.Prompt, recruiters.ID) {
		t.Fatal("item facts reached the home turn")
	}
	claimed, err := f.server.store.GetPersonalAgentItem(ctx, agent.ID, recruiters.ID)
	if err != nil || claimed.HolderSessionID != itemRun.Session.ID {
		t.Fatalf("item holder = %q, want its conversation %s (%v)", claimed.HolderSessionID, itemRun.Session.ID, err)
	}
	if got, _ := f.server.store.GetPersonalAgentInbox(ctx, agent.ID, home.ID); got.Status != "delivered" || got.SessionID != homeRun.Session.ID {
		t.Fatalf("home receipt = %+v", got)
	}

	// Its own session is busy: the next message of the item waits, while
	// another item starts its own conversation at once.
	second := capture("m-item-2", "再说一下", recruiters.ID)
	other := capture("m-report-1", "周报先放一放", report.ID)
	f.server.assistant.DrainInbox(ctx)
	if got, _ := f.server.store.GetPersonalAgentInbox(ctx, agent.ID, second.ID); got.Status != "waiting" || got.WaitingReason != "assistant_busy" {
		t.Fatalf("second message of the item = %+v, want waiting for its session", got)
	}
	reportRun := f.daemon.nextChatRun()
	if reportRun.Session.Input.ID != other.InputID || reportRun.Session.ID == itemRun.Session.ID {
		t.Fatalf("another item shares the first item's session: %+v", reportRun.Session)
	}

	// Once the session ends, the item's next message goes into the same session.
	f.daemon.complete(itemRun.Session, "好的")
	waitForTest(t, "the item's busy wait to be released", func() bool {
		got, err := f.db.GetPersonalAgentInbox(ctx, agent.ID, second.ID)
		return err == nil && got.LeaseUntil == ""
	})
	f.server.assistant.DrainInbox(ctx)
	continued := f.daemon.nextChatRun()
	if continued.Session.ID != itemRun.Session.ID || continued.Session.Input.ID != second.InputID {
		t.Fatalf("second message went to %s, want the item's session %s", continued.Session.ID, itemRun.Session.ID)
	}
	if continued.AssistantConversation != wsAssistantItemConversation {
		t.Fatalf("continued item run marker = %q", continued.AssistantConversation)
	}
	assertTurn(continued.Session, "再说一下")
	breakRequest, err := f.server.assistant.PersonNewConversation(ctx, agent)
	if err != nil || breakRequest.SessionID != homeRun.Session.ID {
		t.Fatalf("new topic = %+v (%v), want home %s", breakRequest, err, homeRun.Session.ID)
	}
	stopped, err := f.server.sessionService.Cancel(ctx, continued.Session.ID, "")
	if err != nil || stopped.Status != "canceled" || stopped.Input.ID != second.InputID {
		t.Fatalf("stopped item = %+v (%v)", stopped, err)
	}
	if home, err := f.db.GetAgentSessionSummary(ctx, homeRun.Session.ID); err != nil || !store.IsActiveSessionStatus(home.Status) {
		t.Fatalf("stopping the item interrupted home: %+v (%v)", home, err)
	}
}

// A message for an item must name the person's own, unarchived item.
func TestItemConversationRefusesAnotherPersonsOrArchivedItem(t *testing.T) {
	t.Parallel()
	f := newDigestFixture(t)
	ctx := context.Background()
	agent := defaultAssistantOf(t, f.server, f.aliceID)
	foreign := addConversationItem(t, f, agent, "usr_someone_else", "别人的事项", store.PersonalAgentItemOwnerPerson)
	done, err := f.server.store.AddPersonalAgentItem(ctx, store.PersonalAgentActorAssistant, store.PersonalAgentListItem{
		AssistantID: agent.ID, UserID: f.aliceID, Text: "已完成的事项", Owner: store.PersonalAgentItemOwnerPerson, Status: store.PersonalAgentItemDone, Quote: "已完成的事项",
	})
	if err != nil {
		t.Fatal(err)
	}
	archived := done
	if _, err := f.server.store.SetPersonalAgentItemArchived(ctx, store.PersonalAgentActorPerson, agent.ID, archived.ID, true); err != nil {
		t.Fatal(err)
	}
	refused := func(itemID string, status int) {
		t.Helper()
		_, err := f.server.assistant.CaptureInbox(ctx, agent, "web", store.PersonalAgentInboxCapture{MessageID: "m-" + itemID, Text: "x", ItemID: itemID})
		var refusal *personalagent.Refusal
		if !errors.As(err, &refusal) || refusal.Status != status {
			t.Fatalf("item %s: got %v, want refusal %d", itemID, err, status)
		}
	}
	refused(foreign.ID, http.StatusNotFound)
	refused(archived.ID, http.StatusConflict)
	refused("item_missing", http.StatusNotFound)
}

func TestItemConversationReadsAreScopedAndUncappedForSessionIDs(t *testing.T) {
	t.Parallel()
	f := newAssistantFixture(t)
	ctx := context.Background()
	agent := mustAgent(t, f)
	item := addItem(t, f, agent, "Draft a reply", store.PersonalAgentItemOwnerPerson)
	other := addItem(t, f, agent, "Prepare the report", store.PersonalAgentItemOwnerAssistant)
	bases := []string{"/api/personal-agent", "/api/assistants/" + agent.ID}
	call := func(method, path string, body any, status int) json.RawMessage {
		t.Helper()
		var payload string
		if body != nil {
			raw, err := json.Marshal(body)
			if err != nil {
				t.Fatal(err)
			}
			payload = string(raw)
		}
		rec := doAuthCall(t, f.handler, f.as(f.alice, method, path, payload))
		expectStatus(t, rec, status, path)
		return rec.Body.Bytes()
	}
	capture := func(base, msg, itemID string) store.PersonalAgentInboxEntry {
		t.Helper()
		var entry store.PersonalAgentInboxEntry
		raw := call(http.MethodPost, base+"/inbox", store.PersonalAgentInboxCapture{MessageID: msg, Text: msg, ItemID: itemID}, http.StatusAccepted)
		if err := json.Unmarshal(raw, &entry); err != nil || entry.ItemID != itemID {
			t.Fatalf("capture %v: %s", err, raw)
		}
		// AssistantID is kept on the Server side of the inbox wire DTO.
		entry.AssistantID = agent.ID
		return entry
	}
	savePart := func(entry store.PersonalAgentInboxEntry, sessionID string) {
		t.Helper()
		entry.SessionID, entry.Status = sessionID, "delivered"
		if _, err := f.server.store.SavePersonalAgentInbox(ctx, entry); err != nil {
			t.Fatal(err)
		}
	}
	before, err := f.server.store.ListAgentSessionSummaries(ctx, agent.WorkspaceID)
	if err != nil {
		t.Fatal(err)
	}
	sessionsOf := func(itemID string) []string {
		t.Helper()
		ids, err := f.server.assistant.ItemConversationSessions(ctx, agent, itemID)
		if err != nil {
			t.Fatal(err)
		}
		return ids
	}
	if ids := sessionsOf(item.ID); len(ids) != 0 {
		t.Fatalf("empty conversation sessions = %v", ids)
	}
	home := capture(bases[0], "home", "")
	first := capture(bases[1], "first part", item.ID)
	savePart(first, "item-part-1")
	savePart(capture(bases[0], "second part", item.ID), "item-part-2")
	savePart(capture(bases[1], "other item", other.ID), "other-part")
	for i := range 201 {
		entry, err := f.server.assistant.CaptureInbox(ctx, agent, "web", store.PersonalAgentInboxCapture{
			MessageID: fmt.Sprintf("filler-%d", i), Text: "More", ItemID: item.ID,
		})
		if err != nil {
			t.Fatal(err)
		}
		savePart(entry, "item-part-2")
	}
	for _, base := range bases {
		var entries []store.PersonalAgentInboxEntry
		raw := call(http.MethodGet, base+"/inbox", nil, http.StatusOK)
		if err := json.Unmarshal(raw, &entries); err != nil || len(entries) != 1 || entries[0].ID != home.ID {
			t.Fatalf("home inbox = %s (%v)", raw, err)
		}
		raw = call(http.MethodGet, base+"/inbox?itemId="+other.ID, nil, http.StatusOK)
		if err := json.Unmarshal(raw, &entries); err != nil || len(entries) != 1 || entries[0].SessionID != "other-part" {
			t.Fatalf("other item's inbox = %s (%v)", raw, err)
		}
		call(http.MethodGet, base+"/inbox?itemId=missing", nil, http.StatusNotFound)
		call(http.MethodGet, base+"/items/missing/thread", nil, http.StatusNotFound)
	}
	for _, scope := range []struct {
		itemID string
		ids    []string
	}{
		{item.ID, []string{"item-part-1", "item-part-2"}},
		{"", []string{"item-part-1", "item-part-2", "other-part"}},
	} {
		if ids := sessionsOf(scope.itemID); !slices.Equal(ids, scope.ids) {
			t.Fatalf("session IDs = %v, want %v", ids, scope.ids)
		}
	}
	after, err := f.server.store.ListAgentSessionSummaries(ctx, agent.WorkspaceID)
	if err != nil || len(after) != len(before) {
		t.Fatalf("reading or accepting inbox entries created a session (%v)", err)
	}
}

func TestAssistantAskDefaultsToItsItemConversation(t *testing.T) {
	t.Parallel()
	f := newDigestFixture(t)
	ctx := context.Background()
	agent := defaultAssistantOf(t, f.server, f.aliceID)
	item := addConversationItem(t, f, agent, f.aliceID, "Draft a reply", store.PersonalAgentItemOwnerPerson)
	run := s2ItemRun(t, f, agent, "ask-from-item", "Consider these options", item.ID)
	fixture := assistantFixture{isolationFixture: isolationFixture{server: f.server, handler: f.server.Routes()}}
	token := fixture.mint(t, run.ID)
	reply, failed := fixture.tool(t, token, "needs_you", askArgs("Which reply?", "A", "B"))
	if failed {
		t.Fatalf("ask from item conversation: %s", reply)
	}
	entries, err := f.server.needsYouByItem(ctx, f.aliceID)
	if err != nil || len(entries[item.ID]) != 1 || entries[item.ID][0].Title != "Which reply?" {
		t.Fatalf("item questions = %+v (%v)", entries, err)
	}
}

func TestItemConversationToolsAndDispatchKeepAManualHandoff(t *testing.T) {
	t.Parallel()
	f := newDigestFixture(t)
	ctx := context.Background()
	agent := defaultAssistantOf(t, f.server, f.aliceID)
	item := addConversationItem(t, f, agent, f.aliceID, "Draft a reply", store.PersonalAgentItemOwnerPerson)
	other := addConversationItem(t, f, agent, f.aliceID, "Other item", store.PersonalAgentItemOwnerPerson)
	first := s2ItemRun(t, f, agent, "first", "Consider these options", item.ID)
	toolFixture := assistantFixture{isolationFixture: isolationFixture{server: f.server, handler: f.server.Routes()}}
	token := toolFixture.mint(t, first.ID)
	update := func(id string) (string, bool) {
		return toolFixture.tool(t, token, "update_list", map[string]any{"op": "update", "item": map[string]any{"id": id, "summary": "A reply is drafted."}})
	}
	if answer, failed := update(item.ID); failed {
		t.Fatalf("item conversation cannot update its own item: %s", answer)
	}
	if saved, err := f.db.GetPersonalAgentItem(ctx, agent.ID, item.ID); err != nil || saved.Summary != "A reply is drafted." {
		t.Fatalf("updated summary = %q (%v)", saved.Summary, err)
	}
	if answer, failed := update(other.ID); !failed || !strings.Contains(answer, "follows only item") {
		t.Fatalf("item conversation updated another item: %s", answer)
	}
	f.daemon.complete(first, "Done")
	waitForStatus(t, f.db, first.ID, "completed")
	holder := s2Session(t, f, agent, "Follow the draft.")
	if _, _, err := f.db.ClaimPersonalAgentItem(ctx, store.PersonalAgentActorPerson, agent.ID, item.ID, holder.ID); err != nil {
		t.Fatal(err)
	}
	assertHolder := func() {
		t.Helper()
		if item, err := f.db.GetPersonalAgentItem(ctx, agent.ID, item.ID); err != nil || item.HolderSessionID != holder.ID {
			t.Fatalf("manual handoff was reversed: holder = %q (%v)", item.HolderSessionID, err)
		}
	}
	continued := s2ItemRun(t, f, agent, "continue", "What changed?", item.ID)
	if continued.ID != first.ID {
		t.Fatalf("continued in %s, want %s", continued.ID, first.ID)
	}
	assertHolder()
	if _, err := f.db.FailAgentSession(ctx, continued.ID, "upstream unavailable"); err != nil {
		t.Fatal(err)
	}
	rolled := s2ItemRun(t, f, agent, "rollover", "What is the next step?", item.ID)
	if rolled.ID == first.ID {
		t.Fatal("failed part reused")
	}
	if _, facts, ok := strings.Cut(rolled.Input.Prompt, prompt.TurnContextStart); !ok || !strings.Contains(facts, "Earlier part: session "+first.ID) {
		t.Fatalf("rollover handoff is missing from native context: %q", rolled.Input.Prompt)
	}
	assertHolder()
	if notices := s2HandoverNotices(t, f, holder.ID); len(notices) != 0 {
		t.Fatalf("manual holder received %d false handover notices", len(notices))
	}
}

func TestItemConversationDoesNotTakeUnrelatedRemindersOrDigest(t *testing.T) {
	t.Parallel()
	f := newDigestFixture(t)
	ctx := context.Background()
	agent := defaultAssistantOf(t, f.server, f.aliceID)
	now := time.Now().UTC()
	agent.Settings.Language = "en"
	agent.Settings.DailyDigest, agent.Settings.DailyDigestTime = true, now.Add(-time.Minute).Format("15:04")
	if _, err := f.db.SavePersonalAgentSettings(ctx, agent.ID, agent.Settings); err != nil {
		t.Fatal(err)
	}
	home := s2ItemRun(t, f, agent, "home", "Hello", "")
	f.daemon.complete(home, "Hello")
	waitForStatus(t, f.db, home.ID, "completed")
	addReminder := func(text string) store.PersonalAgentListItem {
		t.Helper()
		item, err := f.db.AddPersonalAgentItem(ctx, store.PersonalAgentActorAssistant, store.PersonalAgentListItem{
			AssistantID: agent.ID, UserID: f.aliceID, Text: text, Quote: text, Remind: true,
			At: now.Add(-time.Minute).Format(time.RFC3339), Status: store.PersonalAgentItemOpen,
		})
		if err != nil {
			t.Fatal(err)
		}
		return item
	}
	item := addReminder("Follow this item")
	scoped := s2ItemRun(t, f, agent, "item", "Follow up", item.ID)
	f.daemon.complete(scoped, "Done")
	waitForStatus(t, f.db, scoped.ID, "completed")
	other := addReminder("Another item")
	if err := f.server.assistant.SendReminders(ctx, now); err != nil {
		t.Fatal(err)
	}
	if err := f.server.assistant.SendDigests(ctx, now); err != nil {
		t.Fatal(err)
	}
	// Neither Home nor the item conversation is interrupted (DEV-357):
	// reminders and digests are Foundry's own messages on the home (PA-37).
	deadline := time.After(150 * time.Millisecond)
	for done := false; !done; {
		select {
		case run := <-f.daemon.runs:
			if run.Session.ID == home.ID || run.Session.ID == scoped.ID {
				t.Fatalf("reminder or digest unexpectedly woke session %s", run.Session.ID)
			}
		case <-deadline:
			done = true
		}
	}
	reports, err := f.db.ListPersonalAgentReports(ctx, agent.ID, store.PersonalAgentItemReportHome, "", 50)
	if err != nil {
		t.Fatal(err)
	}
	gotItems := map[string]bool{}
	digests := 0
	for _, report := range reports {
		switch report.Event.Detail.Notice {
		case store.PersonalAgentReportNoticeReminder:
			gotItems[report.Event.ItemID] = true
		case store.PersonalAgentReportNoticeDigest:
			digests++
		}
	}
	if !gotItems[item.ID] || !gotItems[other.ID] || digests != 1 {
		t.Fatalf("home reminders=%v digests=%d, want items %s & %s and 1 digest", gotItems, digests, item.ID, other.ID)
	}
}

func TestItemConversationClassifiedAtSessionPersistenceAndOwnedByNondefaultAssistant(t *testing.T) {
	t.Parallel()
	f := newAssistantFixture(t)
	ctx := context.Background()
	defaultAgent := mustAgent(t, f)
	agent, err := f.server.store.CreatePersonalAgent(ctx, store.PersonalAgent{
		UserID: f.aliceID, Name: "Research", WorkspaceID: "ws_alice", HomeDeviceID: "dev_alice",
		Settings: personalagent.DefaultSettings(),
	})
	if err != nil {
		t.Fatal(err)
	}
	item := addItem(t, f, agent, "Read the notes", store.PersonalAgentItemOwnerPerson)
	base := "/api/assistants/" + agent.ID
	get := func(path string, status int) []byte {
		t.Helper()
		rec := doAuthCall(t, f.handler, f.as(f.alice, http.MethodGet, path, ""))
		expectStatus(t, rec, status, path)
		return rec.Body.Bytes()
	}
	for _, root := range []string{"/api/personal-agent", base} {
		raw := get(root+"/items/"+item.ID, http.StatusOK)
		var detail store.PersonalAgentItemDetail
		if err := json.Unmarshal(raw, &detail); err != nil || detail.AssistantID != agent.ID || detail.Item.ID != item.ID {
			t.Fatalf("item detail = %s (%v), want assistant %s", raw, err, agent.ID)
		}
	}
	get("/api/assistants/"+defaultAgent.ID+"/items/"+item.ID, http.StatusNotFound)
	entry, err := f.server.assistant.CaptureInbox(ctx, agent, "web", store.PersonalAgentInboxCapture{
		MessageID: "early-read", Text: "Review the notes", ItemID: item.ID,
	})
	if err != nil {
		t.Fatal(err)
	}
	// Persist the same input event CreateAndDispatch has committed at the
	// moment it publishes Created. Leave the inbox receipt unbound.
	session, err := f.server.store.CreateAgentSession(ctx, store.CreateAgentSessionInput{
		CreatedByUserID: f.aliceID, WorkspaceID: agent.WorkspaceID, AgentID: "agent_ws_alice", Provider: "claude",
		Prompt: entry.Text, InputID: entry.InputID, Source: "chat", WorkspaceAccess: store.SessionWorkspaceAccessRead,
	})
	if err != nil {
		t.Fatal(err)
	}
	for _, itemID := range []string{"", item.ID} {
		ids, err := f.server.assistant.ItemConversationSessions(ctx, agent, itemID)
		if err != nil || !slices.Equal(ids, []string{session.ID}) {
			t.Fatalf("before the receipt, session IDs = %v (%v), want %s", ids, err, session.ID)
		}
	}
	// Its thread names it; neither assistant's home does.
	var thread struct {
		Sessions []store.AgentSession `json:"sessions"`
	}
	if raw := get(base+"/items/"+item.ID+"/thread", http.StatusOK); json.Unmarshal(raw, &thread) != nil || len(thread.Sessions) != 1 || thread.Sessions[0].ID != session.ID {
		t.Fatalf("item thread before the receipt = %s", raw)
	}
	for _, root := range []string{"/api/personal-agent", base} {
		if raw := get(root+"/home-thread", http.StatusOK); strings.Contains(string(raw), session.ID) {
			t.Fatalf("%s home names the item's part: %s", root, raw)
		}
	}
	if ids, err := f.server.assistant.ItemConversationSessions(ctx, defaultAgent, ""); err != nil || len(ids) != 0 {
		t.Fatalf("nondefault part was listed under the default assistant: %v (%v)", ids, err)
	}
	get("/api/personal-agent/inbox?itemId="+item.ID, http.StatusNotFound)
	for _, suffix := range []string{"/items/" + item.ID + "/thread", "/inbox?itemId=" + item.ID} {
		rec := doAuthCall(t, f.handler, f.as(f.bob, http.MethodGet, base+suffix, ""))
		expectStatus(t, rec, http.StatusNotFound, "another person's assistant")
	}
}

func TestItemConversationOlderWorkerOnlyBlocksItemDispatch(t *testing.T) {
	t.Parallel()
	f := newDigestFixture(t)
	ctx := context.Background()
	agent := defaultAssistantOf(t, f.server, f.aliceID)
	item := addConversationItem(t, f, agent, f.aliceID, "Read the notes", store.PersonalAgentItemOwnerPerson)
	conn := f.server.hub.connectionFor(agent.HomeDeviceID)
	conn.registrationMu.Lock()
	conn.registration.Capabilities = slices.DeleteFunc(conn.registration.Capabilities, func(capability string) bool {
		return capability == store.DaemonCapabilityReadOnlyAssistantItemSessions
	})
	conn.registrationMu.Unlock()
	entry, err := f.server.assistant.CaptureInbox(ctx, agent, "web", store.PersonalAgentInboxCapture{
		MessageID: "old-worker-item", Text: "Review these notes", ItemID: item.ID,
	})
	if err != nil {
		t.Fatal(err)
	}
	f.server.assistant.DrainInbox(ctx)
	got, err := f.db.GetPersonalAgentInbox(ctx, agent.ID, entry.ID)
	if err != nil || got.Status != "waiting" || got.WaitingReason != "worker_update_needed" || got.SessionID != "" {
		t.Fatalf("unsupported item receipt = %+v (%v)", got, err)
	}
	if _, err := f.db.WorkRunInputSession(ctx, entry.InputID); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("unsupported inbox input created a session: %v", err)
	}

	// Simulate an input persisted before a reconnect or device handoff.
	queued, err := f.db.CreateAgentSession(ctx, store.CreateAgentSessionInput{
		CreatedByUserID: f.aliceID, WorkspaceID: agent.WorkspaceID, Provider: "claude",
		Prompt: entry.Text, InputID: entry.InputID, Source: "chat", WorkspaceAccess: store.SessionWorkspaceAccessRead,
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := conn.sessionLaunchSpec(ctx, queued); !errors.Is(err, errItemConversationWorkerUpdate) {
		t.Fatalf("queued item launch = %v, want a capability refusal", err)
	}
	if err := conn.dispatchAgentSession(ctx, queued); err != nil {
		t.Fatalf("blocked item interrupted queued dispatch: %v", err)
	}
	if failed, err := f.db.GetAgentSession(ctx, queued.ID); err != nil || failed.Status != "failed" || failed.Error == "" {
		t.Fatalf("queued item result = %s, %q (%v)", failed.Status, failed.Error, err)
	}
	home := s2ItemRun(t, f, agent, "old-worker-home", "Hello", "")
	if home.WorkspaceAccess == store.SessionWorkspaceAccessRead {
		t.Fatal("home lost writable access")
	}

	// A real channel binding still dispatches over the older worker and
	// keeps its own instruction file.
	const channelID = "mch_old_worker"
	if err := f.db.SaveMessageChannel(ctx, store.MessageChannelRecord{
		UserID: f.aliceID,
		MessageChannel: store.MessageChannel{
			ID: channelID, AssistantID: agent.ID, WorkspaceID: "ws_budget",
			Name: "Test channel", Enabled: true, SessionKey: "conversation",
			Source: store.MessageChannelSource{Kind: "openlark", AccountID: "xacc_test"},
		},
	}); err != nil {
		t.Fatal(err)
	}
	channelSession, err := f.db.CreateAgentSession(ctx, store.CreateAgentSessionInput{
		CreatedByUserID: f.aliceID, WorkspaceID: "ws_budget", AgentID: "agent_budget",
		Prompt: "Channel turn", Source: "chat", WorkspaceAccess: store.SessionWorkspaceAccessRead,
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := f.db.RecordMessageChannelSession(ctx, store.MessageChannelSession{
		SessionID: channelSession.ID, ChannelID: channelID, AssistantID: agent.ID,
		WorkspaceID: channelSession.WorkspaceID, SessionKey: "c:test",
	}); err != nil {
		t.Fatal(err)
	}
	if err := conn.dispatchAgentSession(ctx, channelSession); err != nil {
		t.Fatal(err)
	}
	channelRun := f.daemon.nextChatRun()
	if channelRun.Session.ID != channelSession.ID || channelRun.AssistantConversation != "" {
		t.Fatalf("channel dispatch carried an item marker: %+v", channelRun)
	}
	paths := map[string]bool{}
	for _, file := range channelRun.PersonalAgentFiles {
		paths[file.Path] = true
	}
	if paths["AGENTS.md"] || !paths[prompt.ChannelClaudePath] {
		t.Fatalf("channel instruction paths = %v", paths)
	}
}
