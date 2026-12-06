package assistant

import (
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
	"github.com/foundry-dev/foundry/apps/server/internal/workspacedigest"
)

func TestRoutingIndexIsBoundedAndPermissionFiltered(t *testing.T) {
	t.Parallel()
	project := store.WorkspaceDigest{
		WorkspaceID: "ws_harbor", Name: "Harbor", DeviceID: "dev_harbor", DeviceLabel: "Office",
		DeviceOnline: true, PersonActiveAt: "2026-12-06T16:00:00Z",
	}
	projects := []store.WorkspaceDigest{project, {WorkspaceID: "ws_archived", Archived: true}}
	for i := 0; i < 50; i++ {
		projects = append(projects, store.WorkspaceDigest{WorkspaceID: "ws_another", Name: strings.Repeat("城", 90)})
	}
	page := store.PersonalAgentItemPage{
		NextOffset: 8,
		Items: []store.PersonalAgentListItem{
			{ID: "pai_visible", Text: "Verify starloom", HomeWorkspaceID: project.WorkspaceID, IntentRevision: 2,
				Plan: &store.PersonalAgentItemPlan{WaitingFor: "approval condition"}},
			{ID: "pai_hidden", Text: "private task", HomeWorkspaceID: "ws_hidden"},
		},
		Helpers: map[string][]store.PersonalAgentTask{"pai_visible": {
			{SessionID: "sess_visible", WorkspaceID: project.WorkspaceID},
			{SessionID: "sess_hidden", WorkspaceID: "ws_hidden"},
		}},
	}
	index := routingIndex(time.Date(2026, 12, 6, 17, 0, 0, 0, time.UTC), projects,
		map[string][]workspacedigest.Mention{"ws_harbor": {{Term: "starloom"}}}, nil, page, true)
	for _, fact := range []string{"2026-12-06 17:00:00 UTC", "last personal chat", "Office", "online", "starloom", "pai_visible", "sess_visible", "approval condition", "More workspaces", "More items"} {
		if !strings.Contains(index, fact) {
			t.Errorf("missing %q", fact)
		}
	}
	for _, secret := range []string{"ws_archived", "ws_hidden", "pai_hidden", "sess_hidden", "private task"} {
		if strings.Contains(index, secret) {
			t.Errorf("included %q", secret)
		}
	}
	if len(index) > routingWorkspaceBytes+routingItemBytes+750 || !utf8.ValidString(index) {
		t.Fatal("routing file must be bounded valid UTF-8")
	}
}
