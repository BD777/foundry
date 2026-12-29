import type {
  AgentSession,
  AgentSubagentDigest,
  AgentSubagentSummary,
  AgentSubagentTranscript,
  NativeRuntimeId,
  SessionWork,
  WorkObservation,
} from "@bd777/foundry-protocol";
import {
  antigravityExecutable,
  prepareAntigravitySandbox,
} from "../../harness/native/antigravity.js";
import {
  resolveClaudeCommand,
  resolveCodexCommand,
} from "../../harness/native/native-cli.js";
import { withNativeSourceOverrides } from "../../harness/native/native-runtime-paths.js";
import {
  profileID,
  type AgentProfileLocalConfig,
} from "../../harness/profiles.js";
import { nativeWorkController } from "../../native-work/types.js";
import type { ManagedSkillRuntime } from "../../skills/skill-materializer.js";
import { ensureFreshClaudeLogin } from "../provider-credentials.js";
import {
  activeClaudeRuntimes,
  type AgentSessionRunResult,
  type SessionEventEmitter,
} from "../session-state.js";
import {
  inspectAntigravitySubagentWork,
  listAntigravitySubagentDigests,
  listAntigravitySubagents,
  readAntigravitySubagentTranscript,
} from "../tasks/antigravity-subagents.js";
import {
  listClaudeSubagentDigests,
  listClaudeSubagents,
  readClaudeSubagentTranscript,
} from "../tasks/claude-subagents.js";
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

export interface RuntimeSandboxPrep {
  env: Record<string, string>;
  protectedReadRoots: string[];
  connectSockets: string[];
}

export interface RuntimeNativeWorkAdapter {
  inspect(
    sessionId: string,
    sourceId: string,
    kind?: SessionWork["kind"],
    workspacePath?: string,
  ): WorkObservation["status"];
  canStop?(sessionId: string, sourceId: string): boolean;
  stop?(sessionId: string, sourceId: string): Promise<void>;
}

/**
 * Foundry-facing execution contract per native runtime.
 * All runtime-specific launch, sandbox, credential-refresh, native-work and
 * subagent-inspection hooks live behind this interface so orchestrators stay
 * runtime-agnostic.
 */
export interface SessionRuntimeRunner {
  readonly id: NativeRuntimeId;
  readonly supportsSandbox: boolean;
  readonly sandboxUnsupportedReason?: string;
  readonly supportsSubagents: boolean;
  readonly steer: SteerCapabilities;
  /** Live native work (subagents, timers, background tasks) observation & control. */
  readonly nativeWork?: RuntimeNativeWorkAdapter;
  /** Env variable carrying the host-resolved CLI path into a sandboxed child. */
  readonly executableEnvKey: string;
  /** Resolve the native CLI executable on the host (may throw when missing). */
  resolveExecutable(): string;
  /**
   * Host-side login refresh before copying credentials into a sandbox.
   * Returns an optional periodic renewal callback while the sandbox runs.
   */
  prepareHostLogin?(
    profile: AgentProfileLocalConfig,
  ): Promise<(() => Promise<unknown>) | undefined>;
  /** Host-side runtime-specific sandbox preparation (keyring, per-session home, proxy). */
  prepareSandbox?(
    profile: AgentProfileLocalConfig,
    scratchHome: string,
  ): Promise<RuntimeSandboxPrep>;
  /** List native subagents started by this session (full summaries). */
  listSubagents?(
    workspacePath: string,
    sessionId: string,
  ): Promise<AgentSubagentSummary[] | undefined>;
  /** List native subagents started by this session (compact chat digests). */
  listSubagentDigests?(
    workspacePath: string,
    sessionId: string,
  ): Promise<AgentSubagentDigest[] | undefined>;
  /** Read a single native subagent's transcript, or undefined if not owned by this runtime. */
  readSubagentTranscript?(
    workspacePath: string,
    sessionId: string,
    taskId: string,
  ): Promise<AgentSubagentTranscript | undefined>;
  runTurn(input: SessionTurnInput): Promise<AgentSessionRunResult>;
}

const claudeRuntimeForSession = (sessionId: string) =>
  [...activeClaudeRuntimes.values()].find(
    (r) => r.foundrySessionId === sessionId && !r.closed,
  );

const runners: Record<NativeRuntimeId, SessionRuntimeRunner> = {
  claude: {
    id: "claude",
    supportsSandbox: true,
    supportsSubagents: true,
    executableEnvKey: "FOUNDRY_CLAUDE_BIN",
    resolveExecutable: () => resolveClaudeCommand(),
    nativeWork: {
      canStop(sessionId) {
        return Boolean(claudeRuntimeForSession(sessionId)?.query?.stopTask);
      },
      inspect(sessionId, sourceId, kind) {
        const runtime = claudeRuntimeForSession(sessionId);
        if (kind === "schedule" && runtime?.timers?.isFiring(sourceId))
          return "running";
        if (kind === "schedule")
          return runtime?.timers
            ?.snapshot()
            .some((task) => task.id === sourceId)
            ? "idle"
            : "unknown";
        const task = runtime?.background?.record(sourceId);
        if (task) return task.status === "ended" ? "unknown" : task.status;
        return runtime?.background?.runsSubagent(sourceId)
          ? "running"
          : "unknown";
      },
      async stop(sessionId, sourceId) {
        const runtime = claudeRuntimeForSession(sessionId);
        if (!runtime?.query?.stopTask)
          throw new Error("Native task controller is unavailable");
        runtime.background?.requestStop(sourceId);
        await runtime.query.stopTask(sourceId);
      },
    },
    async prepareHostLogin(profile) {
      if (profile.command || profile.connectionType !== "local_login") {
        return undefined;
      }
      const env = withNativeSourceOverrides(process.env, profile.env);
      await ensureFreshClaudeLogin({ env });
      return () => ensureFreshClaudeLogin({ env });
    },
    listSubagents: listClaudeSubagents,
    listSubagentDigests: listClaudeSubagentDigests,
    readSubagentTranscript: readClaudeSubagentTranscript,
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
    supportsSubagents: false,
    executableEnvKey: "FOUNDRY_CODEX_BIN",
    resolveExecutable: () => resolveCodexCommand(),
    nativeWork: {
      canStop(sessionId, sourceId) {
        return nativeWorkController(sessionId)?.canStop(sourceId) === true;
      },
      inspect(sessionId, sourceId, kind) {
        return (
          nativeWorkController(sessionId)?.inspect(sourceId, kind) ?? "unknown"
        );
      },
      async stop(sessionId, sourceId) {
        const controller = nativeWorkController(sessionId);
        if (!controller)
          throw new Error("Native task controller is unavailable");
        return controller.stop(sourceId);
      },
    },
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
    supportsSubagents: true,
    executableEnvKey: "FOUNDRY_ANTIGRAVITY_BIN",
    resolveExecutable: () => antigravityExecutable(),
    nativeWork: {
      canStop(sessionId, sourceId) {
        return nativeWorkController(sessionId)?.canStop(sourceId) === true;
      },
      inspect(sessionId, sourceId, kind, workspacePath) {
        const live = nativeWorkController(sessionId)?.inspect(sourceId, kind);
        if (live && live !== "unknown") return live;
        return inspectAntigravitySubagentWork(
          workspacePath,
          sessionId,
          sourceId,
        );
      },
      async stop(sessionId, sourceId) {
        const controller = nativeWorkController(sessionId);
        if (!controller)
          throw new Error("Native task controller is unavailable");
        return controller.stop(sourceId);
      },
    },
    prepareSandbox: (profile, scratchHome) =>
      prepareAntigravitySandbox(profileID(profile), scratchHome),
    listSubagents: listAntigravitySubagents,
    listSubagentDigests: listAntigravitySubagentDigests,
    readSubagentTranscript: readAntigravitySubagentTranscript,
    steer: {
      modes: ["boundary", "interrupt"],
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

export function allSessionRuntimeRunners(): readonly SessionRuntimeRunner[] {
  return Object.values(runners);
}
