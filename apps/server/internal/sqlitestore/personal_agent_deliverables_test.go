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
	resolve := func(plan, previous *store.PersonalAgentItemPlan, now string) *store.PersonalAgentItemPlan {
		t.Helper()
		item := store.PersonalAgentListItem{Plan: plan}
		if _, err := resolveItemDeliverables(&item, previous, store.PersonalAgentActorAssistant, now); err != nil {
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
