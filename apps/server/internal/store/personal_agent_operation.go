package store

import (
	"context"
)

// ModelLaunchBinding is the selected account and model captured with a dispatch.
type ModelLaunchBinding struct {
	DeviceID           string `json:"deviceId"`
	AgentID            string `json:"agentId,omitempty"`
	ProfileID          string `json:"profileId,omitempty"`
	ProfileFingerprint string `json:"profileFingerprint,omitempty"`
	Runtime            string `json:"runtime"`
	Model              string `json:"model,omitempty"`
	Effort             string `json:"effort,omitempty"`
	Reason             string `json:"reason,omitempty"`
}

// PersonalAgentOperation persists a dispatch instruction. InputID joins it to the native receipt.
type PersonalAgentOperation struct {
	ID     string `json:"id"`
	UserID string `json:"-"`
	// AssistantID is the assistant the record belongs to (DEV-191).
	AssistantID      string                 `json:"-"`
	ItemID           string                 `json:"itemId"`
	IntentRevision   int64                  `json:"intentRevision"`
	StepKey          string                 `json:"stepKey"`
	WorkspaceID      string                 `json:"workspaceId"`
	SourceInputID    string                 `json:"sourceInputId,omitempty"`
	SourceSessionID  string                 `json:"sourceSessionId"`
	ReplaceOwner     bool                   `json:"replaceOwner,omitempty"`
	TargetSessionID  string                 `json:"targetSessionId,omitempty"`
	Binding          *ModelLaunchBinding    `json:"binding,omitempty"`
	TaskType         string                 `json:"taskType,omitempty"`
	ExecutionChoice  string                 `json:"executionChoice,omitempty"`
	InputID          string                 `json:"inputId"`
	Prompt           string                 `json:"prompt"`
	RequestHash      string                 `json:"-"`
	AdmissionRefusal *ModelAdmissionRefusal `json:"admissionRefusal,omitempty"`
	SnapshotID       string                 `json:"snapshotId,omitempty"`
	Status           string                 `json:"status"`
	Reason           string                 `json:"reason,omitempty"`
	SessionID        string                 `json:"sessionId,omitempty"`
	// ConflictSessionID is the session the step waits on or failed on: the
	// item's other running executor (existing_owner_conflict) or its busy
	// target (existing_owner_busy).
	ConflictSessionID string `json:"conflictSessionId,omitempty"`
	// WaitingSince is when the step began waiting for its current reason;
	// Attempts counts the delivery rounds spent waiting for it.
	WaitingSince string `json:"waitingSince,omitempty"`
	Attempts     int    `json:"attempts,omitempty"`
	// NoticedReason is the last state ("stalled:<reason>", "failed:<reason>")
	// the item's follower was told of, so each is told once.
	NoticedReason string `json:"noticedReason,omitempty"`
	Revision      int64  `json:"revision"`
	LeaseUntil    string `json:"-"`
	CreatedAt     string `json:"createdAt"`
	UpdatedAt     string `json:"updatedAt"`
}

type PersonalAgentOperationStore interface {
	CancelPendingPersonalAgentOperation(context.Context, string, string, int64) (PersonalAgentOperation, error)
	CancelUndispatchedPersonalAgentOperations(context.Context, string) error
	CapturePersonalAgentOperation(context.Context, PersonalAgentOperation) (PersonalAgentOperation, error)
	GetPersonalAgentOperation(context.Context, string, string) (PersonalAgentOperation, error)
	ListPersonalAgentOperations(context.Context, string) ([]PersonalAgentOperation, error)
	// LatestPersonalAgentOperations is the latest step of each of a
	// person's items among the ids, by item id.
	LatestPersonalAgentOperations(ctx context.Context, userID string, itemIDs []string) (map[string]PersonalAgentOperation, error)
	DuePersonalAgentOperations(context.Context, string, int) ([]PersonalAgentOperation, error)
	SavePersonalAgentOperation(context.Context, PersonalAgentOperation) (PersonalAgentOperation, error)
}
