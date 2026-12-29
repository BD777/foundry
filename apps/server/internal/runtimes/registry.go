// Package runtimes is the Server's single registry of native agent runtimes
// and their Foundry-facing capabilities. Callers query capabilities instead of
// branching on runtime names.
package runtimes

import (
	"slices"
	"strings"
	"time"
)

// SteerCapabilities describes which mid-turn delivery modes a runtime supports.
// "turn_end" (queued for the next turn) is always supported by Foundry.
type SteerCapabilities struct {
	// Modes lists the mid-turn delivery modes accepted while a turn runs
	// (subset of "boundary", "interrupt").
	Modes []string
	// InterruptBehavior describes how "interrupt" takes effect:
	// "preempt" (cancels/preempts current generation immediately) or
	// "queue_next" (high-priority next-step injection), or "" if unsupported.
	InterruptBehavior string
	// BoundarySettle is how long a tool must run before a "boundary" steer
	// fires so the preceding response finishes streaming cleanly.
	BoundarySettle time.Duration
	// NativeBoundary: the runtime itself holds a message for its next model
	// request, so a boundary message is handed over as one. The others take
	// every mid-turn message at once ("interrupt"), timed by the Server.
	NativeBoundary bool
}

// Capabilities describes what Foundry may do with a native runtime.
// Implementation details stay in each runtime's Worker adapter; the Server
// uses these declarations to enforce uniform policies across workflows.
type Capabilities struct {
	// HasFoundryBuiltinSkills means Foundry delivers its shared built-in
	// skills (foundry, foundry-orchestration) to sessions on this runtime.
	HasFoundryBuiltinSkills bool
	// SkillRoots are the trailing directory suffixes a device's own skills
	// live under when this runtime reads them natively.
	SkillRoots []string
	// AllowAutoDispatch permits Foundry to pick this runtime automatically
	// (default executor, assistant, worker groups, issues).
	AllowAutoDispatch bool
	// AllowAPIEndpoint permits server-managed API endpoint providers for this runtime.
	AllowAPIEndpoint bool
	// AllowAutoTitle permits automatic chat and group naming sessions on this runtime.
	AllowAutoTitle bool
	// AllowServerRetry permits server-scheduled automatic retries on rate limits.
	AllowServerRetry bool
	// AllowBackgroundTasks means this runtime exposes stoppable native background tasks.
	AllowBackgroundTasks bool
	// Steer describes which mid-turn delivery modes ("boundary", "interrupt")
	// this runtime supports natively.
	Steer SteerCapabilities
	// AllowNativeChatSync means the device discovers and archives native chats for this runtime.
	AllowNativeChatSync bool
	// GoalControl describes how Foundry controls this runtime's native /goal:
	// "rpc" (Codex thread/goal/*), "command" (Claude / Antigravity "/goal clear"), or "".
	GoalControl string
	// NativeMCPToolSearch means this runtime natively defers MCP tools using
	// _meta.anthropic/alwaysLoad + anthropic/searchHint (so tools/list should
	// expose the full role-filtered catalog). Runtimes without native tool
	// search receive Foundry's compact core surface + foundry_tools meta-tool.
	NativeMCPToolSearch bool
}

// SupportsSteer reports whether the runtime accepts any mid-turn steer delivery.
func (c Capabilities) SupportsSteer() bool {
	return len(c.Steer.Modes) > 0
}

// SupportsDelivery reports whether delivery ("", "turn_end", "boundary", "interrupt")
// is supported by this runtime. Empty delivery defaults to immediate steer ("interrupt").
func (c Capabilities) SupportsDelivery(delivery string) bool {
	switch delivery {
	case "turn_end":
		return true
	case "":
		return len(c.Steer.Modes) > 0
	default:
		return slices.Contains(c.Steer.Modes, delivery)
	}
}

// Runtime is the Foundry-facing contract each native runtime registers.
type Runtime interface {
	Name() string
	DisplayName() string
	Capabilities() Capabilities
}

type descriptor struct {
	name        string
	displayName string
	caps        Capabilities
}

func (d descriptor) Name() string               { return d.name }
func (d descriptor) DisplayName() string        { return d.displayName }
func (d descriptor) Capabilities() Capabilities { return d.caps }

var (
	ordered    []Runtime
	byName     = map[string]Runtime{}
	allSkillRs []string
)

// Register adds a native runtime to the Server registry.
func Register(rt Runtime) {
	id := rt.Name()
	if _, exists := byName[id]; exists {
		panic("runtimes: duplicate registration for " + id)
	}
	byName[id] = rt
	ordered = append(ordered, rt)
	for _, root := range rt.Capabilities().SkillRoots {
		if !slices.Contains(allSkillRs, root) {
			allSkillRs = append(allSkillRs, root)
		}
	}
}

// Get returns the registered runtime by name.
func Get(name string) (Runtime, bool) {
	rt, ok := byName[name]
	return rt, ok
}

// IsKnown reports whether name is a registered native runtime.
func IsKnown(name string) bool {
	_, ok := byName[name]
	return ok
}

// Caps returns the runtime's capabilities, or zero values if unknown.
func Caps(name string) Capabilities {
	rt, ok := byName[name]
	if !ok {
		return Capabilities{}
	}
	return rt.Capabilities()
}

// All returns every registered runtime in registration order.
func All() []Runtime {
	return append([]Runtime(nil), ordered...)
}

// WithCapability returns registered runtimes whose capabilities satisfy pred.
func WithCapability(pred func(Capabilities) bool) []Runtime {
	out := make([]Runtime, 0, len(ordered))
	for _, rt := range ordered {
		if pred(rt.Capabilities()) {
			out = append(out, rt)
		}
	}
	return out
}

// ReadsSkillRoot reports whether provider natively reads skills from root
// (or whether any registered runtime does when provider is empty).
func ReadsSkillRoot(provider, root string) bool {
	roots := allSkillRs
	if provider != "" {
		if rt, ok := byName[provider]; ok {
			roots = rt.Capabilities().SkillRoots
		}
	}
	for _, suffix := range roots {
		if strings.HasSuffix(root, suffix) {
			return true
		}
	}
	return false
}

func init() {
	Register(descriptor{
		name:        "claude",
		displayName: "Claude Code",
		caps: Capabilities{
			HasFoundryBuiltinSkills: true,
			SkillRoots:              []string{"/.claude/skills"},
			AllowAutoDispatch:       true,
			AllowAPIEndpoint:        true,
			AllowAutoTitle:          true,
			AllowServerRetry:        true,
			AllowBackgroundTasks:    true,
			Steer: SteerCapabilities{
				Modes:             []string{"boundary", "interrupt"},
				InterruptBehavior: "queue_next",
			},
			AllowNativeChatSync: true,
			GoalControl:         "command",
			NativeMCPToolSearch: true,
		},
	})
	Register(descriptor{
		name:        "codex",
		displayName: "Codex",
		caps: Capabilities{
			HasFoundryBuiltinSkills: true,
			SkillRoots:              []string{"/.codex/skills", "/.agents/skills"},
			AllowAutoDispatch:       true,
			AllowAPIEndpoint:        true,
			AllowAutoTitle:          true,
			AllowServerRetry:        true,
			AllowBackgroundTasks:    false,
			Steer: SteerCapabilities{
				Modes:             []string{"boundary", "interrupt"},
				InterruptBehavior: "preempt",
				BoundarySettle:    time.Second,
			},
			AllowNativeChatSync: true,
			GoalControl:         "rpc",
		},
	})
	Register(descriptor{
		name:        "antigravity",
		displayName: "Antigravity",
		caps: Capabilities{
			HasFoundryBuiltinSkills: true,
			SkillRoots:              []string{"/.agents/skills"},
			AllowAutoDispatch:       true,
			AllowAPIEndpoint:        false,
			AllowAutoTitle:          true,
			AllowServerRetry:        true,
			AllowBackgroundTasks:    false,
			Steer: SteerCapabilities{
				Modes:             []string{"boundary", "interrupt"},
				InterruptBehavior: "preempt",
				NativeBoundary:    true,
			},
			AllowNativeChatSync: true,
			GoalControl:         "command",
		},
	})
}
