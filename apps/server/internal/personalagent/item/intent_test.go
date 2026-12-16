package item

import (
	"testing"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

func intentItem() store.PersonalAgentListItem {
	return store.PersonalAgentListItem{Text: "Load the tables", When: "today", Status: store.PersonalAgentItemOpen, HomeWorkspaceID: "ws_a",
		Plan: &store.PersonalAgentItemPlan{Mode: "execute", Progress: "working", NextAction: "dispatch the loader", Dependencies: []string{"pai_dep"}}}
}

func TestSameIntentKeepsOperationalEdits(t *testing.T) {
	t.Parallel()
	edits := map[string]func(*store.PersonalAgentListItem){
		"nextAction-only edit keeps intent revision": func(i *store.PersonalAgentListItem) { i.Plan.NextAction = "wait for the loader" },
		"dependencies": func(i *store.PersonalAgentListItem) { i.Plan.Dependencies = nil },
		"progress":     func(i *store.PersonalAgentListItem) { i.Plan.Progress = "review" },
		"work refs": func(i *store.PersonalAgentListItem) {
			i.Plan.WorkRefs = []store.PersonalAgentWorkReference{{Kind: "session", ID: "sess_1", WorkspaceID: "ws_a", Relation: "executing"}}
		},
		"summary": func(i *store.PersonalAgentListItem) { i.Summary = "loaded half" },
	}
	for name, edit := range edits {
		t.Run(name, func(t *testing.T) {
			before, after := intentItem(), intentItem()
			edit(&after)
			if !SameIntent(before, after) {
				t.Fatalf("%s minted a new intent", name)
			}
		})
	}
}

func TestSameIntentChangesWithThePersonsFields(t *testing.T) {
	t.Parallel()
	edits := map[string]func(*store.PersonalAgentListItem){
		"text":      func(i *store.PersonalAgentListItem) { i.Text = "Load other tables" },
		"when":      func(i *store.PersonalAgentListItem) { i.When = "tomorrow" },
		"status":    func(i *store.PersonalAgentListItem) { i.Status = store.PersonalAgentItemDropped },
		"workspace": func(i *store.PersonalAgentListItem) { i.HomeWorkspaceID = "ws_b" },
		"mode":      func(i *store.PersonalAgentListItem) { i.Plan.Mode = "observe" },
		"clarify": func(i *store.PersonalAgentListItem) {
			i.Plan.Route = &store.PersonalAgentRouteDecision{Kind: "clarify", Reason: "which tables?", NeedsClarification: true}
		},
		"plan removed": func(i *store.PersonalAgentListItem) { i.Plan = nil },
	}
	for name, edit := range edits {
		t.Run(name, func(t *testing.T) {
			before, after := intentItem(), intentItem()
			edit(&after)
			if SameIntent(before, after) {
				t.Fatalf("a %s change kept the intent", name)
			}
		})
	}
}
