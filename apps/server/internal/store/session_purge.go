package store

import "context"

// SessionPurge is a device's outstanding removal of a deleted session's
// local files (a private chat's Done): content-free, it names only ids.
// The Server already deleted the session; the row stays until the device
// answers purged (session_purge_result), replayed on each reconnect.
type SessionPurge struct {
	SessionID   string
	WorkspaceID string
	DeviceID    string
	// CreatedByUserID is the person who started the session: only they
	// see that its removal is still owed.
	CreatedByUserID string
	// Attachments are the files the session was handed under its
	// workspace's .foundry/attachments, relative to that folder with /
	// separators: one that never reached a turn is still there.
	Attachments []string
	RequestedAt string
	Attempts    int
	LastError   string
}

// PurgedAgentSession is what PurgeAgentSession deleted: the session and
// every child session it took along, with where each ran.
type PurgedAgentSession struct {
	SessionID   string
	WorkspaceID string
	DeviceID    string
	Provider    string
	// NativeSessionIDs are the native sessions it ran (all of them).
	NativeSessionIDs []string
	// CreatedByUserID and Attachments are what its queued SessionPurge
	// holds (QueueDevicePurge only).
	CreatedByUserID string
	Attachments     []string
}

// PurgeAgentSessionOptions say what else the purge records in its
// transaction.
type PurgeAgentSessionOptions struct {
	// QueueDevicePurge queues a SessionPurge for every purged session that
	// ran on a device.
	QueueDevicePurge bool
}

// SessionPurgeStore hard-deletes sessions and keeps the device removals
// they still owe.
type SessionPurgeStore interface {
	// PurgeAgentSession deletes the session, its child sessions
	// (recursively) and every row they own in one transaction, nulls the
	// references other records keep (usage stays, anonymous), and marks
	// their ids (and native ids) deleted so a device's chat sync never
	// brings them back. ErrNotFound when the session does not exist.
	PurgeAgentSession(ctx context.Context, sessionID string, options PurgeAgentSessionOptions) ([]PurgedAgentSession, error)
	// ListSessionPurges lists a device's outstanding removals, oldest first.
	ListSessionPurges(ctx context.Context, deviceID string) ([]SessionPurge, error)
	// SessionPurgePending reports whether the session's removal is still
	// outstanding.
	SessionPurgePending(ctx context.Context, sessionID string) (bool, error)
	// CountSessionPurges counts a workspace's outstanding removals of the
	// sessions userID started.
	CountSessionPurges(ctx context.Context, workspaceID, userID string) (int, error)
	// RecordSessionPurgeAttempt counts one delivery that did not end in
	// purged, with its error ("" when the device did not answer).
	RecordSessionPurgeAttempt(ctx context.Context, sessionID, lastError string) error
	// CompleteSessionPurge removes the row once the device answered purged.
	CompleteSessionPurge(ctx context.Context, sessionID string) error
	// PrivateSessionOwners lists every private session's id and the person
	// who started it (map id → user id), for routing its live events.
	PrivateSessionOwners(ctx context.Context) (map[string]string, error)
}
