package httpapi

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/sessions"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// deviceWaitNotices are the session's notices that it waits for its
// offline device.
func deviceWaitNotices(t *testing.T, backing store.Store, sessionID string) []store.AgentSessionEvent {
	t.Helper()
	full, err := backing.GetAgentSession(context.Background(), sessionID)
	if err != nil {
		t.Fatal(err)
	}
	found := []store.AgentSessionEvent{}
	for _, event := range full.Events {
		if strings.HasSuffix(event.ID, "_waiting_for_device_online") {
			found = append(found, event)
		}
	}
	return found
}

// Work sent to an offline device is accepted and waits, saying so; when
// the device connects, it starts in the order it was sent: a follow-up
// queued between two new chats starts between them, though its session is
// the oldest.
func TestWorkForAnOfflineDeviceWaitsAndStartsInOrder(t *testing.T) {
	t.Parallel()
	backing := newEmptyTestStore(t)
	ctx := context.Background()
	registerQueueDevice(t, backing, "claude")
	earlier, err := backing.CreateAgentSession(ctx, store.CreateAgentSessionInput{
		WorkspaceID: "ws_queue", AgentID: "agent_queue", Provider: "claude", Prompt: "an earlier chat", Source: "chat",
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := backing.StartAgentSession(ctx, earlier.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := backing.CompleteAgentSession(ctx, earlier.ID, "done", "native_earlier"); err != nil {
		t.Fatal(err)
	}
	server := NewServer(backing)
	live := serveForTest(t, server)
	start := func(prompt string) store.AgentSession {
		t.Helper()
		session, err := server.sessionService.Start(ctx, store.CreateAgentSessionInput{
			WorkspaceID: "ws_queue", AgentID: "agent_queue", Provider: "claude", Prompt: prompt, Source: "chat",
		})
		if err != nil || session.Status != "queued" {
			t.Fatalf("new chat for the offline device: %s %v", session.Status, err)
		}
		return session
	}

	first := start("first")
	time.Sleep(5 * time.Millisecond)
	followUp, err := server.sessionService.Send(ctx, earlier.ID, store.SendAgentSessionInput{Prompt: "second"}, nil)
	if err != nil || followUp.Status != "queued" {
		t.Fatalf("follow-up for the offline device: %s %v", followUp.Status, err)
	}
	time.Sleep(5 * time.Millisecond)
	third := start("third")

	notices := deviceWaitNotices(t, backing, first.ID)
	if len(notices) != 1 || notices[0].Label != store.EventLabelDeviceWait || notices[0].Level != "warning" ||
		notices[0].Detail != "Queue Device is offline. This waits and starts by itself when it is back online; it fails if it stays offline for 24 h." {
		t.Fatalf("notices = %+v", notices)
	}
	if got := deviceWaitNotices(t, backing, earlier.ID); len(got) != 1 || !strings.Contains(got[0].ID, followUp.Input.ID) {
		t.Fatalf("follow-up notices = %+v", got)
	}
	if note := server.sessionService.DeviceWaitNote(ctx, first); !strings.Contains(note, "starts by itself") || !strings.Contains(note, "do not send it again") {
		t.Fatalf("note for the agent = %q", note)
	}

	daemon := connectQueueDaemon(t, live.URL, "dev_queue", "ws_queue", "claude", []string{})
	runs := daemon.waitForRuns(3)
	order := []string{runs[0].Input.Prompt, runs[1].Input.Prompt, runs[2].Input.Prompt}
	if order[0] != "first" || order[1] != "second" || order[2] != "third" {
		t.Fatalf("started in order %v", order)
	}
	if runs[0].ID != first.ID || runs[1].ID != earlier.ID || runs[2].ID != third.ID {
		t.Fatalf("started %s %s %s", runs[0].ID, runs[1].ID, runs[2].ID)
	}
	time.Sleep(100 * time.Millisecond)
	if len(daemon.dispatched()) != 3 {
		t.Fatalf("each waiting input is sent once: %d runs", len(daemon.dispatched()))
	}
}

// Work that waits longer than sessions.OfflineWaitLimit fails with the reason;
// until then, and once its device is back, it waits.
func TestWorkWaitingTooLongForItsDeviceFails(t *testing.T) {
	t.Parallel()
	backing := newEmptyTestStore(t)
	ctx := context.Background()
	registerQueueDevice(t, backing, "claude")
	server := NewServer(backing)
	session, err := server.sessionService.Start(ctx, store.CreateAgentSessionInput{
		WorkspaceID: "ws_queue", AgentID: "agent_queue", Provider: "claude", Prompt: "hello", Source: "chat",
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := server.sessionService.ExpireDeviceWaits(ctx, time.Now().Add(sessions.OfflineWaitLimit-time.Minute)); err != nil {
		t.Fatal(err)
	}
	if current, _ := backing.GetAgentSessionSummary(ctx, session.ID); current.Status != "queued" {
		t.Fatalf("expired early: %s", current.Status)
	}
	if err := server.sessionService.ExpireDeviceWaits(ctx, time.Now().Add(sessions.OfflineWaitLimit+time.Minute)); err != nil {
		t.Fatal(err)
	}
	current, err := backing.GetAgentSessionSummary(ctx, session.ID)
	if err != nil || current.Status != "failed" ||
		current.Error != "Queue Device stayed offline for 24 h, so this was not started. Send it again once Queue Device is back online." {
		t.Fatalf("after the limit: %s %q %v", current.Status, current.Error, err)
	}
}

// Waiting work is canceled on the server alone, and is not sent when its
// device comes back.
func TestCancelWorkWaitingForItsDevice(t *testing.T) {
	t.Parallel()
	backing := newEmptyTestStore(t)
	ctx := context.Background()
	registerQueueDevice(t, backing, "claude")
	server := NewServer(backing)
	live := serveForTest(t, server)
	session, err := server.sessionService.Start(ctx, store.CreateAgentSessionInput{
		WorkspaceID: "ws_queue", AgentID: "agent_queue", Provider: "claude", Prompt: "never mind", Source: "chat",
	})
	if err != nil {
		t.Fatal(err)
	}
	canceled, err := server.sessionService.Cancel(ctx, session.ID, "")
	if err != nil || canceled.Status != "canceled" {
		t.Fatalf("cancel waiting work: %s %v", canceled.Status, err)
	}
	daemon := connectQueueDaemon(t, live.URL, "dev_queue", "ws_queue", "claude", []string{})
	time.Sleep(200 * time.Millisecond)
	if runs := daemon.dispatched(); len(runs) != 0 {
		t.Fatalf("canceled work was sent: %+v", runs)
	}
}

// An offline assistant dispatch persists its item/operation without inventing a
// queued native session. Repeated tool calls keep the same intent and receipt.
func TestAssistantHelperForAnOfflineComputerWaits(t *testing.T) {
	t.Parallel()
	f := newAssistantFixture(t)
	ctx := context.Background()
	agent := defaultAssistantOf(t, f.server, f.aliceID)
	items := f.server.store.(store.PersonalAgentListStore)
	item, err := items.AddPersonalAgentItem(ctx, store.PersonalAgentActorAssistant, store.PersonalAgentListItem{AssistantID: agent.ID, UserID: f.aliceID, Text: "tidy the synthetic photos", HomeWorkspaceID: "ws_alice", Plan: &store.PersonalAgentItemPlan{Mode: "execute", Progress: "ready"}})
	if err != nil {
		t.Fatal(err)
	}
	arguments := map[string]any{"itemId": item.ID, "intentRevision": item.IntentRevision, "stepKey": "tidy", "workspaceId": "ws_alice", "prompt": "tidy the synthetic photos", "taskType": " Photo  Sorting "}
	text, failed := f.tool(t, f.token, "dispatch_item", arguments)
	var received struct {
		store.PersonalAgentOperation
		Helper helperPreview `json:"helper"`
	}
	if failed || json.Unmarshal([]byte(text), &received) != nil || received.Binding == nil ||
		received.Binding.Reason != "inherited" || received.TaskType != "photo-sorting" || received.Helper.Runtime != f.conversation.Provider || received.Helper.Reason != "inherited" {
		t.Fatalf("capture: %s", text)
	}
	op, err := f.server.store.GetPersonalAgentOperation(ctx, agent.ID, received.ID)
	if err != nil {
		t.Fatal(err)
	}
	f.server.assistant.DeliverOperation(ctx, op)
	waiting, err := f.server.store.GetPersonalAgentOperation(ctx, agent.ID, op.ID)
	if err != nil || waiting.Status != "waiting" || waiting.Reason != "device_offline" || waiting.SessionID != "" {
		t.Fatalf("offline receipt: %+v %v", waiting, err)
	}
	arguments["taskType"] = "photo-sorting"
	text, failed = f.tool(t, f.token, "dispatch_item", arguments)
	var replay store.PersonalAgentOperation
	if failed || json.Unmarshal([]byte(text), &replay) != nil || replay.ID != op.ID || replay.Binding == nil || *replay.Binding != *op.Binding {
		t.Fatalf("duplicate dispatch: %s", text)
	}
	recorder := doAuthCall(t, f.handler, f.as(f.alice, http.MethodGet, "/api/personal-agent/operations", ""))
	var visible []store.PersonalAgentOperation
	if recorder.Code != http.StatusOK || json.Unmarshal(recorder.Body.Bytes(), &visible) != nil || len(visible) != 1 || visible[0].Reason != "device_offline" {
		t.Fatalf("visible waiting work: %d %s", recorder.Code, recorder.Body.String())
	}
	listed := doAuthCall(t, f.handler, f.as(f.alice, http.MethodGet, "/api/personal-agent/operations?view=list", ""))
	var summaries []map[string]any
	if listed.Code != http.StatusOK || json.Unmarshal(listed.Body.Bytes(), &summaries) != nil || len(summaries) != 1 ||
		summaries[0]["reason"] != "device_offline" || summaries[0]["sessionId"] != nil || listed.Header().Get("ETag") == "" {
		t.Fatalf("operations list view: %d %s", listed.Code, listed.Body.String())
	}
	for _, name := range []string{"prompt", "binding"} {
		if _, present := summaries[0][name]; present {
			t.Fatalf("the list view carries %s: %s", name, listed.Body.String())
		}
	}
	// The same helper can start directly through the generic create_session
	// path; its session waits for the offline computer like any other.
	text, failed = f.tool(t, f.token, "create_session", map[string]any{"workspaceId": "ws_alice", "prompt": "tidy directly"})
	if failed || !strings.Contains(text, "waitingForDevice") {
		t.Fatalf("assistant create_session for the offline computer: %s", text)
	}
}
