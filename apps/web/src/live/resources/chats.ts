import type { AgentBackgroundTaskOutput } from "@bd777/foundry-protocol";
import { isAbortError, readBackgroundTaskOutput } from "../../api";
import { defineLiveResource } from "../define";

/** As much of the end of a log as is shown: the device reads 64 KB. */
export const backgroundOutputShownChars = 64 * 1024;
/**
 * A followed log is read this often even when it does not grow: it keeps
 * the device following (its lease is a minute) and repairs a missed event.
 */
export const backgroundOutputFollowRenewMs = 25_000;
/** A device that cannot follow a log has it read this often instead. */
export const backgroundOutputPollMs = 5_000;

/** A log as shown, and where the next read continues. */
export interface ShownBackgroundOutput {
  output: AgentBackgroundTaskOutput;
  /** The part of the content before lineEnd; the rest is read again. */
  settled: string;
  /** Undefined: the next read reads the end of the log again. */
  lineEnd?: number;
}

/**
 * The log shown after a read. A read that continues another (`from`) adds
 * to what is shown, which keeps the last backgroundOutputShownChars from
 * a line start on; one that continues something else is not used
 * (undefined): the end of the log is read instead.
 */
export function mergeBackgroundOutput(
  shown: ShownBackgroundOutput | undefined,
  read: AgentBackgroundTaskOutput,
): ShownBackgroundOutput | undefined {
  const stable = Math.min(read.stable ?? 0, read.content.length);
  if (read.from === undefined)
    return {
      output: read,
      settled: read.content.slice(0, stable),
      lineEnd: read.lineEnd,
    };
  if (!shown || shown.lineEnd !== read.from) return undefined;
  let settled = shown.settled + read.content.slice(0, stable);
  let open = read.content.slice(stable);
  let truncated = shown.output.truncated;
  if (!shown.output.truncated && !shown.settled) {
    // The end of a log is shown without leading blank lines.
    settled = settled.replace(/^\n+/, "");
    if (!settled) open = open.replace(/^\n+/, "");
  }
  const excess = settled.length + open.length - backgroundOutputShownChars;
  if (excess > 0) {
    truncated = true;
    const cut = settled.indexOf("\n", excess - 1);
    settled = cut < 0 ? "" : settled.slice(cut + 1);
    if (open.length > backgroundOutputShownChars)
      open = open.slice(open.length - backgroundOutputShownChars);
  }
  return {
    output: {
      ...read,
      content: settled + open,
      truncated,
      from: undefined,
    },
    settled,
    lineEnd: read.lineEnd,
  };
}

/**
 * One read of a task's log from its end, for a view that shows it once
 * (a task in a transcript) and keeps nothing.
 */
export function readBackgroundOutput(
  sessionId: string,
  taskId: string,
  options: { signal?: AbortSignal } = {},
): Promise<AgentBackgroundTaskOutput> {
  return readBackgroundTaskOutput(sessionId, taskId, options);
}

/** A background task's log as the view shows it. */
export interface BackgroundOutput {
  shown?: ShownBackgroundOutput;
  /** The device follows the log: it tells when it grows. */
  following: boolean;
  /** Only members read output; this reader is not one. */
  membersOnly: boolean;
  /** The last read's failure; the log shown is the one before it. */
  error?: string;
  /** Whether the task ran when this was read. */
  running: boolean;
}

/**
 * A background task's output. A running task's log is followed: the device
 * tells when it grows and only what was added is read. A device that cannot
 * follow has it read every few seconds instead, and a followed log is read
 * now and then to keep the device following (its lease is a minute) and to
 * repair a missed event. A task that ended is read once. A failed read is
 * reported with the output shown before it, and read again on the same
 * rhythm.
 */
export const backgroundTaskOutput = defineLiveResource<
  BackgroundOutput,
  { sessionId: string; taskId: string; running: boolean }
>({
  name: "backgroundTaskOutput",
  scope: "session",
  read: async ({ sessionId, taskId, running }, signal, current) => {
    try {
      let value = await readBackgroundTaskOutput(sessionId, taskId, {
        signal,
        after: current?.shown?.lineEnd,
        follow: running,
      });
      let shown = mergeBackgroundOutput(current?.shown, value);
      if (!shown) {
        value = await readBackgroundTaskOutput(sessionId, taskId, {
          signal,
          follow: running,
        });
        shown = mergeBackgroundOutput(undefined, value);
      }
      return {
        shown,
        following: value.following === true,
        membersOnly: false,
        running,
      };
    } catch (reason) {
      if (isAbortError(reason)) throw reason;
      const held = { following: false, ...current, running };
      if ((reason as { status?: number }).status === 403)
        return { ...held, membersOnly: true, error: undefined };
      return {
        ...held,
        membersOnly: false,
        error: reason instanceof Error ? reason.message : String(reason),
      };
    }
  },
  changedBy: {
    background_task_output_changed: (change, { sessionId, taskId, running }) =>
      running && change.sessionId === sessionId && change.taskId === taskId
        ? "read"
        : undefined,
  },
  // An announcement reads at once; the single flight keeps the reads in line.
  readDelayMs: 0,
  fallback: {
    whileStreamDown: false,
    pollMs: (output) =>
      !output || !output.running || output.membersOnly
        ? undefined
        : output.following
          ? backgroundOutputFollowRenewMs
          : backgroundOutputPollMs,
  },
});
