package store

import (
	"context"
	"crypto/sha1"
	"encoding/hex"
	"time"
)

// WorkSchedulerHeartbeat is how long a device's coverage report (its
// observedAt) confirms its work scheduler; the device reports again well
// within it while the scheduler runs.
const WorkSchedulerHeartbeat = 90 * time.Second

// WorkSchedulerState is what a device's work scheduler is at now, by when
// its coverage was last observed: "observed" within the heartbeat, "stale"
// after it, "not_observed" when it never was.
func WorkSchedulerState(observedAt string, now time.Time) string {
	at, err := time.Parse(time.RFC3339Nano, observedAt)
	if err != nil {
		return "not_observed"
	}
	if age := now.Sub(at); age >= -5*time.Second && age < WorkSchedulerHeartbeat {
		return "observed"
	}
	return "stale"
}

type NativeWorkRun struct {
	ID        string `json:"id"`
	StartedAt string `json:"startedAt"`
	EndedAt   string `json:"endedAt,omitempty"`
	Status    string `json:"status"`
}

type NativeWorkInfo struct {
	LastRun     *NativeWorkRun    `json:"lastRun,omitempty"`
	Runtime     string            `json:"runtime"`
	Version     string            `json:"version"`
	SessionID   string            `json:"sessionId"`
	TaskID      string            `json:"taskId"`
	Discovery   string            `json:"discovery"`
	Observation string            `json:"observation"`
	Controls    map[string]string `json:"controls"`
}

type WorkSessionReference struct {
	ID          string `json:"id"`
	Title       string `json:"title"`
	WorkspaceID string `json:"workspaceId"`
}

type SessionWork struct {
	RelatedSessions    []WorkSessionReference `json:"relatedSessions,omitempty"`
	ReferenceRevision  int64                  `json:"referenceRevision,omitempty"`
	RelatedSessionIDs  []string               `json:"relatedSessionIds,omitempty"`
	SharedSessionCount int                    `json:"sharedSessionCount,omitempty"`
	Native             *NativeWorkInfo        `json:"native,omitempty"`
	ID                 string                 `json:"id"`
	SessionID          string                 `json:"sessionId"`
	ThreadID           string                 `json:"threadId"`
	WorkspaceID        string                 `json:"workspaceId"`
	DeviceID           string                 `json:"deviceId"`
	Kind               string                 `json:"kind"`
	Source             string                 `json:"source"`
	SourceID           string                 `json:"sourceId,omitempty"`
	ParentID           string                 `json:"parentId,omitempty"`
	Title              string                 `json:"title"`
	Management         string                 `json:"management"`
	DesiredState       string                 `json:"desiredState"`
	// FinishRunID is a schedule's run that asked, from its own turn, for this
	// stop or removal: the turn is not canceled, and the control is
	// confirmed once it ends.
	FinishRunID    string          `json:"finishRunId,omitempty"`
	Revision       int64           `json:"revision"`
	Generation     int64           `json:"generation"`
	CreatedAt      string          `json:"createdAt"`
	UpdatedAt      string          `json:"updatedAt"`
	Spec           WorkSpec        `json:"spec"`
	Observation    WorkObservation `json:"observation"`
	AllowedActions []string        `json:"allowedActions"`
}

type WorkSpec struct {
	ManualRunAt     string   `json:"manualRunAt,omitempty"`
	Schedule        string   `json:"schedule,omitempty"`
	At              string   `json:"at,omitempty"`
	TimeZone        string   `json:"timeZone,omitempty"`
	Recurring       bool     `json:"recurring,omitempty"`
	Prompt          string   `json:"prompt,omitempty"`
	Argv            []string `json:"argv,omitempty"`
	Cwd             string   `json:"cwd,omitempty"`
	NativeSessionID string   `json:"nativeSessionId,omitempty"`
	ExpiresAt       string   `json:"expiresAt,omitempty"`
	Target          string   `json:"target,omitempty"`
}

type WorkObservation struct {
	ProcessRole        string `json:"processRole,omitempty"`
	ExecutionSessionID string `json:"executionSessionId,omitempty"`
	Status             string `json:"status"`
	At                 string `json:"at"`
	ConfirmedRevision  int64  `json:"confirmedRevision"`
	NextFireAt         string `json:"nextFireAt,omitempty"`
	StartedAt          string `json:"startedAt,omitempty"`
	EndedAt            string `json:"endedAt,omitempty"`
	Error              string `json:"error,omitempty"`
	RunID              string `json:"runId,omitempty"`
	ExitCode           *int64 `json:"exitCode,omitempty"`
}

type WorkOperationItem struct {
	ID       string `json:"id"`
	Revision int64  `json:"revision"`
}
type WorkOperation struct {
	Sequence  int64               `json:"sequence,omitempty"`
	Unmanaged int                 `json:"unmanaged,omitempty"`
	ID        string              `json:"id"`
	SessionID string              `json:"sessionId"`
	Action    string              `json:"action"`
	State     string              `json:"state"`
	CreatedAt string              `json:"createdAt"`
	Items     []WorkOperationItem `json:"items"`
}
type WorkControlInput struct {
	ExpectedReferenceRevision int64  `json:"expectedReferenceRevision,omitempty"`
	RelatedSessionID          string `json:"relatedSessionId,omitempty"`
	ID                        string `json:"id,omitempty"`
	Action                    string `json:"action"`
	ExpectedRevision          int64  `json:"expectedRevision,omitempty"`
	IdempotencyKey            string `json:"idempotencyKey"`
	// RequestedBySessionID is the agent session that asked for the control,
	// set by the server from the caller's token, never from the request.
	RequestedBySessionID string `json:"-"`
}
type SessionWorkScope struct {
	ID              string `json:"id"`
	ThreadID        string `json:"threadId"`
	WorkspaceID     string `json:"workspaceId"`
	DeviceID        string `json:"deviceId"`
	WorkspacePath   string `json:"workspacePath"`
	NativeSessionID string `json:"nativeSessionId,omitempty"`
}

type SessionWorkList struct {
	SweepRevision  int64              `json:"sweepRevision,omitempty"`
	ScopeIDs       []string           `json:"-"`
	Scopes         []SessionWorkScope `json:"scopes,omitempty"`
	Items          []SessionWork      `json:"items"`
	Operations     []WorkOperation    `json:"operations"`
	StoppedThreads []string           `json:"stoppedThreads,omitempty"`
	Barrier        bool               `json:"barrier"`
	Coverage       map[string]string  `json:"coverage"`
	// A device list read with a cursor names only what changed after it:
	// Items written since, RemovedIDs deleted since, and the Cursor to
	// read from next. More asks for the next page at once (DEV-085).
	Cursor     string   `json:"cursor,omitempty"`
	More       bool     `json:"more,omitempty"`
	RemovedIDs []string `json:"removedIds,omitempty"`
}
type WorkRun struct {
	InputID            string `json:"inputId,omitempty"`
	ExecutionSessionID string `json:"executionSessionId,omitempty"`
	ID                 string `json:"id"`
	WorkID             string `json:"workId"`
	Generation         int64  `json:"generation"`
	ScheduledAt        string `json:"scheduledAt"`
	StartedAt          string `json:"startedAt"`
	EndedAt            string `json:"endedAt,omitempty"`
	Status             string `json:"status"`
	Error              string `json:"error,omitempty"`
}

// WorkRunInputID includes generation and full slot precision via the immutable
// run identity. It is independent of transport and persistence adapters.
func WorkRunInputID(sessionID, runID string) string {
	// Name-derived UUIDv5 in the DNS namespace, accepted by native runtimes.
	h := sha1.New()
	h.Write([]byte{0x6b, 0xa7, 0xb8, 0x10, 0x9d, 0xad, 0x11, 0xd1, 0x80, 0xb4, 0, 0xc0, 0x4f, 0xd4, 0x30, 0xc8})
	h.Write([]byte("foundry-work-run\x00" + sessionID + "\x00" + runID))
	sum := h.Sum(nil)[:16]
	sum[6] = (sum[6] & 0x0f) | 0x50
	sum[8] = (sum[8] & 0x3f) | 0x80
	id := hex.EncodeToString(sum)
	return id[:8] + "-" + id[8:12] + "-" + id[12:16] + "-" + id[16:20] + "-" + id[20:]
}

// WorkStore keeps control intent independently of device observations and transcript retention.
type WorkStore interface {
	ListWorkspaceServices(context.Context, string) ([]SessionWork, error)
	SessionWorkSources(context.Context, string) ([]AgentSession, error)
	// SessionWorkSourcesOf is SessionWorkSources of many roots in one read.
	SessionWorkSourcesOf(context.Context, []string) ([]AgentSession, error)
	SaveWorkCoverage(context.Context, string, map[string]string) error
	// SessionsShowingDeviceWork are the sessions whose work list shows
	// work with the device's coverage: those of the device that list a
	// schedule or agent. Title is not read.
	SessionsShowingDeviceWork(ctx context.Context, deviceID string) ([]WorkSessionReference, error)
	ListSessionWork(context.Context, string, string) (SessionWorkList, error)
	SaveSessionWork(context.Context, SessionWork) (SessionWork, error)
	ObserveSessionWork(context.Context, string, WorkObservation) error
	ControlSessionWork(context.Context, string, string, WorkControlInput) (WorkOperation, error)
	ClaimWorkRun(context.Context, string, int64, string) (WorkRun, bool, error)
	FinishWorkRun(context.Context, WorkRun) error
	ListWorkRuns(context.Context, string) ([]WorkRun, error)
	// GetWorkRun is one run of the work, or false when it has none of
	// that id.
	GetWorkRun(ctx context.Context, workID, runID string) (WorkRun, bool, error)
	WorkRunInputSession(context.Context, string) (string, error)
}

// WorkChangeStore reads a device's work incrementally. Every write and
// delete of session work takes the next value of one database-wide change
// sequence; a cursor names that sequence and the database's epoch.
type WorkChangeStore interface {
	// DeviceSessionWorkChanges lists up to limit of the device's work items
	// written or deleted after cursor, oldest change first. An empty,
	// malformed or foreign cursor (another database, or one ahead of it)
	// reads from the start.
	DeviceSessionWorkChanges(ctx context.Context, deviceID, cursor string, limit int) (SessionWorkList, error)
	// DeviceSessionWorkToSettle lists the device's work whose state follows
	// other records: schedules naming a run, and Foundry child sessions not
	// yet confirmed ended or asked to stop.
	DeviceSessionWorkToSettle(ctx context.Context, deviceID string) ([]SessionWork, error)
}

// StandaloneSessionWork excludes unclassified process scans and agent/tool infrastructure.
// Native schedules/tasks and explicit Foundry jobs have independent ownership.
func StandaloneSessionWork(item SessionWork) bool {
	return item.Source != "process" || item.Observation.ProcessRole == "background"
}
