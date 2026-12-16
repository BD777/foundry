package store

import "testing"

func TestItemFileRefWorkspaces(t *testing.T) {
	t.Parallel()
	file := func(path, workspace string) PersonalAgentItemDeliverableRef {
		return PersonalAgentItemDeliverableRef{Kind: PersonalAgentItemDeliverableRefKindFile, Ref: path, WorkspaceID: workspace}
	}
	session := PersonalAgentItemDeliverableRef{Kind: PersonalAgentItemDeliverableRefKindSession, Ref: "sess_helper"}
	plan := &PersonalAgentItemPlan{
		WorkRefs: []PersonalAgentWorkReference{{Kind: "session", ID: "sess_work", WorkspaceID: "ws_work"}},
		Deliverables: []PersonalAgentItemDeliverable{
			{ID: "d1", Refs: []PersonalAgentItemDeliverableRef{session, file("a.md", "")}, DeliveredBySessionID: "sess_holder"},
			{ID: "d2", Refs: []PersonalAgentItemDeliverableRef{file("b.md", "")}},
			{ID: "d3", Refs: []PersonalAgentItemDeliverableRef{file("c.md", "ws_named")},
				Verification: &PersonalAgentItemDeliverableVerification{Refs: []PersonalAgentItemDeliverableRef{file("v.md", "")}}},
		},
	}
	// The follower runs in the assistant's own workspace while the helper
	// wrote the files in the project: the helper's and the home win.
	item := PersonalAgentListItem{HomeWorkspaceID: "ws_home", Plan: plan}
	helpers := []PersonalAgentTask{
		{SessionID: "sess_helper", WorkspaceID: "ws_project", CreatedAt: "2026-12-14T08:00:00Z"},
		{SessionID: "sess_holder", WorkspaceID: "ws_assistant", CreatedAt: "2026-12-14T07:00:00Z"},
	}
	got := ItemFileRefWorkspaces(item, helpers, nil)
	want := map[string]string{"a.md": "ws_project", "b.md": "ws_home", "c.md": "ws_named", "v.md": "ws_home"}
	for _, d := range got.Deliverables {
		refs := d.Refs
		if d.Verification != nil {
			refs = append(refs, d.Verification.Refs...)
		}
		for _, ref := range refs {
			if ref.Kind == PersonalAgentItemDeliverableRefKindFile && ref.WorkspaceID != want[ref.Ref] {
				t.Errorf("%s placed in %q, want %q", ref.Ref, ref.WorkspaceID, want[ref.Ref])
			}
		}
	}
	if plan.Deliverables[0].Refs[1].WorkspaceID != "" || plan.Deliverables[2].Verification.Refs[0].WorkspaceID != "" {
		t.Fatal("the stored plan changed")
	}

	// Without a home: the delivering helper's workspace, then the newest helper's.
	item.HomeWorkspaceID = ""
	plan.Deliverables[1].DeliveredBySessionID = "sess_holder"
	if got := ItemFileRefWorkspaces(item, helpers, nil); got.Deliverables[1].Refs[0].WorkspaceID != "ws_assistant" {
		t.Errorf("b.md without home = %q, want the deliverer's", got.Deliverables[1].Refs[0].WorkspaceID)
	}
	plan.Deliverables[1].DeliveredBySessionID = ""
	if got := ItemFileRefWorkspaces(item, helpers, nil); got.Deliverables[1].Refs[0].WorkspaceID != "ws_project" {
		t.Errorf("b.md with nothing else = %q, want the newest helper's", got.Deliverables[1].Refs[0].WorkspaceID)
	}
	if same := ItemFileRefWorkspaces(PersonalAgentListItem{Plan: &PersonalAgentItemPlan{}}, nil, nil); same == nil {
		t.Fatal("a plan without references was dropped")
	}
}

// The shape of the item that showed the bug (2026-12-14): the follower in the
// assistant's workspace marked both deliverables delivered; the helper wrote
// the files in the project, which is also the item's home.
func TestItemFileRefWorkspacesFollowerInAssistantWorkspace(t *testing.T) {
	t.Parallel()
	file := func(path string) PersonalAgentItemDeliverableRef {
		return PersonalAgentItemDeliverableRef{Kind: PersonalAgentItemDeliverableRefKindFile, Ref: path, Label: path}
	}
	item := PersonalAgentListItem{HomeWorkspaceID: "ws_project", HolderSessionID: "sess_follower", Plan: &PersonalAgentItemPlan{
		WorkRefs: []PersonalAgentWorkReference{{Kind: "session", ID: "sess_helper", WorkspaceID: "ws_project", Relation: "executing"}},
		Deliverables: []PersonalAgentItemDeliverable{
			{ID: "d1", State: PersonalAgentItemDeliverableStateDelivered, DeliveredBySessionID: "sess_follower", Refs: []PersonalAgentItemDeliverableRef{
				{Kind: PersonalAgentItemDeliverableRefKindSession, Ref: "sess_helper"}, file("recon/_work/audit/SUMMARY.md"),
			}},
			{ID: "d2", State: PersonalAgentItemDeliverableStateDelivered, DeliveredBySessionID: "sess_follower", Refs: []PersonalAgentItemDeliverableRef{
				file("recon/_work/audit/DRAFT.md"), file("recon/_work/audit/MSG_DRAFTS.md"),
			}},
		},
	}}
	helpers := []PersonalAgentTask{{SessionID: "sess_helper", WorkspaceID: "ws_project", CreatedAt: "2026-12-14T08:31:48Z"}}
	for _, d := range ItemFileRefWorkspaces(item, helpers, nil).Deliverables {
		for _, ref := range d.Refs {
			if ref.Kind == PersonalAgentItemDeliverableRefKindFile && ref.WorkspaceID != "ws_project" {
				t.Errorf("%s %s placed in %q, want the project the helper wrote it in", d.ID, ref.Ref, ref.WorkspaceID)
			}
		}
	}
}

// A home that is the assistant's own workspace holds no helper's files: the
// delivering helper's, then the newest helper's workspace come first.
func TestItemFileRefWorkspacesAssistantHome(t *testing.T) {
	t.Parallel()
	file := PersonalAgentItemDeliverableRef{Kind: PersonalAgentItemDeliverableRefKindFile, Ref: "out/report.md"}
	item := PersonalAgentListItem{HomeWorkspaceID: "ws_assistant", Plan: &PersonalAgentItemPlan{Deliverables: []PersonalAgentItemDeliverable{
		{ID: "d1", DeliveredBySessionID: "sess_follower", Refs: []PersonalAgentItemDeliverableRef{file}},
		{ID: "d2", DeliveredBySessionID: "sess_older", Refs: []PersonalAgentItemDeliverableRef{file}},
	}}}
	helpers := []PersonalAgentTask{
		{SessionID: "sess_older", WorkspaceID: "ws_old_project", CreatedAt: "2026-12-14T07:00:00Z"},
		{SessionID: "sess_newer", WorkspaceID: "ws_project", CreatedAt: "2026-12-14T08:00:00Z"},
	}
	assistant := func(id string) bool { return id == "ws_assistant" }
	got := ItemFileRefWorkspaces(item, helpers, assistant).Deliverables
	if got[0].Refs[0].WorkspaceID != "ws_project" || got[1].Refs[0].WorkspaceID != "ws_old_project" {
		t.Fatalf("placed in %q and %q, want the newest helper's and the delivering helper's", got[0].Refs[0].WorkspaceID, got[1].Refs[0].WorkspaceID)
	}
	if got := ItemFileRefWorkspaces(item, nil, assistant).Deliverables[0].Refs[0].WorkspaceID; got != "ws_assistant" {
		t.Fatalf("without helpers placed in %q, want the home as a last resort", got)
	}
}
