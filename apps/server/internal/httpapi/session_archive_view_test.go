package httpapi

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"reflect"
	"testing"

	"github.com/foundry-dev/foundry/apps/server/internal/sqlitestore"
	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

func getWithETag(t *testing.T, url, etag string) (*http.Response, []byte) {
	t.Helper()
	request, err := http.NewRequest(http.MethodGet, url, nil)
	if err != nil {
		t.Fatal(err)
	}
	if etag != "" {
		request.Header.Set("If-None-Match", etag)
	}
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	body, _ := io.ReadAll(response.Body)
	return response, body
}

func archivedSessionsFixture(t *testing.T) (*sqlitestore.Store, *httptest.Server, []store.AgentSession) {
	t.Helper()
	ctx := context.Background()
	backing := newEmptyTestStore(t)
	registerQueueDevice(t, backing, "claude")
	var sessions []store.AgentSession
	for _, prompt := range []string{"first long prompt", "second long prompt", "third long prompt"} {
		session, err := backing.CreateAgentSession(ctx, store.CreateAgentSessionInput{WorkspaceID: "ws_queue", AgentID: "agent_queue", Provider: "claude", Prompt: prompt, Source: "chat"})
		if err != nil {
			t.Fatal(err)
		}
		session, err = backing.CompleteAgentSession(ctx, session.ID, "done", "native_"+session.ID)
		if err != nil {
			t.Fatal(err)
		}
		sessions = append(sessions, session)
	}
	if _, err := backing.ArchiveChats(ctx, store.ArchiveChatsInput{WorkspaceID: "ws_queue", ChatIDs: []string{sessions[0].ID, sessions[1].ID}}, false); err != nil {
		t.Fatal(err)
	}
	return backing, serveForTest(t, NewServer(backing)), sessions
}

func decodeRows(t *testing.T, raw []byte) []map[string]any {
	t.Helper()
	var rows []map[string]any
	if err := json.Unmarshal(raw, &rows); err != nil {
		t.Fatalf("%v: %s", err, raw)
	}
	return rows
}

// view=list of the archive (archived=only) leaves out the prompts, marking
// them cut, and keeps every other field of the row.
func TestArchivedListViewDropsPromptsOnly(t *testing.T) {
	t.Parallel()
	_, live, _ := archivedSessionsFixture(t)
	for _, mode := range []string{"only"} {
		base := live.URL + "/api/agent-sessions?workspaceId=ws_queue&archived=" + mode
		_, fullRaw := getWithETag(t, base, "")
		response, listRaw := getWithETag(t, base+"&view=list", "")
		if response.StatusCode != http.StatusOK {
			t.Fatalf("%s list=%d %s", mode, response.StatusCode, listRaw)
		}
		full, list := decodeRows(t, fullRaw), decodeRows(t, listRaw)
		if len(full) == 0 || len(full) != len(list) {
			t.Fatalf("%s: %d full rows, %d list rows", mode, len(full), len(list))
		}
		for index, row := range full {
			if row["prompt"] == "" {
				t.Fatalf("%s: full row %v has no prompt", mode, row["id"])
			}
			row["prompt"] = ""
			input := row["input"].(map[string]any)
			input["prompt"] = ""
			if list[index]["promptTruncated"] != true {
				t.Fatalf("%s row %d: a dropped prompt is marked cut", mode, index)
			}
			delete(list[index], "promptTruncated")
			delete(list[index]["input"].(map[string]any), "promptTruncated")
			if !reflect.DeepEqual(row, list[index]) {
				t.Fatalf("%s row %d differs beyond the prompts:\nfull %v\nlist %v", mode, index, row, list[index])
			}
		}
		if response.Header.Get("ETag") == "" {
			t.Fatalf("%s: a list view answers with an ETag", mode)
		}
	}
}

func TestAgentSessionListViewIsConditionalAndValidated(t *testing.T) {
	t.Parallel()
	_, live, _ := archivedSessionsFixture(t)
	url := live.URL + "/api/agent-sessions?workspaceId=ws_queue&archived=only&view=list"
	first, _ := getWithETag(t, url, "")
	etag := first.Header.Get("ETag")
	again, body := getWithETag(t, url, etag)
	if again.StatusCode != http.StatusNotModified || len(body) != 0 {
		t.Fatalf("unchanged list=%d %q", again.StatusCode, body)
	}
	if bad, raw := getWithETag(t, url+"x", ""); bad.StatusCode != http.StatusBadRequest {
		t.Fatalf("unknown view=%d %s", bad.StatusCode, raw)
	}
}

func TestArchivedCountMatchesTheArchivedList(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	backing, live, sessions := archivedSessionsFixture(t)
	count := func(workspaceID string) (int, string) {
		t.Helper()
		response, raw := getWithETag(t, live.URL+"/api/agent-sessions/archive-count?workspaceId="+workspaceID, "")
		if response.StatusCode != http.StatusOK {
			t.Fatalf("count=%d %s", response.StatusCode, raw)
		}
		var answer struct {
			Count int `json:"count"`
		}
		if err := json.Unmarshal(raw, &answer); err != nil {
			t.Fatal(err)
		}
		return answer.Count, response.Header.Get("ETag")
	}
	_, listed := getWithETag(t, live.URL+"/api/agent-sessions?workspaceId=ws_queue&archived=only", "")
	got, etag := count("ws_queue")
	if want := len(decodeRows(t, listed)); got != 2 || got != want {
		t.Fatalf("count=%d, archived list holds %d, want 2", got, want)
	}
	if unchanged, _ := getWithETag(t, live.URL+"/api/agent-sessions/archive-count?workspaceId=ws_queue", etag); unchanged.StatusCode != http.StatusNotModified {
		t.Fatalf("unchanged count=%d", unchanged.StatusCode)
	}
	if _, err := backing.ArchiveChats(ctx, store.ArchiveChatsInput{WorkspaceID: "ws_queue", ChatIDs: []string{sessions[0].ID}}, true); err != nil {
		t.Fatal(err)
	}
	if got, _ := count("ws_queue"); got != 1 {
		t.Fatalf("count after restoring one = %d, want 1", got)
	}
}
