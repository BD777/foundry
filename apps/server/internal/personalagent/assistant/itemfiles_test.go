package assistant

import (
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// An item file opens with the read-only notice inside its front matter, holds
// the item's facts as YAML, then its goal, progress, evidence, helpers and
// the latest 20 events, newest first.
func TestItemFileRendersFactsAndSections(t *testing.T) {
	t.Parallel()
	item := store.PersonalAgentListItem{
		ID: "pai_1", AssistantID: "asst_a", Text: "Ship the \"items\" ledger", Status: store.PersonalAgentItemOpen,
		Owner: store.PersonalAgentItemOwnerAssistant, HomeWorkspaceID: "ws_home", HolderSessionID: "sess_lead",
		UpdatedAt: "2026-11-21T08:00:00Z", Revision: 7,
		Quote:   "make items readable\nfrom the folder",
		Summary: "Projection first, no double write.",
		Plan: &store.PersonalAgentItemPlan{Progress: "server done", NextAction: "worker", WaitingFor: "review",
			Evidence: []store.PersonalAgentCompletionEvidence{{Kind: "test", Ref: "go test ./internal/x", Summary: "passes", ObservedAt: "2026-11-21T07:30:00Z"}}},
	}
	helpers := []store.PersonalAgentTask{
		{SessionID: "sess_a", Title: "Server", Status: "completed", WorkspaceID: "ws_home"},
		{SessionID: "sess_b", Title: "Web", Status: "running", WorkspaceID: "ws_web"},
	}
	var events []store.PersonalAgentItemEvent
	for i := range 25 {
		events = append(events, store.PersonalAgentItemEvent{At: fmt.Sprintf("2026-11-21T07:%02d:00Z", i), Actor: "assistant", Kind: "summary_updated"})
	}
	events = append(events, store.PersonalAgentItemEvent{At: "2026-11-21T07:59:00Z", Actor: "session", Kind: store.PersonalAgentItemEventRehomed,
		Detail: &store.PersonalAgentItemEventDetail{To: "ws_home"}})

	file := itemFileOf(item, helpers, events, time.UTC)
	head := "---\n" + ItemFileNotice + "\n" +
		"id: \"pai_1\"\ntitle: \"Ship the \\\"items\\\" ledger\"\nstatus: \"open\"\nowner: \"assistant\"\nhome: \"ws_home\"\n" +
		"touches: [\"ws_web\"]\nholder: \"sess_lead\"\nupdated: \"2026-11-21T08:00:00Z\"\nrevision: 7\n---\n"
	if !strings.HasPrefix(file, head) {
		t.Fatalf("front matter:\n%s", file)
	}
	for _, want := range []string{
		"## 目标\n\n本人原话：\n\n> make items readable\n> from the folder\n\n摘要：\n\nProjection first, no double write.\n",
		"## 进展\n\n- 进展：server done\n- 下一步：worker\n- 等待：review\n",
		"## 证据\n\n- [test] passes (go test ./internal/x)，2026-11-21 07:30 UTC\n",
		"## 帮手\n\n- sess_a — Server — completed\n- sess_b — Web — running（ws_web）\n",
		"## 最近时间线\n\n- 2026-11-21 07:59 UTC · session · rehomed：inbox → ws_home\n- 2026-11-21 07:24 UTC",
	} {
		if !strings.Contains(file, want) {
			t.Fatalf("missing %q in:\n%s", want, file)
		}
	}
	if lines := strings.Count(file[strings.Index(file, "## 最近时间线"):], "\n- "); lines != itemFileTimeline {
		t.Fatalf("timeline has %d events, want %d", lines, itemFileTimeline)
	}
	if strings.Contains(file, "07:05 UTC") {
		t.Fatal("the timeline kept an event older than the latest 20")
	}

	bare := itemFileOf(store.PersonalAgentListItem{ID: "pai_2", Text: "Call mum", Status: store.PersonalAgentItemDone, Owner: "person"}, nil, nil, time.UTC)
	for _, want := range []string{"touches: []\n", "holder: \"\"\n", "> Call mum\n", "## 进展\n\n（暂无）\n", "## 证据\n\n（暂无）\n", "## 帮手\n\n（暂无）\n", "## 最近时间线\n\n（暂无）\n"} {
		if !strings.Contains(bare, want) {
			t.Fatalf("missing %q in:\n%s", want, bare)
		}
	}
}

// The file lists every decision of the item with its id and the person's
// words, oldest first, a superseded one struck through with the id that
// replaced it, however long the timeline grows; then the outcome and deliverables.
func TestItemFileListsDecisionsAndDeliverables(t *testing.T) {
	t.Parallel()
	outcome := "Group replies stay quiet"
	item := store.PersonalAgentListItem{ID: "pai_1", Text: "Channel replies", Status: store.PersonalAgentItemOpen, Owner: "assistant",
		Plan: &store.PersonalAgentItemPlan{Progress: "working", Outcome: &outcome, Deliverables: []store.PersonalAgentItemDeliverable{
			{ID: "d1", Text: "Emoji reply", DoneWhen: "No text in a chat with others when blocked", State: "in_progress", Note: "Waiting for a review"},
			{ID: "d2", Text: "Feishu card", DoneWhen: "The person gets a Feishu card", State: "delivered", Refs: []store.PersonalAgentItemDeliverableRef{
				{Kind: "pr", Ref: "https://example.test/pull/3", Label: "Card PR"},
				{Kind: "file", Ref: "docs/card.md"},
			}},
		}}}
	events := []store.PersonalAgentItemEvent{
		{ID: "pie_a", At: "2026-11-19T06:00:00Z", Actor: "assistant", Kind: store.PersonalAgentItemEventDecided,
			Detail: &store.PersonalAgentItemEventDetail{Decision: "Post a short text line", Quote: "回一句"}},
		{ID: "pie_b", At: "2026-11-19T07:00:00Z", Actor: "assistant", Kind: store.PersonalAgentItemEventDecided,
			Detail: &store.PersonalAgentItemEventDetail{Decision: "React with an emoji only", Quote: "用表情", Supersedes: "pie_a"}},
	}
	for i := range 30 {
		events = append(events, store.PersonalAgentItemEvent{At: fmt.Sprintf("2026-11-20T07:%02d:00Z", i), Actor: "assistant", Kind: "summary_updated"})
	}
	file := itemFileOf(item, nil, events, time.UTC)
	for _, want := range []string{
		"## 决定\n\n- ~~2026-11-19 06:00 UTC · `pie_a` · Post a short text line~~（已被 `pie_b` 取代）\n  > 回一句\n" +
			"- 2026-11-19 07:00 UTC · `pie_b` · React with an emoji only\n  > 用表情\n",
		"## 交付\n\n完成即：Group replies stay quiet\n\n" +
			"- d1 [in_progress] Emoji reply\n  - 完成标准：No text in a chat with others when blocked\n  - 备注：Waiting for a review\n  - Helpers ended since this deliverable last changed: 0\n" +
			"- d2 [delivered] Feishu card\n  - 完成标准：The person gets a Feishu card\n  - [pr] Card PR (https://example.test/pull/3)\n  - [file] docs/card.md\n",
	} {
		if !strings.Contains(file, want) {
			t.Fatalf("missing %q in:\n%s", want, file)
		}
	}
	bare := itemFileOf(store.PersonalAgentListItem{ID: "pai_2", Text: "Call mum", Status: store.PersonalAgentItemOpen, Owner: "person"}, nil, nil, time.UTC)
	for _, want := range []string{"## 决定\n\n（暂无）\n", "## 交付\n\n（暂无）\n"} {
		if !strings.Contains(bare, want) {
			t.Fatalf("missing %q in:\n%s", want, bare)
		}
	}
}

// The times people read are in the person's zone with its UTC offset; the
// front matter keeps the stored RFC 3339 instant.
func TestItemFileTimesInPersonZone(t *testing.T) {
	t.Parallel()
	item := store.PersonalAgentListItem{ID: "pai_1", Text: "Zones", Status: store.PersonalAgentItemOpen, Owner: "assistant",
		UpdatedAt: "2026-11-21T03:09:53.337313233Z",
		Plan:      &store.PersonalAgentItemPlan{Evidence: []store.PersonalAgentCompletionEvidence{{Summary: "seen", ObservedAt: "2026-11-21T03:30:00Z"}}}}
	events := []store.PersonalAgentItemEvent{
		{ID: "pie_a", At: "2026-11-20T23:15:00Z", Actor: "assistant", Kind: store.PersonalAgentItemEventDecided,
			Detail: &store.PersonalAgentItemEventDetail{Decision: "Use the offset", Quote: "带时区"}},
		{At: "2026-11-21T03:09:00Z", Actor: "session", Kind: "created"},
	}
	zone := func(name string) *time.Location {
		location, err := time.LoadLocation(name)
		if err != nil {
			t.Fatal(err)
		}
		return location
	}
	for _, c := range []struct {
		name                         string
		location                     *time.Location
		decision, evidence, timeline string
	}{
		{"UTC", time.UTC, "2026-11-20 23:15 UTC", "2026-11-21 03:30 UTC", "2026-11-21 03:09 UTC"},
		{"nil is UTC", nil, "2026-11-20 23:15 UTC", "2026-11-21 03:30 UTC", "2026-11-21 03:09 UTC"},
		{"Shanghai", zone("Asia/Shanghai"), "2026-11-21 07:15 UTC+8", "2026-11-21 11:30 UTC+8", "2026-11-21 11:09 UTC+8"},
		{"New York", zone("America/New_York"), "2026-11-20 18:15 UTC-5", "2026-11-20 22:30 UTC-5", "2026-11-20 22:09 UTC-5"},
		{"Kolkata", zone("Asia/Kolkata"), "2026-11-21 04:45 UTC+5:30", "2026-11-21 09:00 UTC+5:30", "2026-11-21 08:39 UTC+5:30"},
	} {
		file := itemFileOf(item, nil, events, c.location)
		for _, want := range []string{
			"updated: \"2026-11-21T03:09:53.337313233Z\"\n",
			"## 决定\n\n- " + c.decision + " · `pie_a` · Use the offset\n",
			"## 证据\n\n- seen，" + c.evidence + "\n",
			"## 最近时间线\n\n- " + c.timeline + " · session · created\n- " + c.decision + " · assistant · decided",
		} {
			if !strings.Contains(file, want) {
				t.Fatalf("%s: missing %q in:\n%s", c.name, want, file)
			}
		}
	}
	if got := zonedTime("yesterday  noon", zone("Asia/Shanghai")); got != "yesterday noon" {
		t.Fatalf("unparsed time = %q", got)
	}
}

func TestItemFileShowsDeliverableTrustFacts(t *testing.T) {
	t.Parallel()
	const first = "2026-12-07T12:00:00Z"
	const check = "2026-12-07T13:00:00Z"
	const edit = "2026-12-07T14:00:00Z"
	helpers := []store.PersonalAgentTask{{EndedAt: first}, {EndedAt: edit}, {EndedAt: "2026-12-07T14:05:00Z"}, {}}
	item := store.PersonalAgentListItem{CreatedAt: first, Plan: &store.PersonalAgentItemPlan{
		Deliverables: []store.PersonalAgentItemDeliverable{
			{ID: "d1", Text: "Totals", DoneWhen: "All four are listed", State: "delivered",
				Conclusion: "**Q4** is 34.", ConfirmedAt: first, EvidenceUpdatedAt: edit, UpdatedAt: edit,
				CreatedAt: first, CreatedBy: &store.PersonalAgentItemDeliverableCreator{Kind: "session", SessionID: "sess_writer"},
				AcceptedAt: edit, RejectedAt: first, Rejection: "Please add Q4.",
				Verification: &store.PersonalAgentItemDeliverableVerification{
					Verdict: "passed", Method: "Recomputed", Conclusion: "Totals match", At: check, VerifierSessionID: "sess_verifier",
					Refs: []store.PersonalAgentItemDeliverableRef{{Kind: "file", Ref: "check.txt"}},
				}},
			{ID: "d2", Text: "Appendix", DoneWhen: "Appendix", State: "planned"},
			{ID: "d3", Text: "Charts", DoneWhen: "- One chart per quarter\n- Axis labels in the person's language", State: "planned"},
		},
	}}
	file := itemFileOf(item, helpers, nil, time.UTC)
	if strings.Contains(file, "confirmed") || strings.Contains(file, "draft") {
		t.Errorf("item file still shows the removed confirmation step:\n%s", file)
	}
	for _, want := range []string{
		"- d3 [planned] Charts\n  - 完成标准：\n    - One chart per quarter\n    - Axis labels in the person's language\n", "**Q4** is 34.", "passed (stale) · sess_verifier", "方法：Recomputed", "结论：Totals match",
		"[file] check.txt", "提出：session sess_writer · 2026-12-07 12:00 UTC", "已验收", "Please add Q4.", "最近更新", "Helpers ended since this deliverable last changed: 1",
		"done-when still to write", "Helpers ended since this deliverable last changed: 2",
	} {
		if !strings.Contains(file, want) {
			t.Errorf("missing %q in:\n%s", want, file)
		}
	}
}

// A closed item's conversation can still get the person's next message, so
// the file says when it closed: the assistant decides whether to reopen it.
func TestItemFileShowsWhenAClosedItemClosed(t *testing.T) {
	t.Parallel()
	done := store.PersonalAgentListItem{ID: "pai_done", Text: "Ship equity valuation", Status: store.PersonalAgentItemDone, Owner: "assistant", ClosedAt: "2026-12-09T11:46:12Z"}
	if file := itemFileOf(done, nil, nil, time.UTC); !strings.Contains(file, "status: \"done\"\nclosed: \"2026-12-09T11:46:12Z\"\n") {
		t.Fatalf("closed item front matter:\n%s", file)
	}
	done.Status, done.ClosedAt = store.PersonalAgentItemOpen, ""
	if file := itemFileOf(done, nil, nil, time.UTC); strings.Contains(file, "closed:") {
		t.Fatalf("a reopened item still shows closed:\n%s", file)
	}
}
