package sqlitestore

import (
	"context"
	"encoding/json"
	"reflect"
	"slices"
	"strings"
	"testing"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// A chat's transcript is most of its bytes; its row keeps none of it, and
// only the chat's own detail reads it (DEV-399, CHAT-9).
func TestSavedChatKeepsItsTranscriptOutOfThePayload(t *testing.T) {
	t.Parallel()
	db, ctx := newTestStore(t), context.Background()
	transcript := []store.TranscriptMessage{{ID: "m1", Kind: "user", Text: "hello"},
		{ID: "m2", Kind: "assistant", Text: strings.Repeat("answer ", 1<<14)}}
	chat := store.ChatThread{ID: "split", Provider: "codex", NativeSessionID: "nat_split", Title: "Split", Status: "running",
		HandoffContext: "User: hello", RecentMessages: []store.ChatRecapMessage{{Role: "user", Text: "hello"}}, Transcript: transcript}
	if _, err := db.SyncChatsChanges(ctx, store.SyncChatsInput{WorkspaceID: "ws_split", Chats: []store.ChatThread{chat}}); err != nil {
		t.Fatal(err)
	}
	var payload string
	if err := db.conn().QueryRowContext(ctx, `SELECT payload_json FROM chats WHERE id = 'split'`).Scan(&payload); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(payload, `"transcript"`) || len(payload) > 2048 {
		t.Fatalf("payload_json holds the transcript: %d bytes", len(payload))
	}
	detail, err := db.GetChat(ctx, "split")
	if err != nil || !reflect.DeepEqual(detail.Transcript, transcript) || detail.HandoffContext != chat.HandoffContext {
		t.Fatalf("detail = %d messages, handoff %q, %v; want the transcript back", len(detail.Transcript), detail.HandoffContext, err)
	}
	listed, err := db.ListChats(ctx, "ws_split")
	if err != nil || len(listed) != 1 || listed[0].ID != "split" || listed[0].Transcript != nil || listed[0].Status != "running" {
		t.Fatalf("list = %+v, %v", listed, err)
	}
	if running, err := db.RunningChatIDs(ctx, "ws_split"); err != nil || !slices.Equal(running, []string{"split"}) {
		t.Fatalf("running = %v, %v", running, err)
	}
	digests, err := db.ChatDigests(ctx, "ws_split")
	if err != nil || len(digests) != 1 || digests[0].TranscriptMessages != 2 || digests[0].Status != "running" {
		t.Fatalf("digests = %+v, %v", digests, err)
	}
}

// The chat lists, the running chats and the digests never parse a
// transcript: a transcript broken in storage breaks only the chat's own
// detail. Before the split, every one of them parsed the whole payload.
func TestChatListsDoNotReadTranscripts(t *testing.T) {
	t.Parallel()
	db, ctx := newTestStore(t), context.Background()
	recap := []store.ChatRecapMessage{{Role: "user", Text: "hi"}}
	chats := []store.ChatThread{
		{ID: "poisoned", Provider: "codex", NativeSessionID: "nat_poisoned", Title: "Poisoned", Status: "running", UpdatedAt: "2026-12-09T02:00:00Z",
			RecentMessages: recap, Transcript: []store.TranscriptMessage{{ID: "m1", Kind: "user", Text: "hi"}, {ID: "m2", Kind: "assistant", Text: "POISON"}}},
		{ID: "plain", Provider: "codex", NativeSessionID: "nat_plain", Title: "Plain", Status: "completed", UpdatedAt: "2026-12-09T01:00:00Z",
			RecentMessages: recap, Transcript: []store.TranscriptMessage{{ID: "m1", Kind: "user", Text: "hi"}}},
	}
	if _, err := db.SyncChatsChanges(ctx, store.SyncChatsInput{WorkspaceID: "ws_poison", Chats: chats}); err != nil {
		t.Fatal(err)
	}
	type reads struct {
		List, ByID []store.ChatThread
		Running    []string
		Digests    []store.ChatDigest
	}
	read := func() (reads, error) {
		var r reads
		var err error
		if r.List, err = db.ListChats(ctx, "ws_poison"); err != nil {
			return r, err
		}
		if r.ByID, err = db.ListChatsByID(ctx, "ws_poison", []string{"poisoned", "plain"}); err != nil {
			return r, err
		}
		if r.Running, err = db.RunningChatIDs(ctx, "ws_poison"); err != nil {
			return r, err
		}
		r.Digests, err = db.ChatDigests(ctx, "ws_poison")
		return r, err
	}
	before, err := read()
	if err != nil {
		t.Fatal(err)
	}
	// Break the transcript's JSON wherever it is stored.
	targets := [][2]string{{"chats", "payload_json"}}
	var split int
	if err := db.conn().QueryRowContext(ctx, `SELECT count(*) FROM sqlite_master WHERE type = 'table' AND name = 'chat_transcripts'`).Scan(&split); err != nil {
		t.Fatal(err)
	}
	if split > 0 {
		targets = append(targets, [2]string{"chat_transcripts", "transcript_json"})
	}
	for _, target := range targets {
		if _, err := db.conn().ExecContext(ctx, `UPDATE `+target[0]+` SET `+target[1]+` = replace(`+target[1]+`, '"POISON"', 'POISON')`); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := db.GetChat(ctx, "poisoned"); err == nil {
		t.Fatal("the detail read a broken transcript without error: nothing was broken")
	}
	after, err := read()
	if err != nil {
		t.Fatalf("a list read the transcript: %v", err)
	}
	beforeJSON, _ := json.Marshal(before)
	afterJSON, _ := json.Marshal(after)
	if string(beforeJSON) != string(afterJSON) {
		t.Fatalf("lists changed with the transcript:\nbefore %s\n after %s", beforeJSON, afterJSON)
	}
	if !slices.Equal(after.Running, []string{"poisoned"}) || len(after.Digests) != 2 || after.Digests[0].TranscriptMessages+after.Digests[1].TranscriptMessages != 3 {
		t.Fatalf("reads = %s", afterJSON)
	}
}
