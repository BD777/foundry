package assistant

import (
	"flag"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

var updateGolden = flag.Bool("update", false, "rewrite testdata/*.golden from the outputs")

// goldenItem is an item that takes every branch of the item file: closed,
// touches, holder, a multi-line quote, summary, superseded decisions, every
// deliverable fact, progress, evidence, helpers elsewhere and a long
// timeline of every event shape.
func goldenItem() (store.PersonalAgentListItem, []store.PersonalAgentTask, []store.PersonalAgentItemEvent) {
	outcome := "The  quarterly report\nis sent"
	item := store.PersonalAgentListItem{
		ID: "pai_golden", AssistantID: "asst_a", UserID: "usr_a", Text: "Ship the \"Q4\"  report\nto finance", Status: store.PersonalAgentItemDone,
		Owner: store.PersonalAgentItemOwnerAssistant, HomeWorkspaceID: "ws_home", HolderSessionID: "sess_lead",
		CreatedAt: "2026-12-01T08:00:00Z", UpdatedAt: "2026-12-07T15:00:00.123456789Z", ClosedAt: "2026-12-07T15:00:00Z", Revision: 42,
		Quote:   "make the report\n  with charts  \n<b>&</b>",
		Summary: "**Done**: totals.\n\n- charts pending",
		Plan: &store.PersonalAgentItemPlan{Progress: "server  done", NextAction: "worker\nbuild", WaitingFor: "", Outcome: &outcome,
			WorkRefs: []store.PersonalAgentWorkReference{{Kind: "session", ID: "sess_a", WorkspaceID: "ws_home", Relation: "observing"}},
			Evidence: []store.PersonalAgentCompletionEvidence{
				{Kind: "test", Ref: "go test ./internal/x", Summary: "passes", ObservedAt: "2026-12-07T07:30:00Z"},
				{Summary: "looked  fine", ObservedAt: "not a time"},
				{Kind: "pr", Ref: "https://example.test/pull/9", Summary: ""},
			},
			Deliverables: []store.PersonalAgentItemDeliverable{
				{ID: "d1", Text: "Totals", DoneWhen: "All four are listed", State: "delivered",
					Conclusion: "**Q4** is 34.\nQ3 is 30.", EvidenceUpdatedAt: "2026-12-07T14:00:00Z", UpdatedAt: "2026-12-07T14:00:00Z",
					CreatedAt: "2026-12-01T08:00:00Z", CreatedBy: &store.PersonalAgentItemDeliverableCreator{Kind: "session", SessionID: "sess_writer"},
					AcceptedAt: "2026-12-07T14:30:00Z", RejectedAt: "2026-12-02T09:00:00Z", Rejection: "Please  add Q4.", Note: "see the\nappendix",
					Refs: []store.PersonalAgentItemDeliverableRef{{Kind: "pr", Ref: "https://example.test/pull/3", Label: "Card PR"}, {Kind: "file", Ref: "docs/totals.md"}},
					Verification: &store.PersonalAgentItemDeliverableVerification{
						Verdict: "passed", Method: "Recomputed", Conclusion: "Totals match", At: "2026-12-07T13:00:00Z", VerifierSessionID: "sess_verifier",
						Refs: []store.PersonalAgentItemDeliverableRef{{Kind: "file", Ref: "check.txt"}, {Kind: "url", Ref: "https://example.test/c", Label: "Check"}},
					}},
				{ID: "d2", Text: "Appendix", DoneWhen: "Appendix", State: "planned", CreatedBy: &store.PersonalAgentItemDeliverableCreator{Kind: "person"}, CreatedAt: "2026-12-01T09:00:00Z"},
				{ID: "d3", Text: "Charts", DoneWhen: "- One chart per quarter\n* Axis labels\n• in the person's language", State: "in_progress"},
			},
		},
	}
	helpers := []store.PersonalAgentTask{
		{SessionID: "sess_a", Title: "Server  side", Status: "done", WorkspaceID: "ws_home", CreatedAt: "2026-12-01T08:10:00Z", EndedAt: "2026-12-01T12:00:00Z"},
		{SessionID: "sess_b", Title: "Web", Status: "running", WorkspaceID: "ws_web", CreatedAt: "2026-12-07T14:01:00Z"},
		{SessionID: "sess_c", Status: "failed", WorkspaceID: "ws_web", CreatedAt: "2026-12-07T14:02:00Z", EndedAt: "2026-12-07T14:05:00Z"},
		{SessionID: "sess_d", Title: "Charts", WorkspaceID: "ws_data", CreatedAt: "2026-12-07T14:03:00Z", EndedAt: "2026-12-07T14:20:00Z"},
	}
	detail := func(d store.PersonalAgentItemEventDetail) *store.PersonalAgentItemEventDetail { return &d }
	events := []store.PersonalAgentItemEvent{
		{ID: "pie_a", At: "2026-12-01T08:00:00Z", Actor: "assistant", Kind: store.PersonalAgentItemEventDecided,
			Detail: detail(store.PersonalAgentItemEventDetail{Decision: "Post a  short text line", Quote: "回一句"})},
		{ID: "pie_b", At: "2026-12-01T09:00:00Z", Actor: "assistant", Kind: store.PersonalAgentItemEventDecided,
			Detail: detail(store.PersonalAgentItemEventDetail{Decision: "Charts too", Quote: "要图", Supersedes: "pie_a"})},
	}
	for i := range 12 {
		events = append(events, store.PersonalAgentItemEvent{At: fmt.Sprintf("2026-12-02T07:%02d:00Z", i), Actor: "assistant", Kind: "summary_updated"})
	}
	events = append(events,
		store.PersonalAgentItemEvent{At: "2026-12-03T01:00:00Z", Actor: "session", Kind: store.PersonalAgentItemEventRehomed, Detail: detail(store.PersonalAgentItemEventDetail{To: "ws_home"})},
		store.PersonalAgentItemEvent{At: "2026-12-03T02:00:00Z", Actor: "session", Kind: store.PersonalAgentItemEventClaimed, Detail: detail(store.PersonalAgentItemEventDetail{From: "sess_old", To: "sess_lead"})},
		store.PersonalAgentItemEvent{At: "2026-12-03T03:00:00Z", Actor: "foundry", Kind: store.PersonalAgentItemEventHelperEnded, Detail: detail(store.PersonalAgentItemEventDetail{SessionID: "sess_a", WorkspaceID: "ws_home", From: "running", To: "done", Title: "Server  side"})},
		store.PersonalAgentItemEvent{At: "2026-12-04T03:00:00Z", Actor: "person", Kind: store.PersonalAgentItemEventNeedsYouAnswered, Detail: detail(store.PersonalAgentItemEventDetail{Quote: "go  ahead", Reason: "asked"})},
		store.PersonalAgentItemEvent{At: "2026-12-05T03:00:00Z", Actor: "person", Kind: store.PersonalAgentItemEventDeliverableRejected, Detail: detail(store.PersonalAgentItemEventDetail{DeliverableID: "d1", Quote: "Please add Q4."})},
		store.PersonalAgentItemEvent{At: "2026-12-06T03:00:00Z", Actor: "session", Kind: "deliverable_verified", Detail: detail(store.PersonalAgentItemEventDetail{DeliverableID: "d1", Verdict: "passed", VerificationStale: true})},
		store.PersonalAgentItemEvent{At: "2026-12-06T04:00:00Z", Actor: "assistant", Kind: "plan_updated", Detail: detail(store.PersonalAgentItemEventDetail{DeliverableChanges: []store.PersonalAgentItemDeliverableChange{
			{ID: "d3", Kind: "edited", From: "planned", To: "in_progress", BeforeText: "Chart", AfterText: "Charts", BeforeDoneWhen: "One", AfterDoneWhen: "- One chart", ChangeReason: "person  asked"},
			{ID: "d2", Kind: "added"},
		}})},
		store.PersonalAgentItemEvent{At: "2026-12-06T05:00:00Z", Actor: "foundry", Kind: "status_changed", Detail: detail(store.PersonalAgentItemEventDetail{To: "done", Reason: "all  accepted"})},
		store.PersonalAgentItemEvent{At: "2026-12-06T06:00:00Z", Actor: "person", Kind: store.PersonalAgentItemEventDecided, Detail: detail(store.PersonalAgentItemEventDetail{Decision: "Ship it", Quote: "发"})},
		store.PersonalAgentItemEvent{At: "2026-12-07T15:00:00Z", Actor: "foundry", Kind: "closed"},
	)
	return item, helpers, events
}

// itemFileOf is the item file of an item's view as ItemViews assembles it
// from the item and its helpers.
func itemFileOf(item store.PersonalAgentListItem, helpers []store.PersonalAgentTask, events []store.PersonalAgentItemEvent, location *time.Location) string {
	return ItemFile(itemViewOf(item, helpers, nil, nil, nil), events, location)
}

func goldenFile(t *testing.T, name, got string) {
	t.Helper()
	path := filepath.Join("testdata", name+".golden")
	if *updateGolden {
		if err := os.MkdirAll("testdata", 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(got), 0o644); err != nil {
			t.Fatal(err)
		}
		return
	}
	want, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("%v (run go test ./internal/personalagent/assistant -run TestItemFileGolden -update)", err)
	}
	if got != string(want) {
		t.Fatalf("%s changed:\n--- got\n%s\n--- want\n%s", path, got, want)
	}
}

// The item file of the same item is byte for byte what it was before the
// item view became one assembly (PA-32): a file rewrites only when the item
// changes.
func TestItemFileGolden(t *testing.T) {
	t.Parallel()
	shanghai, err := time.LoadLocation("Asia/Shanghai")
	if err != nil {
		t.Fatal(err)
	}
	item, helpers, events := goldenItem()
	goldenFile(t, "item_file_full", itemFileOf(item, helpers, events, shanghai))
	// What is derived when read stays out of the file, so it does not
	// rewrite while the item is quiet; the turn facts carry it.
	view := itemViewOf(item, helpers, nil, nil, nil)
	view.Activity = &store.PersonalAgentItemActivity{Tier: "running", Reason: "helper_running", Since: "2026-12-07T14:01:00Z", SessionID: "sess_b"}
	view.Holder = &store.PersonalAgentItemHolder{SessionID: "sess_lead", Status: "failed", LastTurnFailed: true}
	view.AnswerAt, view.AnswerUnread = "2026-12-07T14:10:00Z", true
	if ItemFile(view, events, shanghai) != itemFileOf(item, helpers, events, shanghai) {
		t.Fatal("the item file changed with the item's activity")
	}
	facts, err := itemFactsText(view)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"Item: pai_golden\n", "Home: workspace ws_home; file .foundry/items/pai_golden.md\n", "Holder: sess_lead\n",
		`Activity (what is happening on it now, derived by Foundry): {"tier":"running","reason":"helper_running","since":"2026-12-07T14:01:00Z","sessionId":"sess_b"}` + "\n"} {
		if !strings.Contains(facts, want) {
			t.Fatalf("missing %q in the turn facts:\n%s", want, facts)
		}
	}
	bare := store.PersonalAgentListItem{ID: "pai_bare", Text: "Call mum", Status: store.PersonalAgentItemOpen, Owner: "person"}
	goldenFile(t, "item_file_bare", itemFileOf(bare, nil, nil, nil))
}
