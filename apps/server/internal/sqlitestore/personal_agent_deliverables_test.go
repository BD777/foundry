package sqlitestore

import (
	"reflect"
	"strings"
	"testing"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

func TestItemPlanReadsLegacyAcceptance(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	db := newTestStore(t)
	item, err := db.AddPersonalAgentItem(ctx, store.PersonalAgentActorAssistant, store.PersonalAgentListItem{
		UserID: "user_a", AssistantID: "asst_a", Text: "A report",
	})
	if err != nil {
		t.Fatal(err)
	}
	const legacy = `{"mode":"record","progress":"ready","acceptance":["The report includes a cost breakdown","The report opens as a PDF"]}`
	writeRawPlan := func(raw string) {
		t.Helper()
		if _, err := db.conn().ExecContext(ctx, "UPDATE pa_items SET plan_json = ? WHERE id = ?", raw, item.ID); err != nil {
			t.Fatal(err)
		}
	}
	writeRawPlan(legacy)
	readItem := func() store.PersonalAgentListItem {
		t.Helper()
		read, err := db.GetPersonalAgentItem(ctx, item.AssistantID, item.ID)
		if err != nil {
			t.Fatal(err)
		}
		return read
	}
	read := readItem()
	want := []store.PersonalAgentItemDeliverable{
		{ID: "d1", Text: "The report includes a cost breakdown", DoneWhen: "The report includes a cost breakdown", State: "planned"},
		{ID: "d2", Text: "The report opens as a PDF", DoneWhen: "The report opens as a PDF", State: "planned"},
	}
	if read.Plan == nil || !reflect.DeepEqual(read.Plan.Deliverables, want) {
		t.Fatalf("legacy plan = %+v", read.Plan)
	}
	if _, err := db.SavePersonalAgentItem(ctx, store.PersonalAgentActorAssistant, read); err != nil {
		t.Fatal(err)
	}
	var raw string
	if err := db.conn().QueryRowContext(ctx, "SELECT plan_json FROM pa_items WHERE id = ?", item.ID).Scan(&raw); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(raw, `"acceptance"`) || !strings.Contains(raw, `"deliverables"`) {
		t.Fatalf("stored plan after save = %s", raw)
	}
	writeRawPlan(`{"mode":"record","progress":"ready","acceptance":["Old"],"deliverables":[]}`)
	if got := readItem().Plan.Deliverables; len(got) != 0 {
		t.Fatalf("explicitly empty deliverables restored legacy entries: %+v", got)
	}
}

func TestItemDeliverableIDsAndDeliveryTimes(t *testing.T) {
	t.Parallel()
	const first = "2026-12-07T00:00:00Z"
	const second = "2026-12-08T00:00:00Z"
	const third = "2026-12-09T00:00:00Z"
	// The person may rename and remove deliverables without a reason; the
	// ids and delivery times work the same for every writer.
	resolve := func(plan, previous *store.PersonalAgentItemPlan, now string) *store.PersonalAgentItemPlan {
		t.Helper()
		item := store.PersonalAgentListItem{Plan: plan}
		if _, err := resolveItemDeliverables(&item, previous, store.PersonalAgentActorPerson, now); err != nil {
			t.Fatal(err)
		}
		return item.Plan
	}
	plan := &store.PersonalAgentItemPlan{
		Deliverables: []store.PersonalAgentItemDeliverable{
			{Text: "Report", State: "delivered", Conclusion: "Result summary", DeliveredAt: "client"},
			{ID: "d1", Text: "Notes", State: "planned", DeliveredAt: "client"},
			{Text: "Appendix", State: "in_progress"},
		},
	}
	initial := resolve(plan, nil, first)
	items := initial.Deliverables
	if items[0].ID != "d2" || items[1].ID != "d1" || items[2].ID != "d3" ||
		items[0].DeliveredAt != first || items[1].DeliveredAt != "" || plan.Deliverables[0].DeliveredAt != "client" {
		t.Fatalf("first save = %+v", items)
	}
	updated := resolve(&store.PersonalAgentItemPlan{
		Deliverables: []store.PersonalAgentItemDeliverable{
			{ID: "d2", Text: "Updated report", State: "delivered", Conclusion: "Result summary", DeliveredAt: "client again"},
			{ID: "d3", Text: "Appendix", State: "delivered", Conclusion: "Result summary"},
			{Text: "A replacement for the notes", State: "planned"},
		},
	}, initial, second)
	items = updated.Deliverables
	if items[0].ID != "d2" || items[0].DeliveredAt != first || items[1].DeliveredAt != second || items[2].ID != "d4" {
		t.Fatalf("second save = %+v", items)
	}
	reopened := resolve(&store.PersonalAgentItemPlan{
		Deliverables: []store.PersonalAgentItemDeliverable{{ID: "d2", Text: "Report", State: "in_progress", DeliveredAt: first}},
	}, updated, third)
	if got := reopened.Deliverables[0].DeliveredAt; got != "" {
		t.Fatalf("leaving delivered kept %q", got)
	}
	redelivered := resolve(initial, reopened, third)
	if got := redelivered.Deliverables[0].DeliveredAt; got != third {
		t.Fatalf("re-delivery kept %q, want %q", got, third)
	}
}

func TestItemDeliverableInEffectOnceWritten(t *testing.T) {
	t.Parallel()
	const now = "2026-12-09T00:00:00Z"
	// A deliverable written before DEV-406 and never confirmed: in effect.
	previous := &store.PersonalAgentItemPlan{Deliverables: []store.PersonalAgentItemDeliverable{
		{ID: "d1", Text: "Report", DoneWhen: "Totals", State: "planned"},
		{ID: "d2", Text: "Appendix", DoneWhen: "Sources", State: "planned", ConfirmedAt: "2026-12-08T00:00:00Z"},
	}}
	write := func(actor string, deliverables ...store.PersonalAgentItemDeliverable) (*store.PersonalAgentItemPlan, []store.PersonalAgentItemDeliverableChange, error) {
		item := store.PersonalAgentListItem{Plan: &store.PersonalAgentItemPlan{Deliverables: deliverables}, WritingSessionID: "sess_writer"}
		changes, err := resolveItemDeliverables(&item, previous, actor, now)
		return item.Plan, changes, err
	}
	report, appendix := previous.Deliverables[0], previous.Deliverables[1]
	revised := report
	revised.DoneWhen = "- Totals\n- Per-region figures"
	for _, c := range []struct {
		name  string
		actor string
		rows  []store.PersonalAgentItemDeliverable
		want  string
	}{
		{"agent revises without a reason", store.PersonalAgentActorSession, []store.PersonalAgentItemDeliverable{revised, appendix}, "changeReason"},
		{"agent drops without a reason", store.PersonalAgentActorAssistant, []store.PersonalAgentItemDeliverable{report, {ID: "d2", Text: "Appendix", DoneWhen: "Sources", State: "dropped"}}, "changeReason"},
		{"agent removes", store.PersonalAgentActorAssistant, []store.PersonalAgentItemDeliverable{report}, "cannot be removed"},
	} {
		if _, _, err := write(c.actor, c.rows...); err == nil || !strings.Contains(err.Error(), c.want) {
			t.Errorf("%s: err = %v, want %q", c.name, err, c.want)
		}
	}
	revised.ChangeReason = "The person asked for regions"
	plan, changes, err := write(store.PersonalAgentActorSession, revised, appendix)
	if err != nil {
		t.Fatal(err)
	}
	if len(changes) != 1 || changes[0].BeforeDoneWhen != "Totals" || changes[0].AfterDoneWhen != revised.DoneWhen || changes[0].ChangeReason != revised.ChangeReason {
		t.Fatalf("revision change = %+v", changes)
	}
	if plan.Deliverables[1].ConfirmedAt != appendix.ConfirmedAt || plan.Deliverables[0].ConfirmedAt != "" {
		t.Fatalf("confirmedAt history = %+v", plan.Deliverables)
	}
	plan, changes, err = write(store.PersonalAgentActorPerson, report)
	if err != nil || len(plan.Deliverables) != 1 || len(changes) != 1 || changes[0].Kind != "removed" {
		t.Fatalf("person removal = %+v, %+v (%v)", plan, changes, err)
	}
	added := store.PersonalAgentItemDeliverable{Text: "Charts", DoneWhen: "One per quarter", State: "planned"}
	if _, _, err := write(store.PersonalAgentActorSession, report, appendix, added); err != nil {
		t.Fatalf("adding needs no reason: %v", err)
	}
}
