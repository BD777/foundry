import { sessionSources, type AgentSession } from "@bd777/foundry-protocol";
import { CodexAppServerThread } from "./codex-app-server.js";
import type { AgentProfileLocalConfig } from "../../harness/profiles.js";
import {
  codexFoundryTools,
  codexSessionSecretsConfig,
  sessionDeviceNotes,
} from "../session-launch-options.js";
import { codexRoleOptions } from "../session-roles.js";
import {
  activeCodexThreads,
  type ActiveCodexThread,
  type SessionEventEmitter,
} from "../session-state.js";
import type { ManagedSkillRuntime } from "../../skills/skill-materializer.js";
import { resolveCodexCommand } from "../../harness/native/native-cli.js";
import {
  activeRuntimeKey,
  busyCodexWriter,
  cleanupActiveCodexThreads,
} from "./active-runtimes.js";
import {
  codexApprovalPolicy,
  codexApprovalsReviewer,
  codexProfileConfig,
  codexReasoningEffort,
  codexSandboxMode,
  codexSessionConfig,
  codexSpeed,
} from "./codex-options.js";
import { codexTransportPlan } from "./codex-transport.js";
import { sessionQuestionsTo } from "./claude-questions.js";

export interface CodexThreadRequest {
  workspacePath: string;
  session: AgentSession;
  profile: AgentProfileLocalConfig;
  /** The session's Codex environment (codexSessionEnvironment). */
  env: NodeJS.ProcessEnv;
  emit: SessionEventEmitter;
  emitSetup: () => Promise<void>;
  managedSkills?: ManagedSkillRuntime;
}

/**
 * The thread this turn runs on: the one in memory under the same runtime key
 * when it holds the requested native session, else a new or resumed one.
 */
export async function openCodexThread(
  request: CodexThreadRequest,
): Promise<ActiveCodexThread> {
  const { workspacePath, session, profile, env, emit, managedSkills } = request;
  const codexCommand = resolveCodexCommand();
  const deviceNotes = sessionDeviceNotes(workspacePath, session, env.TMPDIR);
  const sessionConfig = codexSessionConfig(managedSkills, deviceNotes);
  const role = codexRoleOptions(session);
  const threadOptions = {
    workSessionId:
      !session.role && session.source !== sessionSources.verification
        ? session.id
        : undefined,
    approvalPolicy: codexApprovalPolicy(session, profile),
    approvalsReviewer: codexApprovalsReviewer(session, profile),
    model: session.model?.trim() || profile.model?.trim() || undefined,
    modelReasoningEffort: codexReasoningEffort(session, profile),
    modelSpeed: codexSpeed(session, profile),
    // Only compatible endpoints own their model metadata. Official logins
    // retain the native account's catalog and supported model capabilities.
    contextWindow:
      profile.connectionType === "openai_compatible"
        ? profile.contextWindow
        : undefined,
    sandboxMode: codexSandboxMode(session, profile),
    // Keep the app-server between turns while Codex works on its own.
    persistent: true,
    // Who answers Codex's approvals and questions (codex-questions.ts).
    questionsTo: sessionQuestionsTo(session),
    skipGitRepoCheck: true,
    workingDirectory: workspacePath,
    ...role?.thread,
  };
  const requestedNativeSessionId = session.nativeSessionId?.trim();
  const profileConfig = codexProfileConfig(profile, env);
  cleanupActiveCodexThreads();
  const runtimeKey = activeRuntimeKey(
    "codex",
    workspacePath,
    session,
    profile,
    // A transport learned since the thread started starts a new Codex.
    {
      ...threadOptions,
      ...sessionConfig,
      profileConfig,
      configurationHome: env.CODEX_HOME,
      transport: codexTransportPlan(profile),
    },
  );
  const activeThread = activeCodexThreads.get(runtimeKey);
  // A thread in memory continues only the native session it holds.
  if (
    activeThread &&
    (!activeThread.nativeSessionId ||
      activeThread.nativeSessionId === (requestedNativeSessionId ?? ""))
  ) {
    activeThread.lastUsed = Date.now();
    activeThread.sessionId = session.id;
    await emit(
      "Reused active Codex thread",
      activeThread.nativeSessionId || "in memory",
    );
    return activeThread;
  }
  const busy = busyCodexWriter(requestedNativeSessionId ?? "");
  if (busy) {
    busy.lastUsed = Date.now();
    busy.sessionId = session.id;
    await emit(
      "Reused active Codex thread",
      `${busy.nativeSessionId} · its Codex is still working (a goal, background terminals or queued input), so this turn runs on it; changed settings apply once that work ends`,
    );
    return busy;
  }
  await request.emitSetup();
  const secrets = codexSessionSecretsConfig();
  const clientOptions = {
    config: {
      ...profileConfig,
      ...sessionConfig,
      ...codexFoundryTools(session)?.config,
      ...secrets,
      ...role?.config,
      features: {
        ...(sessionConfig.features as Record<string, boolean> | undefined),
        ...secrets.features,
        ...(role?.config?.features as Record<string, boolean> | undefined),
      },
    },
  };
  await emit("Started Codex", `native app-server · ${codexCommand}`);
  await emit(
    "Execution configuration",
    `Foundry-managed configuration: ${env.CODEX_HOME}. Native user/project settings are not inherited.`,
  );
  const thread = new CodexAppServerThread(
    codexCommand,
    env,
    clientOptions.config,
    threadOptions,
    requestedNativeSessionId,
    {
      runtime: "codex",
      sessionId: session.id,
      workspaceId: session.workspaceId,
    },
  );
  const entry: ActiveCodexThread = {
    key: runtimeKey,
    lastUsed: Date.now(),
    sessionId: session.id,
    workspaceId: session.workspaceId,
    nativeSessionId: requestedNativeSessionId || thread.id || "",
    thread,
  };
  activeCodexThreads.set(runtimeKey, entry);
  return entry;
}
