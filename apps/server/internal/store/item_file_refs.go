package store

// File references of an item's deliverables name a workspace-relative path.
// Agents wrote them without the workspace for a long time, and an item's
// follower often runs in the assistant's own workspace while the file was
// written by a helper in a project, so the workspace cannot be read off the
// deliverer. Reads resolve it once, here, for the Web and the tools alike.

// ItemFileRefWorkspaces returns item's plan with every file reference
// carrying the workspace its path is relative to. A reference that names one
// keeps it; one that does not takes, in order: the workspace of a session
// reference of the same deliverable, the item's home, the workspace of the
// helper that delivered it, the newest helper's workspace. A home that is an
// assistant's own workspace (isAssistantWorkspace, nil for none) holds no
// helper's files, so it comes after the helpers. The item's plan is not
// changed; a plan without file references is returned as it is.
func ItemFileRefWorkspaces(item PersonalAgentListItem, helpers []PersonalAgentTask, isAssistantWorkspace func(string) bool) *PersonalAgentItemPlan {
	plan := item.Plan
	if plan == nil || !planHasUnplacedFileRef(plan) {
		return plan
	}
	sessions := map[string]string{}
	newest, newestAt := "", ""
	for _, helper := range helpers {
		if helper.SessionID != "" && helper.WorkspaceID != "" {
			sessions[helper.SessionID] = helper.WorkspaceID
		}
		if helper.WorkspaceID != "" && helper.CreatedAt >= newestAt {
			newest, newestAt = helper.WorkspaceID, helper.CreatedAt
		}
	}
	for _, ref := range plan.WorkRefs {
		if ref.Kind == "session" && ref.ID != "" && ref.WorkspaceID != "" {
			if _, known := sessions[ref.ID]; !known {
				sessions[ref.ID] = ref.WorkspaceID
			}
		}
	}
	home, lastResort := item.HomeWorkspaceID, ""
	if home != "" && isAssistantWorkspace != nil && isAssistantWorkspace(home) {
		home, lastResort = "", home
	}
	resolved := *plan
	resolved.Deliverables = make([]PersonalAgentItemDeliverable, len(plan.Deliverables))
	for i, d := range plan.Deliverables {
		fallback := ""
		for _, ref := range d.Refs {
			if ref.Kind == PersonalAgentItemDeliverableRefKindSession && sessions[ref.Ref] != "" {
				fallback = sessions[ref.Ref]
				break
			}
		}
		for _, next := range []string{home, sessions[d.DeliveredBySessionID], newest, lastResort} {
			if fallback == "" {
				fallback = next
			}
		}
		d.Refs = placeFileRefs(d.Refs, fallback)
		if d.Verification != nil {
			verification := *d.Verification
			verification.Refs = placeFileRefs(verification.Refs, fallback)
			d.Verification = &verification
		}
		resolved.Deliverables[i] = d
	}
	return &resolved
}

// PlaceFileRefs returns refs with fallback as the workspace of each file
// reference that names none.
func PlaceFileRefs(refs []PersonalAgentItemDeliverableRef, fallback string) []PersonalAgentItemDeliverableRef {
	return placeFileRefs(refs, fallback)
}

func placeFileRefs(refs []PersonalAgentItemDeliverableRef, fallback string) []PersonalAgentItemDeliverableRef {
	if fallback == "" || !hasUnplacedFileRef(refs) {
		return refs
	}
	out := make([]PersonalAgentItemDeliverableRef, len(refs))
	for i, ref := range refs {
		if ref.Kind == PersonalAgentItemDeliverableRefKindFile && ref.WorkspaceID == "" {
			ref.WorkspaceID = fallback
		}
		out[i] = ref
	}
	return out
}

func planHasUnplacedFileRef(plan *PersonalAgentItemPlan) bool {
	for _, d := range plan.Deliverables {
		if hasUnplacedFileRef(d.Refs) || (d.Verification != nil && hasUnplacedFileRef(d.Verification.Refs)) {
			return true
		}
	}
	return false
}

func hasUnplacedFileRef(refs []PersonalAgentItemDeliverableRef) bool {
	for _, ref := range refs {
		if ref.Kind == PersonalAgentItemDeliverableRefKindFile && ref.WorkspaceID == "" {
			return true
		}
	}
	return false
}
