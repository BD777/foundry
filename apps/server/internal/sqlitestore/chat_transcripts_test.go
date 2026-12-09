package sqlitestore

import (
	"context"
	"database/sql"
	"encoding/json"
	"testing"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// writeWholeChat stores a chat as a server before the split did: the
// transcript in payload_json, none of the split columns.
func writeWholeChat(t *testing.T, db *Store, chat store.ChatThread, at time.Time) {
	t.Helper()
	payload, err := encode(chat)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.conn().ExecContext(context.Background(), `INSERT INTO chats
		(id, title, payload_json, updated_at, workspace_id, provider, native_session_id, activity_at, checked_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, '')
		ON CONFLICT(id) DO UPDATE SET
			title = excluded.title,
			payload_json = excluded.payload_json,
			updated_at = excluded.updated_at,
			workspace_id = excluded.workspace_id,
			provider = excluded.provider,
			native_session_id = excluded.native_session_id,
			activity_at = excluded.activity_at,
			checked_at = excluded.checked_at`,
		chat.ID, chat.Title, payload, formatTime(at), chat.WorkspaceID, chat.Provider, chat.NativeSessionID, chatActivity(chat)); err != nil {
		t.Fatal(err)
	}
}

// chatReads is everything a chat is read by.
type chatReads struct {
	Details map[string]store.ChatThread
	List    []store.ChatThread
	Running []string
	Digests []store.ChatDigest
	Texts   map[string][]string
}

func readChats(t *testing.T, db *Store, workspaceID string, ids ...string) string {
	t.Helper()
	ctx := context.Background()
	r := chatReads{Details: map[string]store.ChatThread{}, Texts: map[string][]string{}}
	var err error
	for _, id := range ids {
		if r.Details[id], err = db.GetChat(ctx, id); err != nil {
			t.Fatalf("chat %s: %v", id, err)
		}
		if r.Texts[id], err = db.ChatTermTexts(ctx, id, ""); err != nil {
			t.Fatalf("chat %s texts: %v", id, err)
		}
	}
	if r.List, err = db.ListChats(ctx, workspaceID); err != nil {
		t.Fatal(err)
	}
	if r.Running, err = db.RunningChatIDs(ctx, workspaceID); err != nil {
		t.Fatal(err)
	}
	if r.Digests, err = db.ChatDigests(ctx, workspaceID); err != nil {
		t.Fatal(err)
	}
	encoded, err := json.Marshal(r)
	if err != nil {
		t.Fatal(err)
	}
	return string(encoded)
}

func countSplitChats(t *testing.T, db dbExecutor) int {
	t.Helper()
	var split int
	if err := db.QueryRowContext(context.Background(), `SELECT count(*) FROM chats WHERE `+chatSplitSQL).Scan(&split); err != nil {
		t.Fatal(err)
	}
	return split
}

func wholeChats() []store.ChatThread {
	recap := []store.ChatRecapMessage{{Role: "user", Text: "hi"}}
	return []store.ChatThread{
		{ID: "running", WorkspaceID: "ws_split", Provider: "codex", NativeSessionID: "nat_running", Title: "Running", Status: "running",
			UpdatedAt: "2026-12-09T05:00:00Z", RecentMessages: recap, HandoffContext: "User: hi", AnswerRevision: "r1", TranscriptBefore: 42,
			Transcript: []store.TranscriptMessage{{ID: "m1", Kind: "user", Text: "hi"}, {ID: "m2", Kind: "assistant", Text: "Running answer"}}},
		{ID: "done", WorkspaceID: "ws_split", Provider: "claude", NativeSessionID: "nat_done", Title: "Done", Status: "completed",
			UpdatedAt: "2026-12-09T04:00:00Z", RecentMessages: recap, HandoffContext: "User: hi",
			Transcript: []store.TranscriptMessage{{ID: "m1", Kind: "user", Text: "hi"}, {ID: "m2", Kind: "tool", Text: "ls"}, {ID: "m3", Kind: "assistant", Text: "Done answer"}}},
		{ID: "summary", WorkspaceID: "ws_split", Provider: "codex", NativeSessionID: "nat_summary", Title: "Summary only",
			UpdatedAt: "2026-12-09T03:00:00Z", RecentMessages: recap},
		{ID: "plain", WorkspaceID: "ws_split", Title: "No native session", Status: "running", UpdatedAt: "2026-12-09T02:00:00Z",
			RecentMessages: recap, Transcript: []store.TranscriptMessage{{ID: "m1", Kind: "user", Text: "plain"}}},
		{ID: "unassigned", Provider: "codex", NativeSessionID: "nat_unassigned", Title: "Unassigned", Status: "running",
			UpdatedAt: "2026-12-09T01:00:00Z", RecentMessages: recap,
			Transcript: []store.TranscriptMessage{{ID: "m1", Kind: "user", Text: "unassigned"}}},
	}
}

// The deferred migration moves the transcripts of chats stored whole in
// short writes, one chat each here (a zero budget), so a waiting write goes
// between two of them; every read returns the same before, during and
// after it, and a sync of an unchanged chat writes nothing at any point.
func TestChatTranscriptSplitMovesTranscriptsInBatches(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	db := newTestStore(t)
	timing := defaultDeferredTiming
	timing.splitBudget = 0
	db.deferredTiming = &timing
	chats := wholeChats()
	ids := []string{}
	written := time.Date(2026, 12, 9, 6, 0, 0, 0, time.UTC)
	for _, chat := range chats {
		writeWholeChat(t, db, chat, written)
		ids = append(ids, chat.ID)
	}
	before := readChats(t, db, "ws_split", ids...)
	if whole, err := db.hasWholeChats(ctx); err != nil || !whole {
		t.Fatalf("whole chats = %v, %v", whole, err)
	}

	// A device resends each chat as a summary, and one in full: nothing
	// changed, so nothing is written, whole or split.
	resend := func(when string) {
		t.Helper()
		summaries := []store.ChatThread{}
		for _, chat := range chats {
			chat.Transcript, chat.TranscriptBefore = nil, 0
			summaries = append(summaries, chat)
		}
		summaries = append(summaries, chats[1])
		for _, input := range []store.SyncChatsInput{{WorkspaceID: "ws_split", Chats: summaries[:4]}, {Chats: summaries[4:5]}, {WorkspaceID: "ws_split", Chats: summaries[5:]}} {
			changes, err := db.SyncChatsChanges(ctx, input)
			if err != nil || len(changes.Workspaces) != 0 {
				t.Fatalf("%s: unchanged chats changed %v, %v", when, changes.Workspaces, err)
			}
		}
		for _, id := range ids {
			if got := chatUpdatedAt(t, db, id); got != formatTime(written) {
				t.Fatalf("%s: unchanged chat %s rewritten at %s", when, id, got)
			}
		}
	}
	resend("whole")
	if split := countSplitChats(t, db.conn()); split != 0 {
		t.Fatalf("a sync split %d unchanged chats", split)
	}

	// One chat split, the others whole.
	if err := db.withTx(ctx, func(tx *Store) error {
		_, err := tx.splitStoredChat(ctx, "running")
		return err
	}); err != nil {
		t.Fatal(err)
	}
	if got := readChats(t, db, "ws_split", ids...); got != before {
		t.Fatalf("reads changed during the split:\nbefore %s\n after %s", before, got)
	}
	resend("partly split")

	held := holdWriter(t, db)
	waits := db.db.Stats().WaitCount
	done := make(chan error, 1)
	go func() { done <- db.splitChatTranscripts(ctx) }()
	waitForWriterWaiter(t, db, waits)
	_ = held.Rollback()
	write, err := db.db.BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	seen := countSplitChats(t, write)
	if err := write.Commit(); err != nil {
		t.Fatal(err)
	}
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	if seen <= 1 || seen >= len(chats) {
		t.Fatalf("a write waiting for the split saw %d of %d chats split: it did not go between two writes", seen, len(chats))
	}

	if split := countSplitChats(t, db.conn()); split != len(chats) {
		t.Fatalf("%d of %d chats split", split, len(chats))
	}
	if whole, err := db.hasWholeChats(ctx); err != nil || whole {
		t.Fatalf("whole chats after the split = %v, %v", whole, err)
	}
	var withTranscript, inPayload int
	if err := db.conn().QueryRowContext(ctx, `SELECT (SELECT count(*) FROM chat_transcripts),
		(SELECT count(*) FROM chats WHERE json_type(payload_json, '$.transcript') IS NOT NULL)`).Scan(&withTranscript, &inPayload); err != nil {
		t.Fatal(err)
	}
	if withTranscript != 4 || inPayload != 0 {
		t.Fatalf("transcripts stored apart = %d, in payloads = %d; want 4 and 0", withTranscript, inPayload)
	}
	if got := readChats(t, db, "ws_split", ids...); got != before {
		t.Fatalf("reads changed by the split:\nbefore %s\n after %s", before, got)
	}
	// The split stores each chat as a sync would: resending it writes nothing.
	resend("split")
	// Nothing is left for a later start.
	if err := db.splitChatTranscripts(ctx); err != nil {
		t.Fatal(err)
	}
}

// A server older than the split may write a split chat again (a restart
// handoff, a rollback): the chat reads as that server wrote it, whole,
// until the deferred migration splits it again.
func TestChatWrittenWholeAfterItsSplitReadsWhole(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	db := newTestStore(t)
	chat := wholeChats()[0]
	if _, err := db.SyncChatsChanges(ctx, store.SyncChatsInput{WorkspaceID: "ws_split", Chats: []store.ChatThread{chat}}); err != nil {
		t.Fatal(err)
	}
	if countSplitChats(t, db.conn()) != 1 {
		t.Fatal("a sync did not store the chat split")
	}
	older := chat
	older.Status = "completed"
	older.Transcript = append(older.Transcript, store.TranscriptMessage{ID: "m3", Kind: "assistant", Text: "Later answer"})
	writeWholeChat(t, db, older, time.Now().Add(time.Second))
	want := readChats(t, db, "ws_split", chat.ID)
	detail, err := db.GetChat(ctx, chat.ID)
	if err != nil || len(detail.Transcript) != 3 || detail.Status != "completed" {
		t.Fatalf("detail = %+v, %v; want the older server's write", detail, err)
	}
	if running, err := db.RunningChatIDs(ctx, "ws_split"); err != nil || len(running) != 0 {
		t.Fatalf("running = %v, %v; the older server wrote the chat completed", running, err)
	}
	if digests, err := db.ChatDigests(ctx, "ws_split"); err != nil || len(digests) != 1 || digests[0].TranscriptMessages != 3 {
		t.Fatalf("digests = %+v, %v", digests, err)
	}
	// A summary from the older server drops the transcript, as it did then.
	summary := older
	summary.Transcript, summary.AnswerRevision = nil, "r2"
	writeWholeChat(t, db, summary, time.Now().Add(2*time.Second))
	if detail, err := db.GetChat(ctx, chat.ID); err != nil || len(detail.Transcript) != 0 {
		t.Fatalf("detail after the older server's summary = %d messages, %v", len(detail.Transcript), err)
	}
	writeWholeChat(t, db, older, time.Now().Add(3*time.Second))
	if err := db.splitChatTranscripts(ctx); err != nil {
		t.Fatal(err)
	}
	if countSplitChats(t, db.conn()) != 1 {
		t.Fatal("the migration did not split the chat again")
	}
	if got := readChats(t, db, "ws_split", chat.ID); got != want {
		t.Fatalf("reads changed by the second split:\nbefore %s\n after %s", want, got)
	}
}

// A sync keeps, replaces or drops the transcript as before, and writes the
// transcript only when it changed; a deleted chat takes its transcript
// along.
func TestSplitChatSyncKeepsOrReplacesTheTranscript(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	db := newTestStore(t)
	chat := wholeChats()[0]
	sync := func(value store.ChatThread) {
		t.Helper()
		if _, err := db.SyncChatsChanges(ctx, store.SyncChatsInput{WorkspaceID: "ws_split", Chats: []store.ChatThread{value}}); err != nil {
			t.Fatal(err)
		}
	}
	storedTranscript := func() string {
		t.Helper()
		var transcript string
		if err := db.conn().QueryRowContext(ctx, `SELECT transcript_json FROM chat_transcripts WHERE chat_id = ?`, chat.ID).Scan(&transcript); err != nil {
			return ""
		}
		return transcript
	}
	sync(chat)
	// A status change in a summary: the stored transcript is not written
	// (a rewrite would drop the space marking it).
	if _, err := db.conn().ExecContext(ctx, `UPDATE chat_transcripts SET transcript_json = ' ' || transcript_json WHERE chat_id = ?`, chat.ID); err != nil {
		t.Fatal(err)
	}
	marked := storedTranscript()
	summary := chat
	summary.Transcript, summary.TranscriptBefore, summary.Status = nil, 0, "completed"
	sync(summary)
	detail, err := db.GetChat(ctx, chat.ID)
	if err != nil || detail.Status != "completed" || len(detail.Transcript) != 2 || detail.TranscriptBefore != 42 {
		t.Fatalf("detail = %+v, %v; want the kept transcript", detail, err)
	}
	if marked == " " || storedTranscript() != marked {
		t.Fatal("a summary rewrote the kept transcript")
	}
	// A full upload replaces it.
	replaced := chat
	replaced.Transcript = replaced.Transcript[:1]
	sync(replaced)
	if detail, err := db.GetChat(ctx, chat.ID); err != nil || len(detail.Transcript) != 1 {
		t.Fatalf("detail after a full upload = %d messages, %v", len(detail.Transcript), err)
	}
	// Changed history in a summary drops it until the next full upload.
	changed := summary
	changed.AnswerRevision = "r2"
	sync(changed)
	if detail, err := db.GetChat(ctx, chat.ID); err != nil || len(detail.Transcript) != 0 || storedTranscript() != "" {
		t.Fatalf("detail after changed history = %d messages, %v", len(detail.Transcript), err)
	}
	sync(chat)
	if storedTranscript() == "" {
		t.Fatal("the full upload stored no transcript")
	}
	if _, err := db.deleteNativeChat(ctx, chat.Provider, chat.NativeSessionID); err != nil {
		t.Fatal(err)
	}
	var left int
	if err := db.conn().QueryRowContext(ctx, `SELECT count(*) FROM chat_transcripts`).Scan(&left); err != nil || left != 0 {
		t.Fatalf("transcripts left after the chat = %d, %v", left, err)
	}
}

// preSplitReads is what a server older than the split reads of the chats:
// their stored payloads, and its running and digest queries over them.
func preSplitReads(t *testing.T, db *Store, workspaceID string) string {
	t.Helper()
	ctx := context.Background()
	payloads := map[string]string{}
	if err := scanRows(ctx, db.conn(), `SELECT id, payload_json FROM chats`, func(rows *sql.Rows) error {
		var id, payload string
		if err := rows.Scan(&id, &payload); err != nil {
			return err
		}
		payloads[id] = payload
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	running, err := listStrings(ctx, db.conn(), `SELECT id FROM chats WHERE workspace_id IN (?, '') AND native_session_id <> ''
		AND json_extract(payload_json, '$.status') = 'running' ORDER BY activity_at DESC, id`, workspaceID)
	if err != nil {
		t.Fatal(err)
	}
	digests, err := listStrings(ctx, db.conn(), `SELECT id || ' ' || COALESCE(json_extract(payload_json, '$.status'), '') || ' ' ||
		COALESCE(json_array_length(payload_json, '$.transcript'), 0) FROM chats WHERE workspace_id = ? AND native_session_id != '' ORDER BY id`, workspaceID)
	if err != nil {
		t.Fatal(err)
	}
	encoded, err := json.Marshal(map[string]any{"payloads": payloads, "running": running, "digests": digests})
	if err != nil {
		t.Fatal(err)
	}
	return string(encoded)
}

// Rolling back past the split: the merge-back stores every split chat as a
// server before the split stored it, byte for byte, so that server reads
// what it read before; it writes in short batches a waiting write goes
// between, removes the transcripts no split chat owns, and a second run
// changes nothing.
func TestUnsplitChatTranscriptsStoresChatsWholeAgain(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	db := newTestStore(t)
	timing := defaultDeferredTiming
	timing.splitBudget = 0
	db.deferredTiming = &timing
	chats := wholeChats()
	written := time.Date(2026, 12, 9, 6, 0, 0, 0, time.UTC)
	for _, chat := range chats {
		writeWholeChat(t, db, chat, written)
	}
	before := preSplitReads(t, db, "ws_split")
	ids := []string{}
	for _, chat := range chats {
		ids = append(ids, chat.ID)
	}
	details := readChats(t, db, "ws_split", ids...)
	if err := db.splitChatTranscripts(ctx); err != nil {
		t.Fatal(err)
	}
	if countSplitChats(t, db.conn()) != len(chats) {
		t.Fatal("the chats were not split")
	}
	// An older server wrote one split chat whole again: its transcript row
	// is stale, and it stays as that server wrote it, later.
	writeWholeChat(t, db, chats[1], written.Add(time.Minute))
	// A chat this version stored split from the start.
	fresh := store.ChatThread{ID: "fresh", Provider: "codex", NativeSessionID: "nat_fresh", Title: "Fresh", Status: "running",
		RecentMessages: []store.ChatRecapMessage{{Role: "user", Text: "hi"}},
		Transcript:     []store.TranscriptMessage{{ID: "m1", Kind: "user", Text: "hi"}, {ID: "m2", Kind: "assistant", Text: "hello"}}}
	if _, err := db.SyncChatsChanges(ctx, store.SyncChatsInput{WorkspaceID: "ws_fresh", Chats: []store.ChatThread{fresh}}); err != nil {
		t.Fatal(err)
	}

	held := holdWriter(t, db)
	waits := db.db.Stats().WaitCount
	type outcome struct {
		report ChatRewriteReport
		err    error
	}
	done := make(chan outcome, 1)
	go func() {
		report, err := db.UnsplitChatTranscripts(ctx)
		done <- outcome{report, err}
	}()
	waitForWriterWaiter(t, db, waits)
	_ = held.Rollback()
	write, err := db.db.BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	seen := countSplitChats(t, write)
	if err := write.Commit(); err != nil {
		t.Fatal(err)
	}
	result := <-done
	if result.err != nil {
		t.Fatal(result.err)
	}
	// Split before: four of the old chats and the fresh one.
	if seen <= 0 || seen >= 5 {
		t.Fatalf("a write waiting for the merge-back saw %d of 5 chats split: it did not go between two writes", seen)
	}
	if result.report.Chats != 5 || result.report.Writes != 5 || result.report.Orphans != 1 {
		t.Fatalf("merge-back = %+v; want 5 chats in 5 writes and the stale transcript removed", result.report)
	}

	// Merged chats have their split columns cleared; the one the older
	// server wrote keeps stale ones, which read as whole (split_at is not
	// its updated_at) and which that server never reads.
	var transcripts, split, marked int
	if err := db.conn().QueryRowContext(ctx, `SELECT (SELECT count(*) FROM chat_transcripts),
		(SELECT count(*) FROM chats WHERE `+chatSplitSQL+`),
		(SELECT count(*) FROM chats WHERE split_at <> '' OR status <> '' OR transcript_messages <> 0)`).Scan(&transcripts, &split, &marked); err != nil {
		t.Fatal(err)
	}
	if transcripts != 0 || split != 0 || marked != 1 {
		t.Fatalf("after the merge-back: %d transcripts stored apart, %d chats split, %d with split columns; want 0, 0 and the older server's 1", transcripts, split, marked)
	}
	var freshMessages int
	if err := db.conn().QueryRowContext(ctx, `SELECT json_array_length(payload_json, '$.transcript') FROM chats WHERE id = 'fresh'`).Scan(&freshMessages); err != nil || freshMessages != 2 {
		t.Fatalf("fresh chat payload holds %d messages, %v", freshMessages, err)
	}
	if _, err := db.conn().ExecContext(ctx, `DELETE FROM chats WHERE id = 'fresh'`); err != nil {
		t.Fatal(err)
	}
	if got := preSplitReads(t, db, "ws_split"); got != before {
		t.Fatalf("a server before the split reads differently after the merge-back:\nbefore %s\n after %s", before, got)
	}
	if got := readChats(t, db, "ws_split", ids...); got != details {
		t.Fatalf("reads changed by the merge-back:\nbefore %s\n after %s", details, got)
	}

	again, err := db.UnsplitChatTranscripts(ctx)
	if err != nil || again.Chats != 0 || again.Orphans != 0 {
		t.Fatalf("second merge-back = %+v, %v; want nothing to do", again, err)
	}
	if got := preSplitReads(t, db, "ws_split"); got != before {
		t.Fatal("a second merge-back changed the chats")
	}

	// This version, started again, splits them anew.
	if err := db.splitChatTranscripts(ctx); err != nil {
		t.Fatal(err)
	}
	if got := readChats(t, db, "ws_split", ids...); got != details {
		t.Fatalf("reads changed by splitting again:\nbefore %s\n after %s", details, got)
	}
}

// A database the split never reached has nothing to merge back.
func TestUnsplitChatTranscriptsWithoutTheSplit(t *testing.T) {
	t.Parallel()
	db := newTestStore(t)
	if _, err := db.conn().ExecContext(context.Background(), `ALTER TABLE chats DROP COLUMN split_at`); err != nil {
		t.Fatal(err)
	}
	if report, err := db.UnsplitChatTranscripts(context.Background()); err != nil || report.Chats != 0 {
		t.Fatalf("merge-back without the split = %+v, %v", report, err)
	}
}
