// Slow request ops: a request the server sends the worker (a request
// envelope with an id) that takes longer than a threshold gets one log line
// with its kind, the ids it names, how long it took and what it waited on.
// Code an op waits in (a serial queue, a lock, a child process, a
// filesystem delete) records that wait into the op's trace, found through
// AsyncLocalStorage; outside an op that costs one store lookup.

import { AsyncLocalStorage } from "node:async_hooks";

export const slowOpThresholdMs = 10_000;

export interface SlowOpOptions {
  thresholdMs?: number;
  now?: () => number;
  log?: (line: string) => void;
  /** Facts about the device at the end of a slow op ("1 background delete running"). */
  ambient?: () => string[];
}

const maxWaitsShown = 4;
const maxLabel = 96;

const current = new AsyncLocalStorage<OpTrace>();

/** One request op's elapsed time and the waits recorded inside it. */
export class OpTrace {
  readonly started: number;
  /** Total milliseconds per kind of wait, in the order first seen. */
  private readonly waits = new Map<string, number>();
  private readonly open = new Set<{ what: string; since: number }>();

  constructor(private readonly now: () => number) {
    this.started = now();
  }

  /** Starts a wait; the function returned ends it (once). */
  begin(what: string): () => void {
    const wait = { what: clip(what), since: this.now() };
    this.open.add(wait);
    return () => {
      if (!this.open.delete(wait)) return;
      this.add(wait.what, this.now() - wait.since);
    };
  }

  add(what: string, ms: number): void {
    if (ms <= 0) return;
    const key = clip(what);
    this.waits.set(key, (this.waits.get(key) ?? 0) + ms);
  }

  /** "queued behind x 30.1s, child process sh 4.0s", longest first. */
  describe(): string {
    const at = this.now();
    const waits = new Map(this.waits);
    for (const wait of this.open)
      waits.set(
        `${wait.what} (still)`,
        (waits.get(`${wait.what} (still)`) ?? 0) + at - wait.since,
      );
    const sorted = [...waits].sort((a, b) => b[1] - a[1]);
    const shown = sorted
      .slice(0, maxWaitsShown)
      .map(([what, ms]) => `${what} ${seconds(ms)}`);
    if (sorted.length > maxWaitsShown)
      shown.push(`${sorted.length - maxWaitsShown} more`);
    return shown.length
      ? shown.join(", ")
      : "nothing tracked (filesystem, CPU or the event loop)";
  }
}

/** The request op the caller runs in, if any. */
export function currentOp(): OpTrace | undefined {
  return current.getStore();
}

/**
 * Runs a request op; past the threshold, logs one line once it settles.
 * ids are the op's lease/job/resource ids, already formatted.
 */
export async function traceOp<T>(
  kind: string,
  ids: string,
  work: () => T | Promise<T>,
  options: SlowOpOptions = {},
): Promise<T> {
  const now = options.now ?? Date.now;
  const trace = new OpTrace(now);
  try {
    return await current.run(trace, work);
  } finally {
    const elapsed = now() - trace.started;
    if (elapsed > (options.thresholdMs ?? slowOpThresholdMs)) {
      const ambient = (options.ambient ?? defaultAmbient)();
      const line =
        `${new Date().toISOString()} Slow worker op ${clip(kind)}` +
        (ids ? ` ${ids}` : "") +
        ` took ${seconds(elapsed)}; waited on: ${trace.describe()}` +
        (ambient.length ? `; ${ambient.join(", ")}` : "");
      (options.log ?? console.log)(line);
    }
  }
}

/** Runs work outside any request op (background work an op only starts). */
export function outsideOps<T>(work: () => T): T {
  return current.exit(work);
}

/** Records the time work takes as a wait of the current op. */
export async function waitingOn<T>(
  what: string,
  work: () => Promise<T>,
): Promise<T> {
  const end = currentOp()?.begin(what);
  if (!end) return work();
  try {
    return await work();
  } finally {
    end();
  }
}

const ambientSources: (() => string | undefined)[] = [];

/** Adds a fact every slow-op line reports when it holds. */
export function addSlowOpAmbient(source: () => string | undefined): void {
  ambientSources.push(source);
}

function defaultAmbient(): string[] {
  return ambientSources
    .map((source) => source())
    .filter((fact): fact is string => !!fact);
}

const idKeys = [
  "resourceId",
  "leaseId",
  "jobId",
  "sessionId",
  "workspaceId",
  "taskId",
] as const;

/** "lease=lease_1 resource=res_2" from the id fields a request names. */
export function opIds(payload: unknown): string {
  if (!payload || typeof payload !== "object") return "";
  const record = payload as Record<string, unknown>;
  const parts: string[] = [];
  for (const key of idKeys) {
    const value = record[key];
    if (typeof value === "string" && value)
      parts.push(`${key.replace(/Id$/, "")}=${value.slice(0, 64)}`);
  }
  return parts.join(" ");
}

/**
 * A request's kind: its type, with the operations it names when it carries
 * a list of actions (resource_operate[run,get_file]) or an op.
 */
export function opKind(type: string, payload: unknown): string {
  if (!payload || typeof payload !== "object") return type;
  const record = payload as Record<string, unknown>;
  const ops: string[] = [];
  if (Array.isArray(record.actions))
    for (const action of record.actions.slice(0, 4)) {
      const op = (action as { op?: unknown } | null)?.op;
      if (typeof op === "string") ops.push(op.slice(0, 32));
    }
  else if (typeof record.op === "string") ops.push(record.op.slice(0, 32));
  else if (typeof record.action === "string")
    ops.push(record.action.slice(0, 32));
  return ops.length ? `${type}[${ops.join(",")}]` : type;
}

function seconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)}s`;
}

function clip(text: string): string {
  return text.length > maxLabel ? `${text.slice(0, maxLabel - 1)}…` : text;
}
