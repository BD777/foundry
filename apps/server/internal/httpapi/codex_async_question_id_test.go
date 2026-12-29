package httpapi

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// A Codex async question is held under its message id, "<turn input>/<call
// id>". The reply that answers it names the call id the runtime matches.
func TestCodexAsyncQuestionItemNamesTheRuntimeCallID(t *testing.T) {
	t.Parallel()
	event := store.AgentSessionEvent{
		ID:        "evt_async",
		SessionID: "sess_helper",
		Message: &store.TranscriptMessage{
			ID:        "input-1/call_7aa",
			Kind:      "assistant",
			Delivery:  "async",
			Questions: []store.AgentQuestion{{Title: "a.txt or b.txt?", Options: []string{"a.txt", "b.txt"}}},
		},
	}
	items := pendingItemsFromEvent(event, false)
	if len(items) != 1 || items[0].MessageID != "input-1/call_7aa" {
		t.Fatalf("items = %+v, want one held under input-1/call_7aa", items)
	}

	reply := strings.TrimSpace(agentQuestionReplyText(items[0].MessageID, "a.txt or b.txt?", "b.txt"))
	body := strings.TrimSuffix(strings.TrimPrefix(reply, agentQuestionReplyOpen), agentQuestionReplyClose)
	var entries []struct {
		QuestionItemID string `json:"questionItemId"`
	}
	if err := json.Unmarshal([]byte(strings.TrimSpace(body)), &entries); err != nil || len(entries) != 1 {
		t.Fatalf("reply envelope %q: %v", reply, err)
	}
	if want := `["request_user_input_async","call_7aa",0]`; entries[0].QuestionItemID != want {
		t.Fatalf("questionItemId = %s, want %s", entries[0].QuestionItemID, want)
	}
}

// Codex reads `$name` and `@name` anywhere in a message as an invoked skill
// or plugin. A question's own text and id carry them escaped, as Codex's apps
// send them (0.180), and read back unchanged; the person's answer keeps them.
func TestQuestionReplyEscapesOnlyTheQuestionsMentions(t *testing.T) {
	t.Parallel()
	question := "Use $prompt or `npm i @scope/pkg`?"
	set, err := questionSetReply("in/call_$1", []store.AgentQuestion{{Title: question}}, []string{"No, use $other"}, 0)
	if err != nil {
		t.Fatal(err)
	}
	none, err := agentQuestionNoAnswerText("closed", []questionRef{{itemID: "in/call_$1", question: question}})
	if err != nil {
		t.Fatal(err)
	}
	for name, reply := range map[string]string{"one": agentQuestionReplyText("in/call_$1", question, "No, use $other"), "set": set, "no answer": none} {
		wantSigils := 1
		if name == "no answer" {
			wantSigils = 0
		}
		if got := strings.Count(reply, "$") + strings.Count(reply, "@"); got != wantSigils {
			t.Errorf("%s: %d raw mention marks, want %d: %s", name, got, wantSigils, reply)
		}
		body := strings.TrimSuffix(strings.TrimPrefix(strings.TrimSpace(reply), agentQuestionReplyOpen), agentQuestionReplyClose)
		var entries []struct{ QuestionItemID, Question, Answer string }
		if err := json.Unmarshal([]byte(body), &entries); err != nil || len(entries) != 1 {
			t.Fatalf("%s: %q: %v", name, reply, err)
		}
		if entries[0].Question != question || entries[0].QuestionItemID != `["request_user_input_async","call_$1",0]` {
			t.Errorf("%s reads back as %+v", name, entries[0])
		}
	}
}
