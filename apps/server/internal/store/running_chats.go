package store

import "context"

// RunningChatStore names a workspace's native chats the server still shows
// as running.
type RunningChatStore interface {
	RunningChatIDs(ctx context.Context, workspaceID string) ([]string, error)
}
