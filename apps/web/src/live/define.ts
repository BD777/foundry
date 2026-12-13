// What a live resource is: one piece of server data the web keeps current,
// declared once (see docs/live-data-design.md). The declaration says how to
// read it, which stream events change it and how, and when it is polled.
// The store (live-store.ts) does the rest for every resource alike.

import type {
  BrowserEventPayloads,
  BrowserEventType,
} from "@bd777/foundry-protocol";

/** Whose data it is: what the server publishes its changes to. */
export type LiveScope = "account" | "workspace" | "session" | "device";

/**
 * What one event does to a resource's entry: read it again (debounced),
 * read it again at most every `readAtMostEveryMs` (now when that long passed
 * since the last read, else once when it has: for events that come in
 * bursts), apply what the event carries without a read, or nothing
 * (undefined).
 */
export type LiveChange<T, E> =
  | "read"
  | { readAtMostEveryMs: number }
  | { apply(current: T, payload: E): T }
  | undefined;

/**
 * Per event type, what it does to the entry of `params`, given the data the
 * entry holds (undefined before its first answer).
 */
export type LiveChangedBy<T, P> = {
  [K in BrowserEventType]?: (
    payload: BrowserEventPayloads[K],
    params: P,
    data: T | undefined,
  ) => LiveChange<T, BrowserEventPayloads[K]>;
};

export interface LiveFallback<T> {
  /**
   * Read on a slow interval while the stream is down (it reconnects by
   * itself; events it missed meanwhile are replayed). Default true.
   */
  whileStreamDown?: boolean;
  /** That interval, for a resource that needs another one. */
  streamDownPollMs?: number;
  /**
   * For state the stream does not announce (a device's truth it does not
   * report): read this often while subscribed and the tab is visible. A
   * function picks the interval from what the entry holds (the data, the
   * last read's failure); undefined: no poll now.
   */
  pollMs?:
    number | ((data: T | undefined, error: unknown) => number | undefined);
  /**
   * While the last read failed, read again this often (subscribed, visible
   * tab) until one succeeds: a failure the stream never announces the end
   * of recovers by itself, as the poll a resource replaced did.
   */
  failedPollMs?: number;
  /** Poll (pollMs) only while this holds for the data held. */
  while?(data: T | undefined): boolean;
  /**
   * Keep polling (pollMs) while the tab is hidden: for a one-shot operation
   * the person finishes in another tab (a device sign-in, pairing).
   */
  pollWhenHidden?: boolean;
}

/**
 * A failed read read again by itself after a pause. While the pause runs
 * the entry is `retrying`; any other read meanwhile replaces the retry.
 */
export interface LiveRetry<T> {
  afterMs: number;
  /** Which failures are retried, given the data held; default every one. */
  when?(error: unknown, data: T | undefined): boolean;
  /** At most this many retries in a row; default no limit. */
  limit?: number;
}

export interface LiveResourceDefinition<T, P> {
  /** Unique; names the resource in errors and tests. */
  name: string;
  scope: LiveScope;
  /** Identifies one entry; params with equal keys share it. */
  key?(params: P): string;
  /**
   * One read: an api/ function. `current` is the data the entry holds, for a
   * read that continues it (the next page, the end of a log).
   */
  read(params: P, signal: AbortSignal, current: T | undefined): Promise<T>;
  changedBy?: LiveChangedBy<T, P>;
  fallback?: LiveFallback<T>;
  /** How long announcements are gathered before one read. */
  readDelayMs?: number;
  /**
   * Read announced changes even while the tab is hidden: for data a hidden
   * tab still shows (its title). Polls pause regardless.
   */
  readWhenHidden?: boolean;
  /** How long the entry outlives its last subscriber; the store's default otherwise. */
  releaseMs?: number;
  retry?: LiveRetry<T>;
  /**
   * A read not answered within this long fails (its signal aborts), so a
   * stalled request does not hold back the reads queued behind it.
   */
  timeoutMs?: number;
}

export interface LiveResource<T, P> extends LiveResourceDefinition<T, P> {
  key(params: P): string;
  /** The event types changedBy declares. */
  eventTypes: readonly BrowserEventType[];
}

/** Declares a live resource; files under resources/ hold them. */
export function defineLiveResource<T, P = void>(
  definition: LiveResourceDefinition<T, P>,
): LiveResource<T, P> {
  return {
    ...definition,
    key: definition.key ?? stableKey,
    eventTypes: Object.keys(definition.changedBy ?? {}) as BrowserEventType[],
  };
}

/** The params as JSON with sorted object keys: equal params, equal keys. */
export function stableKey(params: unknown): string {
  return JSON.stringify(params ?? null, (_, value: unknown) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(
          Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
            a < b ? -1 : a > b ? 1 : 0,
          ),
        )
      : value,
  );
}
