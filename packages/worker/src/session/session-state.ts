/**
 * Shared session state for the daemon.
 *
 * These Maps/Sets are module-level because they need to survive across
 * WebSocket reconnections within the same process. Active runtimes are closed
 * only during process shutdown or an explicit one-shot teardown.
 */

import type { ClaudeQuestionGate } from "./runner/claude-questions.js";
import type { SessionGoalAction } from "./goals.js";
import type {
  AgentSessionEvent,
  AgentSessionEventMetadata,
  AgentTurnUsage,
  TranscriptMessage,
} from "@bd777/foundry-protocol";
import type { ClaudeTurnLiveness } from "./runner/watchdog.js";
import type { SessionTurnFiles } from "./files/session-files.js";
import type {
  BackgroundTurn,
  ClaudeTimerTracker,
} from "./tasks/agent-timers.js";
import type { ClaudeBackgroundTaskTracker } from "./tasks/agent-background-tasks.js";
import type { ClaudeContextTracker } from "./usage/context-usage.js";
import type {
  ClaudeRequestUsageTracker,
  TurnTokenUsage,
} from "./usage/turn-usage.js";
import type { FoundryToolsSupervisor } from "./runner/foundry-tools-supervisor.js";

export type SessionEventEmitter = (
  label: string,
  detail: string,
  level?: AgentSessionEvent["level"],
  metadata?: AgentSessionEventMetadata,
  message?: TranscriptMessage,
  /** The event's id, when it must have a known one; otherwise a new one. */
  eventId?: string,
) => Promise<void>;

// --- Async input queue ---

export class AsyncInputQueue<T> implements AsyncIterable<T> {
  private closed = false;
  private readonly pending: T[] = [];
  private readonly waiters: Array<(result: IteratorResult<T>) => void> = [];

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    while (this.waiters.length > 0) {
      this.waiters.shift()?.({ done: true, value: undefined });
    }
  }

  push(value: T): void {
    if (this.closed) {
      throw new Error("Claude active input queue is closed");
    }
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter({ done: false, value });
      return;
    }
    this.pending.push(value);
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: () => this.next(),
    };
  }

  private next(): Promise<IteratorResult<T>> {
    if (this.pending.length > 0) {
      return Promise.resolve({
        done: false,
        value: this.pending.shift() as T,
      });
    }
    if (this.closed) {
      return Promise.resolve({ done: true, value: undefined });
    }
    return new Promise((resolve) => {
      this.waiters.push(resolve);
    });
  }
}

// --- Claude active runtime ---

export interface ClaudeSDKQuery {
  close?: () => void;
  setMcpServers?: (servers: Record<string, unknown>) => Promise<unknown>;
  mcpServerStatus?: () => Promise<Array<{ name: string; status: string }>>;
  reconnectMcpServer?: (serverName: string) => Promise<void>;
  /** Stops a background task; Claude reads a "stopped" notification. */
  stopTask?: (taskId: string) => Promise<void>;
  /** How full the context is; "summary" estimates locally, with no API call. */
  getContextUsage?: (options: { detail: "summary" }) => Promise<unknown>;
  /** The model of every request from the next one on. */
  setModel?: (model?: string) => Promise<void>;
  setPermissionMode?: (mode: string) => Promise<{ mode?: string } | undefined>;
  /** Merges settings into the flag layer (`--settings`), key by key. */
  applyFlagSettings?: (settings: Record<string, unknown>) => Promise<void>;
  [Symbol.asyncIterator](): AsyncIterator<unknown>;
}

export interface AgentSessionRunResult {
  nativeSessionId?: string;
  response: string;
  turnUsage?: AgentTurnUsage;
}

export interface ActiveClaudeTurn {
  /**
   * SDK tasks that were started during this Foundry turn and have not emitted
   * a terminal task_notification yet. For a turn that waits for background
   * work, a Claude SDK result is only a model-turn boundary while this set is
   * non-empty; it is not the end of the Foundry session.
   */
  openTaskIds: Set<string>;
  /**
   * Issue-bound and agent-created sessions are judged on their answer, so
   * their turn waits for background work. A chat's turn ends with Claude's
   * answer; its background work continues and is tracked on the runtime.
   */
  waitForBackgroundTasks?: boolean;
  /** The input's id, which Claude's command lifecycle reports it under. */
  commandId?: string;
  /** "started": the stream answers this input from now on. */
  commandState?: "queued" | "started";
  /**
   * Sent while Claude was continuing on its own; without command lifecycle
   * reports the turn begins once that continuation's result arrives.
   */
  behindContinuation?: boolean;
  emit: SessionEventEmitter;
  finalResult: string;
  messagesPath: string;
  nativeSessionId: string;
  partialResult: string;
  reject: (error: unknown) => void;
  reportNativeSessionId?: (nativeSessionId: string) => void;
  resolve: (result: AgentSessionRunResult) => void;
  resultPath: string;
  /** Epoch ms when the runtime took this turn. */
  startedAt: number;
  /** Provider usage summed over the turn's results. */
  usage?: TurnTokenUsage;
  /** Whether a failed or canceled result already emitted this turn's usage. */
  usageOutcomeReported?: boolean;
  /** Follows each model request's stream for its final tokens. */
  requestUsage?: ClaudeRequestUsageTracker;
  /** Files this turn's tools wrote and its answer named. */
  files?: SessionTurnFiles;
  /** What the turn is busy with, and its start-up and ceiling bounds. */
  liveness: ClaudeTurnLiveness;
  /**
   * The answer Claude already gave while the turn waits for background work.
   * Whatever ends the runtime afterwards, the turn completes with it.
   */
  deliveredResponse?: string;
}

/**
 * A model turn Claude runs on its own between Foundry turns, typically after
 * a background task finished. Its answer is published once its result
 * arrives.
 */
export interface ActiveClaudeContinuation {
  /** Epoch ms of its first message. */
  startedAt: number;
  finalResult: string;
  partialResult: string;
  /**
   * A follow-up after background work, published as it started: its end is
   * published too, with its answer or without.
   */
  announced?: BackgroundTurn;
}

/** A background task that ended, as its Claude Code notification stated. */
export interface ClaudeTaskNotification {
  taskId: string;
  /** Its summary, redacted; empty when the notification carried none. */
  summary: string;
}

/** The choices a Claude process was started with that a person can change. */
export interface ClaudeRuntimeLaunch {
  profileId: string;
  model: string;
  effort: string;
  permissionMode: string;
}

export interface ActiveClaudeRuntime {
  releasePreparation?: () => Promise<void>;
  closed: boolean;
  /** Foundry session currently attached to the long-lived native thread. */
  foundrySessionId: string;
  input: AsyncInputQueue<unknown>;
  key: string;
  /** The choices the process runs with, to name what a newer key changes. */
  launch?: ClaudeRuntimeLaunch;
  /** Its key without those choices (claudeSetupKey). */
  setup?: string;
  /** The environment its flag settings carry, without credentials. */
  settingsEnvironment?: Record<string, string>;
  /** Started so that it may bypass permissions; Claude Code refuses otherwise. */
  mayBypass?: boolean;
  /** The latest change of its choices; the next one waits for it. */
  choosing?: Promise<unknown>;
  lastUsed: number;
  nativeSessionId: string;
  pending?: ActiveClaudeTurn;
  query?: ClaudeSDKQuery;
  /** The MCP servers the process was last handed, the Foundry tools among them. */
  mcpServers?: Record<string, unknown>;
  /** When the process was handed them: how old its Foundry token is at most. */
  mcpServersAt?: number;
  /** Keeps the Foundry MCP connection alive after its first hand-over. */
  foundryToolsSupervisor?: FoundryToolsSupervisor;
  timers?: ClaudeTimerTracker;
  /** Background work of the agent process; it outlives Foundry turns. */
  background?: ClaudeBackgroundTaskTracker;
  /** How full the process's context is, and what its results cost. */
  context?: ClaudeContextTracker;
  /** Last account observation emitted by this process, scoped to its session. */
  lastAccountUsageKey?: string;
  continuation?: ActiveClaudeContinuation;
  /**
   * The session told it runs a turn of Claude's own (a timer's, or a
   * follow-up after background work); see reportClaudeOwnTurn.
   */
  ownTurnSessionId?: string;
  /** Background tasks that ended since the last answer, as they reported. */
  notifications?: ClaudeTaskNotification[];
  /** When Claude may still start a turn in response to its task notifications. */
  taskNotificationDeadline?: number;
  /** The CLI reports command lifecycle, so turns own exactly their stream. */
  commandLifecycle?: boolean;
  /** The latest turn's raw message log; messages between turns go there too. */
  messagesPath?: string;
  /** The workspace the process works in; work between turns is recorded there. */
  workspacePath?: string;
  /** Set when that workspace is read-only for the session: refused writes are shown. */
  readOnlyWorkspace?: boolean;
  /** The input whose turn ended last: work between turns follows from it. */
  lastInputId?: string;
  /** Files Claude writes between turns, until its answer there is published. */
  betweenTurnFiles?: SessionTurnFiles;
  /** The end of the Claude Code process's stderr, for start-up failures. */
  stderrTail?: string;
  /** The Claude Code process, once the worker has spawned it (supervised). */
  pid?: number;
  /** Questions Claude asked the person and waits on (chats a person holds). */
  questions?: ClaudeQuestionGate;
}

export const activeClaudeRuntimes = new Map<string, ActiveClaudeRuntime>();

// --- Codex active thread ---

/** What a Codex thread can change for its later turns. */
export interface CodexTurnSettings {
  model?: string;
  modelReasoningEffort?: string;
  modelSpeed?: string;
}

export interface CodexSDKThread {
  /** The app-server process-group leader while one is open. */
  pid?: () => number | undefined;
  steer?: (input: unknown, inputId?: string) => Promise<void>;
  /** Changes the turns after the running one. */
  updateLaterTurns?: (settings: CodexTurnSettings) => Promise<void>;
  /** Takes the person's answer to a prompt that waits (codex-questions.ts). */
  answerQuestion?: (message: string) => boolean;
  /** Notes a message to the session (a relayed approval it grants). */
  observeInput?: (message: string) => void;
  /** Whether its native process still works between Foundry turns. */
  isBusy?: () => boolean;
  /** Ends a native process kept between turns (shutdown, idle sweep). */
  close?: () => Promise<void>;
  /** The person pauses, resumes or clears the thread's goal. */
  controlGoal?: (action: SessionGoalAction) => Promise<void>;
  id?: string | null;
  run: (input: unknown, options?: Record<string, unknown>) => Promise<unknown>;
  runStreamed?: (
    input: unknown,
    options?: Record<string, unknown>,
  ) => Promise<{ events: AsyncIterable<unknown> }>;
}

export interface ActiveCodexThread {
  key: string;
  lastUsed: number;
  /** The Foundry session that last ran on it. */
  sessionId?: string;
  workspaceId?: string;
  nativeSessionId: string;
  thread: CodexSDKThread;
}

export const activeCodexThreads = new Map<string, ActiveCodexThread>();

// --- Out-of-band session events ---

export type OutOfBandSessionEvent = {
  detail: string;
  level?: AgentSessionEvent["level"];
  metadata?: AgentSessionEventMetadata;
  message?: AgentSessionEvent["message"];
  label: string;
};

/**
 * Sink for session events that arrive while no Foundry turn owns the runtime
 * — timer-driven (cron) turns, Claude's own follow-ups after background work
 * finished, and background task snapshots of a long-lived Claude process. The daemon connection registers a sink over its current
 * WebSocket; runtimes stay alive across socket reconnects and simply drop
 * events while no socket is bound.
 */
let outOfBandSessionEventSink:
  ((sessionId: string, event: OutOfBandSessionEvent) => void) | undefined;

export function setOutOfBandSessionEventSink(
  sink: ((sessionId: string, event: OutOfBandSessionEvent) => void) | undefined,
): void {
  outOfBandSessionEventSink = sink;
}

/** Clear the sink only when it is still this exact registration. */
export function clearOutOfBandSessionEventSink(
  sink: (sessionId: string, event: OutOfBandSessionEvent) => void,
): void {
  if (outOfBandSessionEventSink === sink) {
    outOfBandSessionEventSink = undefined;
  }
}

export function emitOutOfBandSessionEvent(
  sessionId: string,
  event: OutOfBandSessionEvent,
): void {
  outOfBandSessionEventSink?.(sessionId, event);
}

/**
 * Sink for session_turn: the server follows the turns Claude runs on its own
 * (its resource leases stay active only while a turn runs). Set once a
 * server that takes them registered this worker; it goes through the
 * session outbox, which keeps it across reconnects.
 */
let sessionTurnSink:
  ((sessionId: string, running: boolean) => void) | undefined;

/** Sets the sink, and tells it the turns Claude runs on its own now. */
export function setSessionTurnSink(
  sink: ((sessionId: string, running: boolean) => void) | undefined,
): void {
  sessionTurnSink = sink;
  if (!sink) return;
  for (const runtime of activeClaudeRuntimes.values())
    if (runtime.ownTurnSessionId) sink(runtime.ownTurnSessionId, true);
  for (const sessionId of nativeOwnTurnSessions) sink(sessionId, true);
}

/** Sessions whose Codex runs a turn of its own (a goal's continuation). */
const nativeOwnTurnSessions = new Set<string>();

/**
 * reportClaudeOwnTurn for an agent whose own turns Foundry follows by
 * itself (Codex): reports only changes.
 */
export function reportNativeOwnTurn(sessionId: string, running: boolean): void {
  if (!sessionId || nativeOwnTurnSessions.has(sessionId) === running) return;
  if (running) nativeOwnTurnSessions.add(sessionId);
  else nativeOwnTurnSessions.delete(sessionId);
  sessionTurnSink?.(sessionId, running);
}

/**
 * Tells the server when Claude starts or ends a model turn of its own: one
 * no Foundry turn owns (a timer's announced prompt, or a follow-up after
 * background work), which the session's status does not show. Call it
 * whenever either may have changed; it reports only the changes.
 */
export function reportClaudeOwnTurn(runtime: ActiveClaudeRuntime): void {
  const running =
    !runtime.closed &&
    (runtime.continuation !== undefined ||
      Boolean(runtime.timers?.announcedFire()));
  const sessionId = running ? runtime.foundrySessionId : undefined;
  if (runtime.ownTurnSessionId === sessionId) return;
  if (runtime.ownTurnSessionId)
    sessionTurnSink?.(runtime.ownTurnSessionId, false);
  runtime.ownTurnSessionId = sessionId;
  if (sessionId) sessionTurnSink?.(sessionId, true);
}

/**
 * Prevents a queued session from being executed twice when a replacement
 * WebSocket races with replay of the original session_started envelope.
 * Completed IDs stay in a bounded recent set until the server has had ample
 * time to persist and acknowledge the terminal envelope.
 */
export class SessionExecutionRegistry {
  /** Active dispatch key → its session id. */
  private readonly active = new Map<string, string>();
  private readonly recent = new Set<string>();
  private readonly recentOrder: string[] = [];
  /** The execution host's sessionsWithNativeWork, as its last snapshot said. */
  private nativeWork: string[] = [];

  constructor(private readonly maxRecent = 2048) {}

  /**
   * Claims one input of a session. A session runs many inputs over its life;
   * each is delivered once.
   */
  claim(sessionId: string, inputId = ""): boolean {
    const key = dispatchKey(sessionId, inputId);
    if (this.active.has(key) || this.recent.has(key)) {
      return false;
    }
    this.active.set(key, sessionId);
    return true;
  }

  /** True while this process runs the input or recently finished it. */
  handled(sessionId: string, inputId = ""): boolean {
    const key = dispatchKey(sessionId, inputId);
    return this.active.has(key) || this.recent.has(key);
  }

  /** Recovery must distinguish a running input from a completed dispatch. */
  isActive(sessionId: string, inputId = ""): boolean {
    return this.active.has(dispatchKey(sessionId, inputId));
  }

  activeSessionIds(): string[] {
    return [...new Set(this.active.values())].sort();
  }

  setNativeWork(sessionIds: string[]): void {
    this.nativeWork = [...new Set(sessionIds)].sort();
  }

  /** Sessions whose agents work on their own in the execution host. */
  nativeWorkSessionIds(): string[] {
    return this.nativeWork;
  }

  complete(sessionId: string, inputId = ""): void {
    const key = dispatchKey(sessionId, inputId);
    this.active.delete(key);
    if (this.maxRecent <= 0 || this.recent.has(key)) {
      return;
    }
    this.recent.add(key);
    this.recentOrder.push(key);
    while (this.recentOrder.length > this.maxRecent) {
      const expired = this.recentOrder.shift();
      if (expired) {
        this.recent.delete(expired);
      }
    }
  }
}

/** Names one input of a session; sessions built without inputs use their id. */
export function dispatchKey(sessionId: string, inputId = ""): string {
  return inputId ? `${sessionId}/${inputId}` : sessionId;
}
