import type { RunSessionPayload } from "@bd777/foundry-protocol";
import { dispatchTiming } from "../session/dispatch-timing.js";
import { prepareSessionConnectors } from "../connectors/index.js";
import { prepareSessionTools } from "../skills/session-tools.js";
import { clarificationRole } from "../issue/issue-clarification.js";
import { executeIssue } from "../issue/issue-execution.js";
import type { SessionAmbientEnv } from "../session/session-ambient.js";
import type { SessionRole } from "../session/session-role.js";
import { writePersonalAgentFiles } from "../session/personal-agent-files.js";
import {
  isReadOnlyWorkspaceSession,
  isUtilitySession,
  isVerificationSession,
} from "../session/session-roles.js";
import { readOnlySessionHome } from "../session/read-only-workspace-session.js";
import type { ReliableSessionTransport } from "../transport/transport.js";
import { executeAgentSession, sessionExecution } from "./session-execution.js";
import { attachSessionWork } from "../session-work/supervisor.js";
import { trackScheduledWork } from "./session-work-runtime.js";
import { holdWhileAgentRuns } from "../session/runner/active-runtimes.js";
/** One agent turn of the session. */
export async function runAgentSession(
  serverURL: string,
  workspacePath: string,
  transport: ReliableSessionTransport,
  payload: RunSessionPayload,
): Promise<void> {
  const session = {
    ...payload.session,
    assistantConversation: payload.assistantConversation,
  };
  attachSessionWork(session, workspacePath);
  const untrackWork = trackScheduledWork(
    session.id,
    session.input?.timerFire?.id,
  );
  const ambient: SessionAmbientEnv = {
    serverURL: serverURL,
    sessionToken: payload.sessionToken ?? "",
    workspaceID: session.workspaceId,
    workspacePath,
    connectorInstanceFiles:
      !session.issueId &&
      session.role !== "issue_execution" &&
      session.role !== "issue_clarification" &&
      !isVerificationSession(session) &&
      !isUtilitySession(session),
  };
  const execute = async (role: SessionRole) => {
    await executeAgentSession(
      transport,
      session,
      role,
      payload.credential,
      payload.profile,
      ambient,
    );
  };
  // Its connectors' launchers and tool profiles live while this run does,
  // and after it for as long as the agent process started with them lives,
  // whatever the run's outcome (holdWhileAgentRuns, DEV-215): a kept
  // process, its background work, timers and subagents use them between
  // turns, also after a failed one. A closed process (a canceled turn)
  // gives them up at once. A run that never returns (a killed worker)
  // leaves them to the next start's reap. The server sends an Issue's
  // sessions none.
  const trace = dispatchTiming();
  const connectorStart = trace ? performance.now() : undefined;
  const accounts = await prepareSessionConnectors(
    session,
    {
      externalAccounts: payload.externalAccounts,
      deviceConnectors: payload.deviceConnectors,
      toolPins: payload.toolPins,
    },
    {
      serverURL: serverURL,
      // Profiles a tool reads from its home (feishu-cli's) go where the
      // session's processes have it: a read-only session's private home.
      home: isReadOnlyWorkspaceSession(session)
        ? readOnlySessionHome(session.workspaceId, session.id)
        : undefined,
      log: (message) => console.log(message),
    },
  );
  // The tool versions its skills were chosen for, kept for this run
  // whatever an update does meanwhile.
  const tools = prepareSessionTools(session.id, payload.toolPins);
  trace?.mark("worker.connectors", {}, connectorStart);
  try {
    writePersonalAgentFiles(session, workspacePath, payload.personalAgentFiles);
    // An Issue's clarification runs read-only in the workspace with its
    // turn's draft, and its answer becomes the reply on the Issue; its
    // execution runs in the Issue's candidate and leaves its result there.
    if (session.role === "issue_execution")
      await executeIssue(serverURL, workspacePath, payload, ambient, execute);
    else
      await execute(
        session.role === "issue_clarification"
          ? clarificationRole(
              session,
              payload.clarification,
              workspacePath,
              ambient,
            )
          : {
              prepare: async () => ({
                execution: sessionExecution(
                  workspacePath,
                  session,
                  ambient,
                  payload.userFiles === "hidden" ? "hidden" : "readable",
                ),
                session,
              }),
            },
      );
  } finally {
    untrackWork();
    const release = () => {
      accounts.release();
      tools.release();
    };
    holdWhileAgentRuns(session.id, release);
  }
}
