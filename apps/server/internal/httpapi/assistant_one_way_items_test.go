package httpapi

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/personalagent/assistant"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// DEV-357: Assistant Home -> Item control is strictly one-way.
//
//  1. Assistant Home can steer an open item via update_list op="steer", starting
//     or continuing the item's own read-only conversation without making Home
//     the item's holder.
//  2. Assistant Home cannot claim an item as holder.
//  3. Item signals (helper reports, idle facts) on an item whose legacy holder
//     was an Assistant Home session never wake Home; instead they bootstrap/use
//     the item's own conversation and transfer HolderSessionID to it.
func TestAssistantOneWayItemSteeringAndIsolatedSignals(t *testing.T) {
	t.Parallel()
	f := newDigestFixture(t)
	ctx := context.Background()
	agent := defaultAssistantOf(t, f.server, f.aliceID)

	// Start an Assistant Home conversation.
	home := s2ItemRun(t, f, agent, "m-home-1", "帮我跟进语文智能改卷，把验收停掉换新模型重跑", "")
	f.daemon.complete(home, "好的，我来交代给语文智能改卷事项去办。")
	waitForStatus(t, f.db, home.ID, "completed")

	item := addConversationItem(t, f, agent, f.aliceID, "语文智能改卷", store.PersonalAgentItemOwnerAssistant)

	// Home cannot claim an item as holder.
	toolFixture := assistantFixture{isolationFixture: isolationFixture{server: f.server, handler: f.server.Routes()}}
	homeToken := toolFixture.mint(t, home.ID)
	claimArgs := map[string]any{"op": "claim", "item": map[string]any{"id": item.ID}}
	if _, failed := toolFixture.tool(t, homeToken, "update_list", claimArgs); !failed {
		t.Fatalf("expected Home update_list claim to be refused")
	}

	// Home steers the item downward via update_list op="steer" with a grounded quote.
	steerArgs := map[string]any{
		"op": "steer",
		"item": map[string]any{
			"id":          item.ID,
			"instruction": "停止旧验收并换新模型重跑。",
			"quote":       "把验收停掉换新模型重跑",
		},
	}
	raw, failed := toolFixture.tool(t, homeToken, "update_list", steerArgs)
	if failed {
		t.Fatalf("update_list steer failed: %s", raw)
	}
	var steerResp struct {
		Status                string `json:"status"`
		ItemID                string `json:"itemId"`
		ItemLink              string `json:"itemLink"`
		ConversationSessionID string `json:"conversationSessionId"`
	}
	if err := json.Unmarshal([]byte(raw), &steerResp); err != nil {
		t.Fatalf("decode steer response %s: %v", raw, err)
	}
	if steerResp.Status != "applied" || steerResp.ItemID != item.ID || steerResp.ItemLink != "/items/"+item.ID {
		t.Fatalf("unexpected steer response: %+v", steerResp)
	}
	run := f.daemon.nextChatRun()
	if run.Session.ID == home.ID {
		t.Fatalf("steer ran on Assistant Home %s instead of the item's conversation", home.ID)
	}
	if run.Session.WorkspaceAccess != store.SessionWorkspaceAccessRead {
		t.Fatalf("item conversation workspace access = %q, want read", run.Session.WorkspaceAccess)
	}
	if run.Session.Input.InputSource == nil || run.Session.Input.InputSource.Kind != "session_message" {
		t.Fatalf("steer input source = %+v, want session_message", run.Session.Input.InputSource)
	}
	if !strings.Contains(run.Session.Input.Prompt, "停止旧验收并换新模型重跑") || !strings.Contains(run.Session.Input.Prompt, "把验收停掉换新模型重跑") {
		t.Fatalf("steer prompt missing instruction or quote: %q", run.Session.Input.Prompt)
	}
	f.daemon.complete(run.Session, "收到，已在事项内处理。")
	waitForStatus(t, f.db, run.Session.ID, "completed")

	held, err := f.db.GetPersonalAgentItem(ctx, agent.ID, item.ID)
	if err != nil {
		t.Fatal(err)
	}
	if held.HolderSessionID != run.Session.ID {
		t.Fatalf("item holder = %q, want item conversation %s (never home %s)", held.HolderSessionID, run.Session.ID, home.ID)
	}

	// Legacy item whose holder was an Assistant Home session: an idle signal
	// must NEVER wake Home; instead it starts the item's own conversation and
	// hands off HolderSessionID away from Home.
	legacy := addConversationItem(t, f, agent, f.aliceID, "助理路由准确率", store.PersonalAgentItemOwnerAssistant)
	legacy.Plan = &store.PersonalAgentItemPlan{Mode: "execute", Progress: "working"}
	if legacy, err = f.db.SavePersonalAgentItem(ctx, store.PersonalAgentActorAssistant, legacy); err != nil {
		t.Fatal(err)
	}
	if _, _, err := f.db.ClaimPersonalAgentItem(ctx, store.PersonalAgentActorAssistant, agent.ID, legacy.ID, home.ID); err != nil {
		t.Fatal(err)
	}
	target := f.server.assistant.ItemSignalTarget(ctx, store.PersonalAgentItemRef{AssistantID: agent.ID, ItemID: legacy.ID})
	if target.SessionID != "" || !target.NeedsItemConversation || target.PreviousHolderID != home.ID || target.PreviousHolderState != "home" {
		t.Fatalf("legacy home-held signal target = %+v, want NeedsItemConversation replacing home %s", target, home.ID)
	}
	watch := f.server.assistant.ItemWatch()
	watch.Now = func() time.Time { return time.Now().Add(48 * time.Hour) }
	watch.Sweep(ctx)
	legacyRun := f.daemon.nextChatRun()
	if legacyRun.Session.ID == home.ID {
		t.Fatalf("idle signal for legacy item woke Assistant Home %s", home.ID)
	}
	if legacyRun.Session.WorkspaceAccess != store.SessionWorkspaceAccessRead {
		t.Fatalf("bootstrapped item conversation workspace access = %q, want read", legacyRun.Session.WorkspaceAccess)
	}
	if legacyRun.Session.Input.InputSource == nil || legacyRun.Session.Input.InputSource.NoticeKind != assistant.ItemAttentionNoticeKind {
		t.Fatalf("bootstrapped inputSource = %+v, want %s", legacyRun.Session.Input.InputSource, assistant.ItemAttentionNoticeKind)
	}
	f.daemon.complete(legacyRun.Session, "已检查并在事项内跟进。")
	waitForStatus(t, f.db, legacyRun.Session.ID, "completed")

	reassigned, err := f.db.GetPersonalAgentItem(ctx, agent.ID, legacy.ID)
	if err != nil {
		t.Fatal(err)
	}
	if reassigned.HolderSessionID != legacyRun.Session.ID {
		t.Fatalf("legacy item holder = %q, want bootstrapped item conversation %s", reassigned.HolderSessionID, legacyRun.Session.ID)
	}
	// Verify Home session was NOT sent any inbox item or handover notice.
	if notices := s2HandoverNotices(t, f, home.ID); len(notices) != 0 {
		t.Fatalf("Home received handover notices: %+v", notices)
	}
	if facts := idleFacts(t, f.server, home.ID); len(facts) != 0 {
		t.Fatalf("Home received idle facts: %+v", facts)
	}
	if facts := noticeFacts(t, f.server, home.ID, assistant.ItemAttentionNoticeKind); len(facts) != 0 {
		t.Fatalf("Home received attention facts: %+v", facts)
	}
}

// DEV-357: AgentSession responses carry immutable createdAt matching creation
// time even after later turns overwrite startedAt.
func TestAgentSessionIncludesImmutableCreatedAt(t *testing.T) {
	t.Parallel()
	f := newAssistantFixture(t)
	ctx := context.Background()
	session, err := f.server.store.CreateAgentSession(ctx, store.CreateAgentSessionInput{
		CreatedByUserID: f.aliceID, WorkspaceID: "ws_alice", Provider: "claude", Prompt: "first", Source: store.SessionSourceChat,
	})
	if err != nil {
		t.Fatal(err)
	}
	if session.CreatedAt == "" {
		t.Fatalf("CreateAgentSession returned empty CreatedAt")
	}
	createdAt := session.CreatedAt
	time.Sleep(5 * time.Millisecond)
	if _, err := f.server.store.StartAgentSession(ctx, session.ID); err != nil {
		t.Fatal(err)
	}
	rec := doAuthCall(t, f.handler, f.as(f.alice, http.MethodGet, "/api/agent-sessions/"+session.ID, ""))
	expectStatus(t, rec, http.StatusOK, "get session")
	var got store.AgentSession
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if got.CreatedAt != createdAt {
		t.Fatalf("GET session createdAt = %q, want %q", got.CreatedAt, createdAt)
	}
	if got.StartedAt == "" || got.StartedAt == got.CreatedAt {
		// StartedAt may equal CreatedAt only if clock didn't advance; with 5ms sleep it should advance.
		t.Logf("createdAt=%s startedAt=%s", got.CreatedAt, got.StartedAt)
	}
	// Ensure SignalViaItemConversation constant is reachable for callers.
	if assistant.SignalViaItemConversation == "" {
		t.Fatal("missing SignalViaItemConversation")
	}
}
