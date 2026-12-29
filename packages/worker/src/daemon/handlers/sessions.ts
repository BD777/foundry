import { executionHostClient } from "../../execution-host/fleet.js";
import { reportWorkerFailure } from "../../session/worker-failure.js";
import {
  purgedSessionRefusal,
  wasPurged,
} from "../../session/session-purge.js";
import {
  daemonMessageTypes,
  type ProtocolEnvelope,
  type CancelSessionPayload,
  type RecoverSessionPayload,
  type RunSessionPayload,
  type SessionGoalControlPayload,
  type SteerSessionPayload,
} from "@bd777/foundry-protocol";
import { isSessionGoalAction } from "../../session/goals.js";
import { controlCodexGoal } from "../../session/runner/active-runtimes.js";
import {
  ControlOutcomeUnknownError,
  cancelActiveSession,
  steerActiveSessionOnce,
  isNotSteerableError,
  type SteerOptions,
} from "../../session/session-control.js";
import { sendWebSocket } from "../../transport/transport.js";
import type { DaemonContext } from "../context.js";
import { reply, type DaemonDispatch } from "../dispatch.js";
import { recoveredCompletion } from "../execution-core.js";
import { errorMessage } from "../../platform/utils.js";

/** Running agent sessions: start, steer, cancel, and recover lost reports. */
export function registerSessionHandlers(dispatch: DaemonDispatch): void {
  dispatch
    .on(daemonMessageTypes.steerSession, onSteerSession)
    .on(daemonMessageTypes.cancelSession, onCancelSession)
    .on(daemonMessageTypes.recoverSession, onRecoverSession)
    .on(daemonMessageTypes.runSession, onRunSession)
    .on(daemonMessageTypes.controlSessionGoal, onControlSessionGoal);
}

/** The person pauses, resumes or clears a Codex session's goal. */
function onControlSessionGoal(envelope: ProtocolEnvelope, ctx: DaemonContext) {
  const payload = (envelope.payload ??
    {}) as Partial<SessionGoalControlPayload>;
  const sessionId = payload.sessionId?.trim() ?? "";
  const action = payload.action;
  return reply(
    ctx,
    envelope,
    daemonMessageTypes.sessionGoalControlled,
    async () => {
      if (!sessionId || !isSessionGoalAction(action))
        throw new Error(
          "control_session_goal requires sessionId and pause, resume or clear",
        );
      const host = executionHostClient();
      if (host) await host.controlGoal(sessionId, action);
      else await controlCodexGoal(sessionId, action);
      return { sessionId };
    },
    (message) => ({ sessionId, error: message }),
  );
}

function onSteerSession(envelope: ProtocolEnvelope, ctx: DaemonContext) {
  const payload = envelope.payload as SteerSessionPayload | undefined;
  const sessionId = payload?.sessionId?.trim();
  const message = payload?.message?.trim() ?? "";
  const attachments = payload?.attachments ?? [];
  const annotations = payload?.annotations ?? [];
  if (
    !sessionId ||
    (!message && attachments.length === 0 && annotations.length === 0)
  ) {
    sendWebSocket(
      ctx.socket,
      daemonMessageTypes.sessionSteered,
      {
        error: "steer_session requires sessionId and a message or files",
      },
      envelope.id,
    );
    return;
  }
  const inputId = payload?.inputId?.trim() || undefined;
  const options: SteerOptions | undefined =
    payload?.delivery === "interrupt" ||
    payload?.delivery === "boundary" ||
    payload?.annotations?.length ||
    payload?.choices
      ? {
          ...(payload?.delivery === "interrupt" ||
          payload?.delivery === "boundary"
            ? {
                delivery: payload.delivery,
                boundaryLimitMs: payload.boundaryLimitMs,
              }
            : {}),
          ...(payload?.annotations?.length
            ? { annotations: payload.annotations }
            : {}),
          ...(payload?.choices ? { choices: payload.choices } : {}),
        }
      : undefined;
  return reply(
    ctx,
    envelope,
    daemonMessageTypes.sessionSteered,
    async () => {
      if (wasPurged(sessionId)) throw new Error(purgedSessionRefusal);
      const host = executionHostClient();
      if (host)
        await host.steer(
          sessionId,
          inputId,
          message,
          attachments,
          payload?.sentBySessionId,
          options,
        );
      else
        await steerActiveSessionOnce(
          sessionId,
          inputId,
          message,
          attachments,
          payload?.sentBySessionId,
          options,
        );
      return { sessionId, inputId };
    },
    (error, cause) => ({
      sessionId,
      inputId,
      error,
      outcomeUnknown: cause instanceof ControlOutcomeUnknownError,
      // The server holds a message the session cannot take now.
      notSteerable: isNotSteerableError(cause ?? error),
    }),
  );
}

function onCancelSession(envelope: ProtocolEnvelope, ctx: DaemonContext) {
  const payload = envelope.payload as CancelSessionPayload | undefined;
  const sessionId = payload?.sessionId?.trim();
  if (!sessionId) {
    sendWebSocket(
      ctx.socket,
      daemonMessageTypes.sessionCanceled,
      { error: "cancel_session requires sessionId" },
      envelope.id,
    );
    return;
  }
  return reply(
    ctx,
    envelope,
    daemonMessageTypes.sessionCanceled,
    async () => {
      const host = executionHostClient();
      const outcome = host
        ? await host.cancel(sessionId, payload?.inputId?.trim())
        : await cancelActiveSession(sessionId, payload?.inputId?.trim());
      return { sessionId, ...outcome };
    },
    (error) => ({ sessionId, error }),
  );
}

async function onRecoverSession(
  envelope: ProtocolEnvelope,
  ctx: DaemonContext,
) {
  const payload = envelope.payload as RecoverSessionPayload | undefined;
  const sessionId = payload?.sessionId?.trim();
  const inputId = payload?.inputId?.trim() ?? "";
  const host = executionHostClient();
  if (host) {
    await host.refresh();
    if (sessionId && host.owns(sessionId, inputId)) return;
  }
  // Never recover an input still executing. A recently completed dispatch
  // may have lost its report (including a mistaken permanent ACK); report
  // its persisted result again when the server explicitly asks. Dispatch
  // deduplication still uses handled(), so this never reruns the input.
  if (
    !payload ||
    !sessionId ||
    ctx.sessionExecutions.isActive(sessionId, inputId)
  ) {
    return;
  }
  const report = recoveredCompletion(
    {
      id: sessionId,
      workspaceId: payload.workspaceId,
      issueId: payload.issueId,
      role: payload.role,
      source: payload.source,
      input: inputId ? { id: inputId } : undefined,
    },
    () => ctx.roster.pathFor(payload.workspaceId),
  );
  console.log(`Reporting orphaned session ${sessionId} ${inputId}`);
  ctx.sessionTransport.send(daemonMessageTypes.sessionCompleted, report);
}

function onRunSession(envelope: ProtocolEnvelope, ctx: DaemonContext) {
  if (ctx.once && ctx.state.acceptedRun) {
    return;
  }
  if (ctx.state.idleTimer) {
    clearTimeout(ctx.state.idleTimer);
    ctx.state.idleTimer = undefined;
  }
  const payload = envelope.payload as RunSessionPayload | undefined;
  if (!payload?.session) {
    console.error("Received run_session without a session payload.");
    return;
  }
  const { session } = payload;
  // A run sent before the chat's Done and delivered after its purge would
  // recreate what the purge removed.
  if (wasPurged(session.id)) {
    reportWorkerFailure(
      ctx.sessionTransport,
      session,
      new Error(purgedSessionRefusal),
    );
    return;
  }
  const host = executionHostClient();
  if (host) {
    ctx.state.acceptedRun = true;
    let workspacePath: string;
    try {
      workspacePath = ctx.roster.folderFor(session.workspaceId);
    } catch (error) {
      reportWorkerFailure(ctx.sessionTransport, session, error);
      return;
    }
    // The host persists acceptance and owns duplicate suppression across workers.
    void host.run(workspacePath, payload).catch((error) => {
      console.error(
        `Execution dispatch acknowledgement: ${errorMessage(error)}`,
      );
    });
    return;
  }
  if (
    !ctx.executions.accept(payload, () =>
      ctx.roster.folderFor(session.workspaceId),
    )
  ) {
    console.log(
      `Ignoring duplicate run_session for ${session.id} ${session.input?.id ?? ""}`,
    );
    return;
  }
  ctx.state.acceptedRun = true;
}
