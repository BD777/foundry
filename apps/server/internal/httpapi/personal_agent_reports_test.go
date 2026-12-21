package httpapi

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// PA-36: an item's conversation reports to the person. A report of an item
// asked for on the Assistant home shows there (home-reports) and marks the
// home unread without any home session receiving it; an item from anywhere
// else keeps its reports in its own conversation. Only the conversation
// following the item reports, and a reply that quotes the report is listed
// under it.
func TestItemReportGoesWhereThePersonAsked(t *testing.T) {
	t.Parallel()
	f := newDigestFixture(t)
	ctx := context.Background()
	agent := defaultAssistantOf(t, f.server, f.aliceID)
	tools := itemTools(f)

	// The person asks on the home; the home conversation tracks an item.
	homeEntry, err := f.server.assistant.CaptureInbox(ctx, agent, "web", store.PersonalAgentInboxCapture{MessageID: "m-home", Text: "Book the dentist for next week"})
	if err != nil {
		t.Fatal(err)
	}
	f.server.assistant.DrainInbox(ctx)
	homeRun := f.daemon.nextChatRun().Session
	if homeRun.Input.ID != homeEntry.InputID {
		t.Fatalf("home run = %+v", homeRun.Input)
	}
	answer, failed := tools.tool(t, tools.mint(t, homeRun.ID), "update_list", map[string]any{"op": "add", "item": map[string]any{
		"text": "Book the dentist", "owner": "assistant", "quote": "Book the dentist for next week"}})
	if failed {
		t.Fatalf("add: %s", answer)
	}
	var added struct {
		Item store.PersonalAgentItem `json:"item"`
	}
	if err := json.Unmarshal([]byte(answer), &added); err != nil || added.Item.ID == "" {
		t.Fatalf("add answer = %s (%v)", answer, err)
	}
	homeItem := added.Item
	f.daemon.complete(homeRun, "I'll book it.")

	// The home conversation tells the person itself: it has no report.
	if answer, failed := tools.tool(t, tools.mint(t, homeRun.ID), "update_list", map[string]any{"op": "report", "item": map[string]any{
		"id": homeItem.ID, "note": "Booked."}}); !failed || !strings.Contains(answer, "follows item") {
		t.Fatalf("home report = %s (failed %v)", answer, failed)
	}

	unreadBefore, err := f.db.AssistantHomeUnread(ctx, agent.ID)
	if err != nil {
		t.Fatal(err)
	}
	if err := f.db.MarkAssistantHomeSeen(ctx, agent.ID); err != nil {
		t.Fatal(err)
	}
	itemRun := s2ItemRun(t, f, agent, "m-item", "Go ahead", homeItem.ID)
	itemToken := tools.mint(t, itemRun.ID)
	for _, bad := range []map[string]any{
		{"id": homeItem.ID},
		{"id": homeItem.ID, "note": strings.Repeat("x", store.PersonalAgentItemReportNoteMaxLength+1)},
		{"id": homeItem.ID, "note": "ok", "refs": []map[string]any{{"kind": "bogus", "ref": "x"}}},
	} {
		if answer, failed := tools.tool(t, itemToken, "update_list", map[string]any{"op": "report", "item": bad}); !failed {
			t.Fatalf("bad report %v = %s", bad, answer)
		}
	}
	if answer, failed := tools.tool(t, itemToken, "update_list", map[string]any{"op": "update", "item": map[string]any{"id": homeItem.ID, "note": "x"}}); !failed || !strings.Contains(answer, "op report") {
		t.Fatalf("note on update = %s (failed %v)", answer, failed)
	}
	const note = "Booked Tuesday 10:00 with Dr. Wang."
	answer, failed = tools.tool(t, itemToken, "update_list", map[string]any{"op": "report", "item": map[string]any{
		"id": homeItem.ID, "note": note, "refs": []map[string]any{{"kind": "url", "ref": "https://clinic.example/booking/1", "label": "Booking"}}}})
	if failed || !strings.Contains(answer, `"deliveredTo": "home"`) {
		t.Fatalf("report = %s (failed %v)", answer, failed)
	}

	// The home shows it and is unread; no home session got an input.
	unread, err := f.db.AssistantHomeUnread(ctx, agent.ID)
	if err != nil || !unread.Unread || unread.LastAnswerAt == unreadBefore.LastAnswerAt {
		t.Fatalf("home unread after report = %+v (%v), before %+v", unread, err, unreadBefore)
	}
	if home, err := f.db.GetAgentSession(ctx, homeRun.ID); err != nil || home.Input.ID != homeEntry.InputID {
		t.Fatalf("home session input after report = %+v (%v)", home.Input, err)
	}
	reports := homeReports(t, f, "")
	if len(reports) != 1 || reports[0].ItemID != homeItem.ID || reports[0].ItemTitle != "Book the dentist" || reports[0].Note != note ||
		len(reports[0].Refs) != 1 || reports[0].SessionID != itemRun.ID || len(reports[0].Replies) != 0 {
		t.Fatalf("home reports = %+v", reports)
	}
	if later := homeReports(t, f, "?since=2999-01-01T00:00:00Z"); len(later) != 0 {
		t.Fatalf("reports since the future = %+v", later)
	}

	// The person replies in the item, quoting the report: listed under it.
	if _, err := f.server.assistant.CaptureInbox(ctx, agent, "web", store.PersonalAgentInboxCapture{
		MessageID: "m-reply", Text: "Move it to Wednesday", ItemID: homeItem.ID,
		Annotations: []store.SessionInputAnnotation{{ID: "a1", SourceEventID: reports[0].ID, SelectedText: note}},
	}); err != nil {
		t.Fatal(err)
	}
	if replied := homeReports(t, f, ""); len(replied) != 1 || len(replied[0].Replies) != 1 {
		t.Fatalf("replies = %+v", replied)
	}

	// The home reads the items its messages started, in any view.
	var started store.PersonalAgentItemList
	personGet(t, f, "/api/personal-agent/items?view=open&sourceSession="+homeRun.ID+"&sourceSession=sess_none", &started)
	if len(started.Items) != 1 || started.Items[0].ID != homeItem.ID {
		t.Fatalf("items by source session = %+v", started.Items)
	}

	// An item from anywhere else reports in its own conversation only.
	other := addConversationItem(t, f, agent, f.aliceID, "Tidy the garage", store.PersonalAgentItemOwnerAssistant)
	otherRun := s2ItemRun(t, f, agent, "m-other", "Start", other.ID)
	answer, failed = tools.tool(t, tools.mint(t, otherRun.ID), "update_list", map[string]any{"op": "report", "item": map[string]any{"id": other.ID, "note": "Half done."}})
	if failed || !strings.Contains(answer, `"deliveredTo": "item"`) {
		t.Fatalf("other report = %s (failed %v)", answer, failed)
	}
	if events := itemEventsOf(t, f, agent, other.ID, store.PersonalAgentItemEventReport); len(events) != 1 || events[0].Detail.Note != "Half done." {
		t.Fatalf("other item's report events = %+v", events)
	}
	if after := homeReports(t, f, ""); len(after) != 1 {
		t.Fatalf("an item report reached the home: %+v", after)
	}
}

// homeReports reads GET /api/personal-agent/home-reports as alice.
func homeReports(t *testing.T, f digestFixture, query string) []store.PersonalAgentHomeReport {
	t.Helper()
	var answer store.PersonalAgentHomeReports
	personGet(t, f, "/api/personal-agent/home-reports"+query, &answer)
	return answer.Reports
}

// personGet reads path as alice into answer.
func personGet(t *testing.T, f digestFixture, path string, answer any) {
	t.Helper()
	request := httptest.NewRequest(http.MethodGet, path, nil)
	recorder := httptest.NewRecorder()
	f.server.testActor = &Actor{Kind: ActorAccount, Account: &store.User{ID: f.aliceID}}
	defer func() { f.server.testActor = nil }()
	f.server.Routes().ServeHTTP(recorder, request)
	if recorder.Code != http.StatusOK {
		t.Fatalf("GET %s: %d %s", path, recorder.Code, recorder.Body)
	}
	if err := json.Unmarshal(recorder.Body.Bytes(), answer); err != nil {
		t.Fatal(err)
	}
}
