import { dispatchTiming } from "../dispatch-timing.js";
import { ControlOutcomeUnknownError } from "../../harness/agent-runtime/control-error.js";
import { randomUUID } from "node:crypto";
import {
  parseAgentQuestionReply,
  processLabels,
  type AgentSession,
  type ChatAttachment,
  type SessionInputAnnotation,
  sessionEventLabels,
  sessionInputEventId,
  sessionSources,
} from "@bd777/foundry-protocol";
import { ClaudeAgentTurnError } from "./sdk-messages.js";
import { redactSecrets } from "../../platform/secret-redaction.js";
import {
  AgentSessionCanceledError,
  registerActiveSessionCancelTarget,
  registerActiveSessionSteerTarget,
  takingChoices,
  type SessionCancelOutcome,
} from "../session-control.js";
import type { SessionTurnFiles } from "../files/session-files.js";
import { userMessageText } from "../session-prompt.js";
import { claudeManagedPrompt } from "../../skills/skill-invocation.js";
import type {
  ActiveClaudeRuntime,
  ActiveClaudeTurn,
  AgentSessionRunResult,
} from "../session-state.js";
import { ClaudeRequestUsageTracker } from "../usage/turn-usage.js";
import {
  ClaudeTurnLiveness,
  livenessDuration,
  turnLivenessNoticeText,
  turnLivenessSettings,
  type TurnLivenessFailure,
  type TurnLivenessNotice,
} from "./watchdog.js";
import {
  claudeRuntimeHasLiveWork,
  closeActiveClaudeRuntime,
  reportClaudeTurnUsage,
} from "./active-runtimes.js";
import { ClaudeTurnChoices } from "./claude-choices.js";
import {
  claudeTurnOperationBounds,
  type ClaudeTurnRun,
} from "./claude-launch.js";

/**
 * Why a start-up or ceiling bound failed a turn. Quiet never does: see
 * watchdog.ts.
 */
export function claudeTurnLivenessError(
  failure: TurnLivenessFailure,
  stderrTail = "",
): Error {
  const tail = stderrTail.trim()
    ? ` Claude Code's last output: ${redactSecrets(stderrTail.trim()).slice(-1200)}`
    : "";
  if (failure.kind === "ceiling")
    return new ClaudeAgentTurnError(
      "turn_ceiling",
      `The turn ran for ${livenessDuration(failure.elapsedMs)}, Foundry's ceiling for one turn (FOUNDRY_TURN_MAX_DURATION_MS), and was stopped.`,
    );
  if (failure.phase === "spawn")
    return new ClaudeAgentTurnError(
      "startup_timeout",
      `Claude Code did not start: its process sent nothing within ${livenessDuration(failure.waitedMs)} of launch (phase: starting the process).${tail}`,
    );
  return new ClaudeAgentTurnError(
    "startup_timeout",
    `Claude Code started but never reached the model within ${livenessDuration(failure.waitedMs)} of launch (phase: sign-in or first response).${tail}`,
  );
}

/** A liveness notice, on the turn's transcript. */
export function claudeTurnLivenessNotice(
  turn: Pick<ActiveClaudeTurn, "emit">,
  notice: TurnLivenessNotice,
): void {
  void turn.emit(
    processLabels.notice,
    turnLivenessNoticeText(notice),
    "warning",
  );
}

/**
 * Sessions judged on their answer keep their turn until background work
 * settles: an Issue's execution is verified on it (and a sandboxed run's
 * process ends with the turn), and an agent that created a session waits for
 * its answer. A person's chat ends its turn with Claude's answer.
 */
export function waitsForBackgroundWork(session: AgentSession): boolean {
  return (
    Boolean(session.issueId?.trim()) ||
    Boolean(session.role) ||
    (session.source !== undefined && session.source !== sessionSources.chat)
  );
}

/**
 * Lets the session's steer and stop reach this turn while it is the one its
 * runtime serves. Returns the unregistration.
 */
export function registerClaudeTurnControls(
  run: ClaudeTurnRun,
  runtime: ActiveClaudeRuntime,
): () => void {
  const choices = new ClaudeTurnChoices(run, runtime);
  const unregisterSteer = registerActiveSessionSteerTarget(
    run.session.id,
    takingChoices(
      {
        provider: "claude",
        steer: (message, attachments = [], steerId, sentBySessionId, options) =>
          steerClaudeTurn(
            run,
            runtime,
            message,
            attachments,
            steerId,
            sentBySessionId,
            options?.annotations,
          ),
      },
      (chosen) => choices.take(chosen),
      run.emit,
    ),
  );
  const unregisterCancel = registerActiveSessionCancelTarget(run.session.id, {
    provider: "claude",
    inputId: run.session.input?.id,
    cancel: () => cancelClaudeTurn(run, runtime),
  });
  return () => {
    unregisterSteer();
    unregisterCancel();
  };
}

async function steerClaudeTurn(
  run: ClaudeTurnRun,
  runtime: ActiveClaudeRuntime,
  message: string,
  attachments: ChatAttachment[],
  steerId?: string,
  sentBySessionId?: string,
  annotations?: SessionInputAnnotation[],
): Promise<void> {
  if (runtime.pending?.resultPath !== run.resultPath) {
    throw new Error(
      "Claude is not accepting steer input for this active turn.",
    );
  }
  const text = message.trim();
  if (run.plan) run.plan.validatePrompt(text);
  if (!text && attachments.length === 0) {
    throw new Error("Steer message is required.");
  }
  // The person's answer to a question Claude waits on is that question's
  // answer, not a message of its own (only the person's: an agent's
  // message, or one with files, goes to Claude as it is).
  runtime.questions?.observe(text);
  // An agent's answer envelope (its creator's answer to a child's question)
  // settles the open prompt as the person's answer would; any other agent's
  // message goes to Claude as it is.
  const answersQuestion =
    attachments.length === 0 && parseAgentQuestionReply(text) !== undefined;
  const answered =
    attachments.length === 0 &&
    (!sentBySessionId || answersQuestion) &&
    runtime.questions?.take(text) === true;
  if (!answered) {
    const content = userMessageText(
      claudeManagedPrompt(text, run.managedSkills),
      attachments,
      sentBySessionId,
      annotations,
    );
    // Claude may submit this steer after the turn it joined has ended: the
    // timer tracker must know the Worker sent it (never a timer's prompt).
    // Registered as pushed, so the submitted prompt matches it.
    runtime.timers?.expectSteer(content);
    runtime.input.push({
      message: { role: "user", content },
      parent_tool_use_id: null,
      priority: "next",
      type: "user",
      // Not typed by the person: in auto mode Claude Code otherwise takes a
      // message sent into a turn as the person's word.
      ...(sentBySessionId ? { isSynthetic: true } : {}),
    });
  }
  try {
    await run.emit(
      sessionEventLabels.steeredIntoTurn,
      text,
      "info",
      undefined,
      // The transcript shows what came with the message: its files, and the
      // passages it annotates (their wrapper is in the text).
      attachments.length > 0 || annotations?.length
        ? {
            id: `steer_${randomUUID()}`,
            kind: "user",
            text,
            ...(attachments.length > 0 ? { attachments } : {}),
            ...(annotations?.length ? { annotations } : {}),
          }
        : undefined,
      // Named like a sent message's input event: the server then knows the
      // message is in this session and never sends it again as an input of
      // its own.
      steerId ? sessionInputEventId(steerId) : undefined,
    );
  } catch {
    throw new ControlOutcomeUnknownError(
      "Native input was accepted, but its receipt could not be persisted. Reconcile before retrying.",
    );
  }
}

async function cancelClaudeTurn(
  run: ClaudeTurnRun,
  runtime: ActiveClaudeRuntime,
): Promise<SessionCancelOutcome> {
  const turn = runtime.pending;
  if (!turn || turn.resultPath !== run.resultPath) {
    throw new Error(
      "Claude is not accepting cancellation for this active turn.",
    );
  }
  const answered = turn.deliveredResponse !== undefined;
  await reportClaudeTurnUsage(turn, "canceled");
  closeActiveClaudeRuntime(runtime, new AgentSessionCanceledError());
  return { answered };
}

/**
 * The turn its runtime serves from now on: how it settles, what it records
 * and how its liveness is bounded. startsProcess: the process starts for
 * this turn, so it has a start-up to bound.
 */
export function openClaudeTurn(
  run: ClaudeTurnRun,
  runtime: ActiveClaudeRuntime,
  files: SessionTurnFiles,
  startsProcess: boolean,
  settle: {
    resolve: (result: AgentSessionRunResult) => void;
    reject: (error: unknown) => void;
  },
): ActiveClaudeTurn {
  const livenessSettings = turnLivenessSettings();
  const operationBounds = claudeTurnOperationBounds(run);
  const turn: ActiveClaudeTurn = {
    emit: run.emit,
    finalResult: "",
    messagesPath: run.messagesPath,
    nativeSessionId: runtime.nativeSessionId || run.requestedNativeSessionId,
    partialResult: "",
    openTaskIds: new Set<string>(),
    waitForBackgroundTasks: waitsForBackgroundWork(run.session),
    ...(run.session.input?.id ? { commandId: run.session.input.id } : {}),
    behindContinuation: Boolean(runtime.continuation),
    requestUsage: new ClaudeRequestUsageTracker({
      startedAt: run.startedAt,
      trace: dispatchTiming(),
    }),
    reject: settle.reject,
    reportNativeSessionId: run.reportNativeSessionId,
    resolve: settle.resolve,
    resultPath: run.resultPath,
    startedAt: run.startedAt,
    files,
    liveness: new ClaudeTurnLiveness(
      {
        ...livenessSettings,
        ...(startsProcess
          ? {
              firstResponseTimeoutMs:
                operationBounds.apiTimeoutMs + livenessSettings.graceMs,
            }
          : { startupTimeoutMs: undefined }),
        backgroundBusy: () =>
          turn.openTaskIds.size > 0 || claudeRuntimeHasLiveWork(runtime),
        onNotice: (notice) => {
          if (runtime.pending === turn) claudeTurnLivenessNotice(turn, notice);
        },
        onFailure: (failure) => {
          if (runtime.pending !== turn) return;
          closeActiveClaudeRuntime(
            runtime,
            claudeTurnLivenessError(failure, runtime.stderrTail),
          );
        },
      },
      operationBounds,
    ),
  };
  return turn;
}
