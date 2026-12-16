package sqlitestore

import (
	"context"
	"fmt"
	"reflect"
	"testing"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// GetAgentSessionSummaries answers what GetAgentSessionSummary answers for
// each id (archived by id or by native thread, with native targets and who
// archived it), leaves out deleted and missing sessions, and costs a fixed
// number of reads however many sessions a list names.
func TestAgentSessionSummariesMatchSingleReads(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	db, archived := archiveFixture(t)
	if _, err := db.ArchiveChats(ctx, store.ArchiveChatsInput{WorkspaceID: archived.WorkspaceID, ChatIDs: []string{archived.ID}, ArchivedByUser: "user_archiver"}, false); err != nil {
		t.Fatal(err)
	}
	ids := []string{archived.ID, "sess_missing"}
	var byNative, deleted store.AgentSession
	for index := range 12 {
		session, err := db.CreateAgentSession(ctx, store.CreateAgentSessionInput{WorkspaceID: "ws_archive", AgentID: "agent_archive", Provider: "codex", Prompt: fmt.Sprintf("session %d", index), Source: "chat"})
		if err != nil {
			t.Fatal(err)
		}
		if session, err = db.CompleteAgentSession(ctx, session.ID, "answer", fmt.Sprintf("native_%d", index)); err != nil {
			t.Fatal(err)
		}
		switch index {
		case 0:
			byNative = session
		case 1:
			deleted = session
		}
		ids = append(ids, session.ID)
	}
	if _, err := db.conn().ExecContext(ctx, `INSERT INTO chat_archives(workspace_id,archive_key,archived_at,archived_by_user,archived_by_session,batch_id) VALUES(?,?,?,?,?,?)`,
		byNative.WorkspaceID, "native:"+byNative.Provider+":"+byNative.NativeSessionID, "2026-12-16T00:00:00Z", "", archived.ID, "batch_native"); err != nil {
		t.Fatal(err)
	}
	if _, err := db.conn().ExecContext(ctx, `INSERT INTO native_archive_targets(provider,native_id,device_id,session_id,workspace_id,payload_json,generation) VALUES(?,?,?,?,?,?,1)`,
		byNative.Provider, byNative.NativeSessionID, byNative.DeviceID, "", byNative.WorkspaceID,
		fmt.Sprintf(`{"provider":%q,"nativeSessionId":%q,"deviceId":%q,"workspacePath":"/w","desired":"archived","generation":1}`, byNative.Provider, byNative.NativeSessionID, byNative.DeviceID)); err != nil {
		t.Fatal(err)
	}
	if _, err := db.conn().ExecContext(ctx, `INSERT INTO chat_deletions(workspace_id, deletion_key) VALUES (?, ?)`, deleted.WorkspaceID, "id:"+deleted.ID); err != nil {
		t.Fatal(err)
	}

	_, readsBefore := db.PoolUseCounts()
	found, err := db.GetAgentSessionSummaries(ctx, ids)
	if err != nil {
		t.Fatal(err)
	}
	_, readsAfter := db.PoolUseCounts()
	// The sessions, then the workspace's archive markers and native
	// targets, then the archiving user's and session's labels once each.
	if reads := readsAfter - readsBefore; reads > 8 {
		t.Fatalf("read %d times for %d sessions; want a fixed few", reads, len(ids))
	}
	for _, id := range ids {
		single, err := db.GetAgentSessionSummary(ctx, id)
		batched, listed := found[id]
		if err != nil {
			if listed {
				t.Fatalf("%s: listed though the single read failed (%v)", id, err)
			}
			continue
		}
		if !listed {
			t.Fatalf("%s: missing from the batch", id)
		}
		if !reflect.DeepEqual(single, batched) {
			t.Fatalf("%s:\nsingle  %+v\nbatched %+v", id, single, batched)
		}
	}
	if found[archived.ID].ArchivedAt == "" || found[byNative.ID].ArchivedAt == "" || len(found[byNative.ID].NativeArchive) != 1 {
		t.Fatalf("archive facts lost: %+v / %+v", found[archived.ID], found[byNative.ID])
	}
	if _, listed := found[deleted.ID]; listed {
		t.Fatal("a deleted session was listed")
	}
	if len(found) != len(ids)-2 {
		t.Fatalf("listed %d of %d sessions", len(found), len(ids))
	}
}
