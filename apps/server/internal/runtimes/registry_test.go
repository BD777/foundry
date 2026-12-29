package runtimes

import "testing"

func TestRegistryContainsAllNativeRuntimes(t *testing.T) {
	all := All()
	if len(all) != 3 {
		t.Fatalf("registered runtimes = %d, want 3", len(all))
	}
	for _, id := range []string{"claude", "codex", "antigravity"} {
		rt, ok := Get(id)
		if !ok {
			t.Fatalf("missing runtime %q", id)
		}
		if rt.Name() != id || rt.DisplayName() == "" {
			t.Fatalf("invalid runtime descriptor %+v", rt)
		}
		if !rt.Capabilities().HasFoundryBuiltinSkills {
			t.Fatalf("runtime %q must receive Foundry built-in skills", id)
		}
	}
	for _, id := range []string{"claude", "codex", "antigravity"} {
		if !Caps(id).AllowAutoDispatch {
			t.Fatalf("runtime %q must allow automatic dispatch", id)
		}
		if !Caps(id).AllowNativeChatSync {
			t.Fatalf("runtime %q must support native chat sync", id)
		}
	}
	if Caps("antigravity").AllowAPIEndpoint {
		t.Fatal("antigravity must remain subscription-only (no third-party API endpoint)")
	}
	if Caps("antigravity").GoalControl != "command" || Caps("codex").GoalControl != "rpc" {
		t.Fatal("unexpected GoalControl capabilities")
	}
	if !Caps("claude").SupportsDelivery("boundary") || !Caps("claude").SupportsDelivery("interrupt") || Caps("claude").Steer.InterruptBehavior != "queue_next" {
		t.Fatal("claude steer capabilities mismatch")
	}
	if !Caps("codex").SupportsDelivery("boundary") || !Caps("codex").SupportsDelivery("interrupt") || Caps("codex").Steer.BoundarySettle == 0 {
		t.Fatal("codex steer capabilities mismatch")
	}
	if !Caps("antigravity").SupportsDelivery("boundary") || !Caps("antigravity").SupportsDelivery("interrupt") || !Caps("antigravity").Steer.NativeBoundary {
		t.Fatal("antigravity steer capabilities mismatch")
	}
	if Caps("claude").Steer.NativeBoundary || Caps("codex").Steer.NativeBoundary {
		t.Fatal("the Server times boundary messages for claude and codex")
	}
}

func TestReadsSkillRoot(t *testing.T) {
	if !ReadsSkillRoot("claude", "/home/u/.claude/skills") || ReadsSkillRoot("claude", "/home/u/.agents/skills") {
		t.Fatal("claude skill root matching mismatch")
	}
	if !ReadsSkillRoot("codex", "/home/u/.agents/skills") || !ReadsSkillRoot("codex", "/home/u/.codex/skills") {
		t.Fatal("codex skill root matching mismatch")
	}
	if !ReadsSkillRoot("antigravity", "/ws/.agents/skills") || ReadsSkillRoot("antigravity", "/ws/.claude/skills") {
		t.Fatal("antigravity skill root matching mismatch")
	}
	if !ReadsSkillRoot("", "/ws/.claude/skills") || !ReadsSkillRoot("", "/ws/.agents/skills") {
		t.Fatal("empty provider should match any registered skill root")
	}
}
