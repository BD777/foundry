import type { AgentSession, NativeRuntimeId } from "@bd777/foundry-protocol";
import type { AgentProfileLocalConfig } from "../../harness/profiles.js";
import type { ManagedSkillRuntime } from "../../skills/skill-materializer.js";
import type {
  AgentSessionRunResult,
  SessionEventEmitter,
} from "../session-state.js";
import { runAntigravityWorkspaceSession } from "./antigravity-turn.js";
import { runClaudeWorkspaceSession } from "./claude-turn.js";
import { runCodexWorkspaceSession } from "./codex-turn.js";

export interface SessionTurnInput {
  cwd: string;
  session: AgentSession;
  profile: AgentProfileLocalConfig;
  emit: SessionEventEmitter;
  emitSetup: () => Promise<void>;
  reportNativeSessionId: (nativeSessionId: string) => void;
  managedSkills?: ManagedSkillRuntime;
}

export interface SteerCapabilities {
  /** Mid-turn delivery modes supported while a turn runs ("turn_end" is always supported). */
  readonly modes: readonly ("boundary" | "interrupt")[];
  readonly interruptBehavior: "preempt" | "queue_next" | "none";
  readonly boundarySettleMs: number;
}

/**
 * Foundry-facing execution contract per native runtime.
 */
export interface SessionRuntimeRunner {
  readonly id: NativeRuntimeId;
  readonly supportsSandbox: boolean;
  readonly sandboxUnsupportedReason?: string;
  readonly steer: SteerCapabilities;
  runTurn(input: SessionTurnInput): Promise<AgentSessionRunResult>;
}

const runners: Record<NativeRuntimeId, SessionRuntimeRunner> = {
  claude: {
    id: "claude",
    supportsSandbox: true,
    steer: {
      modes: ["boundary", "interrupt"],
      interruptBehavior: "queue_next",
      boundarySettleMs: 0,
    },
    runTurn: (input) =>
      runClaudeWorkspaceSession(
        input.cwd,
        input.session,
        input.profile,
        input.emit,
        input.emitSetup,
        input.reportNativeSessionId,
        input.managedSkills,
      ),
  },
  codex: {
    id: "codex",
    supportsSandbox: true,
    steer: {
      modes: ["boundary", "interrupt"],
      interruptBehavior: "preempt",
      boundarySettleMs: 1000,
    },
    runTurn: (input) =>
      runCodexWorkspaceSession(
        input.cwd,
        input.session,
        input.profile,
        input.emit,
        input.emitSetup,
        input.reportNativeSessionId,
        input.managedSkills,
      ),
  },
  antigravity: {
    id: "antigravity",
    supportsSandbox: true,
    steer: {
      modes: ["interrupt"],
      interruptBehavior: "preempt",
      boundarySettleMs: 0,
    },
    runTurn: (input) =>
      runAntigravityWorkspaceSession(
        input.cwd,
        input.session,
        input.profile,
        input.emit,
        input.emitSetup,
        input.reportNativeSessionId,
        input.managedSkills,
      ),
  },
};

export function getSessionRuntimeRunner(
  id: NativeRuntimeId,
): SessionRuntimeRunner {
  return runners[id];
}
