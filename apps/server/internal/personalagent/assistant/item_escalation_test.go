package assistant

import (
	"strings"
	"testing"

	"github.com/foundry-dev/foundry/apps/server/internal/personalagent/item"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

func TestItemIdleFactStatesThePlan(t *testing.T) {
	t.Parallel()
	fact := itemIdleFact(store.PersonalAgentListItem{ID: "pai_x", Text: "Ship it", Plan: &store.PersonalAgentItemPlan{
		Progress: "ready", NextAction: "Implement after review", Deliverables: []store.PersonalAgentItemDeliverable{
			{ID: "d1", State: store.PersonalAgentItemDeliverableStateDelivered},
			{ID: "d2", State: store.PersonalAgentItemDeliverableStateDelivered, AcceptedAt: "2026-12-14T09:00:00Z"},
			{ID: "d3", State: store.PersonalAgentItemDeliverableStatePlanned},
		}}}, 0, "2026-12-14T09:04:15Z")
	for _, want := range []string{"Progress: ready.", "Next action: Implement after review", "Deliverables: 1 planned, 2 delivered (1 accepted by the person).",
		"Unanswered person requests: 0.", "Last recorded progress: 2026-12-14T09:04:15Z."} {
		if !strings.Contains(fact, want) {
			t.Errorf("fact lacks %q:\n%s", want, fact)
		}
	}
}

// Every attention reason has its words for the person, in both languages.
func TestItemAttentionWordsCoverEveryAttentionReason(t *testing.T) {
	t.Parallel()
	for _, reason := range []string{item.ReasonHolderFailed, item.ReasonHelperFailed, item.ReasonDispatchFailed, item.ReasonDispatchCancelled,
		item.ReasonDeviceOffline, item.ReasonClaimedWorkingIdle, item.ReasonHelperStuck} {
		if _, found := itemAttentionTexts[reason]; !found {
			t.Errorf("no words for %s", reason)
		}
	}
	if zh := itemAttentionWords("zh", item.ReasonHolderFailed, attentionToldNew); zh != "跟进这件事的对话上一轮失败了。已开了一个新的事项对话接手，仍没有恢复。" {
		t.Errorf("zh = %q", zh)
	}
	if en := itemAttentionWords("en", item.ReasonDeviceOffline, attentionTold); en != "The computer it waits for is offline. Its follower was told and it is still not back on track." {
		t.Errorf("en = %q", en)
	}
	if waiting := itemAttentionWords("zh", item.ReasonDispatchFailed, attentionWaiting); waiting != "派发的步骤失败了，没有会话接手。还没有会话能接手，已留给下一个跟进它的会话。" {
		t.Errorf("waiting = %q", waiting)
	}
}
