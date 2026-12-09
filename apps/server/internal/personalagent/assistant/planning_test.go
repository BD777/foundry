package assistant

import (
	"strings"
	"testing"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

func TestItemDeliverableValidationNamesFields(t *testing.T) {
	t.Parallel()
	unicodeText := strings.Repeat("交", 200)
	valid := store.PersonalAgentItemDeliverable{
		ID: "d1", Text: unicodeText, DoneWhen: strings.Repeat("付", 500), State: "delivered", Note: unicodeText,
	}
	ref := store.PersonalAgentItemDeliverableRef{Kind: "pr", Ref: "https://example.test/pull/1", Label: strings.Repeat("成", 80)}
	valid.Refs = []store.PersonalAgentItemDeliverableRef{ref}
	if err := validateItemDeliverables(&unicodeText, []store.PersonalAgentItemDeliverable{valid}); err != nil {
		t.Fatal(err)
	}
	badOutcome := unicodeText + "付"
	for _, test := range []struct {
		field   string
		outcome *string
		entries []store.PersonalAgentItemDeliverable
	}{
		{"plan.outcome", &badOutcome, nil},
		{"plan.deliverables holds", nil, make([]store.PersonalAgentItemDeliverable, 13)},
		{"plan.deliverables[1].id", nil, []store.PersonalAgentItemDeliverable{valid, valid}},
		{"plan.deliverables[0].text", nil, []store.PersonalAgentItemDeliverable{{Text: " "}}},
		{"plan.deliverables[0].text", nil, []store.PersonalAgentItemDeliverable{{Text: unicodeText + "付"}}},
		{"plan.deliverables[0].doneWhen", nil, []store.PersonalAgentItemDeliverable{{Text: "Output"}}},
		{"plan.deliverables[0].state", nil, []store.PersonalAgentItemDeliverable{{Text: "Output", DoneWhen: "A verified result", State: "done"}}},
		{"plan.deliverables[0].note", nil, []store.PersonalAgentItemDeliverable{{Text: "Output", DoneWhen: "A verified result", State: "planned", Note: unicodeText + "付"}}},
		{"plan.deliverables[0].refs holds", nil, []store.PersonalAgentItemDeliverable{{Text: "Output", DoneWhen: "A verified result", State: "planned", Refs: make([]store.PersonalAgentItemDeliverableRef, 9)}}},
	} {
		if err := validateItemDeliverables(test.outcome, test.entries); err == nil || !strings.Contains(err.Error(), test.field) {
			t.Errorf("wanted %q, got %v", test.field, err)
		}
	}
	for _, test := range []struct {
		field string
		value store.PersonalAgentItemDeliverableRef
	}{
		{"kind", store.PersonalAgentItemDeliverableRef{Kind: "issue", Ref: "somewhere"}},
		{"ref", store.PersonalAgentItemDeliverableRef{Kind: "session", Ref: " "}},
		{"ref", store.PersonalAgentItemDeliverableRef{Kind: "file", Ref: strings.Repeat("x", 2001)}},
		{"label", store.PersonalAgentItemDeliverableRef{Kind: "url", Ref: "https://example.test", Label: strings.Repeat("x", 81)}},
	} {
		deliverable := valid
		deliverable.Refs = []store.PersonalAgentItemDeliverableRef{ref, test.value}
		field := "plan.deliverables[0].refs[1]." + test.field
		if err := validateItemDeliverables(nil, []store.PersonalAgentItemDeliverable{deliverable}); err == nil || !strings.Contains(err.Error(), field) {
			t.Errorf("wanted %q, got %v", field, err)
		}
	}
}

func TestLegacyLongCriterionStaysWritable(t *testing.T) {
	criterion := strings.Repeat("验", 250)
	deliverables := store.DeliverablesFromAcceptance([]string{criterion})
	if got := deliverables[0].DoneWhen; got != criterion {
		t.Fatalf("doneWhen = %d runes, want the full criterion", len([]rune(got)))
	}
	if err := validateItemDeliverables(nil, deliverables); err != nil {
		t.Fatalf("a converted legacy criterion is refused: %v", err)
	}
}
