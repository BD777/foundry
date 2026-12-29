package httpapi

import (
	"context"
	"net/http"
	"strconv"
	"testing"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

func (d *queueDaemon) steeredTexts() []string {
	d.mu.Lock()
	defer d.mu.Unlock()
	texts := []string{}
	for _, steer := range d.steered {
		texts = append(texts, steer.Message)
	}
	return texts
}

func (d *queueDaemon) toolEvent(sessionID, callID, status string) {
	d.write("tool_"+callID+"_"+status, wsSessionEventType, map[string]any{"event": map[string]any{
		"id": "evt_tool_" + callID + "_" + status, "sessionId": sessionID, "label": "Running command", "level": "info",
		"message": map[string]any{"id": callID, "kind": "tool", "callId": callID, "status": status, "text": "sleep 5"},
	}})
}

// A person's message sent during a turn waits on the server for its
// delivery (DEV-082): boundary until a tool runs (Codex: for a moment),
// interrupt at once, turn_end for the next turn. Until it goes in the
// person can change or withdraw it, and a turn that ends first starts the
// next with it.
func TestChatQueueDeliveryModes(t *testing.T) {
	t.Parallel()
	for _, provider := range []string{"claude", "codex", "antigravity"} {
		t.Run(provider, func(t *testing.T) {
			backing := newEmptyTestStore(t)
			ctx := context.Background()
			registerQueueDevice(t, backing, provider)
			session, err := backing.CreateAgentSession(ctx, store.CreateAgentSessionInput{
				WorkspaceID: "ws_queue", AgentID: "agent_queue", Provider: provider, Prompt: "running", Source: "chat",
			})
			if err != nil {
				t.Fatal(err)
			}
			if _, err := backing.StartAgentSession(ctx, session.ID); err != nil {
				t.Fatal(err)
			}
			server := NewServer(backing)
			live := serveForTest(t, server)
			client := queueClient{t: t, server: server, url: live.URL}
			daemon := connectQueueDaemon(t, live.URL, "dev_queue", "ws_queue", provider, []string{session.ID}, "codex_active_steer")
			path := "/api/chats/" + session.ID + "/queue"

			if status, raw := client.call(http.MethodPost, path, `{"text":"x","delivery":"later"}`, ""); status != http.StatusBadRequest {
				t.Fatalf("unknown delivery = %d %s", status, raw)
			}

			// Boundary: held while the model generates.
			queue := client.queue(http.MethodPost, path, `{"text":"at the next step","delivery":"boundary"}`, "", http.StatusCreated)
			held := queue.Items[0]
			if held.Delivery != store.DeliveryBoundary || held.DeliverySince == "" || held.FallbackAt == "" {
				t.Fatalf("boundary message = %+v", held)
			}
			since, _ := time.Parse(time.RFC3339Nano, held.DeliverySince)
			fallback, _ := time.Parse(time.RFC3339Nano, held.FallbackAt)
			if fallback.Sub(since) != store.ChatBoundaryLimit {
				t.Fatalf("fallback %v after %v", fallback, since)
			}
			time.Sleep(200 * time.Millisecond)
			if got := daemon.steeredTexts(); len(got) != 0 {
				t.Fatalf("steered before any step: %v", got)
			}

			// The person withdraws it, then sends another: it stays theirs to
			// change until it goes in.
			client.queue(http.MethodDelete, path+"/"+held.ID, "", "", http.StatusOK)
			queue = client.queue(http.MethodPost, path, `{"text":"after this turn"}`, "", http.StatusCreated)
			queue = client.queue(http.MethodPost, path, `{"text":"boundary two","delivery":"boundary"}`, "", http.StatusCreated)
			if len(queue.Items) != 2 || queue.Items[0].Delivery != "" {
				t.Fatalf("queue = %+v", queue.Items)
			}

			// A tool starts: Claude takes it at once, Codex once the tool ran
			// for a moment.
			started := time.Now()
			daemon.toolEvent(session.ID, "call_1", "running")
			waitForTest(t, "the boundary message to go in", func() bool {
				got := daemon.steeredTexts()
				return len(got) == 1 && got[0] == "boundary two"
			})
			waited := time.Since(started)
			if provider == "codex" && waited < chatBoundarySettle-100*time.Millisecond {
				t.Fatalf("codex steered %v after the tool started, before it settled", waited)
			}
			if provider != "codex" && waited > chatBoundarySettle {
				t.Fatalf("%s steered %v after the tool started", provider, waited)
			}
			daemon.toolEvent(session.ID, "call_1", "completed")

			// The turn_end message switches to interrupt: it goes in at once.
			waitForTest(t, "the steered message to leave the queue", func() bool {
				queue = client.queue(http.MethodGet, path, "", "", http.StatusOK)
				got := queueTextsOf(queue)
				return len(got) == 1 && got[0] == "after this turn"
			})
			item := queue.Items[0]
			client.queue(http.MethodPatch, path+"/"+item.ID, `{"delivery":"interrupt","expectedRevision":`+strconv.FormatInt(item.Revision, 10)+`}`, "", http.StatusOK)
			waitForTest(t, "the interrupt message to go in", func() bool {
				return len(daemon.steeredTexts()) == 2
			})
			// Antigravity holds a boundary message itself; an interrupt there
			// cancels what runs, so only the person's is one.
			boundaryAs := store.DeliveryInterrupt
			if provider == "antigravity" {
				boundaryAs = store.DeliveryBoundary
			}
			daemon.mu.Lock()
			deliveries := []string{daemon.steered[0].Delivery, daemon.steered[1].Delivery}
			daemon.mu.Unlock()
			if deliveries[0] != boundaryAs || deliveries[1] != store.DeliveryInterrupt {
				t.Fatalf("deliveries = %v", deliveries)
			}

			// A boundary message whose turn ends first starts the next turn,
			// ahead of one queued before it for the turn's end.
			client.queue(http.MethodPost, path, `{"text":"next turn"}`, "", http.StatusCreated)
			client.queue(http.MethodPost, path, `{"text":"held at the end","delivery":"boundary"}`, "", http.StatusCreated)
			daemon.complete(session, "done")
			runs := daemon.waitForRuns(1)
			if runs[0].Input.Prompt != "held at the end" {
				t.Fatalf("next turn = %+v", runs[0].Input)
			}
			if got := daemon.steeredTexts(); len(got) != 2 {
				t.Fatalf("steered after the turn = %v", got)
			}
		})
	}
}

// A runtime that takes no message mid-turn makes a held message wait for
// the turn's end, and says so.
func TestChatQueueDeliveryWithoutSteering(t *testing.T) {
	t.Parallel()
	backing := newEmptyTestStore(t)
	ctx := context.Background()
	registerQueueDevice(t, backing, "mock")
	session, err := backing.CreateAgentSession(ctx, store.CreateAgentSessionInput{
		WorkspaceID: "ws_queue", AgentID: "agent_queue", Provider: "mock", Prompt: "running", Source: "chat",
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := backing.StartAgentSession(ctx, session.ID); err != nil {
		t.Fatal(err)
	}
	server := NewServer(backing)
	live := serveForTest(t, server)
	client := queueClient{t: t, server: server, url: live.URL}
	connectQueueDaemon(t, live.URL, "dev_queue", "ws_queue", "mock", []string{session.ID})
	path := "/api/chats/" + session.ID + "/queue"
	client.queue(http.MethodPost, path, `{"text":"now please","delivery":"interrupt"}`, "", http.StatusCreated)
	waitForTest(t, "the message to wait for the turn's end", func() bool {
		queue := client.queue(http.MethodGet, path, "", "", http.StatusOK)
		return len(queue.Items) == 1 && queue.Items[0].Delivery == "" && queue.Items[0].State == store.ChatQueueStateQueued
	})
}

// A session another session started (a handoff, a child) is a chat the
// person talks to as well: their message waits on the server for its
// delivery like in their own chat, and one held when the turn ends starts
// the next. A background helper keeps no queue.
func TestChatQueueCoversSessionsAnotherSessionStarted(t *testing.T) {
	t.Parallel()
	backing := newEmptyTestStore(t)
	ctx := context.Background()
	registerQueueDevice(t, backing, "claude")
	parent, err := backing.CreateAgentSession(ctx, store.CreateAgentSessionInput{
		WorkspaceID: "ws_queue", AgentID: "agent_queue", Provider: "claude", Prompt: "orchestrate", Source: "chat",
	})
	if err != nil {
		t.Fatal(err)
	}
	child, err := backing.CreateAgentSession(ctx, store.CreateAgentSessionInput{
		WorkspaceID: "ws_queue", AgentID: "agent_queue", Provider: "claude", Prompt: "handed off",
		Source: "agent", ParentSessionID: parent.ID,
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := backing.StartAgentSession(ctx, child.ID); err != nil {
		t.Fatal(err)
	}
	helper, err := backing.CreateAgentSession(ctx, store.CreateAgentSessionInput{
		WorkspaceID: "ws_queue", AgentID: "agent_queue", Provider: "claude", Prompt: "name it", Source: "naming",
	})
	if err != nil {
		t.Fatal(err)
	}
	server := NewServer(backing)
	live := serveForTest(t, server)
	client := queueClient{t: t, server: server, url: live.URL}
	daemon := connectQueueDaemon(t, live.URL, "dev_queue", "ws_queue", "claude", []string{child.ID})

	if status, raw := client.call(http.MethodGet, "/api/chats/"+helper.ID+"/queue", "", ""); status != http.StatusNotFound {
		t.Fatalf("helper queue = %d %s", status, raw)
	}

	path := "/api/chats/" + child.ID + "/queue"
	client.queue(http.MethodPost, path, `{"text":"at the next step","delivery":"boundary"}`, "", http.StatusCreated)
	time.Sleep(200 * time.Millisecond)
	if got := daemon.steeredTexts(); len(got) != 0 {
		t.Fatalf("steered before any step: %v", got)
	}
	daemon.toolEvent(child.ID, "call_1", "running")
	waitForTest(t, "the boundary message to go in", func() bool {
		got := daemon.steeredTexts()
		return len(got) == 1 && got[0] == "at the next step"
	})
	daemon.toolEvent(child.ID, "call_1", "completed")
	// Until the server has read the tool's end, the tool still runs: a
	// message held now would go into this turn at that step.
	waitForTest(t, "the tool to end", func() bool {
		_, running := server.chatSteers.toolStartedAt(child.ID)
		return !running
	})

	// The turn ends before the next step: the held message starts the next.
	client.queue(http.MethodPost, path, `{"text":"held at the end","delivery":"boundary"}`, "", http.StatusCreated)
	daemon.complete(child, "done")
	waitForTest(t, "the held message to start the child's next turn", func() bool {
		for _, run := range daemon.dispatched() {
			if run.ID == child.ID && run.Input.Prompt == "held at the end" {
				return true
			}
		}
		return false
	})
}

func (d *queueDaemon) questionEvent(sessionID, callID, delivery string) {
	message := map[string]any{"id": callID, "kind": "assistant", "text": "Which greeting?",
		"questions": []map[string]any{{"title": "Which greeting?", "options": []string{"Hello", "Bonjour"}, "unranked": true}}}
	if delivery != "" {
		message["delivery"] = delivery
	}
	d.write("question_"+callID, wsSessionEventType, map[string]any{"event": map[string]any{
		"id": "evt_question_" + callID, "sessionId": sessionID, "label": "Response stream", "level": "info",
		"message": message,
	}})
}

// While Claude waits on its question (DEV-120), what the person writes in
// the chat is their answer: a boundary message goes in at once, not when
// the question gave up. Codex's questions do not hold the turn: its
// messages keep waiting for a step.
func TestChatQueueBoundaryWhileQuestionWaits(t *testing.T) {
	t.Parallel()
	for _, provider := range []string{"claude", "codex"} {
		t.Run(provider, func(t *testing.T) {
			backing := newEmptyTestStore(t)
			ctx := context.Background()
			registerQueueDevice(t, backing, provider)
			session, err := backing.CreateAgentSession(ctx, store.CreateAgentSessionInput{
				WorkspaceID: "ws_queue", AgentID: "agent_queue", Provider: provider, Prompt: "running", Source: "chat",
			})
			if err != nil {
				t.Fatal(err)
			}
			if _, err := backing.StartAgentSession(ctx, session.ID); err != nil {
				t.Fatal(err)
			}
			server := NewServer(backing)
			live := serveForTest(t, server)
			client := queueClient{t: t, server: server, url: live.URL}
			daemon := connectQueueDaemon(t, live.URL, "dev_queue", "ws_queue", provider, []string{session.ID}, "codex_active_steer")
			path := "/api/chats/" + session.ID + "/queue"

			if provider == "claude" {
				daemon.questionEvent(session.ID, "toolu_q", "")
			} else {
				daemon.questionEvent(session.ID, "call_q", "async")
			}
			if provider == "claude" {
				waitForTest(t, "the question to hold the turn", func() bool {
					return server.chatSteers.waitsOnQuestion(session.ID)
				})
			} else {
				time.Sleep(200 * time.Millisecond)
				if server.chatSteers.waitsOnQuestion(session.ID) {
					t.Fatal("an async question holds the turn")
				}
			}
			client.queue(http.MethodPost, path, `{"text":"Bonjour please","delivery":"boundary"}`, "", http.StatusCreated)
			if provider == "claude" {
				waitForTest(t, "the reply to go in while the question waits", func() bool {
					got := daemon.steeredTexts()
					return len(got) == 1 && got[0] == "Bonjour please"
				})
				// Once Claude moves on, a step is a tool again.
				daemon.toolEvent(session.ID, "call_2", "running")
				waitForTest(t, "the question to stop holding the turn", func() bool {
					return !server.chatSteers.waitsOnQuestion(session.ID)
				})
				return
			}
			time.Sleep(300 * time.Millisecond)
			if got := daemon.steeredTexts(); len(got) != 0 {
				t.Fatalf("codex steered without a step: %v", got)
			}
		})
	}
}
