package httpapi

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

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

// Closing an item as done, or handing its results over for review, carries
// what the person is told: refused without item.note, delivered as the
// item's report with it (the same event and delivery as op report).
func TestClosingAnItemCarriesItsReport(t *testing.T) {
	t.Parallel()
	f := newDigestFixture(t)
	ctx := context.Background()
	agent := defaultAssistantOf(t, f.server, f.aliceID)
	tools := itemTools(f)

	if _, err := f.server.assistant.CaptureInbox(ctx, agent, "web", store.PersonalAgentInboxCapture{MessageID: "m-home", Text: "Renew the passport"}); err != nil {
		t.Fatal(err)
	}
	f.server.assistant.DrainInbox(ctx)
	homeRun := f.daemon.nextChatRun().Session
	answer, failed := tools.tool(t, tools.mint(t, homeRun.ID), "update_list", map[string]any{"op": "add", "item": map[string]any{
		"text": "Renew the passport", "owner": "assistant", "quote": "Renew the passport"}})
	var added struct {
		Item store.PersonalAgentItem `json:"item"`
	}
	if failed || json.Unmarshal([]byte(answer), &added) != nil || added.Item.ID == "" {
		t.Fatalf("add: %s", answer)
	}
	id := added.Item.ID
	f.daemon.complete(homeRun, "On it.")
	itemRun := s2ItemRun(t, f, agent, "m-item", "Go ahead", id)
	token := tools.mint(t, itemRun.ID)
	update := func(fields map[string]any) (string, bool) {
		fields["id"] = id
		return tools.tool(t, token, "update_list", map[string]any{"op": "update", "item": fields})
	}
	evidence := func(progress string) map[string]any {
		return map[string]any{"mode": "record", "progress": progress, "evidence": []map[string]any{{
			"kind": "url", "ref": "https://example.invalid/passport/1", "summary": "Appointment confirmed",
			"observedAt": time.Now().UTC().Format(time.RFC3339)}}}
	}

	for _, refused := range []struct {
		fields map[string]any
		want   string
	}{
		{map[string]any{"status": "done", "plan": evidence("review")}, "item.note is required with status done or plan.progress review"},
		{map[string]any{"plan": evidence("review")}, "item.note is required with status done or plan.progress review"},
		{map[string]any{"plan": evidence("working"), "note": "Started."}, "op report"},
		{map[string]any{"status": "dropped", "reason": "Not needed", "note": "Dropped."}, "op report"},
	} {
		if answer, failed := update(refused.fields); !failed || !strings.Contains(answer, refused.want) {
			t.Fatalf("update %v = %s (failed %v), want refusal %q", refused.fields, answer, failed, refused.want)
		}
	}
	if events := itemEventsOf(t, f, agent, id, store.PersonalAgentItemEventReport); len(events) != 0 {
		t.Fatalf("a refused update reported: %+v", events)
	}

	// Handing it over for review tells the person, as a report would.
	answer, failed = update(map[string]any{"plan": evidence("review"), "note": "Appointment on Friday 10:00; bring the old passport."})
	if failed || !strings.Contains(answer, `"deliveredTo": "home"`) {
		t.Fatalf("review with note = %s (failed %v)", answer, failed)
	}
	// Staying in review reports nothing new; closing does, with refs.
	if answer, failed := update(map[string]any{"summary": "Waiting for Friday"}); failed {
		t.Fatalf("plain update in review = %s", answer)
	}
	answer, failed = update(map[string]any{"status": "done", "note": "Renewed: the new passport arrives in two weeks.",
		"refs": []map[string]any{{"kind": "url", "ref": "https://example.invalid/passport/receipt", "label": "Receipt"}}})
	if failed || !strings.Contains(answer, `"deliveredTo": "home"`) || !strings.Contains(answer, `"status": "done"`) {
		t.Fatalf("close with note = %s (failed %v)", answer, failed)
	}
	events := itemEventsOf(t, f, agent, id, store.PersonalAgentItemEventReport)
	if len(events) != 2 || events[1].Actor != store.PersonalAgentActorAssistant || events[1].Detail.SessionID != itemRun.ID ||
		len(events[1].Detail.Refs) != 1 || events[1].Detail.DeliveredTo != store.PersonalAgentItemReportHome {
		t.Fatalf("report events = %+v", events)
	}
	reports := homeReports(t, f, "")
	// The home learns which turn made it, to mark a report its own turn made.
	if len(reports) != 2 || reports[1].Note != "Renewed: the new passport arrives in two weeks." || reports[1].ItemID != id ||
		reports[1].SessionID != itemRun.ID || reports[1].InputID != events[1].Detail.InputID {
		t.Fatalf("home reports = %+v", reports)
	}
}

// PA-37: Foundry's own notices are reports it wrote. A reminder of an item
// from nowhere in particular and the daily digest (about no item) reach the
// home, marked as Foundry's; an item's own report is the item's.
func TestFoundryNoticesReachTheHome(t *testing.T) {
	t.Parallel()
	f := newDigestFixture(t)
	ctx := context.Background()
	agent := defaultAssistantOf(t, f.server, f.aliceID)
	agent.Settings.Language = "en"
	agent.Settings.DailyDigest, agent.Settings.DailyDigestTime = true, time.Now().UTC().Add(-time.Minute).Format("15:04")
	if _, err := f.db.SavePersonalAgentSettings(ctx, agent.ID, agent.Settings); err != nil {
		t.Fatal(err)
	}
	due := time.Now().Add(-time.Minute).UTC().Format(time.RFC3339)
	reminded, err := f.db.AddPersonalAgentItem(ctx, store.PersonalAgentActorAssistant, store.PersonalAgentListItem{
		AssistantID: agent.ID, UserID: f.aliceID, Text: "Call the plumber", When: "at noon", At: due, Remind: true})
	if err != nil {
		t.Fatal(err)
	}
	if err := f.server.assistant.SendReminders(ctx, time.Now()); err != nil {
		t.Fatal(err)
	}
	if err := f.server.assistant.SendDigests(ctx, time.Now()); err != nil {
		t.Fatal(err)
	}
	reports := homeReports(t, f, "")
	if len(reports) != 2 {
		t.Fatalf("home reports = %+v, want the reminder and the digest", reports)
	}
	reminder, digest := reports[0], reports[1]
	if reminder.Author != store.PersonalAgentHomeReportAuthorFoundry || reminder.Notice != store.PersonalAgentReportNoticeReminder ||
		reminder.ItemID != reminded.ID || reminder.ItemTitle != "Call the plumber" || !strings.Contains(reminder.Note, "at noon") {
		t.Fatalf("reminder = %+v", reminder)
	}
	if digest.Author != store.PersonalAgentHomeReportAuthorFoundry || digest.Notice != store.PersonalAgentReportNoticeDigest ||
		digest.ItemID != "" || digest.ItemTitle != "" || !strings.Contains(digest.Note, "Call the plumber") {
		t.Fatalf("digest = %+v", digest)
	}
	if events := itemEventsOf(t, f, agent, reminded.ID, store.PersonalAgentItemEventReport); len(events) != 1 ||
		events[0].Actor != store.PersonalAgentActorFoundry || events[0].Detail.DeliveredTo != store.PersonalAgentItemReportHome {
		t.Fatalf("the reminder in the item's timeline = %+v", events)
	}
	if unread, err := f.db.AssistantHomeUnread(ctx, agent.ID); err != nil || !unread.Unread {
		t.Fatalf("home unread after Foundry's notices = %+v (%v)", unread, err)
	}
}

// PA-40: a deliverable handed over is a result reaching the person: its
// conclusion goes out as the item's report, one per delivery, unless the
// same turn already told them in its own words. A report marks the item's
// conversation unread.
func TestDeliveredDeliverableReportsUnlessTheTurnDid(t *testing.T) {
	t.Parallel()
	f := newDigestFixture(t)
	ctx := context.Background()
	agent := defaultAssistantOf(t, f.server, f.aliceID)
	tools := itemTools(f)
	if _, err := f.server.assistant.CaptureInbox(ctx, agent, "web", store.PersonalAgentInboxCapture{MessageID: "m-home", Text: "Draft the budget"}); err != nil {
		t.Fatal(err)
	}
	f.server.assistant.DrainInbox(ctx)
	homeRun := f.daemon.nextChatRun().Session
	answer, failed := tools.tool(t, tools.mint(t, homeRun.ID), "update_list", map[string]any{"op": "add", "item": map[string]any{
		"text": "Draft the budget", "owner": "assistant", "quote": "Draft the budget"}})
	var added struct {
		Item store.PersonalAgentItem `json:"item"`
	}
	if failed || json.Unmarshal([]byte(answer), &added) != nil || added.Item.ID == "" {
		t.Fatalf("add: %s", answer)
	}
	id := added.Item.ID
	f.daemon.complete(homeRun, "On it.")
	itemRun := s2ItemRun(t, f, agent, "m-item", "Go ahead", id)
	token := tools.mint(t, itemRun.ID)
	deliverable := func(did, text, state, conclusion string) map[string]any {
		out := map[string]any{"id": did, "text": text, "doneWhen": text + " exists", "state": state}
		if conclusion != "" {
			out["conclusion"] = conclusion
		}
		return out
	}
	plan := func(deliverables ...map[string]any) map[string]any {
		return map[string]any{"mode": "execute", "progress": "working", "deliverables": deliverables}
	}
	update := func(fields map[string]any) string {
		t.Helper()
		fields["id"] = id
		answer, failed := tools.tool(t, token, "update_list", map[string]any{"op": "update", "item": fields})
		if failed {
			t.Fatalf("update %v = %s", fields, answer)
		}
		return answer
	}
	update(map[string]any{"plan": plan(deliverable("d1", "Draft", "planned", ""), deliverable("d2", "Sheet", "planned", ""))})
	if events := itemEventsOf(t, f, agent, id, store.PersonalAgentItemEventReport); len(events) != 0 {
		t.Fatalf("planning reported: %+v", events)
	}
	const conclusion = "The draft is in the shared folder: rent and travel are over by 8%."
	if answer := update(map[string]any{"plan": plan(deliverable("d1", "Draft", "delivered", conclusion), deliverable("d2", "Sheet", "planned", ""))}); !strings.Contains(answer, "deliverableReports") {
		t.Fatalf("delivery answer = %s", answer)
	}
	events := itemEventsOf(t, f, agent, id, store.PersonalAgentItemEventReport)
	if len(events) != 1 || events[0].Detail.Note != conclusion || events[0].Detail.DeliverableID != "d1" ||
		events[0].Detail.SessionID != itemRun.ID || events[0].Detail.DeliveredTo != store.PersonalAgentItemReportHome {
		t.Fatalf("delivery reports = %+v", events)
	}
	if answers, err := f.db.PersonalAgentItemAnswers(ctx, agent.ID, []string{id}); err != nil || !answers[id].Unread {
		t.Fatalf("the report left the item read: %+v (%v)", answers, err)
	}
	// The same turn tells the person itself: a later delivery adds nothing.
	if answer, failed := tools.tool(t, token, "update_list", map[string]any{"op": "report", "item": map[string]any{"id": id, "note": "Both parts are nearly done."}}); failed {
		t.Fatalf("report = %s", answer)
	}
	update(map[string]any{"plan": plan(deliverable("d1", "Draft", "delivered", conclusion), deliverable("d2", "Sheet", "delivered", "The sheet has every line."))})
	if events := itemEventsOf(t, f, agent, id, store.PersonalAgentItemEventReport); len(events) != 2 {
		t.Fatalf("reports after the turn reported = %+v, want the delivery and the turn's own", events)
	}
}
