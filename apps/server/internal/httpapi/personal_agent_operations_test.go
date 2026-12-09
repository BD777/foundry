package httpapi

import (
	"context"
	"encoding/json"
	"fmt"
	"slices"
	"testing"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/personalagent/flow"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

func TestAssistantOperationDispatchAndLostReceipt(t *testing.T) {
	t.Parallel()
	f := newDigestFixture(t)
	ctx := context.Background()
	agent := defaultAssistantOf(t, f.server, f.aliceID)
	parent, err := f.db.CreateAgentSession(ctx, store.CreateAgentSessionInput{CreatedByUserID: f.aliceID, WorkspaceID: "ws_pa", AgentID: "agent_pa", Prompt: "Compare export formats"})
	if err != nil {
		t.Fatal(err)
	}
	item, err := f.db.AddPersonalAgentItem(ctx, store.PersonalAgentActorAssistant, store.PersonalAgentListItem{AssistantID: agent.ID, UserID: f.aliceID, Text: "Compare formats", HomeWorkspaceID: "ws_budget", Plan: &store.PersonalAgentItemPlan{Mode: "execute", Progress: "ready"}})
	if err != nil {
		t.Fatal(err)
	}
	op, err := f.server.store.CapturePersonalAgentOperation(ctx, store.PersonalAgentOperation{ID: "paop_test", AssistantID: agent.ID, UserID: f.aliceID, ItemID: item.ID, IntentRevision: item.IntentRevision, StepKey: "compare", WorkspaceID: "ws_budget", SourceSessionID: parent.ID, InputID: flow.InputID("paop_test"), Prompt: "Compare formats and report sources", RequestHash: "hash"})
	if err != nil {
		t.Fatal(err)
	}
	f.server.assistant.DeliverOperation(ctx, op)
	saved, err := f.server.store.GetPersonalAgentOperation(ctx, agent.ID, op.ID)
	if err != nil || saved.Status != "delivered" {
		t.Fatalf("dispatch: %+v %v", saved, err)
	}
	run := f.daemon.nextChatRun()
	if run.Session.Input.ID != op.InputID || run.Session.WorkspaceID != "ws_budget" {
		t.Fatalf("wrong run: %+v", run.Session)
	}
	if run.Session.Title != item.Text {
		t.Fatalf("execution title exposed control metadata: %q", run.Session.Title)
	}
	// A stale dispatcher attempts the same operation again; it sees the native receipt.
	f.server.assistant.DeliverOperation(ctx, op)
	sessions, _ := f.db.ListAgentSessionSummaries(ctx, "ws_budget")
	if len(sessions) != 1 {
		t.Fatalf("duplicate executions: %d", len(sessions))
	}
	f.daemon.complete(run.Session, "Comparison prepared; review the source evidence")
	waitForStatus(t, f.db, run.Session.ID, "completed")
	saved, _ = f.server.store.GetPersonalAgentOperation(ctx, agent.ID, op.ID)
	f.server.assistant.DeliverOperation(ctx, saved)
	saved, _ = f.server.store.GetPersonalAgentOperation(ctx, agent.ID, op.ID)
	if saved.Status != "review" {
		t.Fatalf("missing review: %+v", saved)
	}
	actual, _ := f.db.GetPersonalAgentItem(ctx, agent.ID, item.ID)
	page, _ := f.db.ListPersonalAgentItemPage(ctx, agent.ID, store.PersonalAgentItemFilter{})
	if actual.Status != "open" || actual.IntentRevision != item.IntentRevision || len(actual.Plan.WorkRefs) != 1 || actual.Plan.Progress != "review" || len(page.Helpers[item.ID]) == 0 {
		t.Fatalf("bad item projection: %+v", actual)
	}
	snapshot, err := f.server.store.GetPersonalAgentRunSnapshot(ctx, agent.ID, flow.Key("parun", f.aliceID, op.ID))
	if err != nil || snapshot.SessionID != run.Session.ID {
		t.Fatalf("missing snapshot binding: %+v %v", snapshot, err)
	}
}

func TestAssistantOperationAdoptsExistingOwnerWithoutDuplicateTasks(t *testing.T) {
	t.Parallel()
	f := newDigestFixture(t)
	ctx := context.Background()
	agent := defaultAssistantOf(t, f.server, f.aliceID)
	parent, e := f.db.CreateAgentSession(ctx, store.CreateAgentSessionInput{CreatedByUserID: f.aliceID, WorkspaceID: "ws_pa", AgentID: "agent_pa", Prompt: "Continue the synthetic comparison"})
	if e != nil {
		t.Fatal(e)
	}
	owner, e := f.db.CreateAgentSession(ctx, store.CreateAgentSessionInput{CreatedByUserID: f.aliceID, WorkspaceID: "ws_budget", AgentID: "agent_budget", Prompt: "Existing comparison"})
	if e != nil {
		t.Fatal(e)
	}
	_, _ = f.db.CompleteAgentSession(ctx, owner.ID, "Ready for another step", "")
	item, e := f.db.AddPersonalAgentItem(ctx, store.PersonalAgentActorAssistant, store.PersonalAgentListItem{AssistantID: agent.ID, UserID: f.aliceID, Text: "Continue comparison", HomeWorkspaceID: "ws_budget", Plan: &store.PersonalAgentItemPlan{Mode: "execute", Progress: "ready"}})
	if e != nil {
		t.Fatal(e)
	}
	op, e := f.server.store.CapturePersonalAgentOperation(ctx, store.PersonalAgentOperation{ID: "continue-existing", AssistantID: agent.ID, UserID: f.aliceID, ItemID: item.ID, IntentRevision: item.IntentRevision, StepKey: "next", WorkspaceID: "ws_budget", SourceSessionID: parent.ID, TargetSessionID: owner.ID, InputID: flow.InputID("continue-existing"), Prompt: "Continue with the agreed comparison", RequestHash: "request"})
	if e != nil {
		t.Fatal(e)
	}
	f.server.assistant.DeliverOperation(ctx, op)
	run := f.daemon.nextChatRun()
	if run.Session.ID != owner.ID {
		t.Fatal("existing owner replaced")
	}
	saved, _ := f.server.store.GetPersonalAgentOperation(ctx, agent.ID, op.ID)
	f.server.assistant.DeliverOperation(ctx, saved)
	tasks, e := f.db.ListPersonalAgentTasks(ctx, agent.ID, nil)
	if e != nil || len(tasks) != 1 || tasks[0].SessionID != owner.ID {
		t.Fatalf("task tracking duplicated %+v %v", tasks, e)
	}
	f.daemon.complete(run.Session, "Comparison is ready for review")
	waitForStatus(t, f.db, owner.ID, "completed")
	// The session's end is stored before its reactions run (the task
	// follows it there): wait for the task, not only the session.
	deadline := time.Now().Add(5 * time.Second)
	for {
		tasks, _ = f.db.ListPersonalAgentTasks(ctx, agent.ID, nil)
		if len(tasks) == 1 && tasks[0].Status == store.PersonalAgentTaskDone {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("unparented existing owner completion not followed: %+v", tasks)
		}
		time.Sleep(10 * time.Millisecond)
	}
	saved, _ = f.server.store.GetPersonalAgentOperation(ctx, agent.ID, op.ID)
	f.server.assistant.DeliverOperation(ctx, saved)
	saved, _ = f.server.store.GetPersonalAgentOperation(ctx, agent.ID, op.ID)
	if saved.Status != "review" {
		t.Fatal("completion not projected", saved.Status)
	}
}

// Continuing a session keeps that session's own account and model (§f-4):
// only a new helper runs on the work-it-hands-off choice.
func TestAssistantContinuedSessionKeepsItsOwnModel(t *testing.T) {
	t.Parallel()
	f := newDigestFixture(t)
	ctx := context.Background()
	agent, e := f.db.GetPersonalAgent(ctx, f.aliceID)
	if e != nil {
		t.Fatal(e)
	}
	agent.Settings.RoleOverrides = map[string]store.PersonalAgentRunPreference{"executor": {ProfileID: "device_default", Model: "helper-model"}}
	if _, e = f.db.SavePersonalAgentSettings(ctx, agent.ID, agent.Settings); e != nil {
		t.Fatal(e)
	}
	parent, e := f.db.CreateAgentSession(ctx, store.CreateAgentSessionInput{CreatedByUserID: f.aliceID, WorkspaceID: "ws_pa", AgentID: "agent_pa", Prompt: "Continue the synthetic comparison"})
	if e != nil {
		t.Fatal(e)
	}
	owner, e := f.db.CreateAgentSession(ctx, store.CreateAgentSessionInput{CreatedByUserID: f.aliceID, WorkspaceID: "ws_budget", AgentID: "agent_budget", Model: "owner-model", Prompt: "Existing comparison"})
	if e != nil {
		t.Fatal(e)
	}
	_, _ = f.db.CompleteAgentSession(ctx, owner.ID, "Ready for another step", "")
	item, e := f.db.AddPersonalAgentItem(ctx, store.PersonalAgentActorAssistant, store.PersonalAgentListItem{AssistantID: agent.ID, UserID: f.aliceID, Text: "Continue comparison", HomeWorkspaceID: "ws_budget", Plan: &store.PersonalAgentItemPlan{Mode: "execute", Progress: "ready"}})
	if e != nil {
		t.Fatal(e)
	}
	op, e := f.server.store.CapturePersonalAgentOperation(ctx, store.PersonalAgentOperation{ID: "continue-own-model", AssistantID: agent.ID, UserID: f.aliceID, ItemID: item.ID, IntentRevision: item.IntentRevision, StepKey: "next", WorkspaceID: "ws_budget", SourceSessionID: parent.ID, TargetSessionID: owner.ID, InputID: flow.InputID("continue-own-model"), Prompt: "Continue", RequestHash: "request"})
	if e != nil {
		t.Fatal(e)
	}
	f.server.assistant.DeliverOperation(ctx, op)
	saved, _ := f.server.store.GetPersonalAgentOperation(ctx, agent.ID, op.ID)
	if saved.Status != "delivered" {
		t.Fatalf("continuation waited: %+v", saved)
	}
	run := f.daemon.nextChatRun()
	if run.Session.ID != owner.ID || run.Session.Model != "owner-model" {
		t.Fatalf("continued on %s with model %q", run.Session.ID, run.Session.Model)
	}
	snapshot, e := f.server.store.GetPersonalAgentRunSnapshot(ctx, agent.ID, flow.Key("parun", f.aliceID, op.ID))
	if e != nil || snapshot.SelectionReason != "continued_session" || snapshot.Model != "owner-model" {
		t.Fatalf("snapshot: %+v %v", snapshot, e)
	}
}

func TestAssistantOperationDispatchBudget(t *testing.T) {
	t.Parallel()
	for _, scenario := range []string{"slow", "transient", "failed"} {
		t.Run(scenario, func(t *testing.T) {
			t.Parallel()
			f := newDigestFixture(t)
			ctx := context.Background()
			agent := defaultAssistantOf(t, f.server, f.aliceID)
			parent, err := f.db.CreateAgentSession(ctx, store.CreateAgentSessionInput{CreatedByUserID: f.aliceID, WorkspaceID: "ws_pa", AgentID: "agent_pa", Prompt: "Compare export formats"})
			if err != nil {
				t.Fatal(err)
			}
			item, err := f.db.AddPersonalAgentItem(ctx, store.PersonalAgentActorAssistant, store.PersonalAgentListItem{AssistantID: agent.ID, UserID: f.aliceID, Text: "Compare formats", HomeWorkspaceID: "ws_budget", Plan: &store.PersonalAgentItemPlan{Mode: "execute", Progress: "ready"}})
			if err != nil {
				t.Fatal(err)
			}
			op, err := f.server.store.CapturePersonalAgentOperation(ctx, store.PersonalAgentOperation{ID: "paop_test", AssistantID: agent.ID, UserID: f.aliceID, ItemID: item.ID, IntentRevision: item.IntentRevision, StepKey: "compare", WorkspaceID: "ws_budget", SourceSessionID: parent.ID, InputID: flow.InputID("paop_test"), Prompt: "Compare formats and report sources", RequestHash: "hash"})
			if err != nil {
				t.Fatal(err)
			}

			attempts := installDispatchPreparation(t, f, op.InputID, scenario)
			f.server.assistant.DeliverOperation(ctx, op)
			got, err := f.db.GetPersonalAgentOperation(ctx, agent.ID, op.ID)
			if err != nil || got.SessionID == "" {
				t.Fatalf("operation receipt = %+v, %v", got, err)
			}
			if scenario == "failed" {
				if *attempts != 2 || got.Status != "failed" || got.Reason != "execution_failed" || got.LeaseUntil != "" {
					t.Fatalf("failed operation after %d attempts = %+v", *attempts, got)
				}
				return
			}
			if got.Status != "delivered" {
				t.Fatalf("operation not delivered: %+v", got)
			}
			// The assistant's own runs may reach the device while this
			// one's preparation is slow: wait for the operation's input.
			run := f.daemon.nextRunWithInput(op.InputID)
			if run.Session.ID != got.SessionID {
				t.Fatalf("worker got the operation's input in another session: %+v", run.Session)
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

func TestAssistantOperationsShareWorkspaceAndListActiveTurns(t *testing.T) {
	t.Parallel()
	f := newDigestFixture(t)
	ctx := context.Background()
	agent := defaultAssistantOf(t, f.server, f.aliceID)

	createItem := func(title string) store.PersonalAgentListItem {
		t.Helper()
		item, err := f.db.AddPersonalAgentItem(ctx, store.PersonalAgentActorAssistant, store.PersonalAgentListItem{
			AssistantID: agent.ID, UserID: f.aliceID, Text: title, HomeWorkspaceID: "ws_budget",
			Plan: &store.PersonalAgentItemPlan{Mode: "execute", Progress: "ready"},
		})
		if err != nil {
			t.Fatal(err)
		}
		return item
	}
	first, second := createItem("Edit the export"), createItem("Edit the import")
	firstChat := s2ItemRun(t, f, agent, "dev377-first", "Work on the export", first.ID)
	secondChat := s2ItemRun(t, f, agent, "dev377-second", "Work on the import", second.ID)
	deliver := func(item store.PersonalAgentListItem, chat store.AgentSession, oldReason string) store.AgentSession {
		t.Helper()
		id := "paop_" + item.ID
		op, err := f.db.CapturePersonalAgentOperation(ctx, store.PersonalAgentOperation{
			ID: id, AssistantID: agent.ID, UserID: f.aliceID, ItemID: item.ID, IntentRevision: item.IntentRevision,
			StepKey: "edit", WorkspaceID: "ws_budget", SourceSessionID: chat.ID, InputID: flow.InputID(id),
			Prompt: item.Text, RequestHash: id,
		})
		if err != nil {
			t.Fatal(err)
		}
		if oldReason != "" {
			op.Status, op.Reason = "waiting", oldReason
			if _, err := f.db.SavePersonalAgentOperation(ctx, op); err != nil {
				t.Fatal(err)
			}
			due, err := f.db.DuePersonalAgentOperations(ctx, time.Now().UTC().Format(time.RFC3339Nano), 20)
			if err != nil {
				t.Fatal(err)
			}
			for _, pending := range due {
				if pending.ID == op.ID {
					f.server.assistant.DeliverOperation(ctx, pending)
				}
			}
		} else {
			f.server.assistant.DeliverOperation(ctx, op)
		}
		op, err = f.db.GetPersonalAgentOperation(ctx, agent.ID, id)
		if err != nil || op.Status != "delivered" || op.Reason != "" {
			t.Fatalf("operation not delivered: %+v, %v", op, err)
		}
		run := f.daemon.nextChatRun().Session
		if run.ID != op.SessionID || run.Input.Prompt != item.Text {
			t.Fatalf("unexpected run: %+v", run)
		}
		return run
	}

	firstRun := deliver(first, firstChat, "")
	recordFile := func(id, path, input, origin string) {
		t.Helper()
		err := f.db.AppendAgentSessionEvent(ctx, store.AgentSessionEvent{
			ID: id, SessionID: firstRun.ID, At: firstRun.Input.At, Level: "info", Label: "Recorded file",
			Metadata: &store.AgentSessionEventMetadata{SessionFile: &store.SessionFileRecord{
				Path: "/workspace/" + path, WorkspacePath: path, Origin: origin, Op: "created", InputID: input,
			}},
		})
		if err != nil {
			t.Fatal(err)
		}
	}
	want := []string{}
	for i := range 10 {
		path := fmt.Sprintf("export-%02d.go", i)
		recordFile(path, path, firstRun.Input.ID, "tool")
		if i < 8 {
			want = append(want, path)
		}
	}
	recordFile("export-again", want[0], firstRun.Input.ID, "tool")
	recordFile("older", "aaa-older.go", "old-input", "tool")
	recordFile("reference", "aaa-reference.go", firstRun.Input.ID, "reference")
	// A recorded wait from an earlier version uses the regular due delivery path.
	secondRun := deliver(second, secondChat, "workspace_writer_busy")
	complete, err := f.db.CreateAgentSession(ctx, store.CreateAgentSessionInput{
		CreatedByUserID: f.aliceID, WorkspaceID: "ws_budget", AgentID: "agent_budget", Prompt: "An idle chat",
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.db.CompleteAgentSession(ctx, complete.ID, "done", ""); err != nil {
		t.Fatal(err)
	}

	token, err := f.db.MintAgentSessionToken(ctx, secondChat.ID)
	if err != nil {
		t.Fatal(err)
	}
	call := mcpToolCaller(t, f.live.Config.Handler, token)
	found := map[string]mcpSessionItem{}
	cursor := ""
	for range 2 {
		raw, failed := call("list_sessions", map[string]any{"workspaceId": "ws_budget", "activeOnly": true, "limit": 1, "cursor": cursor})
		var page struct {
			Sessions   []mcpSessionItem
			NextCursor string
		}
		if failed || json.Unmarshal([]byte(raw), &page) != nil || len(page.Sessions) != 1 {
			t.Fatalf("active list: %s", raw)
		}
		found[page.Sessions[0].ID] = page.Sessions[0]
		cursor = page.NextCursor
	}
	firstFacts, secondFacts := found[firstRun.ID], found[secondRun.ID]
	if cursor != "" || firstFacts.ActiveTurn == nil || secondFacts.ActiveTurn == nil || firstFacts.Title != first.Text || secondFacts.Title != second.Text {
		t.Fatalf("expected both helpers active across two pages: %+v", found)
	}
	turn := firstFacts.ActiveTurn
	if turn.ItemID != first.ID || turn.ItemTitle != first.Text || turn.StartedAt == "" || turn.InputID != firstRun.Input.ID || !turn.MoreFiles || !slices.Equal(turn.FilesWritten, want) {
		t.Fatalf("wrong first helper facts: %+v", turn)
	}
	if turn := secondFacts.ActiveTurn; turn.ItemID != second.ID || turn.MoreFiles || len(turn.FilesWritten) != 0 {
		t.Fatalf("wrong second helper facts: %+v", turn)
	}
}
