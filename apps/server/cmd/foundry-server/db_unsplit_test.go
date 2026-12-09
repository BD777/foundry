package main

import (
	"context"
	"errors"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// The merge-back before a rollback refuses while a server answers on the
// configured address, without opening the database: that server would
// store the chats it writes split again. With no server it runs.
func TestUnsplitChatsRefusesWhileAServerAnswers(t *testing.T) {
	t.Parallel()
	dbPath := filepath.Join(t.TempDir(), "foundry.db")
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	_, port, _ := net.SplitHostPort(listener.Addr().String())
	getenv := func(key string) string {
		switch key {
		case "FOUNDRY_DB_PATH":
			return dbPath
		case "PORT":
			return port
		}
		return ""
	}
	var stdout strings.Builder
	err = runDB(context.Background(), []string{"unsplit-chats"}, getenv, &stdout)
	if err == nil || !strings.Contains(err.Error(), "stop it first") {
		t.Fatalf("unsplit-chats beside a running server = %v; want a refusal", err)
	}
	if _, err := os.Stat(dbPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("the refused merge-back opened the database (stat err %v)", err)
	}
	_ = listener.Close()
	if err := runDB(context.Background(), []string{"unsplit-chats"}, getenv, &stdout); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(stdout.String(), "merged 0 chats") {
		t.Fatalf("stdout = %q", stdout.String())
	}
}
