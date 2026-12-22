package httpapi

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/personalagent/prompt"
	"github.com/foundry-dev/foundry/apps/server/internal/rollover"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// The home conversation goes on in a fresh session when the assistant asks
// for it, when its context passed the limit and when the person starts a new
// topic; otherwise it continues (DEV-336). The next part's run carries how
// the earlier one ended, and the home reads every break with its reason.
func TestAssistantHomeConversationStartsFreshAtItsBreaks(t *testing.T) {
	t.Parallel()
	f := newDigestFixture(t)
	ctx := context.Background()
	agent := defaultAssistantOf(t, f.server, f.aliceID)
	say := func(id, text string) wsRunSessionPayload {
		t.Helper()
		if _, err := f.server.assistant.CaptureInbox(ctx, agent, "web", store.PersonalAgentInboxCapture{MessageID: id, Text: text}); err != nil {
			t.Fatal(err)
		}
		f.server.assistant.DrainInbox(ctx)
		return f.daemon.nextChatRun()
	}
	finish := func(run wsRunSessionPayload, answer string) {
		t.Helper()
		f.daemon.complete(run.Session, answer)
		waitForStatus(t, f.db, run.Session.ID, "completed")
	}

	first := say("m1", "把家庭预算网页的导出做完")
	finish(first, "导出已经交给帮手做完了。")
	if same := say("m2", "导出按月份分表"); same.Session.ID != first.Session.ID {
		t.Fatalf("a quick follow-up left the conversation: %s", same.Session.ID)
	} else {
		finish(same, "好的，按月份分表。")
	}

	// The assistant closes the part with a handoff note.
	if _, err := f.server.assistant.RequestNewConversation(ctx, agent, first.Session.ID, rollover.Assistant, "预算导出已完成，按月份分表。"); err != nil {
		t.Fatal(err)
	}
	second := say("m3", "下周三提醒我交房租")
	if second.Session.ID == first.Session.ID {
		t.Fatal("the requested break did not start a new session")
	}
	files := map[string]string{}
	for _, file := range second.PersonalAgentFiles {
		files[file.Path] = file.Content
	}
	previous := files[prompt.PreviousConversationPath]
	for _, want := range []string{first.Session.ID, "you started a new conversation", "预算导出已完成，按月份分表。", "导出按月份分表", "好的，按月份分表。"} {
		if !strings.Contains(previous, want) {
			t.Fatalf("previous conversation file lacks %q:\n%s", want, previous)
		}
	}
	if !strings.Contains(files["AGENTS.md"], prompt.PreviousConversationPath) {
		t.Fatal("AGENTS.md does not point to the previous conversation")
	}
	finish(second, "记下了，下周三提醒你。")

	// A context past the limit for its model's window starts the next part
	// (DEV-428): 173K of a 1M window goes on, 500K of it does not. The
	// newest report names no window; the one before it does.
	report := func(id string, tokens, window int64) {
		usage := &store.AgentContextUsage{InputTokens: &tokens, Model: "claude-opus-5-6",
			ConfiguredWindow: &store.ConfiguredContextWindow{Tokens: 1_000_000, Source: "official"}}
		if window > 0 {
			usage.ContextWindow = &window
		}
		if err := f.db.AppendAgentSessionEvent(ctx, store.AgentSessionEvent{
			ID: id, SessionID: second.Session.ID, Level: "info", Label: store.ProcessLabelModelRequestUsage,
			At:       time.Now().UTC().Format(time.RFC3339Nano),
			Metadata: &store.AgentSessionEventMetadata{ContextUsage: usage},
		}); err != nil {
			t.Fatal(err)
		}
	}
	report("evt_context_window", 120_000, 1_000_000)
	report("evt_context_173k", 173_397, 0)
	same := say("m4a", "顺便看看这个月的开销")
	if same.Session.ID != second.Session.ID {
		t.Fatal("173K of a 1M window started a new session")
	}
	finish(same, "这个月的开销看过了。")
	report("evt_context_full", 500_000, 0)
	third := say("m4", "再帮我看看下个月的开销")
	if third.Session.ID == second.Session.ID {
		t.Fatal("a full context did not start a new session")
	}
	finish(third, "下个月的开销看过了。")

	// The person's new topic.
	if _, err := f.server.assistant.PersonNewConversation(ctx, agent); err != nil {
		t.Fatal(err)
	}
	fourth := say("m5", "换个话题：周末去哪玩")
	if fourth.Session.ID == third.Session.ID {
		t.Fatal("the person's new topic did not start a new session")
	}

	request := httptest.NewRequest(http.MethodGet, "/api/assistants/"+agent.ID+"/conversation-breaks", nil)
	recorder := httptest.NewRecorder()
	f.server.testActor = &Actor{Kind: ActorAccount, Account: &store.User{ID: f.aliceID}}
	defer func() { f.server.testActor = nil }()
	f.server.Routes().ServeHTTP(recorder, request)
	var breaks []store.ConversationBreak
	if err := json.Unmarshal(recorder.Body.Bytes(), &breaks); err != nil || recorder.Code != http.StatusOK {
		t.Fatalf("breaks = %d %s", recorder.Code, recorder.Body.String())
	}
	got := map[string]store.ConversationBreak{}
	for _, b := range breaks {
		got[b.NextSessionID] = b
	}
	if b := got[second.Session.ID]; b.SessionID != first.Session.ID || b.Reason != rollover.Assistant || b.Note == "" {
		t.Fatalf("assistant break = %+v", b)
	}
	if b := got[third.Session.ID]; b.SessionID != second.Session.ID || b.Reason != rollover.ContextFull || b.ContextTokens != 500_000 {
		t.Fatalf("context break = %+v", b)
	}
	if b := got[fourth.Session.ID]; b.SessionID != third.Session.ID || b.Reason != rollover.Person {
		t.Fatalf("person break = %+v", b)
	}
}
