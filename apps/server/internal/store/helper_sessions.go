package store

import "context"

// HelperSessionState is what an item's helper shows of its session.
type HelperSessionState struct {
	ArchivedAt string
	StartedAt  string
	Status     string
	Model      string
	// Effort is the session's chosen effort for its runtime (Effort's).
	Effort      string
	DeviceID    string
	CompletedAt string
}

// HelperSessionStore reads the helper sessions of a page of items at once.
type HelperSessionStore interface {
	// HelperSessionStates is the state of each visible session among ids;
	// a missing or deleted one is absent.
	HelperSessionStates(ctx context.Context, ids []string) (map[string]HelperSessionState, error)
	// AgentSessionRecords are the visible sessions among ids without their
	// events (archived ones too), in no particular order; a missing or
	// deleted one is absent.
	AgentSessionRecords(ctx context.Context, ids []string) ([]AgentSession, error)
	// AgentSessionRefs names the visible sessions query asks for, oldest
	// first, without reading them: no prompt, answer or events.
	AgentSessionRefs(ctx context.Context, query AgentSessionRefQuery) ([]AgentSession, error)
}

// AgentSessionRefQuery asks for sessions by one of its fields: the first
// one set (non-nil) is used.
type AgentSessionRefQuery struct {
	IDs []string
	// ParentIDs asks for the sessions these sessions started.
	ParentIDs []string
	// TopLevelIn asks for the sessions of these workspaces no session
	// started, archived ones left out.
	TopLevelIn []string
}
