package store

import (
	"cmp"
	"context"
	"strings"
)

// SessionChoices are what a person chooses beside a message for the turns
// it starts or enters: the model, effort and permissions of each runtime.
// An empty one keeps what the session has.
type SessionChoices struct {
	Model                     string `json:"model,omitempty"`
	AntigravityEffort         string `json:"antigravityEffort,omitempty"`
	AntigravityPermissionMode string `json:"antigravityPermissionMode,omitempty"`
	ClaudeEffort              string `json:"claudeEffort,omitempty"`
	ClaudePermissionMode      string `json:"claudePermissionMode,omitempty"`
	CodexReasoningEffort      string `json:"codexReasoningEffort,omitempty"`
	CodexSandboxMode          string `json:"codexSandboxMode,omitempty"`
	CodexApprovalPolicy       string `json:"codexApprovalPolicy,omitempty"`
	CodexSpeed                string `json:"codexSpeed,omitempty"`
}

// ChangedFrom is the choices that differ from what session has.
func (c SessionChoices) ChangedFrom(session AgentSession) SessionChoices {
	changed := func(chosen, has string) string {
		if chosen = strings.TrimSpace(chosen); chosen == has {
			return ""
		}
		return chosen
	}
	return SessionChoices{
		Model:                     changed(c.Model, session.Model),
		AntigravityEffort:         changed(c.AntigravityEffort, session.AntigravityEffort),
		AntigravityPermissionMode: changed(c.AntigravityPermissionMode, session.AntigravityPermissionMode),
		ClaudeEffort:              changed(c.ClaudeEffort, session.ClaudeEffort),
		ClaudePermissionMode:      changed(c.ClaudePermissionMode, session.ClaudePermissionMode),
		CodexReasoningEffort:      changed(c.CodexReasoningEffort, session.CodexReasoningEffort),
		CodexSandboxMode:          changed(c.CodexSandboxMode, session.CodexSandboxMode),
		CodexApprovalPolicy:       changed(c.CodexApprovalPolicy, session.CodexApprovalPolicy),
		CodexSpeed:                changed(c.CodexSpeed, session.CodexSpeed),
	}
}

// SessionChoicesStore saves choices on a session that keeps running.
type SessionChoicesStore interface {
	// SaveSessionChoices saves the choices that differ from the session's,
	// in one transaction. changed reports whether any did.
	SaveSessionChoices(ctx context.Context, sessionID string, choices SessionChoices) (session AgentSession, changed bool, err error)
}

// SessionBackgroundWaitStore keeps whether a running turn only waits for its
// agent's background work (AgentSession.BackgroundWaitSince).
type SessionBackgroundWaitStore interface {
	// SetSessionBackgroundWait records that the running session answered at
	// since and only waits, or, with "", that it goes on. A wait makes the
	// answer so far one the person has not read. changed reports whether
	// either was news.
	SetSessionBackgroundWait(ctx context.Context, sessionID, since string) (session AgentSession, changed bool, err error)
	// UnrecordedBackgroundWaits lists the running sessions that only wait
	// although nothing recorded it, with when they answered.
	UnrecordedBackgroundWaits(ctx context.Context) (map[string]string, error)
}

// Choices are the message's own choices.
func (input SendAgentSessionInput) Choices() SessionChoices {
	return SessionChoices{
		Model:             input.Model,
		AntigravityEffort: input.AntigravityEffort, AntigravityPermissionMode: input.AntigravityPermissionMode,
		ClaudeEffort: input.ClaudeEffort, ClaudePermissionMode: input.ClaudePermissionMode,
		CodexReasoningEffort: input.CodexReasoningEffort, CodexSandboxMode: input.CodexSandboxMode,
		CodexApprovalPolicy: input.CodexApprovalPolicy, CodexSpeed: input.CodexSpeed,
	}
}

// StartTurnWith makes the choices of a message meant for a running turn
// those of the turn it starts instead: that turn ended meanwhile.
func (input *SendAgentSessionInput) StartTurnWith(choices SessionChoices) {
	input.Model = cmp.Or(input.Model, choices.Model)
	input.AntigravityEffort = cmp.Or(input.AntigravityEffort, choices.AntigravityEffort)
	input.AntigravityPermissionMode = cmp.Or(input.AntigravityPermissionMode, choices.AntigravityPermissionMode)
	input.ClaudeEffort = cmp.Or(input.ClaudeEffort, choices.ClaudeEffort)
	input.ClaudePermissionMode = cmp.Or(input.ClaudePermissionMode, choices.ClaudePermissionMode)
	input.CodexReasoningEffort = cmp.Or(input.CodexReasoningEffort, choices.CodexReasoningEffort)
	input.CodexSandboxMode = cmp.Or(input.CodexSandboxMode, choices.CodexSandboxMode)
	input.CodexApprovalPolicy = cmp.Or(input.CodexApprovalPolicy, choices.CodexApprovalPolicy)
	input.CodexSpeed = cmp.Or(input.CodexSpeed, choices.CodexSpeed)
}

// ChoicesIn are the queued message's choices for the turn session runs.
// Those made for another account mean nothing there.
func (settings ChatQueueRunSettings) ChoicesIn(session AgentSession) SessionChoices {
	if settings.NamesAnotherAccount(session) {
		return SessionChoices{}
	}
	return SessionChoices{
		Model:             settings.Model,
		AntigravityEffort: settings.AntigravityEffort, AntigravityPermissionMode: settings.AntigravityPermissionMode,
		ClaudeEffort: settings.ClaudeEffort, ClaudePermissionMode: settings.ClaudePermissionMode,
		CodexReasoningEffort: settings.CodexReasoningEffort, CodexSandboxMode: settings.CodexSandboxMode,
		CodexApprovalPolicy: settings.CodexApprovalPolicy, CodexSpeed: settings.CodexSpeed,
	}
}

// NamesAnotherAccount reports whether the message chose another runtime or
// account than session runs on: only a turn of its own can run there.
func (settings ChatQueueRunSettings) NamesAnotherAccount(session AgentSession) bool {
	if settings.Provider != "" && settings.Provider != session.Provider {
		return true
	}
	if settings.ProfileID != "" && session.ProfileID != "" {
		return settings.ProfileID != session.ProfileID
	}
	return settings.AgentID != "" && settings.AgentID != session.AgentID
}
