package httpapi

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"unicode/utf8"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

func TestPromptPreviewCutsOnACharacterBoundary(t *testing.T) {
	t.Parallel()
	short, cut := promptPreview("hello", 5)
	if short != "hello" || cut {
		t.Fatalf("a text that fits = %q, %v", short, cut)
	}
	// Three bytes per character: the byte length passes the limit while the
	// character count does not.
	fits, cut := promptPreview("拾墨拾墨", 4)
	if fits != "拾墨拾墨" || cut {
		t.Fatalf("a text of exactly the limit = %q, %v", fits, cut)
	}
	preview, cut := promptPreview("拾墨拾墨拾", 4)
	if preview != "拾墨拾墨" || !cut || !utf8.ValidString(preview) {
		t.Fatalf("a longer text = %q, %v", preview, cut)
	}
	dropped, cut := promptPreview("anything", 0)
	if dropped != "" || !cut {
		t.Fatalf("a zero limit = %q, %v", dropped, cut)
	}
	if empty, cut := promptPreview("", 0); empty != "" || cut {
		t.Fatalf("an empty text = %q, %v", empty, cut)
	}
}

func TestSessionListViewPreviewsAndDeduplicatesPrompts(t *testing.T) {
	t.Parallel()
	long := strings.Repeat("长", sessionListPromptRunes+10)
	sessions := []store.AgentSession{
		{ID: "same", Prompt: long, Input: store.SessionInput{Prompt: long}},
		{ID: "differs", Prompt: "Opening goal", Input: store.SessionInput{Prompt: long + "!"}},
		{ID: "short", Prompt: "Fix it", Input: store.SessionInput{Prompt: "Fix it"}},
	}
	if got := sessionListView(sessions, "", false); got[0].Prompt != long {
		t.Fatal("the full view must leave the rows as they are")
	}
	got := sessionListView(sessions, sessionViewList, false)
	if got[0].Prompt != "" || got[0].PromptTruncated {
		t.Fatalf("a prompt its input repeats is dropped: %+v", got[0])
	}
	if n := utf8.RuneCountInString(got[0].Input.Prompt); n != sessionListPromptRunes || !got[0].Input.PromptTruncated {
		t.Fatalf("input prompt = %d characters, truncated %v", n, got[0].Input.PromptTruncated)
	}
	if got[1].Prompt != "Opening goal" || got[1].PromptTruncated || !got[1].Input.PromptTruncated {
		t.Fatalf("a distinct short prompt stays, the long input is cut: %+v", got[1])
	}
	if got[2].Prompt != "" || got[2].Input.Prompt != "Fix it" || got[2].Input.PromptTruncated {
		t.Fatalf("a short session is not marked: %+v", got[2])
	}
}

func TestLimitSessionPromptsWithZeroDropsThem(t *testing.T) {
	t.Parallel()
	got := limitSessionPrompts([]store.AgentSession{{Prompt: "a", Input: store.SessionInput{Prompt: "b"}}}, 0)
	if got[0].Prompt != "" || got[0].Input.Prompt != "" || !got[0].PromptTruncated || !got[0].Input.PromptTruncated {
		t.Fatalf("%+v", got[0])
	}
}

func TestListAgentSessionsListViewCarriesPromptPreviews(t *testing.T) {
	t.Parallel()
	server := NewServer(newEmptyTestStore(t))
	registerDeviceForTest(t, server, `{
		"device":{"id":"dev_list","label":"Device","status":"connected","lastSeenLabel":"online"},
		"workspace":{"id":"ws_list","name":"Workspace","localPath":"/tmp/list","baseline":"main","contextSummary":"list test","acceptedCount":0,"resolvedCount":0},
		"providerHealth":[{"provider":"codex","status":"healthy","authMode":"local_config","secretStored":"local"}],
		"agents":[{"id":"agent_list","workspaceId":"ws_list","deviceId":"dev_list","deviceLabel":"Device","provider":"codex","status":"healthy","authMode":"local_config","secretStored":"local","configScope":"workspace","configLabel":"local","lastSeenLabel":"online"}]
	}`)
	long := strings.Repeat("长", 3000)
	body, err := json.Marshal(map[string]string{"workspaceId": "ws_list", "agentId": "agent_list", "provider": "codex", "prompt": long})
	if err != nil {
		t.Fatal(err)
	}
	postJSONForTest(t, server, "/api/agent-sessions", string(body), http.StatusCreated)

	full := getJSONForTest(t, server, "/api/agent-sessions?workspaceId=ws_list", http.StatusOK)
	if full[0]["prompt"] != long {
		t.Fatal("the default list must keep full prompts")
	}
	response := requestForTest(t, server, http.MethodGet, "/api/agent-sessions?workspaceId=ws_list&view=list", "", http.StatusOK)
	var rows []map[string]any
	if err := json.Unmarshal(response.Body.Bytes(), &rows); err != nil {
		t.Fatal(err)
	}
	input, _ := rows[0]["input"].(map[string]any)
	prompt, _ := input["prompt"].(string)
	if utf8.RuneCountInString(prompt) != sessionListPromptRunes || input["promptTruncated"] != true {
		t.Fatalf("input = %d characters, promptTruncated %v", utf8.RuneCountInString(prompt), input["promptTruncated"])
	}
	if _, repeated := rows[0]["prompt"]; repeated && rows[0]["prompt"] != "" {
		t.Fatalf("a prompt its input repeats stays out: %v", rows[0]["prompt"])
	}
	etag := response.Header().Get("ETag")
	if etag == "" {
		t.Fatal("the list view answers with an ETag")
	}
	again := httptest.NewRequest(http.MethodGet, "/api/agent-sessions?workspaceId=ws_list&view=list", nil)
	again.Header.Set("If-None-Match", etag)
	recorded := httptest.NewRecorder()
	server.Routes().ServeHTTP(recorded, again)
	if recorded.Code != http.StatusNotModified {
		t.Fatalf("an unchanged list = %d, want 304", recorded.Code)
	}
	requestForTest(t, server, http.MethodGet, "/api/agent-sessions?workspaceId=ws_list&view=wide", "", http.StatusBadRequest)
}

func TestOperationListViewLeavesOutPromptAndBinding(t *testing.T) {
	t.Parallel()
	op := store.PersonalAgentOperation{
		ID: "paop_1", ItemID: "item_1", InputID: "in_1", Prompt: "Compare formats", Status: "review", SessionID: "sess_1",
		Binding: &store.ModelLaunchBinding{},
	}
	encoded, err := json.Marshal(operationListView([]store.PersonalAgentOperation{op}))
	if err != nil {
		t.Fatal(err)
	}
	var rows []map[string]any
	if err := json.Unmarshal(encoded, &rows); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"prompt", "binding"} {
		if _, present := rows[0][name]; present {
			t.Fatalf("%s is in the list view: %s", name, encoded)
		}
	}
	for name, want := range map[string]string{"id": "paop_1", "itemId": "item_1", "inputId": "in_1", "status": "review", "sessionId": "sess_1"} {
		if rows[0][name] != want {
			t.Fatalf("%s = %v, want %s", name, rows[0][name], want)
		}
	}
	whole, err := json.Marshal(op)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(whole), `"prompt":"Compare formats"`) {
		t.Fatalf("the default operation keeps its prompt: %s", whole)
	}
}
