package httpapi

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/feishu"
	"github.com/foundry-dev/foundry/apps/server/internal/personalagent"
	"github.com/foundry-dev/foundry/apps/server/internal/personalagent/assistant"
	"github.com/foundry-dev/foundry/apps/server/internal/personalagent/prompt"
	"github.com/foundry-dev/foundry/apps/server/internal/sessions"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
	"github.com/foundry-dev/foundry/apps/server/internal/workspacedigest"
)

// nextChatRun is the next run of a session that is not Foundry's own (a
// digest summary, naming a chat).
func (d *digestDaemon) nextChatRun() wsRunSessionPayload {
	d.t.Helper()
	for {
		if run := d.nextRun(); run.Session.Source != store.SessionSourceDigest && run.Session.Source != "naming" {
			return run
		}
	}
}

// nextRunWithInput is the next run of the input inputID; runs of other
// inputs that reach the device first are passed over.
func (d *digestDaemon) nextRunWithInput(inputID string) wsRunSessionPayload {
	d.t.Helper()
	for {
		if run := d.nextRun(); run.Session.Input.ID == inputID {
			return run
		}
	}
}

// Every run of the person's conversation with the assistant runs as the
// assistant, with its instructions, and its input carries Foundry's context
// for the turn after the person's words; the stored input stays theirs. A
// later run whose only news is the time and the work in progress has the
// same instructions byte for byte and no project index, which opened the
// conversation. A helper the assistant starts is an
// ordinary session.
func TestAssistantRunsCarryItsInstructionsAndTheTurnsContext(t *testing.T) {
	t.Parallel()
	f := newDigestFixture(t)
	ctx := context.Background()
	// Keep project inputs stable before comparing turns. The background intro
	// read can otherwise finish between dispatches and legitimately change
	// the assistant's instructions even though only turn state changed here.
	record := f.digest(t)
	if err := f.server.workspaceDigests().SetIntro(ctx, "ws_budget", record.FilesRev, "# Budget\n\nTracks the family's spending by month.\n\nRun `make`.\n"); err != nil {
		t.Fatal(err)
	}
	conversation, err := f.server.sessionService.CreateAndDispatch(ctx, store.CreateAgentSessionInput{
		CreatedByUserID: f.aliceID, WorkspaceID: "ws_pa", AgentID: "agent_pa", Provider: "claude", Prompt: "plan my week", Source: "chat",
	}, sessions.StartOptions{})
	if err != nil {
		t.Fatal(err)
	}
	first := f.daemon.nextChatRun()
	if first.Session.ID != conversation.ID || first.Session.Role != store.AgentSessionRolePersonalAgent {
		t.Fatalf("the conversation ran as %+v", first.Session)
	}
	// Its instructions are its folder's AGENTS.md, with the examples, the
	// project index and the embedded skills beside it; the index is a file
	// AGENTS.md points to, not part of AGENTS.md or of any turn.
	files := map[string]string{}
	for _, file := range first.PersonalAgentFiles {
		files[file.Path] = file.Content
	}
	// DEV-235 adds one summary file per project and their manifest under
	// .foundry/projects/, so the run carries those beside the instructions.
	wiringAgent, err := f.db.GetPersonalAgent(ctx, f.aliceID)
	if err != nil {
		t.Fatal(err)
	}
	projectFiles, err := f.server.assistant.ProjectFiles(ctx, wiringAgent)
	if err != nil {
		t.Fatal(err)
	}
	if len(files) != 4+len(prompt.AssistantSkills())+len(projectFiles) || !strings.HasPrefix(files["AGENTS.md"], prompt.ManagedBlockStart+"\nYou are ") ||
		strings.Contains(files["AGENTS.md"], "ws_budget") || !strings.Contains(files[prompt.ProjectIndexPath], "(ws_budget)") {
		t.Fatalf("the assistant's files: %+v", first.PersonalAgentFiles)
	}
	for _, file := range projectFiles {
		if _, ok := files[file.Path]; !ok {
			t.Fatalf("the assistant's files lack the project summary %s: %+v", file.Path, first.PersonalAgentFiles)
		}
	}
	if _, ok := files[prompt.ExamplesPath]; !ok {
		t.Fatalf("the assistant's files lack %s: %+v", prompt.ExamplesPath, first.PersonalAgentFiles)
	}
	// DEV-252 adds the upkeep facts file to every home run.
	if upkeep, ok := files[prompt.UpkeepPath]; !ok || !strings.HasPrefix(upkeep, "# Upkeep\n") {
		t.Fatalf("the assistant's files lack the upkeep facts: %+v", first.PersonalAgentFiles)
	}
	// The home's run loads only the home's instructions; a channel's own
	// files never come with it (DEV-251).
	if _, ok := files[prompt.ChannelClaudePath]; ok {
		t.Fatalf("the home's run carries a channel CLAUDE.md: %+v", first.PersonalAgentFiles)
	}
	for path := range files {
		if strings.HasPrefix(path, "channels/") {
			t.Fatalf("the home's run carries channel files: %s", path)
		}
	}
	for _, skill := range prompt.AssistantSkills() {
		if files[prompt.AssistantSkillPath(skill.Name)] != skill.Content {
			t.Fatalf("the assistant's files lack %s: %+v", skill.Name, first.PersonalAgentFiles)
		}
	}
	prompt1 := first.Session.Input.Prompt
	if !strings.HasPrefix(prompt1, "plan my week\n\n"+prompt.TurnContextStart) || !strings.HasSuffix(prompt1, prompt.TurnContextEnd) {
		t.Fatalf("the turn's input: %q", prompt1)
	}
	if stored, _ := f.db.GetAgentSession(ctx, conversation.ID); stored.Input.Prompt != "plan my week" {
		t.Fatalf("the stored input became %q", stored.Input.Prompt)
	}

	agent, _ := f.db.GetPersonalAgent(ctx, f.aliceID)
	// In the assistant's own folder: a first session in a project would be
	// news of the project (its day of last activity).
	helper, err := f.db.CreateAgentSession(ctx, store.CreateAgentSessionInput{CreatedByUserID: f.aliceID, WorkspaceID: "ws_pa",
		AgentID: "agent_pa", Provider: "claude", Prompt: "add an export", Source: "agent", ParentSessionID: conversation.ID})
	if err != nil {
		t.Fatal(err)
	}
	f.server.assistant.RecordTask(ctx, agent, conversation.ID, helper, "")
	if run, ok, err := f.server.assistant.RunFor(ctx, helper); ok || err != nil || len(run.Files) != 0 {
		t.Fatalf("a helper ran as the assistant: %v %v", ok, err)
	}

	f.daemon.complete(first.Session, "Here is your week.")
	waitForStatus(t, f.db, conversation.ID, "completed")
	if _, err := f.server.sessionService.Send(ctx, conversation.ID, store.SendAgentSessionInput{Prompt: "and the next one"}, nil); err != nil {
		t.Fatal(err)
	}
	second := f.daemon.nextChatRun()
	if second.Session.ID != conversation.ID {
		t.Fatalf("second run %+v", second.Session)
	}
	if second.PersonalAgentFiles[0].Content != first.PersonalAgentFiles[0].Content {
		t.Fatalf("the instructions changed with only the turn's state: %s", firstDifference(first.PersonalAgentFiles[0].Content, second.PersonalAgentFiles[0].Content))
	}
	// Each turn carries the time, the assistant's computer and where the
	// person last chatted: no followed work, no index.
	for _, turn := range []string{prompt1, second.Session.Input.Prompt} {
		_, block, _ := strings.Cut(turn, prompt.TurnContextStart)
		if !strings.HasPrefix(block, "\nNow: ") || !strings.Contains(block, "\nYou run on: dev_home.\n") ||
			!strings.Contains(block, "\nThe person's own latest chats, by computer: ") || strings.Count(block, "\n") != 4 {
			t.Fatalf("the turn's context carries more than its facts: %q", turn)
		}
	}
	if !strings.HasPrefix(second.Session.Input.Prompt, "and the next one\n\n") || strings.Contains(second.Session.Input.Prompt, "add an export") {
		t.Fatalf("the second turn's input: %q", second.Session.Input.Prompt)
	}
}

func TestAssistantProjectIndexHoldsOnlyItsPersonsProjects(t *testing.T) {
	t.Parallel()
	f := newDigestFixture(t)
	ctx := context.Background()
	bob, err := f.db.CreateUser(ctx, store.NewUser{Username: "bob-index", PasswordHash: "h", Role: store.RoleMember})
	if err != nil {
		t.Fatal(err)
	}
	if err = f.db.RegisterDaemon(ctx, store.DaemonRegistration{
		Device:    store.DeviceProjection{ID: "dev_bob_index", Label: "Bob's computer", Status: "connected"},
		Workspace: store.WorkspaceProjection{ID: "ws_bob_private", Name: "Bob private", LocalPath: "/home/bob/private"},
	}); err != nil {
		t.Fatal(err)
	}
	if err = f.db.SetWorkspaceMember(ctx, "ws_bob_private", bob.ID, store.WorkspaceRoleOwner, bob.ID); err != nil {
		t.Fatal(err)
	}

	agent, err := f.db.GetPersonalAgent(ctx, f.aliceID)
	if err != nil {
		t.Fatal(err)
	}
	input, err := f.server.assistant.PromptInput(ctx, agent, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	index := prompt.ProjectIndexFile(input)
	if !strings.Contains(input.L0Index, "ws_budget") || !strings.Contains(index, "- 『Budget』 (ws_budget)") {
		t.Fatalf("Alice's project is absent from her project index:\n%s", index)
	}
	if strings.Contains(input.L0Index, "ws_bob_private") || strings.Contains(index, "Bob private") {
		t.Fatalf("Bob's private project entered Alice's index:\n%s", index)
	}
	if tokens := workspacedigest.EstimateTokens(input.L0Index); tokens > personalagent.L0IndexMaxTokens {
		t.Fatalf("the turn's index takes %d tokens, more than %d", tokens, personalagent.L0IndexMaxTokens)
	}
}

func waitForStatus(t *testing.T, db interface {
	GetAgentSessionSummary(context.Context, string) (store.AgentSession, error)
}, sessionID, status string) store.AgentSession {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for {
		session, err := db.GetAgentSessionSummary(context.Background(), sessionID)
		if err == nil && session.Status == status {
			return session
		}
		if time.Now().After(deadline) {
			t.Fatalf("%s is %q, want %q (%v)", sessionID, session.Status, status, err)
		}
		time.Sleep(20 * time.Millisecond)
	}
}

// Setting up primes every project the person can read, past the hourly
// summary rate, at most digestPrimeConcurrency at a time: the next starts
// as one ends.
func TestSetupPrimesEveryProjectAFewAtATime(t *testing.T) {
	t.Parallel()
	f := newDigestFixture(t)
	ctx := context.Background()
	projects := personalagent.DigestMigrationRate + 2
	for i := 1; i < projects; i++ {
		id := fmt.Sprintf("ws_p%02d", i)
		if err := f.db.RegisterDaemon(ctx, store.DaemonRegistration{
			Device:    store.DeviceProjection{ID: "dev_home", Label: "MacBook", Status: "connected"},
			Workspace: store.WorkspaceProjection{ID: id, Name: id, LocalPath: "/home/me/" + id},
		}); err != nil {
			t.Fatal(err)
		}
		if err := f.db.SetWorkspaceMember(ctx, id, f.aliceID, store.WorkspaceRoleOwner, "test"); err != nil {
			t.Fatal(err)
		}
	}
	f.server.primeAssistantDigests(ctx, f.aliceID)
	summarized := map[string]bool{}
	for len(summarized) < projects {
		run := f.daemon.nextRun()
		if running, _ := f.server.runningDigestSummaries(ctx, f.aliceID); running > digestPrimeConcurrency {
			t.Fatalf("%d first summaries run at once", running)
		}
		record, err := f.db.WorkspaceDigestForSummarySession(ctx, run.Session.ID)
		if err != nil {
			stored, getErr := f.db.GetAgentSession(ctx, run.Session.ID)
			records, _ := f.db.ListWorkspaceDigests(ctx, f.aliceID)
			claims := []string{}
			for _, r := range records {
				claims = append(claims, r.Digest.WorkspaceID+"="+r.SummarySessionID)
			}
			t.Fatalf("run %s (source %q, input %s, dispatch %s; stored status %q error %q, %v) has no digest: %v; summarized %d; claims %v",
				run.Session.ID, run.Session.Source, run.Session.Input.ID, run.Session.DispatchID, stored.Status, stored.Error, getErr, err, len(summarized), claims)
		}
		summarized[record.Digest.WorkspaceID] = true
		f.daemon.complete(run.Session, `{"l0":"A project","summary":"A project.","routeWhen":[],"notWhen":[]}`)
	}
}

// §6: an ended helper turn reaches the conversation that handed it off once,
// as the generic turn_end report, not a second supervision notice; a quiet
// one is reported once per silence; nothing reaches a stopped assistant.
func TestHandedOffWorkReportsBackToTheAssistant(t *testing.T) {
	f := newDigestFixture(t)
	ctx := context.Background()
	agent, _ := f.db.GetPersonalAgent(ctx, f.aliceID)
	agent.Settings.Language = "en"
	if _, err := f.db.SavePersonalAgentSettings(ctx, agent.ID, agent.Settings); err != nil {
		t.Fatal(err)
	}
	conversation, err := f.server.sessionService.CreateAndDispatch(ctx, store.CreateAgentSessionInput{
		CreatedByUserID: f.aliceID, WorkspaceID: "ws_pa", AgentID: "agent_pa", Provider: "claude", Prompt: "make the export", Source: "chat",
	}, sessions.StartOptions{})
	if err != nil {
		t.Fatal(err)
	}
	f.daemon.complete(f.daemon.nextChatRun().Session, "On it.")
	waitForStatus(t, f.db, conversation.ID, "completed")
	handOff := func(prompt string) store.AgentSession {
		t.Helper()
		if _, err := f.server.sessionService.CreateAndDispatch(ctx, store.CreateAgentSessionInput{CreatedByUserID: f.aliceID, WorkspaceID: "ws_budget",
			AgentID: "agent_budget", Provider: "claude", Prompt: prompt, Source: "agent", ParentSessionID: conversation.ID}, sessions.StartOptions{}); err != nil {
			t.Fatal(err)
		}
		return f.daemon.nextChatRun().Session
	}
	notice := func() string {
		t.Helper()
		run := f.daemon.nextChatRun()
		if run.Session.ID != conversation.ID {
			t.Fatalf("a run of %s, want the conversation", run.Session.ID)
		}
		stored, _ := f.db.GetAgentSession(ctx, conversation.ID)
		if _, personWrote := personalagent.PersonWords(stored.Input); !personalagent.IsNotice(stored.Input.Prompt) || personWrote {
			t.Fatalf("the report reads as the person's words: %q", stored.Input.Prompt)
		}
		if strings.Count(stored.Input.Prompt, strings.TrimSpace(personalagent.NoticePrefix)) != 1 {
			t.Fatalf("the report is marked as Foundry's more than once: %q", stored.Input.Prompt)
		}
		f.daemon.complete(run.Session, "Noted.")
		waitForStatus(t, f.db, conversation.ID, "completed")
		return stored.Input.Prompt
	}
	report := func(child store.AgentSession, want string) string {
		t.Helper()
		// The report is admitted off the completion handler; place it as
		// the background pump would.
		deadline := time.Now().Add(5 * time.Second)
		for {
			items, _ := f.db.SessionInboxItems(ctx, conversation.ID, time.Now().Add(-time.Hour), 50)
			arrived := false
			for _, item := range items {
				if item.SenderSessionID == child.ID && strings.HasPrefix(item.Prompt, sessions.ChildReportPrefix) {
					arrived = true
				}
			}
			f.server.sessionService.PumpInbox(ctx)
			if arrived {
				break
			}
			if time.Now().After(deadline) {
				t.Fatal("the turn_end never reached the conversation's inbox")
			}
			time.Sleep(20 * time.Millisecond)
		}
		run := f.daemon.nextChatRun()
		if run.Session.ID != conversation.ID {
			t.Fatalf("a run of %s, want the conversation", run.Session.ID)
		}
		stored, _ := f.db.GetAgentSession(ctx, conversation.ID)
		if !strings.HasPrefix(stored.Input.Prompt, sessions.ChildReportPrefix) || strings.Contains(stored.Input.Prompt, personalagent.NoticePrefix) {
			t.Fatalf("turn_end is not the completion signal: %q", stored.Input.Prompt)
		}
		if !strings.Contains(stored.Input.Prompt, want) {
			t.Fatalf("the report misses %q: %q", want, stored.Input.Prompt)
		}
		f.daemon.complete(run.Session, "Noted.")
		waitForStatus(t, f.db, conversation.ID, "completed")
		return stored.Input.Prompt
	}

	// A report gathers briefly between turns in production; the test reads
	// each one as its own turn.
	previousGather := sessions.ChildReportGather
	sessions.ChildReportGather = 0
	t.Cleanup(func() { sessions.ChildReportGather = previousGather })

	finished := handOff("add an Excel export")
	f.daemon.complete(finished, "Added the export.")
	if text := report(finished, "Added the export."); !strings.Contains(text, f.server.assistant.SessionURL(finished)) ||
		!strings.Contains(f.server.assistant.SessionURL(finished), "/chats/"+finished.ID+"?workspace=ws_budget") {
		t.Fatalf("finished report: %q", text)
	}
	items, err := f.db.SessionInboxItems(ctx, conversation.ID, time.Now().Add(-time.Hour), 50)
	if err != nil {
		t.Fatal(err)
	}
	reports := 0
	for _, item := range items {
		if item.SenderSessionID == finished.ID && strings.HasPrefix(item.Prompt, sessions.ChildReportPrefix) {
			reports++
		}
	}
	if reports != 1 {
		t.Fatalf("the finished turn arrived %d times, want its one turn_end", reports)
	}

	previous := assistant.CoalesceNotices
	assistant.CoalesceNotices = 0
	t.Cleanup(func() { assistant.CoalesceNotices = previous })
	// An answer that ends with a question is still just a finished turn:
	// what counts as a question is the assistant's call, not Foundry's.
	asking := handOff("pick a chart")
	f.daemon.complete(asking, "Bars or lines?")
	report(asking, "Bars or lines?")
	if tasks, _ := f.db.ListPersonalAgentTasks(ctx, agent.ID, []string{store.PersonalAgentTaskAsking}); len(tasks) != 0 {
		t.Fatalf("Foundry marked a task asked: %+v", tasks)
	}
	if tasks, _ := f.db.ListPersonalAgentTasks(ctx, agent.ID, []string{store.PersonalAgentTaskDone}); len(tasks) != 2 {
		t.Fatalf("finished tasks = %+v", tasks)
	}

	quiet := handOff("a long job")
	if _, err := f.db.StartAgentSession(ctx, quiet.ID); err != nil {
		t.Fatal(err)
	}
	later := time.Now().Add(personalagent.TaskSilentAfter + time.Minute)
	if err := f.server.assistant.Supervise(ctx, later); err != nil {
		t.Fatal(err)
	}
	if text := notice(); !strings.Contains(text, "No news for 30 minutes") {
		t.Fatalf("silence notice: %q", text)
	}
	if err := f.server.assistant.Supervise(ctx, later.Add(time.Minute)); err != nil {
		t.Fatal(err)
	}
	if _, err := f.server.assistant.Stop(ctx, agent); err != nil {
		t.Fatal(err)
	}
	select {
	case run := <-f.daemon.runs:
		if run.Session.ID == conversation.ID {
			t.Fatalf("the conversation was told again: %q", run.Session.Input.Prompt)
		}
	case <-time.After(300 * time.Millisecond):
	}
}

// §2, §7: a helper's news goes to the conversation that last sent it
// work: after the assistant moved to another computer, the conversation
// that first handed it off is in a project that is no longer the
// assistant's, and nothing there would read it.
func TestHelperNewsFollowsTheConversationThatSentItWork(t *testing.T) {
	previous := assistant.CoalesceNotices
	assistant.CoalesceNotices = 0
	t.Cleanup(func() { assistant.CoalesceNotices = previous })
	// A child report gathers briefly between turns in production; this test
	// reads each one as its own turn.
	previousGather := sessions.ChildReportGather
	sessions.ChildReportGather = 0
	t.Cleanup(func() { sessions.ChildReportGather = previousGather })
	f := newDigestFixture(t)
	ctx := context.Background()
	agent := defaultAssistantOf(t, f.server, f.aliceID)
	converse := func(workspaceID, agentID, prompt string) store.AgentSession {
		t.Helper()
		conversation, err := f.server.sessionService.CreateAndDispatch(ctx, store.CreateAgentSessionInput{
			CreatedByUserID: f.aliceID, WorkspaceID: workspaceID, AgentID: agentID, Provider: "claude", Prompt: prompt, Source: "chat",
		}, sessions.StartOptions{})
		if err != nil {
			t.Fatal(err)
		}
		f.daemon.complete(f.daemon.nextChatRun().Session, "On it.")
		waitForStatus(t, f.db, conversation.ID, "completed")
		return conversation
	}
	toldIs := func(want string) {
		t.Helper()
		// A helper's ended turn arrives as an inbox report; place it as the
		// background pump would (DEV-240: turn_end is the completion signal).
		deadline := time.Now().Add(5 * time.Second)
		for {
			f.server.sessionService.PumpInbox(ctx)
			items, _ := f.db.SessionInboxItems(ctx, want, time.Now().Add(-time.Hour), 50)
			arrived := false
			for _, item := range items {
				if strings.HasPrefix(item.Prompt, sessions.ChildReportPrefix) {
					arrived = true
				}
			}
			if arrived {
				break
			}
			if time.Now().After(deadline) {
				t.Fatal("the turn_end never reached the conversation's inbox")
			}
			time.Sleep(20 * time.Millisecond)
		}
		run := f.daemon.nextChatRun()
		if run.Session.ID != want {
			t.Fatalf("the helper's news went to %s, want %s", run.Session.ID, want)
		}
		stored, _ := f.db.GetAgentSession(ctx, want)
		if !strings.HasPrefix(stored.Input.Prompt, sessions.ChildReportPrefix) || strings.Contains(stored.Input.Prompt, personalagent.NoticePrefix) {
			t.Fatalf("the helper's news is not its turn_end report: %q", stored.Input.Prompt)
		}
		f.daemon.complete(run.Session, "Noted.")
		waitForStatus(t, f.db, want, "completed")
	}

	first := converse("ws_pa", "agent_pa", "make the export")
	if _, err := f.server.sessionService.CreateAndDispatch(ctx, store.CreateAgentSessionInput{CreatedByUserID: f.aliceID, WorkspaceID: "ws_budget",
		AgentID: "agent_budget", Provider: "claude", Prompt: "add an Excel export", Source: "agent", ParentSessionID: first.ID}, sessions.StartOptions{}); err != nil {
		t.Fatal(err)
	}
	helper := f.daemon.nextChatRun().Session
	f.daemon.complete(helper, "Added the export.")
	toldIs(first.ID)

	// The assistant moves to a new folder; its old one becomes a project.
	if err := f.db.RegisterDaemon(ctx, store.DaemonRegistration{
		Device:    store.DeviceProjection{ID: "dev_home", Label: "MacBook", Status: "connected"},
		Workspace: store.WorkspaceProjection{ID: "ws_pa2", Name: "Assistant", LocalPath: "/home/me/Foundry/personal-agent-2"},
		Agents: []store.AgentProjection{{ID: "agent_pa2", WorkspaceID: "ws_pa2", DeviceID: "dev_home", Provider: "claude", Status: "healthy",
			AuthMode: "local_config", SecretStored: "local", ConfigScope: "workspace", ConfigLabel: "local", LastSeenLabel: "online"}},
	}); err != nil {
		t.Fatal(err)
	}
	if err := f.db.SetWorkspaceMember(ctx, "ws_pa2", f.aliceID, store.WorkspaceRoleOwner, "test"); err != nil {
		t.Fatal(err)
	}
	if _, err := f.db.MovePersonalAgentHome(ctx, agent.ID, "ws_pa2", "dev_home"); err != nil {
		t.Fatal(err)
	}
	second := converse("ws_pa2", "agent_pa2", "and a chart")
	waitForStatus(t, f.db, helper.ID, "completed")
	f.server.assistant.AdoptTask(ctx, second.ID, helper)
	if _, err := f.server.sessionService.Send(ctx, helper.ID, store.SendAgentSessionInput{Prompt: "add a chart"}, nil); err != nil {
		t.Fatal(err)
	}
	again := f.daemon.nextChatRun().Session
	if again.ID != helper.ID {
		t.Fatalf("a run of %s, want the helper", again.ID)
	}
	f.daemon.complete(again, "Added the chart.")
	toldIs(second.ID)
	if tasks, _ := f.db.ListPersonalAgentTasks(ctx, agent.ID, nil); len(tasks) != 1 || tasks[0].ConversationSessionID != second.ID || tasks[0].Status != store.PersonalAgentTaskDone {
		t.Fatalf("tasks = %+v", tasks)
	}
}

// The Feishu desk acts for the person the chat is bound to only: another
// person's proposal is not found; the fixed words are the design's; a
// migrated chat is introduced once.
func TestFeishuDeskActsForThePairedPersonOnly(t *testing.T) {
	t.Parallel()
	f := newAssistantFixture(t)
	ctx := context.Background()
	desk := personalAgentDesk{f.server}
	agent := defaultAssistantOf(t, f.server, f.aliceID)
	f.setPolicy(t, store.PersonalAgentActionArchive, store.PersonalAgentAsk)
	text, _ := f.tool(t, f.token, "archive_workspace", map[string]any{"workspaceId": "ws_alice"})
	var proposed store.PersonalAgentNeedsConfirmation
	if err := json.Unmarshal([]byte(text), &proposed); err != nil || proposed.ProposalID == "" {
		t.Fatalf("archive proposed %s", text)
	}
	pending, err := desk.PendingProposals(ctx, agent.ID, f.aliceID)
	if err != nil || len(pending) != 1 || pending[0].ID != proposed.ProposalID {
		t.Fatalf("pending = %+v %v", pending, err)
	}
	if _, err := desk.Accept(ctx, agent.ID, f.bobID, proposed.ProposalID, store.PersonalAgentViaFeishu); err == nil || errorStatus(err) != http.StatusNotFound {
		t.Fatalf("bob accepted alice's proposal: %v", err)
	}
	accepted, err := desk.Accept(ctx, agent.ID, f.aliceID, proposed.ProposalID, store.PersonalAgentViaFeishu)
	if err != nil || accepted.Status != store.PersonalAgentProposalApplied || !strings.Contains(strings.Join(f.lifecycle.calls, ";"), "archive ws_alice") {
		t.Fatalf("accepted = %+v %v, calls %v", accepted, err, f.lifecycle.calls)
	}

	for text, want := range map[string]string{"停": feishu.PersonalAgentWordStop, "resume": feishu.PersonalAgentWordResume, "好的": feishu.PersonalAgentWordAccept, "算了": feishu.PersonalAgentWordDecline, "停一下那个": ""} {
		if got := desk.Word(text); got != want {
			t.Errorf("Word(%q) = %q, want %q", text, got, want)
		}
	}

	route, ok, err := desk.Route(ctx, f.aliceID, "xapp_1", "ws_alice")
	if err != nil || !ok || route.AssistantID != agent.ID || route.WorkspaceID != "ws_pa" || !route.TakesDirectChats || !route.Introduce || !strings.HasSuffix(route.SettingsURL, "/assistants/"+agent.ID+"/settings") {
		t.Fatalf("route = %+v %v %v", route, ok, err)
	}
	if !desk.ClaimIntroduction(ctx, agent.ID, f.aliceID, "xapp_1") || desk.ClaimIntroduction(ctx, agent.ID, f.aliceID, "xapp_1") {
		t.Fatal("the introduction is claimed once")
	}
	if route, _, _ = desk.Route(ctx, f.aliceID, "xapp_1", "ws_alice"); route.Introduce {
		t.Fatal("an introduced chat is introduced again")
	}
	if _, ok, _ := desk.Route(ctx, f.bobID, "xapp_1", "ws_bob"); ok {
		t.Fatal("bob, without an assistant, has one")
	}
}

// Each Feishu app reaches the assistant that reserves it; an unclaimed app
// keeps the old default-assistant behavior. The introduction is per assistant
// and app, and a second assistant cannot reserve an app already in use.
func TestFeishuAppsChooseTheirBoundAssistant(t *testing.T) {
	t.Parallel()
	f := newAssistantFixture(t)
	ctx := context.Background()
	desk := personalAgentDesk{f.server}

	first, err := f.server.store.RenameAssistant(ctx, defaultAssistantOf(t, f.server, f.aliceID).ID, "Personal")
	if err != nil {
		t.Fatal(err)
	}
	first.Settings.FeishuAppID = "xapp_personal"
	if first, err = f.server.store.SavePersonalAgentSettings(ctx, first.ID, first.Settings); err != nil {
		t.Fatal(err)
	}
	second, err := f.server.store.CreatePersonalAgent(ctx, store.PersonalAgent{
		UserID: f.aliceID, Name: "Research", WorkspaceID: "ws_alice", HomeDeviceID: "dev_alice",
		Settings: personalagent.DefaultSettings(),
	})
	if err != nil {
		t.Fatal(err)
	}
	second.Settings.FeishuAppID = "xapp_research"
	if second, err = f.server.store.SavePersonalAgentSettings(ctx, second.ID, second.Settings); err != nil {
		t.Fatal(err)
	}

	for _, test := range []struct {
		appID string
		want  store.PersonalAgent
	}{
		{"xapp_personal", first},
		{"xapp_research", second},
		{"xapp_unbound", first},
	} {
		route, ok, err := desk.Route(ctx, f.aliceID, test.appID, "ws_project")
		if err != nil || !ok || route.AssistantID != test.want.ID || route.WorkspaceID != test.want.WorkspaceID {
			t.Fatalf("route %s = %+v %v %v, want %s", test.appID, route, ok, err, test.want.ID)
		}
	}
	if route, _, _ := desk.Route(ctx, f.aliceID, "xapp_personal", "ws_project"); !route.Introduce {
		t.Fatal("the bound app was not introduced")
	}
	if !desk.ClaimIntroduction(ctx, first.ID, f.aliceID, "xapp_personal") {
		t.Fatal("claim the first app's introduction")
	}
	if route, _, _ := desk.Route(ctx, f.aliceID, "xapp_personal", "ws_project"); route.Introduce {
		t.Fatal("the first app was introduced twice")
	}
	if route, _, _ := desk.Route(ctx, f.aliceID, "xapp_research", "ws_project"); !route.Introduce {
		t.Fatal("another assistant's introduction was consumed by the first assistant")
	}

	for _, inbox := range []struct {
		appID       string
		assistantID string
		messageID   string
	}{
		{"xapp_personal", first.ID, "om_personal"},
		{"xapp_research", second.ID, "om_research"},
		{"xapp_unbound", first.ID, "om_unbound"},
	} {
		route, ok, err := desk.Route(ctx, f.aliceID, inbox.appID, "ws_project")
		if err != nil || !ok || route.AssistantID != inbox.assistantID {
			t.Fatalf("route before inbox %s = %+v %v %v", inbox.appID, route, ok, err)
		}
		if _, err := desk.CaptureInbox(ctx, route.AssistantID, f.aliceID, "hello from "+inbox.appID, store.PersonalAgentInboxOrigin{
			AppID: inbox.appID, ChatID: "oc_" + inbox.appID, MessageID: inbox.messageID,
		}); err != nil {
			t.Fatal(err)
		}
	}
	firstInbox, err := f.server.store.ListPersonalAgentInbox(ctx, first.ID, 10)
	if err != nil || len(firstInbox) != 2 {
		t.Fatalf("first assistant inbox = %+v %v, want its app and the fallback", firstInbox, err)
	}
	secondInbox, err := f.server.store.ListPersonalAgentInbox(ctx, second.ID, 10)
	if err != nil || len(secondInbox) != 1 || secondInbox[0].Origin.AppID != "xapp_research" {
		t.Fatalf("second assistant inbox = %+v %v", secondInbox, err)
	}

	conflictSettings := second.Settings
	conflictSettings.FeishuAppID = first.Settings.FeishuAppID
	body, _ := json.Marshal(conflictSettings)
	conflict := doAuthCall(t, f.handler, f.as(f.alice, http.MethodPut, "/api/assistants/"+second.ID+"/settings", string(body)))
	expectStatus(t, conflict, http.StatusConflict, "reuse another assistant's Feishu app")
	if response := conflict.Body.String(); !strings.Contains(response, "Personal") || !strings.Contains(response, "xapp_personal") {
		t.Fatalf("conflict does not name the assistant using the app: %s", response)
	}
}

// Setting up writes the folder's AGENTS.md; moving makes a new folder on
// the other computer, keeps the assistant's records and archives the old
// folder as a project of the person's. Only the person moves it, and only
// to a computer of theirs.
func TestSetupAndMovingTheAssistantsHome(t *testing.T) {
	t.Parallel()
	f := newAssistantFixture(t)
	ctx := context.Background()
	setupCall := f.as(f.bob, http.MethodPost, "/api/personal-agent", `{"deviceId":"dev_bob","timezone":"Europe/London"}`)
	setupCall.headers["Accept-Language"] = "en-GB,en;q=0.9"
	created := doAuthCall(t, f.handler, setupCall)
	expectStatus(t, created, http.StatusCreated, "bob sets up his assistant")
	var bobs store.PersonalAgent
	_ = json.Unmarshal(created.Body.Bytes(), &bobs)
	if bobs.Settings.Language != "en" {
		t.Fatalf("bob's browser asks for English, his assistant speaks %q", bobs.Settings.Language)
	}
	if bobs.Settings.Timezone != "Europe/London" {
		t.Fatalf("bob's browser is in London, his assistant's time zone is %q", bobs.Settings.Timezone)
	}
	setup := f.lifecycle.creates[len(f.lifecycle.creates)-1]
	if setup.Kind != store.WorkspaceKindPersonalAgent || setup.FolderName != "personal-agent" || setup.Name != personalagent.DefaultNameEN || setup.Create == nil ||
		len(setup.Create.Files) != 1 || setup.Create.Files[0].Path != "AGENTS.md" || setup.Create.Files[0].Content != prompt.InitialAgentsFile() {
		t.Fatalf("setup created %+v", setup)
	}

	if err := f.server.store.SetWorkspaceKind(ctx, "ws_pa", store.WorkspaceKindPersonalAgent); err != nil {
		t.Fatal(err)
	}
	pairOverHTTP(t, f.handler, f.alice, "machine-alice-2", "dev_alice2")
	registerDeviceForTest(t, f.server, registrationBody("dev_alice2", "ws_alice2"))
	expectStatus(t, doAuthCall(t, f.handler, f.as(f.alice, http.MethodPost, "/api/personal-agent/home", `{"deviceId":"dev_bob"}`)),
		http.StatusNotFound, "moving to someone else's computer")
	moved := doAuthCall(t, f.handler, f.as(f.alice, http.MethodPost, "/api/personal-agent/home", `{"deviceId":"dev_alice2"}`))
	expectStatus(t, moved, http.StatusOK, "move home")
	var agent store.PersonalAgent
	_ = json.Unmarshal(moved.Body.Bytes(), &agent)
	if agent.HomeDeviceID != "dev_alice2" || agent.WorkspaceID != "ws_new_2" || len(agent.FormerWorkspaceIDs) != 1 || agent.FormerWorkspaceIDs[0] != "ws_pa" {
		t.Fatalf("moved = %+v", agent)
	}
	move := f.lifecycle.creates[len(f.lifecycle.creates)-1]
	if move.DeviceID != "dev_alice2" || move.Kind != store.WorkspaceKindPersonalAgent || move.Create.Files[0].Path != "AGENTS.md" {
		t.Fatalf("move created %+v", move)
	}
	old, err := f.server.store.GetWorkspace(ctx, "ws_pa")
	if err != nil || old.Kind == store.WorkspaceKindPersonalAgent || old.ArchivedAt == "" {
		t.Fatalf("the old folder = %+v %v", old, err)
	}
	if text, failed := f.tool(t, f.token, "list_tasks", map[string]any{}); !failed {
		t.Fatalf("the old conversation still acts as the assistant: %s", text)
	}
	expectStatus(t, doAuthCall(t, f.handler, authCall{method: http.MethodPost, path: "/api/personal-agent/home", body: `{"deviceId":"dev_alice"}`,
		headers: map[string]string{"Authorization": "Bearer " + f.token, "Content-Type": "application/json"}}), http.StatusForbidden, "a session token moves the assistant")

	// Back on the first computer it takes up the folder it left there.
	creates := len(f.lifecycle.creates)
	back := doAuthCall(t, f.handler, f.as(f.alice, http.MethodPost, "/api/personal-agent/home", `{"deviceId":"dev_alice"}`))
	expectStatus(t, back, http.StatusOK, "move back")
	_ = json.Unmarshal(back.Body.Bytes(), &agent)
	if agent.WorkspaceID != "ws_pa" || agent.HomeDeviceID != "dev_alice" || len(f.lifecycle.creates) != creates ||
		len(agent.FormerWorkspaceIDs) != 1 || agent.FormerWorkspaceIDs[0] != "ws_new_2" {
		t.Fatalf("moved back = %+v, %d new folders", agent, len(f.lifecycle.creates)-creates)
	}
	if again, _ := f.server.store.GetWorkspace(ctx, "ws_pa"); again.Kind != store.WorkspaceKindPersonalAgent || again.ArchivedAt != "" {
		t.Fatalf("the folder taken up again = %+v", again)
	}
	if text, failed := f.tool(t, f.token, "list_tasks", map[string]any{}); failed {
		t.Fatalf("its conversation there is the assistant's again: %s", text)
	}
}

// People read the role a session acts in: the person's conversation with
// their assistant is personal_agent; the classic view does not land in the
// assistant's workspace.
func TestAssistantConversationsShowTheirRole(t *testing.T) {
	t.Parallel()
	f := newAssistantFixture(t)
	ctx := context.Background()
	agent := defaultAssistantOf(t, f.server, f.aliceID)
	read := doAuthCall(t, f.handler, f.as(f.alice, http.MethodGet, "/api/agent-sessions/"+f.conversation.ID+"?events=none", ""))
	expectStatus(t, read, http.StatusOK, "read the conversation")
	var session store.AgentSession
	_ = json.Unmarshal(read.Body.Bytes(), &session)
	if session.Role != store.AgentSessionRolePersonalAgent {
		t.Fatalf("role = %q", session.Role)
	}
	listed := doAuthCall(t, f.handler, f.as(f.alice, http.MethodGet, "/api/agent-sessions?workspaceId=ws_pa", ""))
	expectStatus(t, listed, http.StatusOK, "list the assistant's sessions")
	var sessions []store.AgentSession
	_ = json.Unmarshal(listed.Body.Bytes(), &sessions)
	if len(sessions) != 1 || sessions[0].Role != store.AgentSessionRolePersonalAgent {
		t.Fatalf("listed %+v", sessions)
	}
	thread := doAuthCall(t, f.handler, f.as(f.alice, http.MethodGet, "/api/agent-session-threads/"+f.conversation.ID+"?workspaceId=ws_pa", ""))
	expectStatus(t, thread, http.StatusOK, "read the conversation's thread")
	var items []store.AgentSession
	_ = json.Unmarshal(thread.Body.Bytes(), &items)
	if len(items) == 0 || items[0].Role != store.AgentSessionRolePersonalAgent {
		t.Fatalf("thread %s", thread.Body.String())
	}
	if stored, _ := f.server.store.GetAgentSessionSummary(ctx, f.conversation.ID); stored.Role != "" {
		t.Fatalf("the stored role became %q", stored.Role)
	}
	if err := f.server.store.SetWorkspaceKind(ctx, "ws_pa", store.WorkspaceKindPersonalAgent); err != nil {
		t.Fatal(err)
	}
	workspaces := []store.WorkspaceProjection{{ID: "ws_pa", Kind: store.WorkspaceKindPersonalAgent}, {ID: "ws_made", Kind: store.WorkspaceKindProject}, {ID: "ws_alice"}}
	f.server.store.RecordPersonalAgentAction(ctx, store.PersonalAgentActionRecord{AssistantID: agent.ID, UserID: f.aliceID, Tool: store.PersonalAgentActionCreateWorkspace,
		WorkspaceID: "ws_made", Outcome: store.PersonalAgentOutcomeApplied}, nil)
	if ordered := f.server.defaultWorkspacesFirst(ctx, f.aliceID, workspaces); ordered[0].ID != "ws_alice" {
		t.Fatalf("the default workspace is %s", ordered[0].ID)
	}
}

// The folder Foundry writes stays within the design's bound.
func TestAgentsFileIsShort(t *testing.T) {
	t.Parallel()
	if lines := strings.Count(personalagent.AgentsFile(), "\n"); lines > personalagent.AgentsFileMaxLines {
		t.Fatalf("AGENTS.md has %d lines", lines)
	}
}

// firstDifference shows where two texts first differ, by line.
func firstDifference(a, b string) string {
	left, right := strings.Split(a, "\n"), strings.Split(b, "\n")
	for i := 0; i < len(left) || i < len(right); i++ {
		var l, r string
		if i < len(left) {
			l = left[i]
		}
		if i < len(right) {
			r = right[i]
		}
		if l != r {
			return fmt.Sprintf("line %d: %q, then %q", i+1, l, r)
		}
	}
	return "no difference"
}
