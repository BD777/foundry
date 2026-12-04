package store

import (
	"cmp"
	"slices"
	"strings"
)

// RuntimeEffort returns the effort value matching runtime from the per-runtime fields.
func RuntimeEffort(runtime, claudeEffort, codexEffort, antigravityEffort string) string {
	switch runtime {
	case "codex":
		return codexEffort
	case "antigravity":
		return antigravityEffort
	default:
		return claudeEffort
	}
}

// ValidRuntimeEffort reports whether a non-empty effort value is valid for runtime.
// Callers that allow the runtime default should check effort == "" separately.
func ValidRuntimeEffort(runtime, effort string) bool {
	switch runtime {
	case "claude":
		return slices.Contains([]string{"low", "medium", "high", "xhigh", "max"}, effort)
	case "codex":
		return ValidCodexEffort(effort)
	case "antigravity":
		return strings.TrimSpace(effort) != "" && len(effort) <= 64
	default:
		return false
	}
}

// Effort returns the session's configured effort for its runtime.
func (s AgentSession) Effort() string {
	return RuntimeEffort(s.Provider, s.ClaudeEffort, s.CodexReasoningEffort, s.AntigravityEffort)
}

// Effort returns the input's configured effort for its runtime.
func (input CreateAgentSessionInput) Effort() string {
	return RuntimeEffort(input.Provider, input.ClaudeEffort, input.CodexReasoningEffort, input.AntigravityEffort)
}

// SetEffort sets the effort field matching runtime on input.
func (input *CreateAgentSessionInput) SetEffort(runtime, effort string) {
	switch runtime {
	case "codex":
		input.CodexReasoningEffort = effort
	case "antigravity":
		input.AntigravityEffort = effort
	default:
		input.ClaudeEffort = effort
	}
}

// FillEffort sets the effort field matching runtime when it is currently empty.
func (input *CreateAgentSessionInput) FillEffort(runtime, effort string) {
	if effort == "" {
		return
	}
	switch runtime {
	case "codex":
		input.CodexReasoningEffort = cmp.Or(input.CodexReasoningEffort, effort)
	case "antigravity":
		input.AntigravityEffort = cmp.Or(input.AntigravityEffort, effort)
	default:
		input.ClaudeEffort = cmp.Or(input.ClaudeEffort, effort)
	}
}

// Effort returns the profile's default effort for its runtime.
func (p AgentProfileProjection) Effort() string {
	return RuntimeEffort(p.Runtime, p.ClaudeEffort, p.CodexReasoningEffort, p.AntigravityEffort)
}
