package sqlitestore

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"time"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// A chat's transcript is most of its bytes (98.8% on dev: 274 KB a chat in
// the largest workspace), and only the chat's own detail shows it. It is
// stored apart, in chat_transcripts, so the chat lists, the running chats a
// reconnecting device asks for and the digests read only the chat's small
// row (DEV-399, CHAT-9). The row also keeps the chat's status and the
// size of its transcript in columns, so those reads parse nothing.
//
// A row is split when this version wrote it so, or the deferred migration
// moved it (splitChatTranscripts). A row an older server wrote holds its
// transcript in payload_json, as before, and is read from there: its
// split_at is not the updated_at of its last write. Every chat write stamps
// updated_at, so a row an older server writes after it was split (during a
// restart handoff, after a rollback) reads as whole again, and its stale
// columns and chat_transcripts row are ignored until the row is split anew.
func chatTranscriptSchema() []string {
	return []string{
		`CREATE TABLE IF NOT EXISTS chat_transcripts (
			chat_id TEXT PRIMARY KEY,
			transcript_json TEXT NOT NULL
		)`,
		// Every path that deletes a chat (a claim, a workspace or device
		// purge, an empty native chat) takes its transcript with it,
		// whichever server version deletes it.
		`CREATE TRIGGER IF NOT EXISTS chats_delete_transcript AFTER DELETE ON chats BEGIN
			DELETE FROM chat_transcripts WHERE chat_id = old.id;
		END`,
	}
}

// chatSplitColumns are the chats columns a split row fills; a database
// created before them gets them added (default: not split).
var chatSplitColumns = []struct{ name, definition string }{
	{"status", `status TEXT NOT NULL DEFAULT ''`},
	{"transcript_messages", `transcript_messages INTEGER NOT NULL DEFAULT 0`},
	{"split_at", `split_at TEXT NOT NULL DEFAULT ''`},
}

func (s *Store) setupChatTranscripts(ctx context.Context) error {
	for _, column := range chatSplitColumns {
		var present int
		if err := s.conn().QueryRowContext(ctx, `SELECT count(*) FROM pragma_table_info('chats') WHERE name = ?`, column.name).Scan(&present); err != nil {
			return fmt.Errorf("check chats.%s: %w", column.name, err)
		}
		if present > 0 {
			continue
		}
		if _, err := s.conn().ExecContext(ctx, `ALTER TABLE chats ADD COLUMN `+column.definition); err != nil {
			return fmt.Errorf("add chats.%s: %w", column.name, err)
		}
	}
	for _, statement := range chatTranscriptSchema() {
		if _, err := s.conn().ExecContext(ctx, statement); err != nil {
			return fmt.Errorf("migrate chat transcripts: %w", err)
		}
	}
	return nil
}

// chatSplitSQL is true for a chats row stored split. split_at is tested
// first: on a row written before the column existed it is the default,
// read without the row's payload.
const chatSplitSQL = `(chats.split_at <> '' AND chats.split_at = chats.updated_at)`

// chatStatusSQL is a chat's status, chatTranscriptMessagesSQL the number of
// messages in its transcript, and chatHasTranscriptSQL whether it holds one:
// from the columns of a split row, from the payload of a whole one.
const (
	chatStatusSQL             = `CASE WHEN ` + chatSplitSQL + ` THEN chats.status ELSE COALESCE(json_extract(chats.payload_json, '$.status'), '') END`
	chatTranscriptMessagesSQL = `CASE WHEN ` + chatSplitSQL + ` THEN chats.transcript_messages ELSE COALESCE(json_array_length(chats.payload_json, '$.transcript'), 0) END`
	chatHasTranscriptSQL      = `CASE WHEN ` + chatSplitSQL + ` THEN chats.transcript_messages > 0 ELSE json_type(chats.payload_json, '$.transcript') = 'array' END`
	// chatTranscriptJSONSQL is the transcript's JSON array, or NULL.
	chatTranscriptJSONSQL = `CASE WHEN ` + chatSplitSQL + ` THEN (SELECT transcript_json FROM chat_transcripts WHERE chat_id = chats.id)
		ELSE json_extract(chats.payload_json, '$.transcript') END`
)

// chatThreadColumns are what decodeChatThread reads: the payload, and the
// transcript of a split row (a whole row's payload holds its own).
const chatThreadColumns = `chats.payload_json, CASE WHEN ` + chatSplitSQL + ` THEN (SELECT transcript_json FROM chat_transcripts WHERE chat_id = chats.id) END`

type chatThreadRow struct {
	payload    string
	transcript sql.NullString
}

func (row chatThreadRow) decode() (store.ChatThread, error) {
	var chat store.ChatThread
	if err := json.Unmarshal([]byte(row.payload), &chat); err != nil {
		return store.ChatThread{}, err
	}
	if row.transcript.Valid {
		if err := json.Unmarshal([]byte(row.transcript.String), &chat.Transcript); err != nil {
			return store.ChatThread{}, fmt.Errorf("chat %s transcript: %w", chat.ID, err)
		}
	}
	return chat, nil
}

// getChatThread reads the one chat where (a condition on chats) selects,
// with its transcript, as getJSON reads a row.
func getChatThread(ctx context.Context, db dbExecutor, where string, args ...any) (store.ChatThread, error) {
	query := `SELECT ` + chatThreadColumns + ` FROM chats WHERE ` + where
	value, err := memoFor(ctx, db).Remember(memoKey("chat", query, args), func() (any, error) {
		var row chatThreadRow
		err := db.QueryRowContext(ctx, query, args...).Scan(&row.payload, &row.transcript)
		if errors.Is(err, sql.ErrNoRows) {
			err = store.ErrNotFound
		}
		return row, err
	})
	if err != nil {
		return store.ChatThread{}, err
	}
	row, _ := value.(chatThreadRow)
	return row.decode()
}

// listChatThreads reads the chats where selects, with their transcripts.
func listChatThreads(ctx context.Context, db dbExecutor, where string, args ...any) ([]store.ChatThread, error) {
	chats := []store.ChatThread{}
	err := scanRows(ctx, db, `SELECT `+chatThreadColumns+` FROM chats WHERE `+where, func(rows *sql.Rows) error {
		var row chatThreadRow
		if err := rows.Scan(&row.payload, &row.transcript); err != nil {
			return err
		}
		chat, err := row.decode()
		if err != nil {
			return err
		}
		chats = append(chats, chat)
		return nil
	}, args...)
	return chats, err
}

// storedChat is a chats row as a sync compares with it.
type storedChat struct {
	payload, updatedAt string
	split              bool
	transcriptMessages int
}

func readStoredChat(ctx context.Context, db dbExecutor, id string) (storedChat, bool, error) {
	var row storedChat
	err := db.QueryRowContext(ctx, `SELECT payload_json, updated_at, `+chatSplitSQL+`, transcript_messages FROM chats WHERE id = ?`, id).
		Scan(&row.payload, &row.updatedAt, &row.split, &row.transcriptMessages)
	if errors.Is(err, sql.ErrNoRows) {
		return storedChat{}, false, nil
	}
	return row, err == nil, err
}

// chatWrite is a chat as it is stored split: its payload without the
// transcript, and the transcript apart.
type chatWrite struct {
	// value is the chat with the transcript it keeps; when keep, without it.
	value   store.ChatThread
	payload string
	// transcript is the transcript's JSON, "" without one.
	transcript string
	messages   int
	// keep: the split row's transcript stays as stored, neither read nor
	// written.
	keep bool
}

// splitChat is how chat is stored.
func splitChat(chat store.ChatThread) (chatWrite, error) {
	w := chatWrite{value: chat, messages: len(chat.Transcript)}
	if len(chat.Transcript) > 0 {
		transcript, err := encode(chat.Transcript)
		if err != nil {
			return chatWrite{}, err
		}
		w.transcript = transcript
	}
	chat.Transcript = nil
	payload, err := encode(chat)
	if err != nil {
		return chatWrite{}, err
	}
	w.payload = payload
	return w, nil
}

// nextChatWrite is what a sync stores for value over the stored row (when
// found), and whether that changes nothing. A summary (no transcript, as a
// worker first sends each chat) keeps the transcript the row holds while
// the chat's history is unchanged; changed history has none until its full
// upload. A row stored whole is unchanged when it holds what this chat
// stored whole would be, so a sync never rewrites a chat only to split it:
// the deferred migration does. Reads on db: the reader when comparing
// before the transaction, the transaction when writing.
func nextChatWrite(ctx context.Context, db dbExecutor, value store.ChatThread, stored storedChat, found bool) (chatWrite, bool, error) {
	keep := false
	if found && value.Transcript == nil {
		var previous store.ChatThread
		if json.Unmarshal([]byte(stored.payload), &previous) == nil &&
			previous.HandoffContext == value.HandoffContext && previous.AnswerRevision == value.AnswerRevision {
			// The kept transcript keeps where in the log it starts.
			value.TranscriptBefore = previous.TranscriptBefore
			if stored.split {
				keep = true
			} else {
				value.Transcript = previous.Transcript
			}
		}
	}
	w, err := splitChat(value)
	if err != nil {
		return chatWrite{}, false, err
	}
	if keep {
		w.keep, w.messages = true, stored.transcriptMessages
	}
	switch {
	case !found:
		return w, false, nil
	case !stored.split:
		whole, err := encode(value)
		return w, err == nil && whole == stored.payload, err
	case w.payload != stored.payload:
		return w, false, nil
	case keep:
		return w, true, nil
	case w.messages != stored.transcriptMessages:
		return w, false, nil
	case w.messages == 0:
		return w, true, nil
	}
	var current string
	err = db.QueryRowContext(ctx, `SELECT transcript_json FROM chat_transcripts WHERE chat_id = ?`, value.ID).Scan(&current)
	if errors.Is(err, sql.ErrNoRows) {
		return w, false, nil
	}
	if err != nil {
		return chatWrite{}, false, fmt.Errorf("read chat transcript: %w", err)
	}
	return w, current == w.transcript, nil
}

// writeTranscript stores chat id's transcript as w splits it, unless it
// keeps the stored one.
func (s *Store) writeTranscript(ctx context.Context, id string, w chatWrite) error {
	if w.keep {
		return nil
	}
	var err error
	if w.transcript == "" {
		_, err = s.conn().ExecContext(ctx, `DELETE FROM chat_transcripts WHERE chat_id = ?`, id)
	} else {
		_, err = s.conn().ExecContext(ctx, `INSERT INTO chat_transcripts (chat_id, transcript_json) VALUES (?, ?)
			ON CONFLICT(chat_id) DO UPDATE SET transcript_json = excluded.transcript_json`, id, w.transcript)
	}
	if err != nil {
		return fmt.Errorf("save chat transcript: %w", err)
	}
	return nil
}

// splitChatTranscripts is the deferred migration that splits the chats
// stored whole: those written before this version, or by an older server
// since. The chats are found on the read pool, then split in short writes
// of at most the split budget (deferredTiming; plus the last chat's own
// time), each reading its chats again inside the write; a request waiting
// for the writer goes between two writes, as in deleteInBatches. A split
// changes no chat's content, updated_at or checked_at: reads return the
// same before, during and after it.
func (s *Store) splitChatTranscripts(ctx context.Context) error {
	ids, err := listStrings(ctx, s.reader(), `SELECT id FROM chats WHERE NOT `+chatSplitSQL+` ORDER BY rowid`)
	if err != nil {
		return fmt.Errorf("find whole chats: %w", err)
	}
	if len(ids) == 0 {
		return nil
	}
	report, err := s.rewriteChatsInBatches(ctx, ids, (*Store).splitStoredChat)
	if err != nil {
		return err
	}
	log.Printf("split chat transcripts: %d chats in %s, %d writes; slowest write %s, paused for others %s",
		report.Chats, report.Elapsed.Round(time.Millisecond), report.Writes, report.Slowest.Round(time.Millisecond), report.Paused.Round(time.Millisecond))
	return nil
}

// ChatRewriteReport is what a batched rewrite of chats did: the chats it
// changed, in how many writes and how long, the slowest write, and how long
// it paused for others waiting for the writer.
type ChatRewriteReport struct {
	Chats, Writes            int
	Orphans                  int64
	Elapsed, Slowest, Paused time.Duration
}

// rewriteChatsInBatches runs rewrite for each chat in ids, in short writes
// of at most the split budget (deferredTiming; plus the last chat's own
// time, and at least one chat each). Each write is its own transaction, so
// a run cut short resumes where it stopped; when a request waited for the
// writer meanwhile, it is given the writer for as long as the write took
// before the next one, as in deleteInBatches.
func (s *Store) rewriteChatsInBatches(ctx context.Context, ids []string, rewrite func(*Store, context.Context, string) (bool, error)) (ChatRewriteReport, error) {
	var report ChatRewriteReport
	started, budget := time.Now(), s.timing().splitBudget
	defer func() { report.Elapsed = time.Since(started) }()
	for len(ids) > 0 {
		waiters := s.db.Stats().WaitCount
		began := time.Now()
		done := 0
		err := s.withTx(ctx, func(tx *Store) error {
			for done < len(ids) && (done == 0 || time.Since(began) < budget) {
				changed, err := rewrite(tx, ctx, ids[done])
				if err != nil {
					return err
				}
				if changed {
					report.Chats++
				}
				done++
			}
			return nil
		})
		if err != nil {
			return report, err
		}
		ids = ids[done:]
		held := time.Since(began)
		report.Slowest = max(report.Slowest, held)
		report.Writes++
		if len(ids) > 0 && s.db.Stats().WaitCount != waiters {
			pause := max(held, cleanupPauseFloor)
			report.Paused += pause
			select {
			case <-ctx.Done():
				return report, ctx.Err()
			case <-time.After(pause):
			}
		}
	}
	return report, nil
}

// hasWholeChats reports whether any chat is stored whole.
func (s *Store) hasWholeChats(ctx context.Context) (bool, error) {
	var whole bool
	err := s.reader().QueryRowContext(ctx, `SELECT EXISTS (SELECT 1 FROM chats WHERE NOT `+chatSplitSQL+`)`).Scan(&whole)
	return whole, err
}

// splitStoredChat splits one chat stored whole, in the caller's
// transaction. A chat gone, split meanwhile, or whose payload does not
// decode (it reads as before) is left as it is.
func (s *Store) splitStoredChat(ctx context.Context, id string) (bool, error) {
	stored, found, err := readStoredChat(ctx, s.conn(), id)
	if err != nil {
		return false, fmt.Errorf("read chat %s: %w", id, err)
	}
	if !found || stored.split {
		return false, nil
	}
	var chat store.ChatThread
	if err := json.Unmarshal([]byte(stored.payload), &chat); err != nil {
		log.Printf("split chat transcripts: chat %s stays whole: %v", id, err)
		return false, nil
	}
	w, err := splitChat(chat)
	if err != nil {
		return false, err
	}
	if _, err := s.conn().ExecContext(ctx, `UPDATE chats SET payload_json = ?, status = ?, transcript_messages = ?, split_at = updated_at WHERE id = ?`,
		w.payload, string(chat.Status), w.messages, id); err != nil {
		return false, fmt.Errorf("split chat %s: %w", id, err)
	}
	return true, s.writeTranscript(ctx, id, w)
}

// UnsplitChatTranscripts puts every split chat back the way a server older
// than the split stores it, before such a server is started on the
// database (a rollback past the split): the transcript back in
// payload_json, the split columns cleared and the chat_transcripts row
// deleted. An older server reads a split chat's payload without its
// transcript, and its devices never send a transcript they already sent.
// It writes in short batches (rewriteChatsInBatches) and is idempotent: a
// second run, or one after an interrupted run, merges what is left. It then
// deletes chat_transcripts rows no split chat owns (stale ones of chats an
// older server wrote whole). A database the split never reached has
// nothing to merge.
//
// Run it with no server on the database: a running server of this version
// stores every chat it writes split again.
func (s *Store) UnsplitChatTranscripts(ctx context.Context) (ChatRewriteReport, error) {
	var columns int
	if err := s.reader().QueryRowContext(ctx, `SELECT (SELECT count(*) FROM pragma_table_info('chats') WHERE name = 'split_at')
		+ (SELECT count(*) FROM sqlite_master WHERE type = 'table' AND name = 'chat_transcripts')`).Scan(&columns); err != nil {
		return ChatRewriteReport{}, fmt.Errorf("find split chats: %w", err)
	}
	if columns < 2 {
		return ChatRewriteReport{}, nil
	}
	ids, err := listStrings(ctx, s.reader(), `SELECT id FROM chats WHERE `+chatSplitSQL+` ORDER BY rowid`)
	if err != nil {
		return ChatRewriteReport{}, fmt.Errorf("find split chats: %w", err)
	}
	report, err := s.rewriteChatsInBatches(ctx, ids, (*Store).mergeStoredChat)
	if err != nil {
		return report, err
	}
	report.Orphans, err = s.deleteInBatches(ctx, "chat_transcripts",
		`NOT EXISTS (SELECT 1 FROM chats WHERE chats.id = chat_transcripts.chat_id AND `+chatSplitSQL+`)`)
	return report, err
}

// mergeStoredChat stores one split chat whole again, in the caller's
// transaction. A chat gone or already whole is left as it is; a transcript
// that does not decode stops the merge, naming the chat.
func (s *Store) mergeStoredChat(ctx context.Context, id string) (bool, error) {
	var row chatThreadRow
	var split bool
	err := s.conn().QueryRowContext(ctx, `SELECT `+chatThreadColumns+`, `+chatSplitSQL+` FROM chats WHERE id = ?`, id).
		Scan(&row.payload, &row.transcript, &split)
	if errors.Is(err, sql.ErrNoRows) || (err == nil && !split) {
		return false, nil
	}
	if err != nil {
		return false, fmt.Errorf("read chat %s: %w", id, err)
	}
	chat, err := row.decode()
	if err != nil {
		return false, fmt.Errorf("merge chat %s: %w", id, err)
	}
	whole, err := encode(chat)
	if err != nil {
		return false, err
	}
	if _, err := s.conn().ExecContext(ctx, `UPDATE chats SET payload_json = ?, status = '', transcript_messages = 0, split_at = '' WHERE id = ?`, whole, id); err != nil {
		return false, fmt.Errorf("merge chat %s: %w", id, err)
	}
	if _, err := s.conn().ExecContext(ctx, `DELETE FROM chat_transcripts WHERE chat_id = ?`, id); err != nil {
		return false, fmt.Errorf("merge chat %s: %w", id, err)
	}
	return true, nil
}
