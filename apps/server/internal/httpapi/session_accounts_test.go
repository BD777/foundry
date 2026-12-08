package httpapi

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/personalagent"
	"github.com/foundry-dev/foundry/apps/server/internal/personalagent/assistant"
	"github.com/foundry-dev/foundry/apps/server/internal/sessions"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// The dev report of 2026-10-15 (sess_1792049361424425217): the assistant
// handed work to linux-dev without a profile; its Claude Local and Codex
// Local logins are not signed in there, an endpoint's check failed, and
// only a Codex gateway and a model service work. ws_budget on dev_home
// stands in for linux-dev.
type accountsFixture struct {
	digestFixture
	call         func(tool string, arguments any) (string, bool)
	conversation store.AgentSession
	service      store.ProfileDefinition
}

const (
	accountsGateway = "codex_provider_llm_gateway"
)

func budgetAccounts(statuses map[string]string) []store.AgentProjection {
	agent := func(id, provider, profile, connection string) store.AgentProjection {
		status := statuses[profile]
		if status == "" {
			status = "healthy"
		}
		return store.AgentProjection{
			ID: id, WorkspaceID: "ws_budget", DeviceID: "dev_home", Provider: provider, ProfileID: profile,
			ProfileLabel: profile, ConnectionType: connection, Status: status, AuthMode: "local_config", SecretStored: "local",
			ConfigScope: "device", ConfigLabel: "local", LastSeenLabel: "online",
		}
	}
	return []store.AgentProjection{
		agent("agent_budget", "claude", "claude_local", "local_login"),
		agent("agent_budget_codex", "codex", "codex_local", "local_login"),
		agent("agent_budget_gw", "codex", "codex_provider_gw", "openai_compatible"),
		agent("agent_budget_gateway", "codex", accountsGateway, "openai_compatible"),
	}
}

func (f accountsFixture) registerBudget(t *testing.T, statuses map[string]string) {
	t.Helper()
	if err := f.db.RegisterDaemon(context.Background(), store.DaemonRegistration{
		Device:    store.DeviceProjection{ID: "dev_home", Label: "linux-dev", Status: "connected"},
		Workspace: store.WorkspaceProjection{ID: "ws_budget", Name: "Budget", LocalPath: "/home/me/budget"},
		Agents:    budgetAccounts(statuses),
	}); err != nil {
		t.Fatal(err)
	}
}

func newAccountsFixture(t *testing.T) accountsFixture {
	t.Helper()
	f := accountsFixture{digestFixture: newDigestFixture(t)}
	ctx := context.Background()
	f.registerBudget(t, map[string]string{"claude_local": "missing_auth", "codex_local": "missing_auth", "codex_provider_gw": "unavailable"})
	service, err := f.db.SaveProfile(ctx, store.SaveProfileInput{
		Runtime: "claude", Label: "super-relay", ConnectionType: "anthropic_compatible", BaseURL: "https://relay.internal",
	})
	if err != nil {
		t.Fatal(err)
	}
	f.service = service
	agent, _ := f.db.GetPersonalAgent(ctx, f.aliceID)
	agent.Settings.Language = "en"
	if _, err := f.db.SavePersonalAgentSettings(ctx, agent.ID, agent.Settings); err != nil {
		t.Fatal(err)
	}
	conversation, err := f.server.sessionService.CreateAndDispatch(ctx, store.CreateAgentSessionInput{
		CreatedByUserID: f.aliceID, WorkspaceID: "ws_pa", AgentID: "agent_pa", Provider: "claude", Prompt: "review the doc", Source: "chat",
	}, sessions.StartOptions{})
	if err != nil {
		t.Fatal(err)
	}
	run := f.daemon.nextChatRun()
	if run.Session.ID != conversation.ID || run.SessionToken == "" {
		t.Fatalf("conversation run = %s with token %q", run.Session.ID, run.SessionToken)
	}
	f.daemon.complete(run.Session, "On it.")
	waitForStatus(t, f.db, conversation.ID, "completed")
	f.conversation = conversation
	f.call = mcpToolCaller(t, f.server.Routes(), run.SessionToken)
	return f
}

// heard is the next turn the assistant's conversation ran, once it has
// answered it: a server notice or a helper's turn_end report.
func (f accountsFixture) heard(t *testing.T) string {
	t.Helper()
	// A helper's ended turn arrives as an inbox report; place it as the
	// background pump would.
	deadline := time.Now().Add(3 * time.Second)
	for {
		f.server.sessionService.PumpInbox(context.Background())
		select {
		case run := <-f.daemon.runs:
			if run.Session.Source == store.SessionSourceDigest || run.Session.Source == "naming" {
				continue
			}
			if run.Session.ID != f.conversation.ID {
				t.Fatalf("a run of %s, want the conversation", run.Session.ID)
			}
			f.daemon.complete(run.Session, "Noted.")
			waitForStatus(t, f.db, f.conversation.ID, "completed")
			return run.Session.Input.Prompt
		case <-time.After(50 * time.Millisecond):
			if time.Now().After(deadline) {
				stored, _ := f.db.GetAgentSession(context.Background(), f.conversation.ID)
				t.Fatalf("the assistant's conversation ran no turn (status=%s input=%q)", stored.Status, stored.Input.Prompt)
			}
		}
	}
}

// quiet fails the test if the assistant is told anything soon.
func (f accountsFixture) quiet(t *testing.T, what string) {
	t.Helper()
	deadline := time.After(300 * time.Millisecond)
	for {
		select {
		case run := <-f.daemon.runs:
			if run.Session.Source == store.SessionSourceDigest || run.Session.Source == "naming" {
				continue
			}
			t.Fatalf("%s: %q", what, run.Session.Input.Prompt)
		case <-deadline:
			return
		}
	}
}

func instantNotices(t *testing.T) {
	previous := assistant.CoalesceNotices
	assistant.CoalesceNotices = 0
	t.Cleanup(func() { assistant.CoalesceNotices = previous })
	// A helper's turn_end report gathers between turns in production; these
	// tests read each one as its own turn.
	previousGather := sessions.ChildReportGather
	sessions.ChildReportGather = 0
	t.Cleanup(func() { sessions.ChildReportGather = previousGather })
}

// createHelper exercises the shared dispatch/account layer used by all callers.
// PA MCP ledger routing is covered separately by personal_agent_operations_test.go.
func (f accountsFixture) createHelper(t *testing.T, arguments map[string]any) store.AgentSession {
	t.Helper()
	profile, _ := arguments["profileId"].(string)
	provider, _ := arguments["provider"].(string)
	input := store.CreateAgentSessionInput{CreatedByUserID: f.aliceID, WorkspaceID: "ws_budget", Prompt: "review the doc", ProfileID: profile, Provider: provider, ParentSessionID: f.conversation.ID, Source: "agent"}
	if err := f.server.chooseSessionAccount(context.Background(), &input); err != nil {
		t.Fatal(err)
	}
	if err := f.server.sessionService.PickDevice(context.Background(), &input, false); err != nil {
		t.Fatal(err)
	}
	if _, err := f.server.sessionService.CreateAndDispatch(context.Background(), input, sessions.StartOptions{}); err != nil {
		t.Fatalf("dispatch helper %v: %v", arguments, err)
	}
	return f.daemon.nextChatRun().Session
}

// Without a profile, a helper on another device runs under an account
// that works there: never a login its device reports as not signed in or
// an endpoint whose check failed; a named runtime narrows the choice; the
// account the person last completed work on there comes first.
func TestHelperRunsUnderAnAccountThatWorksOnItsDevice(t *testing.T) {
	f := newAccountsFixture(t)
	// A helper's turn_end report is gathered between turns in production;
	// this test reads it as its own turn.
	instantNotices(t)
	ctx := context.Background()
	for _, want := range []struct {
		arguments map[string]any
		profile   string
	}{
		{map[string]any{}, accountsGateway},
		{map[string]any{"provider": "codex"}, accountsGateway},
	} {
		if helper := f.createHelper(t, want.arguments); helper.ProfileID != want.profile {
			t.Fatalf("create_session %v ran %s/%s, want %s", want.arguments, helper.Provider, helper.ProfileID, want.profile)
		}
	}
	refusedInput := store.CreateAgentSessionInput{CreatedByUserID: f.aliceID, WorkspaceID: "ws_budget", Provider: "claude", Prompt: "go", ParentSessionID: f.conversation.ID}
	err := f.server.chooseSessionAccount(ctx, &refusedInput)
	var refusal *noUsableAccountError
	if !errors.As(err, &refusal) || len(refusal.accounts) != 4 || !strings.Contains(refusal.mcpText(), `"problem":"not_signed_in"`) {
		t.Fatalf("unavailable runtime: %v", err)
	}

	if err := f.db.SetDeviceProfiles(ctx, store.SetDeviceProfilesInput{DeviceID: "dev_home", ProfileIDs: []string{f.service.ID}}); err != nil {
		t.Fatal(err)
	}
	if helper := f.createHelper(t, map[string]any{"provider": "claude"}); helper.ProfileID != f.service.ID {
		t.Fatalf("a claude helper ran %s, want the model service %s", helper.ProfileID, f.service.ID)
	} else {
		f.daemon.complete(helper, "Reviewed.")
		waitForStatus(t, f.db, helper.ID, "completed")
	}
	f.heard(t)
	if helper := f.createHelper(t, map[string]any{}); helper.ProfileID != f.service.ID {
		t.Fatalf("a helper ran %s, want %s the person last completed work on there", helper.ProfileID, f.service.ID)
	}

	text, isError := f.call("get_workspace", map[string]any{"workspaceId": "ws_budget", "include": []string{"note"}})
	if isError || !strings.Contains(text, `"defaultProfileId": "`+f.service.ID+`"`) || !strings.Contains(text, `"problem": "not_signed_in"`) ||
		!strings.Contains(text, `"kind": "model_service"`) || !strings.Contains(text, `"kind": "device_login"`) {
		t.Fatalf("get_workspace accounts = %s", text)
	}
}

// An explicit model switch keeps the transcript and records one change.
func TestRuntimeSwitchPreservesSessionTranscriptAndHistory(t *testing.T) {
	instantNotices(t)
	f := newAccountsFixture(t)
	ctx := context.Background()
	if err := f.db.SetDeviceProfiles(ctx, store.SetDeviceProfilesInput{DeviceID: "dev_home", ProfileIDs: []string{f.service.ID}}); err != nil {
		t.Fatal(err)
	}
	helper := f.createHelper(t, map[string]any{"profileId": f.service.ID})
	f.daemon.complete(helper, "Unique transcript marker ANCHOR-17.")
	waitForStatus(t, f.db, helper.ID, "completed")

	text, failed := f.call("send_message", map[string]any{
		"sessionId": helper.ID, "prompt": "continue from the previous answer",
		"profileId": accountsGateway, "model": "model-next", "codexReasoningEffort": "high", "modelChoiceReason": "test switch",
	})
	if failed {
		t.Fatalf("switch: %s", text)
	}
	run := f.daemon.nextChatRun().Session
	if run.ID != helper.ID || run.Provider != "codex" || run.ProfileID != accountsGateway ||
		run.Model != "model-next" || run.CodexReasoningEffort != "high" ||
		!strings.Contains(run.Input.ImportedContext, "ANCHOR-17") {
		t.Fatalf("switched run = %+v", run)
	}
	history, err := f.db.SessionModelSwitches(ctx, helper.ID, 0, 10)
	if err != nil || len(history) != 1 || history[0].From.ProfileID != f.service.ID ||
		history[0].To.Model != "model-next" || history[0].Reason != "test switch" || history[0].InputID != run.Input.ID {
		t.Fatalf("switch history = %+v (%v)", history, err)
	}
	f.daemon.complete(run, "The second model finished.")
	waitForStatus(t, f.db, helper.ID, "completed")
}

// A helper that failed tells the assistant as its turn_end report: the
// status and the error, the same one completion signal as any other turn.
func TestFailedHelperTurnReachesTheAssistant(t *testing.T) {
	instantNotices(t)
	f := newAccountsFixture(t)
	ctx := context.Background()
	helper := f.createHelper(t, map[string]any{"profileId": "claude_local"})
	f.server.sessionService.FailUndelivered(ctx, helper, "Not logged in · Please run /login")
	report := f.heard(t)
	for _, want := range []string{sessions.ChildReportPrefix, "failed", "Not logged in"} {
		if !strings.Contains(report, want) {
			t.Fatalf("the failed turn's report misses %q:\n%s", want, report)
		}
	}
}

// A helper whose latest events are only failed attempts to reach its
// model service is reported once, within assistant.ServiceUnreachableAfter, and
// keeps running; one that got through after reconnecting is not.
func TestUnreachableHelperIsReported(t *testing.T) {
	instantNotices(t)
	f := newAccountsFixture(t)
	ctx := context.Background()
	start := time.Now().UTC()
	record := func(session store.AgentSession, offset time.Duration, label, detail string) {
		t.Helper()
		at := start.Add(offset).Format(time.RFC3339Nano)
		if err := f.db.AppendAgentSessionEvent(ctx, store.AgentSessionEvent{
			ID: fmt.Sprintf("evt_%s_%d", session.ID, offset), SessionID: session.ID, At: at, Label: label, Detail: detail, Level: "warning",
		}); err != nil {
			t.Fatal(err)
		}
	}
	running := func() store.AgentSession {
		helper := f.createHelper(t, map[string]any{"profileId": "codex_local"})
		if _, err := f.db.StartAgentSession(ctx, helper.ID); err != nil {
			t.Fatal(err)
		}
		record(helper, 0, "Thinking", "The model is processing the request.")
		record(helper, 45*time.Second, "Notice", "Reconnecting... 2/5 (request timed out)")
		record(helper, 105*time.Second, "Notice", "Falling back from WebSockets to HTTPS transport. request timed out")
		record(helper, 3*time.Minute, "Notice", "Reconnecting... waiting for network (Connection failed: error sending request)")
		return helper
	}

	recovered := running()
	record(recovered, 4*time.Minute, "Ran command", "git status")
	if err := f.server.assistant.Supervise(ctx, start.Add(5*time.Minute)); err != nil {
		t.Fatal(err)
	}
	f.quiet(t, "a helper that got through was reported")

	stuck := running()
	if err := f.server.assistant.Supervise(ctx, start.Add(time.Minute)); err != nil {
		t.Fatal(err)
	}
	if err := f.server.assistant.Supervise(ctx, start.Add(45*time.Second+assistant.ServiceUnreachableAfter)); err != nil {
		t.Fatal(err)
	}
	notice := f.heard(t)
	for _, want := range []string{"Stuck, can't reach its service", stuck.ID, "waiting for network", "[reason=unreachable profileId=codex_local runtime=codex]",
		"It is still running. Other accounts usable on that computer", "profileId " + accountsGateway} {
		if !strings.Contains(notice, want) {
			t.Fatalf("unreachable notice misses %q:\n%s", want, notice)
		}
	}
	if !personalagent.IsNotice(notice) {
		t.Fatalf("the report reads as the person's words: %q", notice)
	}
	if current, _ := f.db.GetAgentSessionSummary(ctx, stuck.ID); current.Status != "running" {
		t.Fatalf("the stuck helper is %s, want it left running", current.Status)
	}
	if err := f.server.assistant.Supervise(ctx, start.Add(4*time.Minute)); err != nil {
		t.Fatal(err)
	}
	f.quiet(t, "the same spell was reported twice")
}

// A blocked helper is a plain fact: Foundry no longer decides that every
// blocked session is asking its assistant something.
func TestBlockedHelperIsNotReportedAsAsking(t *testing.T) {
	instantNotices(t)
	f := newAccountsFixture(t)
	ctx := context.Background()
	agent := defaultAssistantOf(t, f.server, f.aliceID)
	helper := f.createHelper(t, nil)
	if _, err := f.db.StartAgentSession(ctx, helper.ID); err != nil {
		t.Fatal(err)
	}
	blocked, err := f.db.BlockAgentSession(ctx, helper.ID, "Waiting for the person")
	if err != nil {
		t.Fatal(err)
	}
	f.server.sessions.Changed(ctx, sessions.Blocked, blocked)
	f.quiet(t, "a blocked helper was reported")
	if tasks, _ := f.db.ListPersonalAgentTasks(ctx, agent.ID, []string{store.PersonalAgentTaskAsking}); len(tasks) != 0 {
		t.Fatalf("asking tasks = %+v", tasks)
	}
}

// A helper the worker blocks while its model request retries waits on no
// one: the assistant is not asked to fetch an answer for it.
func TestRetryingHelperIsNotReportedAsAsking(t *testing.T) {
	instantNotices(t)
	f := newAccountsFixture(t)
	ctx := context.Background()
	agent := defaultAssistantOf(t, f.server, f.aliceID)
	helper := f.createHelper(t, map[string]any{"profileId": accountsGateway})
	if _, err := f.db.StartAgentSession(ctx, helper.ID); err != nil {
		t.Fatal(err)
	}
	blocked, err := f.db.BlockAgentSession(ctx, helper.ID, "Model request retry")
	if err != nil {
		t.Fatal(err)
	}
	f.server.sessions.Changed(ctx, sessions.Blocked, blocked)
	f.quiet(t, "a retrying helper was reported")
	if tasks, _ := f.db.ListPersonalAgentTasks(ctx, agent.ID, []string{store.PersonalAgentTaskAsking}); len(tasks) != 0 {
		t.Fatalf("asking tasks = %+v", tasks)
	}
}

// A model history names a connection by its display name, never by its id,
// and only for a connection the person owns.
func TestModelHistoryNamesConnectionsByDisplayName(t *testing.T) {
	f := newAccountsFixture(t)
	ctx := context.Background()
	owned, err := f.db.SaveProfile(ctx, store.SaveProfileInput{
		OwnerUserID: f.aliceID, Runtime: "claude", Label: "Limen · default", ConnectionType: "anthropic_compatible", BaseURL: "https://limen.internal",
	})
	if err != nil {
		t.Fatal(err)
	}
	labels := profileLabels{store: f.db, ownerUserID: f.aliceID, known: map[string]string{}}
	if label, err := labels.of(ctx, owned.ID); err != nil || label != "Limen · default" {
		t.Fatalf("owned connection label = %q, %v", label, err)
	}
	for _, id := range []string{"", "profile_missing"} {
		if label, err := labels.of(ctx, id); err != nil || label != "" {
			t.Fatalf("connection %q label = %q, %v", id, label, err)
		}
	}
	other := profileLabels{store: f.db, ownerUserID: "user_other", known: map[string]string{}}
	if label, err := other.of(ctx, owned.ID); err != nil || label != "" {
		t.Fatalf("another person's connection label = %q, %v", label, err)
	}
}
