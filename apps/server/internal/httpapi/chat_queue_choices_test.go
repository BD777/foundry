package httpapi

import (
	"context"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// choicesFixture is a chat whose turn runs, started with model opus and
// high effort, and its connected device.
type choicesFixture struct {
	t        *testing.T
	backing  store.Store
	server   *Server
	client   queueClient
	daemon   *queueDaemon
	session  store.AgentSession
	path     string
	observer *sessionObserverForTest
}

func newChoicesFixture(t *testing.T, provider string, create store.CreateAgentSessionInput) *choicesFixture {
	t.Helper()
	backing := newEmptyTestStore(t)
	ctx := context.Background()
	registerQueueDevice(t, backing, provider)
	create.WorkspaceID, create.AgentID, create.Provider = "ws_queue", "agent_queue", provider
	create.Prompt, create.Source = "running", "chat"
	session, err := backing.CreateAgentSession(ctx, create)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := backing.StartAgentSession(ctx, session.ID); err != nil {
		t.Fatal(err)
	}
	server := NewServer(backing)
	observer := &sessionObserverForTest{}
	sessionEventsForTest(server).Observe(observer.observing())
	live := serveForTest(t, server)
	return &choicesFixture{
		t: t, backing: backing, server: server, observer: observer, session: session,
		client: queueClient{t: t, server: server, url: live.URL},
		daemon: connectQueueDaemon(t, live.URL, "dev_queue", "ws_queue", provider, []string{session.ID}, "codex_active_steer"),
		path:   "/api/chats/" + session.ID + "/queue",
	}
}

func (f *choicesFixture) saved() store.AgentSession {
	f.t.Helper()
	session, err := f.backing.GetAgentSessionSummary(context.Background(), f.session.ID)
	if err != nil {
		f.t.Fatal(err)
	}
	return session
}

// steers waits until the device was handed count steers in all and the
// queue settled them.
func (f *choicesFixture) steers(count int) []wsSteerSessionPayload {
	f.t.Helper()
	waitForTest(f.t, "the message to be steered", func() bool {
		return len(f.daemon.steeredTexts()) >= count
	})
	waitForTest(f.t, "the steered message to settle", func() bool {
		for _, item := range f.client.queue(http.MethodGet, f.path, "", "", http.StatusOK).Items {
			if item.State == store.ChatQueueStateDispatching {
				return false
			}
		}
		return true
	})
	f.daemon.mu.Lock()
	defer f.daemon.mu.Unlock()
	return append([]wsSteerSessionPayload(nil), f.daemon.steered...)
}

const configuredChange = "agent_session_native_session_id"

// A model, effort or permission the person chose beside a message goes into
// the running turn with it, and the session keeps it: a turn no message of
// theirs starts runs with it as well. Before DEV-430 both were dropped.
func TestSteeredMessageKeepsItsChoices(t *testing.T) {
	t.Parallel()
	for _, test := range []struct {
		provider string
		create   store.CreateAgentSessionInput
		settings string
		want     store.SessionChoices
		saved    func(session store.AgentSession) store.SessionChoices
	}{
		{
			provider: "claude",
			create:   store.CreateAgentSessionInput{Model: "opus", ClaudeEffort: "high"},
			settings: `{"agentId":"agent_queue","provider":"claude","model":"claude-opus-5-6","claudeEffort":"high","claudePermissionMode":"plan"}`,
			// The effort is the session's already: it is not sent.
			want: store.SessionChoices{Model: "claude-opus-5-6", ClaudePermissionMode: "plan"},
			saved: func(session store.AgentSession) store.SessionChoices {
				return store.SessionChoices{Model: session.Model, ClaudePermissionMode: session.ClaudePermissionMode}
			},
		},
		{
			provider: "codex",
			create:   store.CreateAgentSessionInput{Model: "gpt-a", CodexReasoningEffort: "high"},
			settings: `{"provider":"codex","model":"gpt-a","codexReasoningEffort":"low","codexSpeed":"fast","codexSandboxMode":"read-only","codexApprovalPolicy":"on-request"}`,
			want:     store.SessionChoices{CodexReasoningEffort: "low", CodexSpeed: "fast", CodexSandboxMode: "read-only", CodexApprovalPolicy: "on-request"},
			saved: func(session store.AgentSession) store.SessionChoices {
				return store.SessionChoices{CodexReasoningEffort: session.CodexReasoningEffort, CodexSpeed: session.CodexSpeed,
					CodexSandboxMode: session.CodexSandboxMode, CodexApprovalPolicy: session.CodexApprovalPolicy}
			},
		},
	} {
		t.Run(test.provider, func(t *testing.T) {
			t.Parallel()
			fixture := newChoicesFixture(t, test.provider, test.create)
			fixture.client.queue(http.MethodPost, fixture.path, `{"text":"switched","delivery":"interrupt","runSettings":`+test.settings+`}`, "", http.StatusCreated)
			steer := fixture.steers(1)[0]
			if steer.Message != "switched" || steer.Choices == nil || *steer.Choices != test.want {
				t.Fatalf("steer = %+v, choices %+v, want %+v", steer, steer.Choices, test.want)
			}
			waitForTest(t, "the session to keep the choices", func() bool {
				return test.saved(fixture.saved()) == test.want
			})
			if saved := fixture.saved(); saved.Status != "running" || saved.Input.ID != fixture.session.Input.ID {
				t.Fatalf("the running turn changed: %+v", saved)
			}
			waitForTest(t, "viewers to be told", func() bool {
				return len(fixture.observer.told(configuredChange)) == 1
			})

			// The same choices with the next message: nothing changes.
			fixture.client.queue(http.MethodPost, fixture.path, `{"text":"same","delivery":"interrupt","runSettings":`+test.settings+`}`, "", http.StatusCreated)
			if steer := fixture.steers(2)[1]; steer.Message != "same" || steer.Choices != nil {
				t.Fatalf("steer with unchanged choices = %+v, choices %+v", steer, steer.Choices)
			}
			if told := fixture.observer.told(configuredChange); len(told) != 1 {
				t.Fatalf("unchanged choices were announced: %v", told)
			}
		})
	}
}

// A steer the device refused changed nothing: the message waits with its
// choices, and starts the next turn with them.
func TestRefusedSteerKeepsNoChoices(t *testing.T) {
	t.Parallel()
	fixture := newChoicesFixture(t, "claude", store.CreateAgentSessionInput{Model: "opus"})
	fixture.daemon.mu.Lock()
	fixture.daemon.refusal = "This session is not accepting active steer input."
	fixture.daemon.mu.Unlock()
	fixture.client.queue(http.MethodPost, fixture.path, `{"text":"switched","delivery":"interrupt","runSettings":{"model":"claude-opus-5-6"}}`, "", http.StatusCreated)
	if steer := fixture.steers(1)[0]; steer.Choices == nil || steer.Choices.Model != "claude-opus-5-6" {
		t.Fatalf("steer choices = %+v", steer.Choices)
	}
	if saved := fixture.saved(); saved.Model != "opus" {
		t.Fatalf("a refused steer saved model %q", saved.Model)
	}
	if told := fixture.observer.told(configuredChange); len(told) != 0 {
		t.Fatalf("a refused steer was announced: %v", told)
	}
	fixture.daemon.complete(fixture.session, "done")
	run := fixture.daemon.waitForRuns(1)[0]
	if run.Input.Prompt != "switched" || run.Model != "claude-opus-5-6" {
		t.Fatalf("next turn = %q on %q", run.Input.Prompt, run.Model)
	}
}

// A running turn cannot change its account: a message that chose another
// waits for the turn's end, also when the person steers it by hand, and
// starts the next turn there. An answer to the turn's question still goes
// in, without the choices made for the other account.
func TestMessageForAnotherAccountStartsTheNextTurn(t *testing.T) {
	t.Parallel()
	fixture := newChoicesFixture(t, "claude", store.CreateAgentSessionInput{Model: "opus"})
	agent := func(id string) store.AgentProjection {
		return store.AgentProjection{
			ID: id, WorkspaceID: "ws_queue", DeviceID: "dev_queue", DeviceLabel: "Queue Device",
			Provider: "claude", Status: "healthy", AuthMode: "local_config", SecretStored: "local",
			ConfigScope: "workspace", ConfigLabel: "device local login", LastSeenLabel: "online",
		}
	}
	other := agent("agent_other")
	other.ProfileID, other.ProfileLabel = "claude_other", "Other account"
	if err := fixture.backing.RegisterDaemon(context.Background(), store.DaemonRegistration{
		Device:    store.DeviceProjection{ID: "dev_queue", Label: "Queue Device", Status: "connected", LastSeenLabel: "online"},
		Workspace: store.WorkspaceProjection{ID: "ws_queue", Name: "Queue", LocalPath: t.TempDir(), Baseline: "main"},
		Agents:    []store.AgentProjection{agent("agent_queue"), other},
	}); err != nil {
		t.Fatal(err)
	}
	const elsewhere = `"runSettings":{"agentId":"agent_other","profileId":"claude_other","provider":"claude","model":"claude-other"}`

	fixture.daemon.questionEvent(fixture.session.ID, "toolu_q", "")
	waitForTest(t, "the question to hold the turn", func() bool {
		return fixture.server.chatSteers.waitsOnQuestion(fixture.session.ID)
	})
	fixture.client.queue(http.MethodPost, fixture.path, `{"text":"my answer","delivery":"boundary",`+elsewhere+`}`, "", http.StatusCreated)
	if steer := fixture.steers(1)[0]; steer.Message != "my answer" || steer.Choices != nil {
		t.Fatalf("answer = %+v, choices %+v", steer, steer.Choices)
	}
	fixture.daemon.toolEvent(fixture.session.ID, "call_1", "running")
	waitForTest(t, "the question to stop holding the turn", func() bool {
		return !fixture.server.chatSteers.waitsOnQuestion(fixture.session.ID)
	})

	fixture.client.queue(http.MethodPost, fixture.path, `{"text":"over there","delivery":"interrupt",`+elsewhere+`}`, "", http.StatusCreated)
	var held store.ChatQueueItem
	waitForTest(t, "the message to wait for the turn's end", func() bool {
		items := fixture.client.queue(http.MethodGet, fixture.path, "", "", http.StatusOK).Items
		if len(items) != 1 {
			return false
		}
		held = items[0]
		return held.State == store.ChatQueueStateQueued && held.Delivery == ""
	})
	status, raw := fixture.client.call(http.MethodPost, fixture.path+"/"+held.ID+"/steer", "", "")
	if status != http.StatusConflict || !strings.Contains(string(raw), "another account") {
		t.Fatalf("steering it by hand = %d %s", status, raw)
	}
	time.Sleep(100 * time.Millisecond)
	if got := fixture.daemon.steeredTexts(); len(got) != 1 {
		t.Fatalf("steered = %v", got)
	}
	if saved := fixture.saved(); saved.Model != "opus" || saved.AgentID != "agent_queue" {
		t.Fatalf("the running session changed: model %q on %q", saved.Model, saved.AgentID)
	}

	fixture.daemon.complete(fixture.session, "done")
	run := fixture.daemon.waitForRuns(1)[0]
	if run.Input.Prompt != "over there" || run.AgentID != "agent_other" || run.Model != "claude-other" {
		t.Fatalf("next turn = %q on %q with %q", run.Input.Prompt, run.AgentID, run.Model)
	}
}
