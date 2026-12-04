package store

import "testing"

func TestRuntimeEffortHelpers(t *testing.T) {
	t.Parallel()

	for _, tc := range []struct {
		runtime string
		want    string
	}{
		{runtime: "claude", want: "high"},
		{runtime: "codex", want: "xhigh"},
		{runtime: "antigravity", want: "THOUGHT_LEVEL_HIGH"},
	} {
		session := AgentSession{
			Provider:             tc.runtime,
			ClaudeEffort:         "high",
			CodexReasoningEffort: "xhigh",
			AntigravityEffort:    "THOUGHT_LEVEL_HIGH",
		}
		if got := session.Effort(); got != tc.want {
			t.Errorf("AgentSession(%s).Effort() = %q, want %q", tc.runtime, got, tc.want)
		}

		profile := AgentProfileProjection{
			Runtime:              tc.runtime,
			ClaudeEffort:         "high",
			CodexReasoningEffort: "xhigh",
			AntigravityEffort:    "THOUGHT_LEVEL_HIGH",
		}
		if got := profile.Effort(); got != tc.want {
			t.Errorf("AgentProfileProjection(%s).Effort() = %q, want %q", tc.runtime, got, tc.want)
		}

		input := CreateAgentSessionInput{Provider: tc.runtime}
		input.SetEffort(tc.runtime, tc.want)
		if got := input.Effort(); got != tc.want {
			t.Errorf("CreateAgentSessionInput(%s).Effort() after SetEffort = %q, want %q", tc.runtime, got, tc.want)
		}

		// FillEffort keeps an explicit effort and fills an empty one.
		input.FillEffort(tc.runtime, "low")
		if got := input.Effort(); got != tc.want {
			t.Errorf("FillEffort overwrote %q with %q for %s", tc.want, got, tc.runtime)
		}
		empty := CreateAgentSessionInput{Provider: tc.runtime}
		empty.FillEffort(tc.runtime, tc.want)
		if got := empty.Effort(); got != tc.want {
			t.Errorf("FillEffort failed to populate %q for %s, got %q", tc.want, tc.runtime, got)
		}
	}
}

func TestValidRuntimeEffort(t *testing.T) {
	t.Parallel()

	cases := []struct {
		runtime string
		effort  string
		want    bool
	}{
		{"claude", "high", true},
		{"claude", "max", true},
		{"claude", "THOUGHT_LEVEL_HIGH", false},
		{"claude", "", false},
		{"codex", "xhigh", true},
		{"codex", "minimal", true},
		{"codex", "HIGH!", false},
		{"antigravity", "THOUGHT_LEVEL_HIGH", true},
		{"antigravity", "high", true},
		{"antigravity", "   ", false},
		{"unknown", "high", false},
	}
	for _, tc := range cases {
		if got := ValidRuntimeEffort(tc.runtime, tc.effort); got != tc.want {
			t.Errorf("ValidRuntimeEffort(%q, %q) = %v, want %v", tc.runtime, tc.effort, got, tc.want)
		}
	}
}
