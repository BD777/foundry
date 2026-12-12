package httpapi

import (
	"context"
	"encoding/json"
	"net/http"
	"reflect"
	"testing"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

func (f *pendingFixture) read(path string) (pendingItemList, int) {
	f.t.Helper()
	recorder := doAuthCall(f.t, f.handler, authCall{method: http.MethodGet, path: path, cookie: f.cookie})
	var list pendingItemList
	if recorder.Code == http.StatusOK {
		if err := json.Unmarshal(recorder.Body.Bytes(), &list); err != nil {
			f.t.Fatal(err)
		}
	}
	return list, recorder.Code
}

func (f *pendingFixture) counts() pendingCounts {
	f.t.Helper()
	recorder := doAuthCall(f.t, f.handler, authCall{method: http.MethodGet, path: "/api/pending-items/counts", cookie: f.cookie})
	expectStatus(f.t, recorder, http.StatusOK, "pending counts")
	var counts pendingCounts
	if err := json.Unmarshal(recorder.Body.Bytes(), &counts); err != nil {
		f.t.Fatal(err)
	}
	return counts
}

// The counts the shell polls are the list's own counts, and the scoped reads
// hold only the open items: the cards of one chat, or every open one.
func TestPendingCountsAndScopedReadsAgreeWithTheList(t *testing.T) {
	t.Parallel()
	f := newPendingFixture(t)
	ctx := context.Background()
	userID := f.session.CreatedByUserID
	for _, item := range []store.PendingItem{
		{UserID: userID, WorkspaceID: "ws_pending", SessionID: f.session.ID, Source: store.PendingSourceQuestion, Key: "question:one", MessageID: "in/call_one", Title: "Which way?", Excerpt: "Which way?", Handler: store.PendingHandlerPerson},
		{UserID: userID, WorkspaceID: "ws_pending", SessionID: f.session.ID, Source: store.PendingSourceQuestion, Key: "question:two", MessageID: "in/call_two", Title: "And then?", Excerpt: "And then?", Handler: store.PendingHandlerPerson},
		{UserID: userID, WorkspaceID: "ws_pending", SessionID: f.session.ID, Source: store.PendingSourceQuestion, Key: "question:done", MessageID: "in/call_done", Title: "Settled", Excerpt: "Settled", Handler: store.PendingHandlerPerson},
		{UserID: userID, WorkspaceID: "ws_pending", SessionID: f.session.ID, Source: store.PendingSourceNotice, Key: "notice:one", Title: "A note", Excerpt: "A note", Note: "A note", Handler: store.PendingHandlerPerson},
		{UserID: userID, WorkspaceID: "ws_pending", SessionID: f.session.ID, Source: store.PendingSourceQuestion, Key: "question:assistant", MessageID: "in/call_assistant", Title: "Helper asks", Excerpt: "Helper asks", Handler: store.PendingHandlerAssistant},
		{UserID: userID, WorkspaceID: "ws_pending", Source: store.PendingSourceIssueQuestion, IssueID: "iss_counts", Key: "issue:one", Title: "Issue asks", Excerpt: "Issue asks", Handler: store.PendingHandlerPerson},
	} {
		recorded, _, err := f.server.store.RecordPendingItem(ctx, item)
		if err != nil {
			t.Fatal(err)
		}
		if item.Key == "question:done" {
			if _, err := f.server.store.SetPendingItemState(ctx, userID, recorded.ID, store.PendingDone); err != nil {
				t.Fatal(err)
			}
		}
	}

	list, _ := f.read("/api/pending-items")
	if len(list.Items) != 6 || list.Open != 3 || list.IssueOpen != 1 || list.NoticeOpen != 1 || list.AssistantOpen != 1 || list.BySession[f.session.ID] != 2 {
		t.Fatalf("list: %d items, counts %+v", len(list.Items), list.pendingCounts)
	}
	if counts := f.counts(); !reflect.DeepEqual(counts, list.pendingCounts) {
		t.Fatalf("counts %+v, list counts %+v", counts, list.pendingCounts)
	}

	open, status := f.read("/api/pending-items?state=open")
	if status != http.StatusOK || len(open.Items) != 5 || !reflect.DeepEqual(open.pendingCounts, list.pendingCounts) {
		t.Fatalf("open read: status %d, %d items, counts %+v", status, len(open.Items), open.pendingCounts)
	}
	for _, item := range open.Items {
		if item.State != store.PendingOpen {
			t.Fatalf("open read holds %s item %s", item.State, item.Key)
		}
	}

	chat, _ := f.read("/api/pending-items?sessionId=" + f.session.ID)
	if len(chat.Items) != 4 {
		t.Fatalf("chat read holds %d items, want its 4 open ones", len(chat.Items))
	}
	for _, item := range chat.Items {
		if item.SessionID != f.session.ID || item.State != store.PendingOpen {
			t.Fatalf("chat read holds %+v", item.PendingItem)
		}
	}
	other, _ := f.read("/api/pending-items?sessionId=sess_elsewhere")
	if len(other.Items) != 0 || !reflect.DeepEqual(other.pendingCounts, list.pendingCounts) {
		t.Fatalf("another chat's read: %d items, counts %+v", len(other.Items), other.pendingCounts)
	}
	if _, status := f.read("/api/pending-items?state=done"); status != http.StatusBadRequest {
		t.Fatalf("state=done status = %d, want 400", status)
	}
}

// Both reads answer with a tag, and the same tag asks for nothing again.
func TestPendingReadsAreConditional(t *testing.T) {
	t.Parallel()
	f := newPendingFixture(t)
	for _, path := range []string{"/api/pending-items", "/api/pending-items/counts", "/api/pending-items?state=open"} {
		first := doAuthCall(t, f.handler, authCall{method: http.MethodGet, path: path, cookie: f.cookie})
		tag := first.Header().Get("ETag")
		if first.Code != http.StatusOK || tag == "" {
			t.Fatalf("%s: status %d, tag %q", path, first.Code, tag)
		}
		again := doAuthCall(t, f.handler, authCall{method: http.MethodGet, path: path, cookie: f.cookie, headers: map[string]string{"If-None-Match": tag}})
		if again.Code != http.StatusNotModified {
			t.Fatalf("%s with its tag: status %d, want 304", path, again.Code)
		}
	}
}
