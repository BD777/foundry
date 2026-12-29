import { nativeCli } from "../../harness/native/native-cli.js";
import { claudeRateLimitUsage } from "../../harness/native/native-quota.js";
import {
  claudeWriteRefusal,
  workspaceWriteRefusedLabel,
} from "../workspace-write-refusals.js";
import { writeFileSync } from "node:fs";
import { appendLine } from "../../platform/line-log.js";
import { ClaudeStreamLog } from "./claude-stream-log.js";
import {
  processLabels,
  type AgentContextUsage,
  type AgentSessionEvent,
  type AgentSessionEventMetadata,
  type AgentSessionTimerFireTask,
  type SessionFileReference,
  sessionEventLabels,
} from "@bd777/foundry-protocol";
import {
  backgroundTurnEvent,
  timerFireEvent,
  type BackgroundTurn,
} from "../tasks/agent-timers.js";
import { claudeGoalSnapshot, goalSyncEvent } from "../goals.js";
import { observedSessionWork } from "../../session-work/supervisor.js";
import {
  redactedJSONLine,
  redactSecrets,
  redactTranscriptText,
} from "../../platform/secret-redaction.js";
import { executionSessionsRoot } from "../session-artifacts.js";
import { SessionTurnFiles } from "../files/session-files.js";
import { claudeToolResultFrames } from "./tool-frames.js";
import {
  claudeCompactSummary,
  claudeTranscriptFile,
  compactBoundaryUuid,
} from "../usage/claude-compact-summary.js";
import type { FinishedClaudeTool } from "./watchdog.js";
import { claudeQuestionTool } from "./claude-questions.js";
import {
  ClaudeAgentTurnError,
  claudeAgentResultError,
  claudeApiErrorMessage,
  claudeCommandLifecycle,
  claudeMessageText,
  claudeNativeSessionId,
  claudePartialText,
  claudeProcessEvent,
  claudeProcessEvents,
  claudeQuotaExhaustion,
  claudeTaskLifecycleChange,
  claudeTaskNotificationBookkeeping,
  isForwardedClaudeSubagentMessage,
  sdkString,
} from "./sdk-messages.js";
import {
  activeClaudeRuntimes,
  emitOutOfBandSessionEvent,
  reportClaudeOwnTurn,
  type ActiveClaudeContinuation,
  type ActiveClaudeRuntime,
  type ActiveClaudeTurn,
  type AgentSessionRunResult,
  type ClaudeSDKQuery,
  type ClaudeTaskNotification,
} from "../session-state.js";
import {
  addTurnUsage,
  claudeResultUsage,
  turnUsageMetadata,
} from "../usage/turn-usage.js";
import {
  claudeRuntimeHasLiveWork,
  claudeWakeupGraceMs,
  closeActiveClaudeRuntime,
  logClaudeRuntime,
  reportClaudeTurnUsage,
} from "./active-runtimes.js";

/**
 * Every message of a Claude process: to the turn that owns the stream, or
 * to the work Claude does on its own between turns.
 */

export function resolveActiveClaudeTurn(
  runtime: ActiveClaudeRuntime,
  turn: ActiveClaudeTurn,
  result: AgentSessionRunResult,
): void {
  if (runtime.pending !== turn) {
    return;
  }
  runtime.pending = undefined;
  if (turn.commandId) runtime.lastInputId = turn.commandId;
  // A timer's prompt this turn answered (the device sent it) is not a turn
  // Claude runs on its own.
  runtime.timers?.dropFire();
  turn.liveness.close();
  turn.resolve(result);
}

export function updateActiveClaudeTurnTasks(
  turn: ActiveClaudeTurn,
  message: unknown,
): void {
  const change = claudeTaskLifecycleChange(message);
  if (!change) {
    return;
  }
  if (change.kind === "snapshot") {
    turn.openTaskIds.clear();
    for (const taskId of change.taskIds) {
      turn.openTaskIds.add(taskId);
    }
    return;
  }
  if (change.kind === "started") {
    turn.openTaskIds.add(change.taskId);
    return;
  }
  turn.openTaskIds.delete(change.taskId);
}

/** A runtime's event: to the turn it serves, else the out-of-band channel. */
export function emitForClaudeRuntime(
  runtime: ActiveClaudeRuntime,
  event: {
    detail: string;
    label: string;
    level?: AgentSessionEvent["level"];
    message?: AgentSessionEvent["message"];
    metadata?: AgentSessionEventMetadata;
  },
): void {
  if (event.metadata?.timerFire?.origin === "scheduled")
    observedSessionWork()?.observeTimerRun(
      runtime.foundrySessionId,
      event.metadata.timerFire,
      event.level === "error",
      runtime.nativeSessionId,
    );
  if (event.metadata?.timerSnapshot)
    observedSessionWork()?.observeTimers(
      runtime.foundrySessionId,
      event.metadata.timerSnapshot,
      nativeCli("claude").version || "unknown",
      runtime.nativeSessionId,
    );
  if (event.metadata?.backgroundTaskSnapshot)
    observedSessionWork()?.observeBackground(
      runtime.foundrySessionId,
      event.metadata.backgroundTaskSnapshot,
      nativeCli("claude").version || "unknown",
      runtime.nativeSessionId,
    );
  if (event.metadata?.taskId)
    observedSessionWork()?.observeAgent(
      runtime.foundrySessionId,
      event,
      nativeCli("claude").version || "unknown",
      runtime.nativeSessionId,
    );
  const turn = runtime.pending;
  if (event.metadata?.nativeAccountError)
    event.metadata = {
      ...event.metadata,
      nativeAccountInputId: turn?.commandId ?? runtime.lastInputId,
    };
  if (turn && !runtime.closed) {
    void turn.emit(
      event.label,
      event.detail,
      event.level ?? "info",
      event.metadata,
      event.message,
    );
    return;
  }
  emitOutOfBandSessionEvent(runtime.foundrySessionId, {
    detail: event.detail,
    label: event.label,
    level: event.level,
    message: event.message,
    metadata: event.metadata,
  });
}

/**
 * Whether the pending Foundry turn answers this message. Claude Code
 * reports when it starts an input (command lifecycle), so a turn owns the
 * stream from then on, even when its input joined a follow-up Claude was
 * running. Before that, or on a CLI without these reports, a follow-up in
 * progress keeps its own messages.
 */
export function claudeTurnOwnsMessage(
  runtime: ActiveClaudeRuntime,
  turn: ActiveClaudeTurn,
): boolean {
  if (turn.commandState === "started") return true;
  if (turn.commandState === "queued") return false;
  return !runtime.continuation && !turn.behindContinuation;
}

/**
 * The turn Claude runs on its own. Once the model answers (`modelOutput`; a
 * task notification's result without a model turn is bookkeeping), a
 * follow-up after background work is published as running: a timer's turn
 * is published by its tracker, a steer's answer is the person's.
 */
function claudeContinuation(
  runtime: ActiveClaudeRuntime,
  modelOutput: boolean,
): ActiveClaudeContinuation {
  runtime.continuation ??= {
    finalResult: "",
    partialResult: "",
    startedAt: Date.now(),
  };
  const continuation = runtime.continuation;
  if (
    modelOutput &&
    !continuation.announced &&
    !runtime.timers?.promptedTurn()
  ) {
    continuation.announced = claudeBackgroundTurn(
      runtime,
      runtime.notifications ?? [],
      continuation.startedAt,
    );
    emitForClaudeRuntime(runtime, backgroundTurnEvent(continuation.announced));
  }
  return continuation;
}

/** A follow-up after background work: the notifications it follows. */
function claudeBackgroundTurn(
  runtime: ActiveClaudeRuntime,
  notifications: ClaudeTaskNotification[],
  startedAt: number,
  fallbackDetail = "Claude continued after background work.",
): BackgroundTurn {
  const summaries = notifications.map(({ summary }) => summary).filter(Boolean);
  const tasks = backgroundTurnTasks(runtime, notifications);
  return {
    prompt: summaries.join("\n"),
    detail: summaries[0] ?? fallbackDetail,
    startedAt: new Date(startedAt).toISOString(),
    ...(tasks.length > 0 ? { tasks } : {}),
  };
}

/**
 * Files Claude's tools write and its answers name while no Foundry turn owns
 * the stream (after background work, or on a timer). They are the session's,
 * credited to the input whose turn ended last.
 */
function claudeBetweenTurnFiles(
  runtime: ActiveClaudeRuntime,
): SessionTurnFiles | undefined {
  if (runtime.betweenTurnFiles) return runtime.betweenTurnFiles;
  if (!runtime.workspacePath) return undefined;
  runtime.betweenTurnFiles = new SessionTurnFiles({
    workspacePath: runtime.workspacePath,
    sessionsRoot: executionSessionsRoot(runtime.workspacePath),
    sessionId: runtime.foundrySessionId,
    inputId: runtime.lastInputId,
    emit: async (label, detail, level, metadata, message) =>
      emitForClaudeRuntime(runtime, {
        label,
        detail,
        level,
        metadata,
        message,
      }),
    startedAt: runtime.continuation?.startedAt ?? Date.now(),
  });
  return runtime.betweenTurnFiles;
}

/** Where a write tool's call is recorded: the turn the stream answers. */
export function claudeWriteFiles(
  runtime: ActiveClaudeRuntime,
): SessionTurnFiles | undefined {
  const turn = runtime.pending;
  if (turn && claudeTurnOwnsMessage(runtime, turn)) return turn.files;
  return claudeBetweenTurnFiles(runtime);
}

/** Ends work between turns: records its files and links its answer's. */
export async function finishClaudeBetweenTurnFiles(
  runtime: ActiveClaudeRuntime,
  answer: string,
): Promise<SessionFileReference[]> {
  const files = claudeBetweenTurnFiles(runtime);
  runtime.betweenTurnFiles = undefined;
  return (await files?.finish(answer)) ?? [];
}

const taskLifecycleSubtypes = new Set([
  "task_started",
  "task_progress",
  "task_notification",
]);

/**
 * A turn Claude ran on its own, published once it is complete: a divider
 * and the answer. Claude ran it for a timer when it submitted the timer's
 * prompt (ClaudeTimerTracker.takeFire), else as its follow-up after
 * background work ended. A follow-up published as it started is published
 * as ended, answered or not.
 */
async function finishClaudeContinuation(
  runtime: ActiveClaudeRuntime,
  result?: unknown,
): Promise<void> {
  const continuation = runtime.continuation;
  const notifications = runtime.notifications ?? [];
  const fire = runtime.timers?.takeFire();
  const steered = runtime.timers?.takeSteerTurn() === true;
  runtime.continuation = undefined;
  runtime.notifications = [];
  runtime.taskNotificationDeadline = undefined;
  if (runtime.pending) runtime.pending.behindContinuation = false;
  const error = result ? claudeAgentResultError(result) : undefined;
  const response = (
    continuation?.finalResult || (result ? claudeMessageText(result) : "")
  ).trim();
  const fileReferences = await finishClaudeBetweenTurnFiles(
    runtime,
    error ? "" : response,
  );
  const announced = continuation?.announced;
  if (!fire && !response && !error && !announced) return;
  const startedAt = fire
    ? Date.parse(fire.startedAt)
    : (continuation?.startedAt ?? Date.now());
  const usage = result
    ? claudeResultUsage(
        result,
        runtime.context?.costOf(result),
        runtime.context?.currentModel,
      )
    : undefined;
  const completedAt = new Date().toISOString();
  const metadata = {
    ...turnUsageMetadata(usage, startedAt, error ? "failed" : "completed"),
    ...(fileReferences.length > 0 ? { fileReferences } : {}),
  };
  const answer = error ? error.message : response;
  // Taken for a follow-up after background work, the turn answered a timer
  // or a steer: the follow-up ended without an answer.
  if (announced && (fire || steered))
    emitForClaudeRuntime(
      runtime,
      backgroundTurnEvent(announced, { completedAt }),
    );
  if (fire) {
    const event = timerFireEvent(fire, {
      completedAt,
      response: answer,
      failed: Boolean(error),
    });
    emitForClaudeRuntime(runtime, {
      ...event,
      metadata: { ...event.metadata, ...metadata },
    });
    return;
  }
  if (steered) {
    // The person's steer, submitted after its turn ended: the steer is
    // already the person's bubble; this is its answer, not a timer's.
    emitForClaudeRuntime(runtime, {
      label: sessionEventLabels.responseStream,
      detail: answer,
      level: error ? "error" : "info",
      metadata,
    });
    return;
  }
  const event = backgroundTurnEvent(
    claudeBackgroundTurn(
      runtime,
      notifications,
      startedAt,
      error ? error.message : undefined,
    ),
    { completedAt, response: answer, failed: Boolean(error) },
  );
  emitForClaudeRuntime(runtime, {
    ...event,
    metadata: { ...event.metadata, ...metadata },
  });
}

/**
 * The background tasks a continuation followed, as their public snapshot
 * holds them: enough for a source row to name each without reading the
 * prompt. Their command and output stay out of events (member reads only).
 */
function backgroundTurnTasks(
  runtime: ActiveClaudeRuntime,
  notifications: ClaudeTaskNotification[],
): AgentSessionTimerFireTask[] {
  if (notifications.length === 0) return [];
  const tasks = runtime.background?.snapshot() ?? [];
  const seen = new Set<string>();
  const result: AgentSessionTimerFireTask[] = [];
  for (const { taskId } of notifications) {
    if (!taskId || seen.has(taskId)) continue;
    seen.add(taskId);
    const task = tasks.find((candidate) => candidate.id === taskId);
    if (!task) continue;
    result.push({
      id: task.id,
      kind: task.kind,
      description: task.description,
      status: task.status,
      ...(task.exitCode !== undefined ? { exitCode: task.exitCode } : {}),
    });
  }
  return result;
}

/** An assistant message the CLI wrote itself, not the model's output. */
function claudeSyntheticMessage(message: unknown): boolean {
  const inner = (message as { message?: { model?: unknown } }).message;
  return inner?.model === "<synthetic>";
}

/** A message no Foundry turn answers: Claude working on its own. */
async function handleClaudeContinuationMessage(
  runtime: ActiveClaudeRuntime,
  message: unknown,
): Promise<void> {
  if (!message || typeof message !== "object") return;
  if (isForwardedClaudeSubagentMessage(message)) return;
  const record = message as Record<string, unknown>;
  if (record.type === "system") {
    const subtype = sdkString(record.subtype);
    if (!taskLifecycleSubtypes.has(subtype)) return;
    // Subagent lifecycle drives the side panel; it is not transcript text.
    const processEvent = claudeProcessEvent(message);
    if (subtype === "task_notification") {
      runtime.taskNotificationDeadline = Date.now() + claudeWakeupGraceMs;
      runtime.notifications = [
        ...(runtime.notifications ?? []),
        {
          taskId: sdkString(record.task_id),
          summary: redactSecrets(sdkString(record.summary)),
        },
      ].slice(-10);
    }
    if (processEvent) emitForClaudeRuntime(runtime, processEvent);
    return;
  }
  if (record.type === "result") {
    if (claudeTaskNotificationBookkeeping(message)) {
      runtime.continuation = undefined;
      runtime.notifications = [];
      runtime.taskNotificationDeadline = undefined;
      return;
    }
    await finishClaudeContinuation(runtime, message);
    return;
  }
  if (claudeApiErrorMessage(message)) return;
  const delta = claudePartialText(message);
  if (delta) {
    const continuation = claudeContinuation(runtime, true);
    continuation.partialResult += delta;
    continuation.finalResult = continuation.partialResult.trim();
    return;
  }
  if (record.type === "stream_event") {
    claudeContinuation(runtime, true);
    return;
  }
  if (record.type === "assistant") {
    const continuation = claudeContinuation(
      runtime,
      !claudeSyntheticMessage(message),
    );
    for (const event of claudeProcessEvents(message)) {
      if (event.message?.kind === "commentary")
        emitForClaudeRuntime(runtime, event);
    }
    const text = claudeMessageText(message);
    if (text) {
      continuation.finalResult = text;
      continuation.partialResult = text;
    }
  }
}

export async function handleActiveClaudeMessage(
  runtime: ActiveClaudeRuntime,
  message: unknown,
): Promise<void> {
  if (runtime.closed) return;
  const quotaExhaustion = claudeQuotaExhaustion(message);
  if (quotaExhaustion && runtime.pending) {
    closeActiveClaudeRuntime(
      runtime,
      new ClaudeAgentTurnError("model_quota_exhausted", quotaExhaustion),
    );
    return;
  }
  // Claude Code's /goal: set, checked (not yet met), met or cleared.
  const goal = claudeGoalSnapshot(message);
  if (goal) {
    emitForClaudeRuntime(runtime, goalSyncEvent(goal));
    return;
  }
  await routeActiveClaudeMessage(runtime, message);
  // The message may have started or ended a turn Claude runs on its own.
  reportClaudeOwnTurn(runtime);
}

/** Screenshots in the results of the tool calls a message finished. */
async function emitClaudeToolFrames(
  turn: ActiveClaudeTurn,
  message: unknown,
  finished: readonly FinishedClaudeTool[],
): Promise<void> {
  if (!turn.files || finished.length === 0) return;
  const tools = new Map(finished.map((tool) => [tool.id, tool.name]));
  try {
    for (const result of claudeToolResultFrames(
      message,
      tools,
      turn.files.workspacePath,
    ))
      for (const toolFrame of turn.files.frames().store(result))
        await turn.emit(sessionEventLabels.toolFrame, "", undefined, {
          toolFrame,
        });
  } catch {
    // A frame is an aid to the person watching; the turn goes on without it.
  }
}

/** The Foundry MCP calls whose result a transcript needs (DEV-250). */
const handoffResultTools = new Set([
  "mcp__foundry__create_session",
  "mcp__foundry__send_message",
  "mcp__foundry__dispatch_item",
]);
const handoffResultLimit = 2_048;

/** A tool result's text, whether Claude sends a string or content blocks. */
function handoffResultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((block) => {
        if (typeof block === "string") return block;
        if (block && typeof block === "object") {
          const text = (block as Record<string, unknown>).text;
          if (typeof text === "string") return text;
        }
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }
  if (content && typeof content === "object") {
    const text = (content as Record<string, unknown>).text;
    if (typeof text === "string") return text;
    try {
      return JSON.stringify(content);
    } catch {
      return "";
    }
  }
  return "";
}

/** At most `limit` UTF-8 bytes, ending with the truncation mark. */
function boundedHandoffResult(
  text: string,
  limit: number = handoffResultLimit,
): string {
  if (Buffer.byteLength(text, "utf8") <= limit) return text;
  let end = text.length;
  while (end > 0 && Buffer.byteLength(text.slice(0, end), "utf8") > limit)
    end -= 1;
  return `${text.slice(0, end)}\n\n... truncated ...`;
}

/** A failed tool's error text is kept, redacted and bounded (DEV-281). */
const failedToolErrorLimit = 1_024;

/**
 * A failed tool's transcript text: its call detail, then the error its result
 * carried. Without it "Tool failed" records no reason anyone can read back.
 */
function failedClaudeToolDetail(tool: FinishedClaudeTool): string {
  const error = redactTranscriptText(handoffResultText(tool.content).trim());
  if (!error) return tool.detail;
  return `${tool.detail}\n\nError\n\n\`\`\`\n${boundedHandoffResult(error, failedToolErrorLimit)}\n\`\`\``;
}

/**
 * A finished tool's transcript text: its call detail, plus the bounded MCP
 * result for the Foundry calls that hand work to another session or project
 * (DEV-250). The existing Used-tool event carries both, so a viewer reads
 * the new session id and status without a parallel event or parsing the
 * answer. Other tools keep the call detail they always had.
 */
export function claudeToolTranscriptDetail(tool: FinishedClaudeTool): string {
  if (tool.failed) return failedClaudeToolDetail(tool);
  if (!handoffResultTools.has(tool.name)) return tool.detail;
  const result = handoffResultText(tool.content).trim();
  if (!result) return tool.detail;
  const fence = /^[\[{]/.test(result) ? "json" : "";
  return `${tool.detail}\n\nResult\n\n\`\`\`${fence}\n${boundedHandoffResult(result)}\n\`\`\``;
}

/** When the summary of a compaction is looked for in the transcript. */
const compactSummaryAttemptsMs = [200, 1_000, 3_000, 8_000];

/**
 * The summary Claude continues from after a compaction, from its own
 * transcript, as a boundary of its own after the compaction's report
 * (DEV-083): shown with it, collapsed. Without one, nothing is reported.
 */
function reportClaudeCompactSummary(
  runtime: ActiveClaudeRuntime,
  trigger: "auto" | "manual",
  boundaryUuid: string | undefined,
): void {
  const nativeSessionId = runtime.nativeSessionId;
  if (!nativeSessionId) return;
  let attempt = 0;
  const look = () => {
    const path = claudeTranscriptFile(nativeSessionId);
    const summary = path ? claudeCompactSummary(path, boundaryUuid) : undefined;
    if (summary) {
      emitForClaudeRuntime(runtime, {
        label: processLabels.contextCompacted,
        detail: "",
        // The text is the boundary's label: a view that does not know
        // compaction summaries shows a divider, not the whole summary.
        message: {
          id: `compaction-summary:${boundaryUuid ?? Date.now()}`,
          kind: "boundary",
          text: processLabels.contextCompacted,
          compaction: { trigger, summary },
        },
      });
      return;
    }
    const wait = compactSummaryAttemptsMs[attempt++];
    if (wait !== undefined) setTimeout(look, wait).unref?.();
  };
  setTimeout(look, compactSummaryAttemptsMs[attempt++]).unref?.();
}

function reportClaudeContext(
  runtime: ActiveClaudeRuntime,
  contextUsage: AgentContextUsage,
): void {
  emitForClaudeRuntime(runtime, {
    label: processLabels.modelRequestUsage,
    detail: contextUsage.model ?? "",
    metadata: { contextUsage },
  });
}

/**
 * Asks Claude where it compacts by itself. Not awaited: the answer comes over
 * the stream this message was read from. A CLI that does not say, or a process
 * that ends meanwhile, leaves the point unknown.
 */
function askClaudeCompactionPoint(
  runtime: ActiveClaudeRuntime,
  message: unknown,
): void {
  if (!runtime.query?.getContextUsage) return;
  const model = runtime.context?.compactionPointToAsk(message);
  if (!model) return;
  void runtime.query.getContextUsage({ detail: "summary" }).then(
    (answer) => {
      const contextUsage = runtime.context?.observeCompactionPoint(
        model,
        answer,
      );
      if (contextUsage && !runtime.closed)
        reportClaudeContext(runtime, contextUsage);
    },
    () => undefined,
  );
}

// The message log of each live process: its stream state and where it last
// wrote, for the blocks still streaming when the process ends.
const streamLogs = new WeakMap<
  ActiveClaudeRuntime,
  { log: ClaudeStreamLog; path: string }
>();

function logClaudeMessage(
  runtime: ActiveClaudeRuntime,
  path: string,
  message: unknown,
): void {
  let entry = streamLogs.get(runtime);
  if (!entry) {
    entry = { log: new ClaudeStreamLog(), path };
    streamLogs.set(runtime, entry);
  }
  entry.path = path;
  for (const line of entry.log.lines(message))
    appendLine(path, redactedJSONLine(line));
}

function logInterruptedStreams(runtime: ActiveClaudeRuntime): void {
  const entry = streamLogs.get(runtime);
  if (!entry) return;
  streamLogs.delete(runtime);
  for (const line of entry.log.interrupted())
    appendLine(entry.path, redactedJSONLine(line));
}

async function routeActiveClaudeMessage(
  runtime: ActiveClaudeRuntime,
  message: unknown,
): Promise<void> {
  runtime.lastUsed = Date.now();
  const turn = runtime.pending;
  const messageNativeSessionId = claudeNativeSessionId(message);
  if (messageNativeSessionId) {
    runtime.nativeSessionId = messageNativeSessionId;
    if (turn) {
      turn.nativeSessionId = messageNativeSessionId;
      turn.reportNativeSessionId?.(messageNativeSessionId);
    }
  }
  const messagesPath = turn?.messagesPath ?? runtime.messagesPath;
  if (messagesPath) logClaudeMessage(runtime, messagesPath, message);
  const usage = claudeRateLimitUsage(message);
  if (usage) {
    const key = JSON.stringify([runtime.foundrySessionId, usage]);
    if (key !== runtime.lastAccountUsageKey) {
      runtime.lastAccountUsageKey = key;
      emitForClaudeRuntime(runtime, {
        label: processLabels.modelRequestUsage,
        detail: "",
        metadata: {
          accountUsage: { ...usage, observedAt: new Date().toISOString() },
        },
      });
    }
  }
  // Background work outlives turns: every message is observed.
  runtime.background?.observe(message);
  const contextUsage = runtime.context?.observe(message);
  if (contextUsage) reportClaudeContext(runtime, contextUsage);
  askClaudeCompactionPoint(runtime, message);
  if (contextUsage?.compaction)
    reportClaudeCompactSummary(
      runtime,
      contextUsage.compaction.trigger,
      compactBoundaryUuid(message),
    );
  const lifecycle = claudeCommandLifecycle(message);
  if (lifecycle) {
    runtime.commandLifecycle = true;
    if (turn && turn.commandId && lifecycle.commandId === turn.commandId) {
      if (lifecycle.state === "started" && turn.commandState !== "started") {
        // The input may join a follow-up Claude was running: what Claude
        // said before it is its own; from here the stream answers the input.
        if (runtime.continuation) await finishClaudeContinuation(runtime);
        turn.commandState = "started";
      } else if (lifecycle.state === "queued" && !turn.commandState) {
        turn.commandState = "queued";
      }
    }
  }
  // What the process is busy with, including work a queued turn waits on.
  const finishedTools = turn?.liveness.observe(message) ?? [];
  if (!turn || !claudeTurnOwnsMessage(runtime, turn)) {
    await handleClaudeContinuationMessage(runtime, message);
    return;
  }
  updateActiveClaudeTurnTasks(turn, message);
  for (const processEvent of claudeProcessEvents(message)) {
    await turn.emit(
      processEvent.label,
      processEvent.detail,
      processEvent.level,
      processEvent.metadata?.nativeAccountError
        ? { ...processEvent.metadata, nativeAccountInputId: turn.commandId }
        : processEvent.metadata,
      processEvent.message,
    );
  }
  // A tool call runs from Claude's call until its result. A question shows
  // as itself; its answer is the person's message.
  for (const tool of finishedTools) {
    if (tool.name === claudeQuestionTool) continue;
    const title = tool.failed
      ? processLabels.toolFailed
      : processLabels.usedTool;
    const text = claudeToolTranscriptDetail(tool);
    await turn.emit(title, text, undefined, undefined, {
      id: tool.id,
      kind: "tool",
      callId: tool.id,
      status: tool.failed ? "failed" : "completed",
      title,
      text,
    });
  }
  if (runtime.readOnlyWorkspace && runtime.workspacePath)
    for (const tool of finishedTools) {
      const refused = claudeWriteRefusal(tool, runtime.workspacePath);
      if (refused)
        await turn.emit(workspaceWriteRefusedLabel, refused, "warning");
    }
  await emitClaudeToolFrames(turn, message, finishedTools);
  const requestUsage = turn.requestUsage?.observe(message);
  if (requestUsage) {
    await turn.emit(
      processLabels.modelRequestUsage,
      requestUsage.requestId,
      undefined,
      { requestUsage },
    );
  }
  const resultUsage = claudeResultUsage(
    message,
    runtime.context?.costOf(message),
    runtime.context?.currentModel,
  );
  if (resultUsage) turn.usage = addTurnUsage(turn.usage, resultUsage);
  const resultError = claudeAgentResultError(message);
  if (resultError) {
    await reportClaudeTurnUsage(turn, "failed");
    closeActiveClaudeRuntime(runtime, resultError);
    return;
  }
  // A synthetic pre-turn API rejection (401, prompt too long, …) is an error,
  // not an assistant answer: never stream its text as the turn response. The
  // following result record closes the turn with the same error.
  if (claudeApiErrorMessage(message)) {
    return;
  }
  const delta = claudePartialText(message);
  if (delta) {
    turn.partialResult += delta;
    turn.finalResult = turn.partialResult.trim();
    if (turn.finalResult) {
      await turn.emit(sessionEventLabels.responseStream, turn.finalResult);
    }
    return;
  }
  const text = claudeMessageText(message);
  if (text && text !== turn.finalResult) {
    turn.finalResult = text;
    turn.partialResult = text;
    await turn.emit(sessionEventLabels.responseStream, text);
  }
  if (claudeTaskNotificationBookkeeping(message)) {
    runtime.taskNotificationDeadline = undefined;
    runtime.notifications = [];
    return;
  }
  if (
    message &&
    typeof message === "object" &&
    (message as Record<string, unknown>).type === "result"
  ) {
    const response =
      turn.finalResult ||
      turn.deliveredResponse ||
      "Claude Agent SDK completed without a text response.";
    if (turn.waitForBackgroundTasks && turn.openTaskIds.size > 0) {
      await turn.emit(
        processLabels.waitingBackgroundTasks,
        `${turn.openTaskIds.size} background task(s) are still open; this result is intermediate, and Foundry waits for the main agent to continue.`,
      );
      // A result in streaming-input mode ends one model turn, not necessarily
      // the Foundry turn. Clear the text accumulator so the continuation's
      // final response replaces this provisional response instead of being
      // concatenated with it.
      // The answer is delivered: whatever ends the runtime from here, the
      // turn completes with it.
      if (turn.finalResult) turn.deliveredResponse = turn.finalResult;
      turn.finalResult = "";
      turn.partialResult = "";
      return;
    }
    writeFileSync(turn.resultPath, `${response}\n`);
    const fileReferences = (await turn.files?.finish(turn.finalResult)) ?? [];
    await turn.emit(
      sessionEventLabels.claudeTurnEnd,
      turn.resultPath,
      undefined,
      {
        ...turnUsageMetadata(turn.usage, turn.startedAt, "completed"),
        ...(fileReferences.length > 0 ? { fileReferences } : {}),
      },
    );
    resolveActiveClaudeTurn(runtime, turn, {
      nativeSessionId: turn.nativeSessionId || runtime.nativeSessionId,
      response,
    });
    // If the SDK returned no text, the runtime is likely in a bad state
    // (e.g. orphaned background agents from a killed session). Close it so
    // the next session starts fresh instead of reusing the broken runtime —
    // unless background work or timers of its own are still alive.
    if (!turn.finalResult && !claudeRuntimeHasLiveWork(runtime)) {
      closeActiveClaudeRuntime(
        runtime,
        new Error(
          "Session completed without a text response; closing runtime to recover.",
        ),
      );
    }
  }
}

export function startActiveClaudePump(
  runtime: ActiveClaudeRuntime,
  query: ClaudeSDKQuery,
): void {
  runtime.query = query;
  void (async () => {
    try {
      for await (const message of query) {
        await handleActiveClaudeMessage(runtime, message);
      }
      runtime.closed = true;
      closeActiveClaudeRuntime(
        runtime,
        new Error("Claude Agent SDK stream ended before a result message"),
      );
    } catch (error) {
      runtime.closed = true;
      closeActiveClaudeRuntime(runtime, error);
    } finally {
      logInterruptedStreams(runtime);
      closeActiveClaudeRuntime(runtime);
      const successor = activeClaudeRuntimes.get(runtime.key);
      logClaudeRuntime(
        "ended",
        runtime,
        successor
          ? `its key now serves a newer process (pid ${successor.pid ?? "-"})`
          : undefined,
      );
    }
  })();
}
