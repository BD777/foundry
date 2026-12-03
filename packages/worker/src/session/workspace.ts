import { sessionCredentialEnvironment } from "./isolated-environment.js";
import {
  prepareExternalConnection,
  externalConnectionBaseEnvironment,
  selectedExternalConnection,
  type PreparedExternalConnection,
} from "../harness/external-connection.js";
import { isolatedClaudeEnvironment } from "../harness/runtime-isolation.js";
import { foundryClaudeSettings } from "./session-launch-options.js";
import {
  nativeSourceKeys,
  withNativeSourceOverrides,
} from "../harness/native/native-runtime-paths.js";
import { acquireRuntime } from "../harness/agent-runtime/maintenance.js";
import { appendFileSync, existsSync, realpathSync } from "node:fs";
import { delimiter, isAbsolute, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import type { AgentSession } from "@bd777/foundry-protocol";
import { readAgentRuntimeSettings } from "../device/device.js";
import {
  profileID,
  type AgentProfileLocalConfig,
} from "../harness/profiles.js";
import { spawnProcessGroup } from "../platform/process/process-group.js";
import { getSessionRuntimeRunner } from "./runner/runtime-registry.js";
import { sandboxLaunch, type WritableTreeProfile } from "../sandbox/index.js";
import {
  ensureFreshClaudeLogin,
  keepSandboxCredentialsCurrent,
  sandboxCredentialCopies,
  writeSandboxCredentials,
} from "./provider-credentials.js";
import type { SessionAmbientEnv } from "./session-ambient.js";
import {
  AgentSessionCanceledError,
  registerActiveSessionCancelTarget,
  registerActiveSessionSteerTarget,
  type ActiveSessionCancelTarget,
  type ActiveSessionSteerTarget,
} from "./session-control.js";
import type {
  AgentSessionRunResult,
  SessionEventEmitter,
} from "./session-state.js";
import type { ManagedSkillRuntime } from "../skills/skill-materializer.js";
import { sessionToolsFolder } from "../skills/session-tools.js";
import {
  resolveClaudeCommand,
  resolveCodexCommand,
} from "../harness/native/native-cli.js";
import {
  antigravityExecutable,
  prepareAntigravitySandbox,
} from "../harness/native/antigravity.js";
import { PendingReplies } from "../platform/pending-replies.js";

/** Where and how a sandboxed workspace session runs. */
export interface WorkspaceSandbox {
  profile: WritableTreeProfile;
  /** Base environment of the session process. */
  env: NodeJS.ProcessEnv;
  /** Private file that receives the session process's diagnostics. */
  stderrFile: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Orchestration credentials the agent may use inside the sandbox. */
  ambient?: SessionAmbientEnv;
}

export interface WorkspaceSessionRun {
  /** Directory the agent works in. */
  cwd: string;
  session: AgentSession;
  profile: AgentProfileLocalConfig;
  managedSkills?: ManagedSkillRuntime;
  emit: SessionEventEmitter;
  emitSetup: () => Promise<void>;
  reportNativeSessionId: (nativeSessionId: string) => void;
  /**
   * Run the agent in its own process inside this sandbox. Absent: run it in
   * this process without a sandbox, as Chat does.
   */
  sandbox?: WorkspaceSandbox;
}

/**
 * Run a Chat, orchestrated or Issue execution session in a workspace. Steer
 * and cancel go through the shared active-session registries either way.
 */
export async function runWorkspaceSession(
  run: WorkspaceSessionRun,
): Promise<AgentSessionRunResult> {
  const runner = getSessionRuntimeRunner(run.session.provider);
  if (run.sandbox && !runner.supportsSandbox)
    throw new Error(
      runner.sandboxUnsupportedReason ??
        `Runtime ${runner.id} does not support sandboxed execution.`,
    );
  if (run.sandbox) {
    const release = await acquireRuntime(
      run.session.provider,
      run.sandbox.signal,
    );
    let prepared:
      Awaited<ReturnType<typeof prepareSandboxConnection>> | undefined;
    try {
      prepared = await prepareSandboxConnection(run, run.sandbox);
      return await runSandboxed(
        prepared.run,
        prepared.sandbox,
        prepared.childEnv,
      );
    } finally {
      try {
        await prepared?.release();
      } finally {
        release();
      }
    }
  }
  return runner.runTurn({
    cwd: run.cwd,
    session: run.session,
    profile: run.profile,
    emit: run.emit,
    emitSetup: run.emitSetup,
    reportNativeSessionId: run.reportNativeSessionId,
    managedSkills: run.managedSkills,
  });
}

/** Prepare before entering the sandbox; the host owns this exact native config. */
export async function prepareSandboxConnection(
  run: WorkspaceSessionRun,
  sandbox: WorkspaceSandbox,
) {
  const adapter = selectedExternalConnection(run.profile);
  let childEnv = run.profile.command
    ? sandbox.env
    : sessionCredentialEnvironment(
        adapter ? externalConnectionBaseEnvironment(sandbox.env) : sandbox.env,
        `${run.session.id}:${profileID(run.profile)}`,
      );
  let connection: PreparedExternalConnection | undefined;
  if (adapter) {
    const settings = foundryClaudeSettings(run.profile, run.session);
    childEnv = isolatedClaudeEnvironment(
      run.profile,
      {
        ...childEnv,
        ...(settings.env as NodeJS.ProcessEnv),
        CLAUDE_CONFIG_DIR: childEnv.CLAUDE_CONFIG_DIR,
        CLAUDE_SECURESTORAGE_CONFIG_DIR: childEnv.CLAUDE_CONFIG_DIR,
      },
      run.cwd,
      run.session.id,
    );
    connection = await prepareExternalConnection(adapter, {
      env: childEnv,
      cwd: run.cwd,
      signal: sandbox.signal,
      settings,
    });
    childEnv = connection.env;
    run = {
      ...run,
      profile: {
        ...run.profile,
        env: externalConnectionBaseEnvironment(run.profile.env ?? {}) as Record<
          string,
          string
        >,
        preparedExternalConfigHome: childEnv.CLAUDE_CONFIG_DIR,
        preparedExternalEnvironment: connection.set,
      },
    };
    sandbox = {
      ...sandbox,
      env: childEnv,
      signal: sandbox.signal
        ? AbortSignal.any([sandbox.signal, connection.signal])
        : connection.signal,
    };
  }
  return {
    run,
    sandbox,
    childEnv,
    release: async () => {
      await connection?.release();
    },
  };
}

const hostPath = fileURLToPath(new URL("./host-child.js", import.meta.url));

async function runSandboxed(
  run: WorkspaceSessionRun,
  sandbox: WorkspaceSandbox,
  childEnv: NodeJS.ProcessEnv,
): Promise<AgentSessionRunResult> {
  const { session } = run;
  const childProfile = { ...run.profile, env: { ...run.profile.env } };
  for (const key of nativeSourceKeys) delete childProfile.env[key];
  for (const key of [
    "CODEX_HOME",
    "CLAUDE_CONFIG_DIR",
    "CLAUDE_SECURESTORAGE_CONFIG_DIR",
  ] as const) {
    const value =
      childEnv[
        key === "CLAUDE_SECURESTORAGE_CONFIG_DIR" ? "CLAUDE_CONFIG_DIR" : key
      ];
    if (value) childProfile.env[key] = value;
    else delete childProfile.env[key];
  }
  for (const key of nativeSourceKeys) {
    if (childEnv[key]) childProfile.env[key] = childEnv[key];
  }
  // The agent CLI is resolved here, where the whole host is visible, and
  // handed to the sandbox as a program it may run.
  const harness = run.profile.command
    ? undefined
    : harnessExecutable(session.provider);
  // The agent gets the device's provider logins as access tokens only. The
  // device renews its own Claude login, and the copies follow it while the
  // agent runs (provider-credentials.ts).
  const credentials = sandboxCredentialCopies(childEnv, run.profile);
  const deviceClaudeLogin =
    session.provider === "claude" &&
    !run.profile.command &&
    run.profile.connectionType === "local_login";
  if (deviceClaudeLogin)
    await ensureFreshClaudeLogin({
      env: withNativeSourceOverrides(process.env, run.profile.env),
    });
  const stopCredentials = keepSandboxCredentialsCurrent(credentials, {
    renewClaude: deviceClaudeLogin
      ? () =>
          ensureFreshClaudeLogin({
            env: withNativeSourceOverrides(process.env, run.profile.env),
          })
      : async () => undefined,
  });
  const antigravitySandbox =
    session.provider === "antigravity"
      ? await prepareAntigravitySandbox(
          profileID(run.profile),
          childEnv.HOME || run.cwd,
        )
      : undefined;
  let unregisterSteer = () => {};
  let unregisterCancel = () => {};
  try {
    writeSandboxCredentials(credentials);
    const launch = sandboxLaunch(
      {
        ...sandbox.profile,
        protectedReadRoots: [
          ...sandbox.profile.protectedReadRoots,
          ...(run.managedSkills ? [run.managedSkills.pluginDir] : []),
          ...(antigravitySandbox?.protectedReadRoots ?? []),
        ],
        connectSockets: [
          ...sandbox.profile.connectSockets,
          ...(antigravitySandbox?.connectSockets ?? []),
        ],
        executables: [
          ...sandbox.profile.executables,
          ...(harness ? [harness] : []),
        ],
      },
      process.execPath,
      [hostPath],
    );
    const canceled = new AbortController();
    const signal = sandbox.signal
      ? AbortSignal.any([sandbox.signal, canceled.signal])
      : canceled.signal;
    const child = spawnProcessGroup(
      launch.command,
      launch.args,
      {
        cwd: run.cwd,
        env: {
          ...childEnv,
          ...(antigravitySandbox?.env ?? {}),
          // The device's state is unreadable inside; pass the settings along.
          FOUNDRY_EXECUTOR_SETTINGS: JSON.stringify(readAgentRuntimeSettings()),
          ...(harness &&
            (session.provider === "codex"
              ? { FOUNDRY_CODEX_BIN: harness }
              : session.provider === "antigravity"
                ? { FOUNDRY_ANTIGRAVITY_BIN: harness }
                : { FOUNDRY_CLAUDE_BIN: harness })),
        },
      },
      signal,
      sandbox.timeoutMs,
    );
    // Events are applied in order; results and steer acknowledgements wait for
    // the events before them to be delivered.
    let events = Promise.resolve();
    const steering = new PendingReplies<string>();
    const steerTarget: ActiveSessionSteerTarget = {
      provider: session.provider,
      steer: (message, attachments, steerId, sentBySessionId, options) => {
        const id = randomUUID();
        const acknowledged = steering.wait<void>(id, {
          timeout: {
            ms: 15_000,
            error: () =>
              new Error(
                "Steer acknowledgement timed out; check the conversation before retrying.",
              ),
          },
        });
        try {
          child.stdin.write(
            `${JSON.stringify({ type: "steer", id, message, attachments, steerId, sentBySessionId, options })}\n`,
          );
        } catch (error) {
          steering.reject(id, error as Error);
        }
        return acknowledged;
      },
    };
    const cancelTarget: ActiveSessionCancelTarget = {
      provider: session.provider,
      inputId: session.input?.id,
      cancel: () => canceled.abort(),
    };
    unregisterSteer = registerActiveSessionSteerTarget(session.id, steerTarget);
    unregisterCancel = registerActiveSessionCancelTarget(
      session.id,
      cancelTarget,
    );
    return await new Promise<AgentSessionRunResult>((done, reject) => {
      let result: AgentSessionRunResult | undefined;
      let failure: string | undefined;
      const apply = (action: () => Promise<void> | void) => {
        events = events.then(action);
      };
      child.stderr.on("data", (data) =>
        appendFileSync(sandbox.stderrFile, data),
      );
      createInterface({ input: child.stdout }).on("line", (line) => {
        let value;
        try {
          value = JSON.parse(line);
        } catch {
          return; // Provider diagnostics are not protocol messages.
        }
        if (value.type === "event")
          apply(() =>
            run.emit(
              value.label,
              value.detail,
              value.level,
              value.metadata,
              value.message,
              value.eventId,
            ),
          );
        if (value.type === "setup") apply(() => run.emitSetup());
        if (value.type === "native")
          apply(() => run.reportNativeSessionId(value.nativeSessionId));
        if (value.type === "steer_result") {
          const pending = steering.take(value.id);
          void events.then(
            () =>
              value.error
                ? pending?.reject(new Error(value.error))
                : pending?.resolve(undefined),
            (error) => pending?.reject(error),
          );
        }
        if (value.type === "result")
          result = {
            nativeSessionId: value.nativeSessionId,
            response: value.response ?? "",
          };
        if (value.type === "error") failure = value.error;
      });
      child.once("error", reject);
      child.once("close", (code) => {
        steering.rejectAll(
          () => new Error("Execution ended before steer was acknowledged."),
        );
        void events.then(() => {
          if (canceled.signal.aborted) reject(new AgentSessionCanceledError());
          else if (code === 0 && result) done(result);
          else
            reject(
              new Error(
                failure ??
                  `Sandboxed session exited with code ${code}; see private ${sandbox.stderrFile}`,
              ),
            );
        }, reject);
      });
      child.stdin.on("error", () => {});
      child.stdin.write(
        `${JSON.stringify({
          cwd: run.cwd,
          session,
          profile: childProfile,
          managedSkills: run.managedSkills,
          ambient: sandbox.ambient,
          sessionTools: sessionToolsFolder(session.id),
        })}\n`,
      );
    });
  } finally {
    stopCredentials();
    unregisterSteer();
    unregisterCancel();
  }
}

/** The installed agent CLI as a real path, or undefined when it is missing. */
function harnessExecutable(
  provider: AgentSession["provider"],
): string | undefined {
  let command: string;
  try {
    command =
      provider === "codex"
        ? resolveCodexCommand()
        : provider === "antigravity"
          ? antigravityExecutable()
          : resolveClaudeCommand();
  } catch {
    return undefined; // The session reports the missing CLI itself.
  }
  const path = isAbsolute(command)
    ? command
    : (process.env.PATH ?? "")
        .split(delimiter)
        .filter(Boolean)
        .map((root) => resolve(root, command))
        .find(existsSync);
  return path && existsSync(path) ? realpathSync(path) : undefined;
}
