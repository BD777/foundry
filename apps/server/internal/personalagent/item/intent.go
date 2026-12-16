// Package item holds the rules of one item of the person's list that need no
// storage: what makes up the person's intent, and what is happening on the
// item now (DeriveActivity). It reads store types and does no IO; the
// assistant loads the facts, the store persists.
package item

import "github.com/foundry-dev/foundry/apps/server/internal/store"

// SameIntent reports whether two versions of an item authorize the same
// work: only what the person owns counts (text, when, status, home, mode and
// whether routing waits for clarification). The plan's progress, next
// action, dependencies and references are operational and never mint a new
// intent revision; dependencies are checked when a step is claimed.
func SameIntent(a, b store.PersonalAgentListItem) bool {
	return intentOf(a) == intentOf(b)
}

type intent struct {
	text, when, status, workspace, mode string
	clarify                             bool
}

func intentOf(i store.PersonalAgentListItem) intent {
	out := intent{text: i.Text, when: i.When, status: i.Status, workspace: i.HomeWorkspaceID}
	if i.Plan != nil {
		out.mode = i.Plan.Mode
		if i.Plan.Route != nil {
			out.clarify = i.Plan.Route.NeedsClarification || i.Plan.Route.Kind == "clarify"
		}
	}
	return out
}
