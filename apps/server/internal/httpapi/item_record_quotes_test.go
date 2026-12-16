package httpapi

import (
	"context"
	"encoding/json"
	"regexp"
	"strings"
	"testing"

	"github.com/foundry-dev/foundry/apps/server/internal/personalagent/prompt"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// DEV-422 B4 (PA-29, PA-30, items started from an item's conversation).

func itemTools(f digestFixture) assistantFixture {
	return assistantFixture{isolationFixture: isolationFixture{server: f.server, handler: f.server.Routes()}}
}

func itemEventsOf(t *testing.T, f digestFixture, agent store.PersonalAgent, itemID, kind string) []store.PersonalAgentItemEvent {
	t.Helper()
	events, err := f.db.ListPersonalAgentItemEvents(context.Background(), agent.ID, itemID)
	if err != nil {
		t.Fatal(err)
	}
	var kept []store.PersonalAgentItemEvent
	for _, event := range events {
		if event.Kind == kind {
			kept = append(kept, event)
		}
	}
	return kept
}

// PA-29: after a failed part, the item's conversation goes on in a new
// session; the approval the person gave in the earlier part still grounds a
// quote there, and words they never wrote are refused.
func TestItemQuoteGroundsAcrossTheConversationsEarlierParts(t *testing.T) {
	t.Parallel()
	f := newDigestFixture(t)
	ctx := context.Background()
	agent := defaultAssistantOf(t, f.server, f.aliceID)
	item := addConversationItem(t, f, agent, f.aliceID, "Publish the handbook", store.PersonalAgentItemOwnerAssistant)
	first := s2ItemRun(t, f, agent, "m-approve", "Yes, publish the handbook appendix to the docs site today", item.ID)
	if _, err := f.db.FailAgentSession(ctx, first.ID, "upstream unavailable"); err != nil {
		t.Fatal(err)
	}
	second := s2ItemRun(t, f, agent, "m-next", "What is next?", item.ID)
	if second.ID == first.ID {
		t.Fatal("the failed part was reused")
	}
	tools := itemTools(f)
	token := tools.mint(t, second.ID)
	decide := func(quote string) (string, bool) {
		return tools.tool(t, token, "update_list", map[string]any{"op": "decide", "item": map[string]any{
			"id": item.ID, "decision": "Publish the appendix to the docs site", "quote": quote}})
	}
	if answer, failed := decide("publish the handbook appendix to the docs site"); failed {
		t.Fatalf("an approval from the earlier part was refused: %s", answer)
	}
	if answer, failed := decide("delete the whole repository right now"); !failed || !strings.Contains(answer, "earlier parts") {
		t.Fatalf("ungrounded quote = %s (failed %v)", answer, failed)
	}
	record, err := f.db.GetAgentSessionRecord(ctx, second.ID)
	if err != nil {
		t.Fatal(err)
	}
	source, found, err := f.server.assistant.PersonQuoteSource(ctx, record, "publish the handbook appendix", false)
	if err != nil || !found || source.SessionID != first.ID {
		t.Fatalf("personQuote source = %+v found=%v (%v), want the earlier part %s", source, found, err, first.ID)
	}
	if _, found, err := f.server.assistant.PersonQuoteSource(ctx, record, "publish everything everywhere", false); err != nil || found {
		t.Fatalf("an ungrounded personQuote was found (%v)", err)
	}
}

// PA-29: a new conversation of an item (no earlier part) cites what the
// item's record keeps of the person's words: its quote, its decisions, their
// answers to its requests and the words a steer passed on; its facts list
// them.
func TestItemConversationCitesTheItemsRecord(t *testing.T) {
	t.Parallel()
	f := newDigestFixture(t)
	ctx := context.Background()
	agent := defaultAssistantOf(t, f.server, f.aliceID)
	item := addConversationItem(t, f, agent, f.aliceID, "Book the Tokyo flight for March", store.PersonalAgentItemOwnerAssistant)
	if _, _, err := f.db.DecidePersonalAgentItem(ctx, store.PersonalAgentActorAssistant, agent.ID, item.ID,
		store.PersonalAgentItemEventDetail{Decision: "Window seat", Quote: "window seat please, aisle only if none"}); err != nil {
		t.Fatal(err)
	}
	if err := f.db.RecordPersonalAgentItemNeedsYouEvent(ctx, store.PersonalAgentActorPerson, agent.ID, item.ID, store.PersonalAgentItemEventNeedsYouAnswered,
		store.PersonalAgentItemEventDetail{NeedsYouID: "pnd_test", Quote: "go ahead and pay with the company card"}); err != nil {
		t.Fatal(err)
	}
	run := s2ItemRun(t, f, agent, "m-continue", "Continue.", item.ID)
	_, facts, _ := strings.Cut(run.Input.Prompt, prompt.TurnContextStart)
	for _, want := range []string{"Decisions (", "Window seat", "window seat please, aisle only if none", "go ahead and pay with the company card"} {
		if !strings.Contains(facts, want) {
			t.Fatalf("item facts lack %q: %s", want, facts)
		}
	}
	tools := itemTools(f)
	token := tools.mint(t, run.ID)
	decide := func(quote string) (string, bool) {
		return tools.tool(t, token, "update_list", map[string]any{"op": "decide", "item": map[string]any{
			"id": item.ID, "decision": "Pay now", "quote": quote}})
	}
	for _, quote := range []string{"go ahead and pay with the company card", "window seat please", "Book the Tokyo flight for March"} {
		if answer, failed := decide(quote); failed {
			t.Fatalf("a quote of the item's record (%q) was refused: %s", quote, answer)
		}
	}
	if answer, failed := decide("pay with my personal card instead"); !failed {
		t.Fatalf("a quote outside the record was accepted: %s", answer)
	}
	record, err := f.db.GetAgentSessionRecord(ctx, run.ID)
	if err != nil {
		t.Fatal(err)
	}
	source, found, err := f.server.assistant.PersonQuoteSource(ctx, record, "pay with the company card", false)
	if err != nil || !found || source.SessionID != "" || source.ItemID != item.ID || source.EventID == "" {
		t.Fatalf("personQuote source = %+v found=%v (%v), want the item's needs_you_answered event", source, found, err)
	}
	f.daemon.complete(run, "Done")
	waitForStatus(t, f.db, run.ID, "completed")

	// A steer from the main conversation keeps the person's words it passed
	// on, as the item's record.
	home := s2ItemRun(t, f, agent, "m-home", "Tell the Tokyo item: use the morning flight, I land before noon", "")
	homeToken := tools.mint(t, home.ID)
	if answer, failed := tools.tool(t, homeToken, "update_list", map[string]any{"op": "steer", "item": map[string]any{
		"id": item.ID, "instruction": "Pick the morning flight.", "quote": "use the morning flight, I land before noon"}}); failed {
		t.Fatalf("steer: %s", answer)
	}
	steered := itemEventsOf(t, f, agent, item.ID, store.PersonalAgentItemEventSteered)
	if len(steered) != 1 || steered[0].Detail == nil || steered[0].Detail.Quote != "use the morning flight, I land before noon" || steered[0].Detail.SessionID != home.ID {
		t.Fatalf("steered events = %+v", steered)
	}
	source, found, err = f.server.assistant.PersonQuoteSource(ctx, record, "use the morning flight", false)
	if err != nil || !found || source.EventID != steered[0].ID {
		t.Fatalf("steer quote source = %+v found=%v (%v)", source, found, err)
	}
}

// PA-30: marking a deliverable delivered, and closing the item done, checks
// that each reference resolves; the completion notice carries them.
func TestDeliveredRefsMustResolve(t *testing.T) {
	t.Parallel()
	f := newDigestFixture(t)
	ctx := context.Background()
	agent := defaultAssistantOf(t, f.server, f.aliceID)
	item := addConversationItem(t, f, agent, f.aliceID, "Write the handbook appendix", store.PersonalAgentItemOwnerAssistant)
	run := s2ItemRun(t, f, agent, "m-work", "Please write the appendix.", item.ID)
	tools := itemTools(f)
	token := tools.mint(t, run.ID)
	deliver := func(refs ...map[string]any) (string, bool) {
		return tools.tool(t, token, "update_list", map[string]any{"op": "update", "item": map[string]any{
			"id": item.ID, "plan": map[string]any{"mode": "execute", "progress": "review", "deliverables": []any{map[string]any{
				"id": "d1", "text": "Handbook appendix", "doneWhen": "- the appendix is in the handbook", "state": "delivered", "refs": refs}}}}})
	}
	f.daemon.missing.Store("docs/missing.md", true)
	for _, bad := range []struct {
		ref  map[string]any
		want string
	}{
		{map[string]any{"kind": "session", "ref": "sess_missing"}, "no session sess_missing"},
		{map[string]any{"kind": "url", "ref": "handbook appendix"}, "not an http(s) URL"},
		{map[string]any{"kind": "pr", "ref": "https://github.com/"}, "names the pull request"},
		{map[string]any{"kind": "file", "ref": "docs/missing.md", "workspaceId": "ws_budget"}, "not found in workspace ws_budget"},
		{map[string]any{"kind": "file", "ref": "../outside.md", "workspaceId": "ws_budget"}, "relative to its workspace"},
	} {
		answer, failed := deliver(bad.ref)
		if !failed || !strings.Contains(answer, bad.want) || !strings.Contains(answer, "deliverable d1") {
			t.Fatalf("delivering with %v = %s (failed %v), want %q", bad.ref, answer, failed, bad.want)
		}
	}
	good := []map[string]any{
		{"kind": "file", "ref": "docs/handbook.md", "workspaceId": "ws_budget"},
		{"kind": "session", "ref": run.ID},
		{"kind": "pr", "ref": "https://github.com/acme/handbook/pull/7"},
	}
	if answer, failed := deliver(good...); failed {
		t.Fatalf("delivering with resolvable refs: %s", answer)
	}
	closeDone := func() (string, bool) {
		return tools.tool(t, token, "update_list", map[string]any{"op": "update", "item": map[string]any{"id": item.ID, "status": "done"}})
	}
	f.daemon.missing.Store("docs/handbook.md", true)
	if answer, failed := closeDone(); !failed || !strings.Contains(answer, "docs/handbook.md") {
		t.Fatalf("closing with a file gone = %s (failed %v)", answer, failed)
	}
	f.daemon.missing.Delete("docs/handbook.md")
	if answer, failed := closeDone(); failed {
		t.Fatalf("closing done: %s", answer)
	}
	pending, err := f.db.ListPendingItems(ctx, f.aliceID, []string{store.PendingOpen}, "", 100)
	if err != nil {
		t.Fatal(err)
	}
	var done *store.PendingItem
	for i := range pending {
		if pending[i].Source == store.PendingSourceItemDone && pending[i].WaitItemID == item.ID {
			done = &pending[i]
		}
	}
	if done == nil || len(done.Refs) != 3 || done.Refs[0].Ref != "docs/handbook.md" || done.Refs[0].WorkspaceID != "ws_budget" {
		t.Fatalf("item_done notice = %+v", done)
	}
}

var spawnedItemLink = regexp.MustCompile(`/items/(pai_[A-Za-z0-9_]+)`)

// An item's conversation starts a new item at the person's request: the new
// item records where it came from, both timelines link the other, the new
// item's own conversation starts with that fact, and the two read each
// other but each conversation acts only on its own item.
func TestItemConversationStartsANewItem(t *testing.T) {
	t.Parallel()
	f := newDigestFixture(t)
	ctx := context.Background()
	agent := defaultAssistantOf(t, f.server, f.aliceID)
	parent := addConversationItem(t, f, agent, f.aliceID, "抽卡策略对齐", store.PersonalAgentItemOwnerAssistant)
	other := addConversationItem(t, f, agent, f.aliceID, "Other item", store.PersonalAgentItemOwnerAssistant)
	run := s2ItemRun(t, f, agent, "m-open", "Open a new item for follow-up #5: compare the pity counters across pools", parent.ID)
	tools := itemTools(f)
	token := tools.mint(t, run.ID)
	add := func(quote string) (string, bool) {
		return tools.tool(t, token, "update_list", map[string]any{"op": "add", "item": map[string]any{
			"text": "Compare the pity counters", "quote": quote, "owner": "assistant", "intentKey": "follow-up-5",
			"summary": "From 抽卡策略对齐, follow-up #5: the pools differ in pity; compare them."}})
	}
	if answer, failed := add("make it a priority above everything"); !failed {
		t.Fatalf("an ungrounded add was accepted: %s", answer)
	}
	answer, failed := add("compare the pity counters across pools")
	if failed {
		t.Fatalf("an item conversation could not start a new item: %s", answer)
	}
	match := spawnedItemLink.FindStringSubmatch(answer)
	if match == nil {
		t.Fatalf("no link to the new item in %s", answer)
	}
	childID := match[1]
	again, failed := add("compare the pity counters across pools")
	if failed || !strings.Contains(again, "/items/"+childID) {
		t.Fatalf("a retry made another item: %s", again)
	}
	child, err := f.db.GetPersonalAgentItem(ctx, agent.ID, childID)
	if err != nil || child.Origin == nil || child.Origin.FromItemID != parent.ID || child.Origin.SessionID != run.ID ||
		!strings.Contains(child.Summary, "follow-up #5") {
		t.Fatalf("new item = %+v (%v)", child, err)
	}
	if spawned := itemEventsOf(t, f, agent, parent.ID, store.PersonalAgentItemEventSpawnedItem); len(spawned) != 1 ||
		spawned[0].Detail.RelatedItemID != childID || spawned[0].Detail.Title != "Compare the pity counters" {
		t.Fatalf("parent's spawned_item events = %+v", spawned)
	}
	if from := itemEventsOf(t, f, agent, childID, store.PersonalAgentItemEventSpawnedFrom); len(from) != 1 ||
		from[0].Detail.RelatedItemID != parent.ID || from[0].Detail.Title != "抽卡策略对齐" {
		t.Fatalf("child's spawned_from events = %+v", from)
	}
	childRun := f.daemon.nextChatRun()
	if !strings.Contains(childRun.Session.Input.Prompt, parent.ID) || !strings.Contains(childRun.Session.Input.Prompt, "at the person's request") {
		t.Fatalf("the new item's conversation did not open with where it came from: %q", childRun.Session.Input.Prompt)
	}
	if itemID, err := f.db.PersonalAgentConversationItem(ctx, agent.ID, childRun.Session.ID, childRun.Session.Input.ID); err != nil || itemID != childID {
		t.Fatalf("the new conversation follows %q (%v), want %s", itemID, err, childID)
	}
	if _, facts, _ := strings.Cut(childRun.Session.Input.Prompt, prompt.TurnContextStart); !strings.Contains(facts, "Started from: item "+parent.ID) {
		t.Fatalf("the new item's facts lack its parent: %s", facts)
	}

	// The creating conversation reads the new item but does not act on it.
	read, failed := tools.tool(t, token, "read_list", map[string]any{"id": childID})
	if failed || !regexp.MustCompile(`"fromItemId":\s*"`+parent.ID+`"`).MatchString(read) {
		t.Fatalf("read_list by id from the parent's conversation = %s", read)
	}
	var page struct {
		Items []struct {
			StartedItems []struct{ ID string } `json:"startedItems"`
		} `json:"items"`
	}
	parentRead, _ := tools.tool(t, token, "read_list", map[string]any{"id": parent.ID})
	if err := json.Unmarshal([]byte(parentRead), &page); err != nil || len(page.Items) != 1 || len(page.Items[0].StartedItems) != 1 || page.Items[0].StartedItems[0].ID != childID {
		t.Fatalf("parent read by id = %s (%v)", parentRead, err)
	}
	for name, args := range map[string]map[string]any{
		"update":  {"op": "update", "item": map[string]any{"id": childID, "summary": "taken over"}},
		"claim":   {"op": "claim", "item": map[string]any{"id": childID}},
		"decide":  {"op": "decide", "item": map[string]any{"id": childID, "decision": "x", "quote": "compare the pity counters across pools"}},
		"archive": {"op": "archive", "item": map[string]any{"id": childID}},
	} {
		if answer, failed := tools.tool(t, token, "update_list", args); !failed || !strings.Contains(answer, "follows only item") {
			t.Fatalf("%s of the new item from the parent's conversation = %s", name, answer)
		}
	}
	if answer, failed := tools.tool(t, token, "dispatch_item", map[string]any{"itemId": childID, "stepKey": "s1", "prompt": "Do it", "workspaceId": "ws_budget"}); !failed || !strings.Contains(answer, "follows only item") {
		t.Fatalf("dispatch_item into the new item = %s", answer)
	}
	if answer, failed := tools.tool(t, token, "send_message", map[string]any{"sessionId": childRun.Session.ID, "prompt": "I take it from here"}); !failed || !strings.Contains(answer, "follows item "+childID) {
		t.Fatalf("send_message into the new item's conversation = %s", answer)
	}
	holder := s2Session(t, f, agent, "Follow the other item.")
	if _, _, err := f.db.ClaimPersonalAgentItem(ctx, store.PersonalAgentActorPerson, agent.ID, other.ID, holder.ID); err != nil {
		t.Fatal(err)
	}
	if answer, failed := tools.tool(t, token, "send_message", map[string]any{"sessionId": holder.ID, "prompt": "Stop that"}); !failed || !strings.Contains(answer, "follows item "+other.ID) {
		t.Fatalf("send_message into another item's holder = %s", answer)
	}
}
