package httpapi

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/personalagent/assistant"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

func TestAssistantInboxCapturesWithoutDeviceAndDoesNotDispatch(t *testing.T) {
	t.Parallel()
	f := newAssistantFixture(t) // registered device, no live daemon connection
	ctx := context.Background()
	agent := defaultAssistantOf(t, f.server, f.aliceID)
	input := store.PersonalAgentInboxCapture{MessageID: "web-request-1", Text: "记下两个方向，先不要执行"}
	entry, err := f.server.assistant.CaptureInbox(ctx, agent, "web", input)
	if err != nil || entry.Status != "pending" {
		t.Fatalf("capture: %+v %v", entry, err)
	}
	again, err := f.server.assistant.CaptureInbox(ctx, agent, "web", input)
	if err != nil || again.ID != entry.ID {
		t.Fatalf("duplicate capture: %+v %v", again, err)
	}
	before, _ := f.server.store.ListAgentSessionSummaries(ctx, "ws_pa")
	f.server.assistant.DrainInbox(ctx)
	saved, err := f.server.store.GetPersonalAgentInbox(ctx, agent.ID, entry.ID)
	if err != nil || saved.Status != "waiting" || saved.WaitingReason != "device_offline" || saved.SessionID != "" {
		t.Fatalf("offline receipt: %+v %v", saved, err)
	}
	after, _ := f.server.store.ListAgentSessionSummaries(ctx, "ws_pa")
	if len(after) != len(before) {
		t.Fatal("capture created work while offline")
	}
	input.Text = "different message"
	if _, err := f.server.assistant.CaptureInbox(ctx, agent, "web", input); !errors.Is(err, store.ErrIdempotencyConflict) {
		t.Fatalf("reused message ID: %v", err)
	}
}

// A web message's files reach its turn, as a chat's do, including a message
// that is only its files.
func TestAssistantInboxDeliversWebAttachmentsWithTheTurn(t *testing.T) {
	t.Parallel()
	f := newDigestFixture(t)
	ctx := context.Background()
	agent := defaultAssistantOf(t, f.server, f.aliceID)
	files := []store.ChatAttachment{
		{ID: "att_1", Name: "photo.png", Path: "inbox/photo.png", MIMEType: "image/png", Size: 12, Kind: "image"},
		{ID: "att_2", Name: "notes.txt", Path: "inbox/notes.txt", MIMEType: "text/plain", Size: 4, Kind: "file"},
	}
	entry, err := f.server.assistant.CaptureInbox(ctx, agent, "web",
		store.PersonalAgentInboxCapture{MessageID: "with-files", Attachments: files})
	if err != nil || len(entry.Attachments) != 2 {
		t.Fatalf("capture with files: %+v %v", entry, err)
	}
	f.server.assistant.DrainInbox(ctx)
	run := f.daemon.nextChatRun()
	if run.Session.Input.ID != entry.InputID || len(run.Session.Input.Attachments) != 2 ||
		run.Session.Input.Attachments[1].Name != "notes.txt" {
		t.Fatalf("turn input = %+v", run.Session.Input)
	}
	delivered, _ := f.server.store.GetPersonalAgentInbox(ctx, agent.ID, entry.ID)
	if delivered.Status != "delivered" || len(delivered.Attachments) != 2 {
		t.Fatalf("delivered receipt = %+v", delivered)
	}
}

func TestAssistantInboxReconcilesLostReceiptAndContinuesConversation(t *testing.T) {
	t.Parallel()
	f := newDigestFixture(t)
	ctx := context.Background()
	agent := defaultAssistantOf(t, f.server, f.aliceID)
	entry, err := f.server.assistant.CaptureInbox(ctx, agent, "web",
		store.PersonalAgentInboxCapture{MessageID: "first", Text: "请记下研究导出格式，不要实施"})
	if err != nil {
		t.Fatal(err)
	}
	f.server.assistant.DrainInbox(ctx)
	run := f.daemon.nextChatRun()
	if run.Session.Input.ID != entry.InputID || run.Session.Input.Prompt == "" {
		t.Fatalf("wrong durable input: %+v", run.Session)
	}
	delivered, _ := f.server.store.GetPersonalAgentInbox(ctx, agent.ID, entry.ID)
	if delivered.Status != "delivered" || delivered.SessionID != run.Session.ID {
		t.Fatalf("no dispatch receipt: %+v", delivered)
	}
	// Simulate a committed session whose delivery acknowledgement was lost.
	// The stable input lookup, not another CreateAgentSession, recovers it.
	delivered.Status, delivered.LeaseUntil = "dispatching", ""
	delivered, err = f.server.store.SavePersonalAgentInbox(ctx, delivered)
	if err != nil {
		t.Fatal(err)
	}
	before, _ := f.db.ListAgentSessionSummaries(ctx, "ws_pa")
	f.server.assistant.DrainInbox(ctx)
	after, _ := f.db.ListAgentSessionSummaries(ctx, "ws_pa")
	recovered, _ := f.server.store.GetPersonalAgentInbox(ctx, agent.ID, entry.ID)
	if len(before) != len(after) || recovered.Status != "delivered" || recovered.SessionID != run.Session.ID {
		t.Fatalf("lost receipt duplicated work: %+v", recovered)
	}
	f.daemon.complete(run.Session, "已记下，没有开始执行。")
	waitForStatus(t, f.db, run.Session.ID, "completed")
	next, err := f.server.assistant.CaptureInbox(ctx, agent, "web",
		store.PersonalAgentInboxCapture{MessageID: "second", Text: "补充：只比较 CSV 和 JSON"})
	if err != nil {
		t.Fatal(err)
	}
	f.server.assistant.DrainInbox(ctx)
	continued := f.daemon.nextChatRun()
	if continued.Session.ID != run.Session.ID || continued.Session.Input.ID != next.InputID {
		t.Fatalf("follow-up lost the conversation: old=%s new=%+v", run.Session.ID, continued.Session)
	}
}

func TestAssistantInboxDispatchBudget(t *testing.T) {
	t.Parallel()
	for _, scenario := range []string{"slow", "transient", "failed"} {
		t.Run(scenario, func(t *testing.T) {
			t.Parallel()
			f := newDigestFixture(t)
			ctx := context.Background()
			agent := defaultAssistantOf(t, f.server, f.aliceID)
			entry, err := f.server.assistant.CaptureInbox(ctx, agent, "web", store.PersonalAgentInboxCapture{
				MessageID: "dispatch budget test", Text: "Read the notes",
			})
			if err != nil {
				t.Fatal(err)
			}
			attempts := installDispatchPreparation(t, f, entry.InputID, scenario)
			f.server.assistant.DrainInbox(ctx)
			got, err := f.db.GetPersonalAgentInbox(ctx, agent.ID, entry.ID)
			if err != nil || got.Status != "delivered" || got.SessionID == "" || got.LeaseUntil != "" {
				t.Fatalf("receipt after handoff = %+v, %v", got, err)
			}
			if scenario == "failed" {
				if *attempts != 2 || got.ResultStatus != "failed" || !strings.Contains(got.ResultError, "after retrying") {
					t.Fatalf("failed receipt after %d attempts = %+v", *attempts, got)
				}
				return
			}
			run := f.daemon.nextChatRun()
			if run.Session.ID != got.SessionID || run.Session.Input.ID != entry.InputID {
				t.Fatalf("worker received %+v, want original input %s", run.Session, entry.InputID)
			}
			want := 1
			if scenario == "transient" {
				want = 2
			}
			if *attempts != want {
				t.Fatalf("attempts = %d, want %d", *attempts, want)
			}
		})
	}
}

func installDispatchPreparation(t *testing.T, f digestFixture, inputID, scenario string) *int {
	t.Helper()
	runFor := f.server.hub.assistantRun
	attempts := new(int)
	f.server.hub.assistantRun = func(ctx context.Context, session store.AgentSession) (assistant.Run, bool, error) {
		if session.Input.ID != inputID {
			return runFor(ctx, session)
		}
		*attempts++
		if scenario == "failed" || scenario == "transient" && *attempts == 1 {
			return assistant.Run{}, false, errors.New("simulated device preparation failure")
		}
		if scenario == "slow" {
			timer := time.NewTimer(31 * time.Second)
			defer timer.Stop()
			select {
			case <-ctx.Done():
				return assistant.Run{}, false, ctx.Err()
			case <-timer.C:
			}
		}
		return runFor(ctx, session)
	}
	return attempts
}
