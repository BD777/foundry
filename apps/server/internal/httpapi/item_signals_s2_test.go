package httpapi

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/personalagent/assistant"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// s2ItemRun captures a message of the person's to the home (itemID "") or to
// an item's conversation, drains the inbox and returns the session that runs
// it. Runs of other inputs (notices a test admits) are skipped.
func s2ItemRun(t *testing.T, f digestFixture, agent store.PersonalAgent, messageID, text, itemID string) store.AgentSession {
	t.Helper()
	ctx := context.Background()
	entry, err := f.server.assistant.CaptureInbox(ctx, agent, "web", store.PersonalAgentInboxCapture{MessageID: messageID, Text: text, ItemID: itemID})
	if err != nil {
		t.Fatalf("capture %s: %v", messageID, err)
	}
	f.server.assistant.DrainInbox(ctx)
	for range 5 {
		if run := f.daemon.nextChatRun(); run.Session.Input.ID == entry.InputID {
			return run.Session
		}
	}
	t.Fatalf("no run started for message %s", messageID)
	return store.AgentSession{}
}

// s2Session starts a workspace session of the person's that is no part of
// any conversation: it holds items or takes signals as a plain session.
func s2Session(t *testing.T, f digestFixture, agent store.PersonalAgent, prompt string) store.AgentSession {
	t.Helper()
	session, err := f.db.CreateAgentSession(context.Background(), store.CreateAgentSessionInput{
		CreatedByUserID: f.aliceID, WorkspaceID: agent.WorkspaceID, AgentID: "agent_pa", Provider: "claude",
		Prompt: prompt, Source: "chat",
	})
	if err != nil {
		t.Fatal(err)
	}
	return session
}

// s2Helper starts a helper of the assistant's, tied to an item by its task.
func s2Helper(t *testing.T, f digestFixture, agent store.PersonalAgent, parentID, itemID, title string) store.AgentSession {
	t.Helper()
	ctx := context.Background()
	session, err := f.db.CreateAgentSession(ctx, store.CreateAgentSessionInput{
		CreatedByUserID: f.aliceID, WorkspaceID: agent.WorkspaceID, AgentID: "agent_pa", Provider: "claude",
		Prompt: title, Source: "agent", ParentSessionID: parentID,
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.db.CreatePersonalAgentTask(ctx, store.PersonalAgentActorAssistant, store.PersonalAgentTask{
		UserID: f.aliceID, AssistantID: agent.ID, WorkspaceID: agent.WorkspaceID, SessionID: session.ID, Title: title, ItemID: itemID,
	}); err != nil {
		t.Fatal(err)
	}
	return session
}

// s2HandoverNotices lists the item handover notices a session received.
func s2HandoverNotices(t *testing.T, f digestFixture, sessionID string) []store.SessionInboxItem {
	t.Helper()
	items, err := f.db.SessionInboxItems(context.Background(), sessionID, time.Now().Add(-time.Hour), 100)
	if err != nil {
		t.Fatal(err)
	}
	var notices []store.SessionInboxItem
	for _, item := range items {
		if item.InputSource != nil && item.InputSource.Kind == "foundry_notice" && item.InputSource.NoticeKind == store.NoticeKindItemHandover {
			notices = append(notices, item)
		}
	}
	return notices
}

// The holder of an item whose conversation a break moved on from (DEV-336)
// takes the item's signals in the part that goes on, not in the part it left.
func TestItemSignalsFollowTheHolderIntoTheBreakNextPart(t *testing.T) {
	t.Parallel()
	f := newDigestFixture(t)
	ctx := context.Background()
	agent := defaultAssistantOf(t, f.server, f.aliceID)
	item := addConversationItem(t, f, agent, f.aliceID, "回复猎头", store.PersonalAgentItemOwnerPerson)
	conversation := s2ItemRun(t, f, agent, "m-item-1", "我想先回复猎头", item.ID)
	if got, err := f.db.GetPersonalAgentItem(ctx, agent.ID, item.ID); err != nil || got.HolderSessionID != conversation.ID {
		t.Fatalf("holder = %+v %v, want the item's conversation %s", got.HolderSessionID, err, conversation.ID)
	}
	helper := s2Helper(t, f, agent, conversation.ID, item.ID, "check the recruiter thread")
	next := s2Session(t, f, agent, "continue the recruiter thread")
	if _, err := f.db.RecordConversationBreak(ctx, store.ConversationBreak{SessionID: conversation.ID, AssistantID: agent.ID, Reason: "idle", NextSessionID: next.ID}); err != nil {
		t.Fatal(err)
	}
	child, err := f.db.GetAgentSessionSummary(ctx, helper.ID)
	if err != nil {
		t.Fatal(err)
	}
	if target := f.server.assistant.SignalTarget(ctx, child, "", true); target.SessionID != next.ID || target.Via != assistant.SignalViaHolder || !target.TookOver {
		t.Fatalf("signal target = %+v, want the holder's next part %s", target, next.ID)
	}
	ref := store.PersonalAgentItemRef{AssistantID: agent.ID, ItemID: item.ID}
	if target := f.server.assistant.ItemSignalTarget(ctx, ref); target.SessionID != next.ID || target.Via != assistant.SignalViaHolder || !target.TookOver {
		t.Fatalf("queued signal target = %+v, want the holder's next part %s", target, next.ID)
	}
}

// With no non-home holder, an item's signal of no turn the home sent (here a
// supervision fact) never falls back to the home conversation (DEV-357): it
// queues on the item with NeedsItemConversation set so the item's own
// conversation takes it, never polluting Home.
func TestItemSignalWithoutHolderSkipsItemConversations(t *testing.T) {
	t.Parallel()
	f := newDigestFixture(t)
	ctx := context.Background()
	agent := defaultAssistantOf(t, f.server, f.aliceID)
	home := s2ItemRun(t, f, agent, "m-home-1", "今天有什么安排", "")
	recruiters := addConversationItem(t, f, agent, f.aliceID, "回复猎头", store.PersonalAgentItemOwnerPerson)
	s2ItemRun(t, f, agent, "m-item-1", "我想先回复猎头", recruiters.ID)
	report := addConversationItem(t, f, agent, f.aliceID, "整理周报", store.PersonalAgentItemOwnerAssistant)
	helper := s2Helper(t, f, agent, home.ID, report.ID, "collect the weekly report")
	child, err := f.db.GetAgentSessionSummary(ctx, helper.ID)
	if err != nil {
		t.Fatal(err)
	}
	target := f.server.assistant.SignalTarget(ctx, child, "", false)
	if target.SessionID != "" || !target.Queued() || !target.NeedsItemConversation {
		t.Fatalf("signal target = %+v, want queued with NeedsItemConversation (never home %s)", target, home.ID)
	}
}

// Claiming an item hands the item over to a live non-home holder with a notice
// of fact; an archived holder or the assistant's home conversation hears
// nothing (DEV-340, DEV-357).
func TestItemHandoverNoticeReachesOnlyALiveOldHolder(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name       string
		inHome     bool
		archive    bool
		wantNotice bool
	}{
		{name: "a live workspace holder hears it", wantNotice: true},
		{name: "a live home holder hears nothing", inHome: true},
		{name: "an archived holder hears nothing", archive: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newDigestFixture(t)
			ctx := context.Background()
			agent := defaultAssistantOf(t, f.server, f.aliceID)
			item := addConversationItem(t, f, agent, f.aliceID, "回复猎头", store.PersonalAgentItemOwnerPerson)
			var old store.AgentSession
			if tc.inHome {
				old = s2Session(t, f, agent, "follow the recruiter reply")
			} else {
				var err error
				old, err = f.db.CreateAgentSession(ctx, store.CreateAgentSessionInput{
					CreatedByUserID: f.aliceID, WorkspaceID: "ws_budget", AgentID: "agent_budget", Provider: "claude",
					Prompt: "follow the recruiter reply", Source: "chat",
				})
				if err != nil {
					t.Fatal(err)
				}
			}
			if _, _, err := f.db.ClaimPersonalAgentItem(ctx, store.PersonalAgentActorPerson, agent.ID, item.ID, old.ID); err != nil {
				t.Fatal(err)
			}
			if tc.archive {
				archiveSession(t, f.server, old)
			}
			conversation := s2ItemRun(t, f, agent, "m-item-1", "我想先回复猎头", item.ID)
			notices := s2HandoverNotices(t, f, old.ID)
			if !tc.wantNotice {
				if len(notices) != 0 {
					t.Fatalf("holder got %d handover notices, want 0", len(notices))
				}
				return
			}
			if len(notices) != 1 || notices[0].SenderSessionID != conversation.ID || !strings.Contains(notices[0].Prompt, "改由另一段对话跟进") {
				t.Fatalf("old holder's handover notices = %+v, want one from %s", notices, conversation.ID)
			}
		})
	}
}

// An item's conversation that a break moved on from is not handed the item
// over: its next part takes the item, and the part it left hears nothing.
func TestItemConversationBreakDoesNotNoticeItsOwnPreviousPart(t *testing.T) {
	t.Parallel()
	f := newDigestFixture(t)
	ctx := context.Background()
	agent := defaultAssistantOf(t, f.server, f.aliceID)
	item := addConversationItem(t, f, agent, f.aliceID, "回复猎头", store.PersonalAgentItemOwnerPerson)
	first := s2ItemRun(t, f, agent, "m-item-1", "我想先回复猎头", item.ID)
	if _, err := f.db.FailAgentSession(ctx, first.ID, "upstream unavailable"); err != nil {
		t.Fatal(err)
	}
	second := s2ItemRun(t, f, agent, "m-item-2", "再看看这条", item.ID)
	if second.ID == first.ID {
		t.Fatal("the failed part was continued instead of broken from")
	}
	if got, err := f.db.GetPersonalAgentItem(ctx, agent.ID, item.ID); err != nil || got.HolderSessionID != second.ID {
		t.Fatalf("holder = %+v %v, want the next part %s", got.HolderSessionID, err, second.ID)
	}
	if notices := s2HandoverNotices(t, f, first.ID); len(notices) != 0 {
		t.Fatalf("the part the break left got %d handover notices", len(notices))
	}
}
