package sqlitestore

import (
	"context"
	"slices"
	"testing"

	"github.com/foundry-dev/foundry/apps/server/internal/store"
)

// The running chats a reconnecting device asks for are the ones the chat
// list shows with a native session and status running: not finished, not
// archived, not another workspace's (DEV-399, CHAT-9).
func TestRunningChatIDsMatchTheChatList(t *testing.T) {
	t.Parallel()
	db, ctx := newTestStore(t), context.Background()
	register := func(deviceID, workspaceID string, chats ...store.ChatThread) {
		t.Helper()
		if err := db.RegisterDaemon(ctx, store.DaemonRegistration{
			Device:    store.DeviceProjection{ID: deviceID, Label: deviceID, Status: "connected", LastSeenLabel: "online"},
			Workspace: store.WorkspaceProjection{ID: workspaceID, Name: workspaceID, LocalPath: t.TempDir()},
			Chats:     chats,
		}); err != nil {
			t.Fatal(err)
		}
	}
	chat := func(id, status string) store.ChatThread {
		return store.ChatThread{ID: id, Provider: "codex", NativeSessionID: "nat_" + id, Title: id, Status: store.RunStatus(status)}
	}
	// A running chat cannot be archived; one archived when it finished can
	// show running again in a later sync.
	register("dev_run", "ws_run", chat("archived", "completed"))
	if _, err := db.ArchiveChats(ctx, store.ArchiveChatsInput{WorkspaceID: "ws_run", ChatIDs: []string{"archived"}, ArchivedByUser: "user_archiver"}, false); err != nil {
		t.Fatal(err)
	}
	register("dev_run", "ws_run", chat("running_a", "running"), chat("running_b", "running"), chat("done", "completed"),
		chat("archived", "running"), store.ChatThread{ID: "no_native", Provider: "codex", Title: "no native", Status: "running"})
	register("dev_other", "ws_other", chat("other", "running"))
	listed, err := db.ListChats(ctx, "ws_run")
	if err != nil {
		t.Fatal(err)
	}
	want := []string{}
	for _, chat := range listed {
		if chat.NativeSessionID != "" && chat.Status == "running" {
			want = append(want, chat.ID)
		}
	}
	got, err := db.RunningChatIDs(ctx, "ws_run")
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(got, want) {
		t.Fatalf("running chats = %v; the chat list shows %v", got, want)
	}
	slices.Sort(got)
	if !slices.Equal(got, []string{"running_a", "running_b"}) {
		t.Fatalf("running chats = %v; want running_a and running_b", got)
	}
}
